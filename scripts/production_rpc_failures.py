"""Content-free application outcomes and strictly identified legacy error events."""
import datetime as dt
import json
import math
import re

CST = dt.timezone(dt.timedelta(hours=8))
REASONS = {'bad_params', 'not_found', 'forbidden', 'unauthorized', 'timeout', 'rate_limit',
           'unavailable', 'busy', 'internal', 'other', 'cancelled'}
MODEL_LOG = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)? \| llm \| [^|\r\n]{1,256} \| (?:ERROR|WARNING) \| (\{.*\})\s*$')
GATEWAY_LOG = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d+ (?:INFO|ERROR|WARNING) jiuwenswarm\.gateway\.message_handler\.message_handler: \[MessageHandler\] Stream (正常完成|异常): (.*)$')


def classify_error(text):
    for kind, pattern in [
        ('timeout', r'\b(timeout|timeouterror|timed out|deadline exceeded)\b'),
        ('rate_limit', r'\b(429|ratelimiterror|rate.?limit)\b'),
        ('unauthorized', r'\b(401|authenticationerror|unauthorized|invalid.api.key)\b'),
        ('forbidden', r'\b(403|permissiondenied|forbidden)\b'),
        ('budget', r'\b(budget|quota|insufficient_quota)\b'),
        ('connection', r'\b(connectionerror|connecterror|connection reset|connection refused)\b'),
        ('internal', r'\b(500|502|503|504|internalservererror)\b'),
        ('bad_params', r'\b(400|badrequesterror|invalid_request)\b'),
    ]:
        if re.search(pattern, text, re.I):
            return kind
    return 'other'


def legacy_event(line):
    """Ignore marker words quoted inside chat/debug lines; never publish error text."""
    if len(line) > 256 * 1024:
        return None
    model = MODEL_LOG.fullmatch(line)
    if model:
        try:
            event = json.loads(model[1])
        except ValueError:
            return None
        if isinstance(event, dict) and event.get('event_type') == 'llm_call_error':
            # Request messages can mention timeout/budget; only the actual error
            # fields describe a failure. Never classify the serialized request.
            error = event.get('exception') or event.get('message')
            return 'model', classify_error(error if isinstance(error, str) else '')
    gateway = GATEWAY_LOG.fullmatch(line.rstrip('\r\n'))
    if gateway:
        return ('gateway_failed', classify_error(gateway[2])) if gateway[1] == '异常' else ('gateway_succeeded', None)
    return None


def valid_number(value):
    return type(value) in (int, float) and math.isfinite(value)


def collect_rpc_daily(names, path_for, *, now):
    days, read, invalid, read_errors = {}, 0, 0, 0
    cutoff = now - dt.timedelta(days=31)
    for name in names:
        seen = set()
        readable = False
        for path in sorted(path_for(name, 'workswarm').glob('rpc-results-*.jsonl')):
            try:
                lines = path.read_text(encoding='utf-8').splitlines()
            except (OSError, UnicodeError):
                read_errors += 1
                continue
            readable = True
            for line in lines:
                try:
                    row = json.loads(line)
                    if (not isinstance(row, dict) or type(row.get('v')) is not int or row['v'] != 1
                            or row.get('event') != 'rpc_result' or row.get('sample_unit') != 'rpc_attempt'
                            or row.get('boundary') != 'application_dispatch_return'
                            or not isinstance(row.get('observation_id'), str)
                            or not re.fullmatch(r'[a-f0-9]{32}', row['observation_id'])
                            or row.get('status') not in ('succeeded', 'failed', 'cancelled', 'raised')
                            or row.get('method_family') not in ('digitalmate', 'hive', 'session', 'engine', 'plan', 'config', 'other')
                            or not valid_number(row.get('t')) or not valid_number(row.get('start_t'))
                            or not valid_number(row.get('elapsed_ms')) or row['elapsed_ms'] < 0
                            or (row.get('request_hash') is not None and
                                (not isinstance(row['request_hash'], str) or not re.fullmatch(r'[a-f0-9]{64}', row['request_hash'])))):
                        raise ValueError('invalid observation')
                    status, reason = row['status'], row.get('reason')
                    if (status == 'succeeded' and reason is not None) or (status != 'succeeded' and reason not in REASONS):
                        raise ValueError('invalid reason')
                    if status == 'cancelled' and reason != 'cancelled':
                        raise ValueError('invalid cancellation')
                    stamp = dt.datetime.fromtimestamp(row['t'], dt.timezone.utc)
                    if stamp > now or stamp < cutoff:
                        raise ValueError('outside observation window')
                    if row['observation_id'] in seen:
                        continue
                    seen.add(row['observation_id'])
                    date = stamp.astimezone(CST).date().isoformat()
                    target = days.setdefault(date, {'date': date, 'succeeded': 0, 'failed': 0, 'cancelled': 0, 'reasons': {}, 'latest_event_at': ''})
                    target['cancelled' if status == 'cancelled' else 'succeeded' if status == 'succeeded' else 'failed'] += 1
                    if status in ('failed', 'raised'):
                        target['reasons'][reason] = target['reasons'].get(reason, 0) + 1
                    target['latest_event_at'] = max(target['latest_event_at'], stamp.isoformat())
                except (ValueError, TypeError, OverflowError, OSError):
                    invalid += 1
        read += int(readable)
    for day in days.values():
        day['partial'] = read < len(names) or invalid > 0 or read_errors > 0 or day['date'] == now.astimezone(CST).date().isoformat()
    return {'schema': 'digitalmate/rpc-results-daily@1', 'source': 'bridge_dispatch_results',
            'observed_at': now.isoformat(), 'coverage': {'expected': len(names), 'read': read, 'invalid_records': invalid, 'read_errors': read_errors},
            'days': [days[key] for key in sorted(days)]}


def aggregate_legacy(body, days, *, now):
    cutoff = now - dt.timedelta(days=31)
    for line in body.decode('utf-8', 'replace').splitlines():
        event = legacy_event(line)
        if not event:
            continue
        try:
            stamp = dt.datetime.fromisoformat(line[:19]).replace(tzinfo=dt.timezone.utc)
        except ValueError:
            continue
        if not cutoff <= stamp <= now:
            continue
        date = stamp.astimezone(CST).date().isoformat()
        day = days.setdefault(date, {'date': date, 'model_errors': {}, 'gateway_errors': {},
                                    'gateway_succeeded': 0, 'gateway_failed': 0, 'latest_event_at': ''})
        kind, reason = event
        if kind == 'model':
            day['model_errors'][reason] = day['model_errors'].get(reason, 0) + 1
        else:
            day[kind] += 1
            if reason:
                day['gateway_errors'][reason] = day['gateway_errors'].get(reason, 0) + 1
        day['latest_event_at'] = max(day['latest_event_at'], stamp.isoformat())
