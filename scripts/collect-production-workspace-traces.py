#!/usr/bin/env python3
"""Read-only, local production slow-request traces through ADX workspace files.

Only sanitized request timing and tool names are written to the output. Raw logs,
history content, workspace identifiers and credentials stay in memory.
"""
import concurrent.futures
import collections
import datetime as dt
import json
import math
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

BASE = os.environ.get('ADX_BASE', 'https://onlineswarm.openjiuwen.com:31472').rstrip('/')
TOKEN = os.environ.get('ADX_TOKEN', '')
OPENER = urllib.request.build_opener()
UTC = dt.timezone.utc
CST = dt.timezone(dt.timedelta(hours=8))
MAX_LOG = 200_000_000
MAX_HISTORY = 8_000_000
MAX_NETWORK_LOG = 8_000_000
MAX_NETWORK_BYTES = 32_000_000
NETWORK_FILE = re.compile(r'^client-network-(\d{4}-\d{2}-\d{2})\.jsonl$')
NETWORK_BUCKETS = ('uplink_send', 'downlink_first_text', 'downlink_terminal')
MAX_SESSIONS = 25
MAX_TRACE_REQUESTS = 100
SUMMARY_DAYS = 30
TRACE_DAYS = 7
VALIDATION_DIAGNOSTICS = False
NAME = re.compile(r'^[A-Za-z0-9_.-]{1,160}$')
REQ = re.compile(r'request_id=([^\s,;]+)')
REQUEST_ID = re.compile(r'^digitalmate-[A-Za-z0-9_-]{1,128}$')
CHUNK = re.compile(r'process_stream chunk #\d+: request_id=\S+ event_type=(\S*)')
USAGE_FIELDS = {key: re.compile(r"['\"]" + key + r"['\"]\s*:\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)")
                for key in ('input_tokens', 'output_tokens', 'total_tokens', 'tpot_ms')}


def new_usage():
    return {'events': 0, 'input': 0, 'output': 0, 'total': 0,
            'input_samples': 0, 'output_samples': 0, 'total_samples': 0, 'tpot_pairs': [],
            'network': {key: [] for key in NETWORK_BUCKETS}, 'network_partial': False}


def record_timeout(usage, line):
    """Recognize explicit failure events, never a timeout word in a user message."""
    if not ('llm_call_error' in line or '[MessageHandler] Stream 异常:' in line):
        return
    if not re.search(r'\b(?:timeouterror|timeout|timed out|deadline exceeded)\b', line, re.I):
        return
    usage['timeout_events'] = usage.get('timeout_events', 0) + 1
    match = REQ.search(line)
    rid = match.group(1) if match else None
    if rid and REQUEST_ID.fullmatch(rid):
        usage.setdefault('timeout_requests', {}).setdefault(rid, {'request_id': rid})
    else:
        usage['timeout_unlinked'] = usage.get('timeout_unlinked', 0) + 1


def record_usage(usage, line):
    usage['events'] += 1
    values = {}
    for key, pattern in USAGE_FIELDS.items():
        match = pattern.search(line)
        value = float(match.group(1)) if match else None
        values[key] = value if value is not None and math.isfinite(value) and 0 <= value <= 1e12 else None
    for field, name in (('input_tokens', 'input'), ('output_tokens', 'output'), ('total_tokens', 'total')):
        value = values[field]
        if value is not None and value.is_integer():
            usage[name] += int(value)
            usage[name + '_samples'] += 1
    output, tpot = values['output_tokens'], values['tpot_ms']
    if output is not None and output.is_integer() and output > 1 and tpot is not None:
        usage['tpot_pairs'].append((tpot, int(output) - 1))


def metric_histogram(pairs):
    """A bounded mergeable histogram; no individual samples are published."""
    bins = collections.Counter()
    for value, weight in pairs:
        index = -1001 if value == 0 else math.floor(math.log(value) / math.log(1.02))
        if value != 0 and (index < -1000 or index > 1000):
            return None
        bins[index] += weight
    return sorted([index, weight] for index, weight in bins.items())


def fetch(path, params, *, download=False):
    url = BASE + path + '?' + urllib.parse.urlencode(params)
    req = urllib.request.Request(url, headers={'Authorization': 'Bearer ' + TOKEN})
    for attempt in range(3):
        try:
            with OPENER.open(req, timeout=30) as response:
                if download:
                    length = int(response.headers.get('Content-Length', '0'))
                    filename = str(params.get('path', '')).rsplit('/', 1)[-1]
                    limit = (MAX_HISTORY if filename == 'history.jsonl' else
                             MAX_NETWORK_LOG if NETWORK_FILE.fullmatch(filename) else MAX_LOG)
                    if length > limit:
                        raise ValueError('file exceeds bound')
                    body = response.read(limit + 1)
                    if len(body) > limit:
                        raise ValueError('file exceeds bound')
                    if length and len(body) != length:
                        raise ValueError('incomplete file response')
                    return body.decode('utf-8', 'replace')
                return json.load(response)
        except urllib.error.HTTPError as error:
            if error.code not in (418, 429, 502, 503, 504) or attempt == 2:
                raise
            time.sleep(2 * (attempt + 1))
    raise RuntimeError('unreachable')


def binding_list():
    result, token, seen = [], None, set()
    for _ in range(1000):
        query = {'template': 'digitalmate', 'reference': 'production', 'kind': 'aliases', 'page_size': 50}
        if token:
            query['page_token'] = token
        page = fetch('/api/bindings', query)
        if not isinstance(page.get('items'), list):
            raise ValueError('invalid binding page')
        result.extend(page['items'])
        token = page.get('next_page_token')
        if not token:
            return result
        if not isinstance(token, str) or token in seen:
            raise ValueError('invalid pagination')
        seen.add(token)
    raise ValueError('pagination limit')


def query_for(item):
    binding = item['binding']
    scope = binding['scope']
    ref = scope['template_ref']
    query = {'template': scope['template'], 'kind': 'aliases' if ref.get('alias') is not None else 'versions',
             'reference': ref.get('alias') or ref.get('version'), 'binding_id': scope['binding_id'],
             'generation': binding['generation'], 'environment': 'current',
             'environment_id': binding['current']['environment_id']}
    mounts = fetch('/api/workspace-files', query).get('mounts', [])
    mount = next((m for m in mounts if m.get('target') == '/data/state'), None)
    if not mount:
        raise ValueError('state mount unavailable')
    return {**query, 'mount': mount['id']}


def listing(query, path):
    entries, offset, seen = [], 0, set()
    for _ in range(100):
        page = fetch('/api/workspace-files', {**query, 'path': path, 'action': 'list', 'offset': offset})
        if not isinstance(page.get('entries'), list):
            raise ValueError('invalid files listing')
        entries.extend(page['entries'])
        offset = page.get('next_offset')
        if offset is None:
            return entries
        if offset in seen:
            raise ValueError('repeated offset')
        seen.add(offset)
    raise ValueError('files pagination limit')


def stamp(line):
    try:
        return dt.datetime.strptime(line[:23], '%Y-%m-%d %H:%M:%S.%f').replace(tzinfo=UTC).timestamp()
    except ValueError:
        return None


def download_log(query):
    """Stream one bounded log; never retain the raw production file on disk."""
    params = {**query, 'path': 'workswarm/process.log', 'action': 'download'}
    url = BASE + '/api/workspace-files?' + urllib.parse.urlencode(params)
    request = urllib.request.Request(url, headers={'Authorization': 'Bearer ' + TOKEN})
    with OPENER.open(request, timeout=60) as response:
        length = int(response.headers.get('Content-Length', '0'))
        if length > MAX_LOG:
            raise ValueError('log exceeds bound')
        seen = 0
        for line in response:
            seen += len(line)
            if seen > MAX_LOG:
                raise ValueError('log exceeds bound')
            yield line.decode('utf-8', 'replace')
        if length and seen != length:
            raise ValueError('incomplete log response')


def read_log(item, *, request_inventory=None):
    query = query_for(item)
    try:
        files = listing(query, 'workswarm')
    except urllib.error.HTTPError as error:
        # A bound production workspace without a WorkSwarm directory has no
        # request-log source; do not count it as an unread log.
        if error.code == 404:
            return query, [], 'missing', {}
        raise
    logfile = next((f for f in files if f.get('name') == 'process.log' and f.get('type') == 'file'), None)
    if not logfile:
        return query, [], 'missing', {}
    if not isinstance(logfile.get('size'), int) or logfile['size'] > MAX_LOG:
        return query, [], 'oversized', {}
    requests = {}
    correlations = {}
    usage = {}
    parse_diagnostics = collections.Counter()
    dispatch_days = collections.Counter()
    terminal_days = collections.Counter()
    today = dt.datetime.now(CST).date()
    cutoff = dt.datetime.combine(today - dt.timedelta(days=SUMMARY_DAYS - 1), dt.time.min, CST).timestamp()
    for line in download_log(query):
        if VALIDATION_DIAGNOSTICS:
            parse_diagnostics['lines'] += 1
        ts = stamp(line)
        if ts is None:
            if VALIDATION_DIAGNOSTICS:
                parse_diagnostics['invalid_timestamp_lines'] += 1
            continue
        if ts < cutoff:
            if VALIDATION_DIAGNOSTICS:
                parse_diagnostics['older_than_window_lines'] += 1
            continue
        day = dt.datetime.fromtimestamp(ts, CST).date()
        if VALIDATION_DIAGNOSTICS:
            if day > today:
                parse_diagnostics['future_timestamp_lines'] += 1
            if '[MessageHandler] dispatch:' in line:
                parse_diagnostics['dispatch_marker_lines'] += 1
                dispatch_days[day.isoformat()] += 1
            if '[MessageHandler] Stream ' in line and 'total_chunks=' in line:
                parse_diagnostics['terminal_marker_lines'] += 1
                terminal_days[day.isoformat()] += 1
        if day <= today and ('llm_call_error' in line or '[MessageHandler] Stream 异常:' in line):
            record_timeout(usage.setdefault(day.isoformat(), new_usage()), line)
        if day <= today and "[JiuWenSwarmDeepAdapter] llm_usage chunk: type='llm_usage'" in line:
            # These events have no stable invocation ID in the deployed image.
            # Publish their count as records, never as deduplicated calls.
            record_usage(usage.setdefault(day.isoformat(), new_usage()), line)
        if '[TrajectoryCorrelation] ' in line:
            try:
                link = json.loads(line.split('[TrajectoryCorrelation] ', 1)[1])
                rid = link.get('request_id')
                session = link.get('session_id')
                trace = link.get('trace_id')
                span = link.get('span_id')
                if (isinstance(rid, str) and REQUEST_ID.fullmatch(rid)
                        and isinstance(session, str) and 0 < len(session) <= 512
                        and isinstance(trace, str) and re.fullmatch(r'[0-9a-f]{32}', trace)
                        and isinstance(span, str) and re.fullmatch(r'[0-9a-f]{16}', span)):
                    safe = {'request_id':rid,'session_id':session,'trace_id':trace,'span_id':span}
                    if rid not in correlations:
                        correlations[rid] = safe
                    elif correlations[rid] != safe:
                        correlations[rid] = None
            except (ValueError, TypeError, AttributeError):
                pass
        match = REQ.search(line)
        if not match:
            continue
        if VALIDATION_DIAGNOSTICS:
            parse_diagnostics['request_id_marker_lines'] += 1
        rid = match.group(1)
        if not REQUEST_ID.fullmatch(rid):
            if VALIDATION_DIAGNOSTICS:
                parse_diagnostics['invalid_request_id_lines'] += 1
            continue
        span = requests.setdefault(rid, [None, None, None, None, None])
        if '[MessageHandler] dispatch:' in line and span[0] is None:
            span[0] = ts
            if VALIDATION_DIAGNOSTICS:
                parse_diagnostics['dispatch_ids_started'] += 1
        elif '[MessageHandler] Stream ' in line and 'total_chunks=' in line and span[1] is None:
            span[1] = ts
            if VALIDATION_DIAGNOSTICS:
                parse_diagnostics['request_ids_with_terminal'] += 1
            if '[MessageHandler] Stream 正常完成:' in line:
                span[4] = 'normal'
            elif '[MessageHandler] Stream 异常:' in line:
                span[4] = 'exception'
            elif '[MessageHandler] Stream 被取消:' in line:
                span[4] = 'cancelled'
        marker = CHUNK.search(line)
        if marker and span[2] is None and marker.group(1) in ('chat.delta', 'chat.reasoning'):
            span[2] = ts
        if marker and span[3] is None and marker.group(1) == 'chat.delta':
            span[3] = ts
    result = []
    inventory = []
    trace_cutoff = today - dt.timedelta(days=TRACE_DAYS - 1)
    for rid, (start, end, first, answer, stream_status) in requests.items():
        if start is not None and trace_cutoff <= dt.datetime.fromtimestamp(start, CST).date() <= today:
            observed = {'request_id': rid, 'start_time': dt.datetime.fromtimestamp(start, UTC).isoformat(),
                        'log_state': 'unfinished', 'stream_status': stream_status or 'unknown'}
            if end is not None:
                observed['end_time'] = dt.datetime.fromtimestamp(end, UTC).isoformat()
                observed['log_state'] = 'finished' if end >= start else 'inconsistent'
            inventory.append(observed)
        if start is None or end is None or end < start:
            continue
        date = dt.datetime.fromtimestamp(start, CST).date()
        if not today - dt.timedelta(days=SUMMARY_DAYS - 1) <= date <= today:
            continue
        gateway = round((end - start) * 1000, 1)
        row = {'request_id': rid, 'date': date.isoformat(), 'gateway': gateway,
               'start_time': dt.datetime.fromtimestamp(start, UTC).isoformat()}
        if correlations.get(rid):
            row['_native_correlation'] = correlations[rid]
        elif rid in correlations:
            # Contradictory explicit links must not be resolved by another heuristic.
            row['_native_correlation_conflict'] = True
            row['native_trace_state'] = 'ambiguous'
        if stream_status is not None:
            row['gateway_stream_status'] = stream_status
        for name, value in (('first_token', first), ('answer_first', answer)):
            if value is not None and start <= value <= end:
                row[name] = round((value - start) * 1000, 1)
        if 'first_token' in row and 'answer_first' in row and row['answer_first'] >= row['first_token']:
            row['react'] = round(row['answer_first'] - row['first_token'], 1)
        result.append(row)
    by_id = {row['request_id']: row for row in result}
    for values in usage.values():
        for rid in values.get('timeout_requests', {}):
            if rid in by_id:
                values['timeout_requests'][rid] = anomaly_request(by_id[rid])
    read_network(query, files, usage, today)
    if request_inventory is not None:
        request_inventory.extend(inventory)
    if VALIDATION_DIAGNOSTICS:
        parse_diagnostics['unique_request_ids'] = len(requests)
        parse_diagnostics['request_ids_with_start'] = sum(span[0] is not None for span in requests.values())
        parse_diagnostics['request_ids_with_end'] = sum(span[1] is not None for span in requests.values())
        parse_diagnostics['finished_requests'] = sum(span[0] is not None and span[1] is not None
                                                     and span[1] >= span[0] for span in requests.values())
        parse_diagnostics['recent_inventory_requests'] = len(inventory)
        parse_diagnostics['metric_rows'] = len(result)
        parse_diagnostics.update({'dispatch_day_' + day: count for day, count in dispatch_days.items()})
        parse_diagnostics.update({'terminal_day_' + day: count for day, count in terminal_days.items()})
        usage['_request_log_diagnostics'] = dict(parse_diagnostics)
    return query, result, 'ok', dict(usage)


def read_network(query, files, usage, today):
    """Pool only clock-validated bridge samples; keep identities private and local.

    The bridge verifies downlink frame pairs before emitting this schema. File
    dates use the writer's timezone; the record's aware timestamp decides the
    Shanghai day. Coverage snapshots are cumulative counters, never samples.
    """
    first = today - dt.timedelta(days=SUMMARY_DAYS - 1)
    candidates = []
    for item in files:
        match = NETWORK_FILE.fullmatch(str(item.get('name', '')))
        if not match or item.get('type') != 'file':
            continue
        try:
            date = dt.date.fromisoformat(match.group(1))
        except ValueError:
            continue
        if first - dt.timedelta(days=1) <= date <= today + dt.timedelta(days=1):
            candidates.append(item)
    seen, filenames, used, partial = set(), set(), 0, False
    for item in sorted(candidates, key=lambda item: item['name'], reverse=True):
        name, size = item['name'], item.get('size')
        if name in filenames:
            continue
        filenames.add(name)
        if (len(filenames) > SUMMARY_DAYS + 2 or type(size) is not int
                or size < 0 or size > MAX_NETWORK_LOG or used + size > MAX_NETWORK_BYTES):
            partial = True
            continue
        try:
            data = fetch('/api/workspace-files', {**query, 'path': 'workswarm/' + name,
                                                 'action': 'download'}, download=True)
            used += len(data.encode('utf-8'))
            if used > MAX_NETWORK_BYTES:
                partial = True
                break
        except (OSError, ValueError, urllib.error.HTTPError):
            partial = True
            continue
        for line in data.splitlines():
            if len(line) > 8192:
                continue
            try:
                row = json.loads(line)
                if (not isinstance(row, dict) or row.get('schema') != 'digitalmate-client-network@1'
                        or row.get('kind') != 'sample' or row.get('bucket') not in NETWORK_BUCKETS):
                    continue
                value, error, offset = row.get('ms'), row.get('clock_error_ms'), row.get('clock_offset_ms')
                if (type(value) is not int or not 0 <= value <= 120_000
                        or type(error) is not int or not 0 <= error <= 50
                        or type(offset) is not int or abs(offset) > 86_400_000):
                    continue
                timestamp = dt.datetime.fromisoformat(row['t'].replace('Z', '+00:00'))
                if timestamp.tzinfo is None:
                    continue
                day = timestamp.astimezone(CST).date()
                if not first <= day <= today:
                    continue
                rid, bucket = row.get('request_id'), row['bucket']
                if not isinstance(rid, str) or not 0 < len(rid) <= 200:
                    continue
                identity = (bucket, rid)
                if bucket != 'uplink_send':
                    task = row.get('task_id') or (rid if row.get('surface') == 'hive_home_response' else None)
                    execution = row.get('execution_id', '')
                    server, received = row.get('server_at_ms'), row.get('client_received_at_ms')
                    if (not isinstance(task, str) or not 0 < len(task) <= 200
                            or not isinstance(execution, str) or len(execution) > 200
                            or type(server) is not int or type(received) is not int
                            or not 0 <= server <= 4_102_444_800_000
                            or not 0 <= received <= 4_102_444_800_000
                            or received - offset - server != value):
                        continue
                    identity = (bucket, task, execution, server)
                if identity in seen:
                    continue
                seen.add(identity)
                usage.setdefault(day.isoformat(), new_usage())['network'][bucket].append(value)
            except (ValueError, TypeError, KeyError, AttributeError, OverflowError):
                continue
    if partial:
        usage.setdefault(today.isoformat(), new_usage())
        for day in usage.values():
            day['network_partial'] = True


def read_native_trajectory(query, correlation):
    """Console collection does not read native stores; Kubernetes injects a bounded reader."""
    return None


def read_native_by_request_ids(query, request_ids):
    """Console collection has no access to the native stores."""
    return {}


def attach_native_trajectories(query, rows):
    matched = 0
    missing = []
    for row in rows:
        correlation = row.pop('_native_correlation', None)
        if not correlation:
            if not row.pop('_native_correlation_conflict', False):
                missing.append(row)
            continue
        try:
            native = read_native_trajectory(query, correlation)
        except (OSError, ValueError, TypeError, KeyError):
            row['native_trace_state'] = 'read_error'
            continue
        if isinstance(native, dict):
            row['native_trajectory'] = native
            matched += 1
        else:
            row['native_trace_state'] = 'unavailable'
    if missing:
        try:
            fallback = read_native_by_request_ids(query, [r['request_id'] for r in missing])
        except (OSError, ValueError, TypeError, KeyError):
            fallback = {}
        for row in missing:
            native = fallback.get(row['request_id'])
            if isinstance(native, dict):
                row['native_trajectory'] = native
                matched += 1
            else:
                row['native_trace_state'] = 'unavailable'
    return matched


def attach_tool_events(query, rows):
    by_id = {r['request_id']: r for r in rows}
    files = listing(query, 'workswarm/.jiuwenswarm/agent/sessions')
    dirs = sorted((e for e in files if e.get('type') == 'directory' and NAME.fullmatch(e.get('name', ''))
                   and not e['name'].startswith(('health_check_', '.'))),
                  key=lambda x: str(x.get('modified_at') or ''), reverse=True)
    truncated = len(dirs) > MAX_SESSIONS
    completed = set()
    for directory in dirs[:MAX_SESSIONS]:
        # Never pair a call from one session history with a result from another.
        pending = {}
        ambiguous = set()
        path = 'workswarm/.jiuwenswarm/agent/sessions/' + directory['name'] + '/history.jsonl'
        try:
            data = fetch('/api/workspace-files', {**query, 'path': path, 'action': 'download'}, download=True)
        except (urllib.error.HTTPError, ValueError, TimeoutError, OSError):
            truncated = True
            continue
        for line in data.splitlines():
            try:
                event = json.loads(line)
            except (ValueError, TypeError):
                continue
            if not isinstance(event, dict):
                continue
            rid = event.get('request_id')
            if not isinstance(rid, str):
                continue
            row = by_id.get(rid)
            if row is None:
                continue
            ts = event.get('timestamp')
            if isinstance(ts, bool) or not isinstance(ts, (int, float)) or not math.isfinite(ts):
                continue
            origin = dt.datetime.fromisoformat(row['start_time']).timestamp()
            offset = (ts - origin) * 1000
            if not 0 <= offset <= row['gateway']:
                continue
            if event.get('event_type') == 'chat.tool_call':
                call = event.get('tool_call')
                if not isinstance(call, dict):
                    continue
                cid = call.get('tool_call_id')
                if isinstance(cid, str) and cid:
                    key = (row['request_id'], cid)
                    if key in completed or key in ambiguous:
                        continue
                    if key in pending:
                        pending.pop(key, None)
                        ambiguous.add(key)
                        truncated = True
                        continue
                    name = call.get('name')
                    name = name if name in ('bash','grep','read_file','tool_search') else 'tool'
                    pending[key] = (offset, name)
            elif event.get('event_type') == 'chat.tool_result':
                cid = event.get('tool_call_id')
                if not isinstance(cid, str):
                    continue
                key = (row['request_id'], cid)
                before = pending.pop(key, None)
                if before and offset >= before[0]:
                    completed.add(key)
                    events = row.setdefault('tool_events', [])
                    if len(events) < 200:
                        events.append({'name': before[1], 'start_ms': round(before[0],1),
                                       'duration_ms': round(offset-before[0],1),
                                       'status': 'error' if event.get('success') is False else
                                                 'ok' if event.get('success') is True else 'unknown'})
                    else:
                        truncated = True
    for row in rows:
        row['tool_events'] = sorted(row.get('tool_events', []), key=lambda e:e['start_ms'])
        row['trace_complete'] = False  # bounded histories cannot establish complete coverage
    return not truncated


def attach_answer_estimates(query, rows):
    """Use proven history segment-start timestamps as explicitly labelled estimates."""
    by_id = {row['request_id']: row for row in rows}
    if not by_id:
        return True
    files = listing(query, 'workswarm/.jiuwenswarm/agent/sessions')
    dirs = sorted((entry for entry in files if entry.get('type') == 'directory'
                   and NAME.fullmatch(entry.get('name', ''))
                   and not entry['name'].startswith(('health_check_', '.'))),
                  key=lambda entry: str(entry.get('modified_at') or ''), reverse=True)
    complete = len(dirs) <= MAX_SESSIONS
    for directory in dirs[:MAX_SESSIONS]:
        path = 'workswarm/.jiuwenswarm/agent/sessions/' + directory['name'] + '/history.jsonl'
        try:
            data = fetch('/api/workspace-files', {**query, 'path': path, 'action': 'download'}, download=True)
        except (urllib.error.HTTPError, ValueError, TimeoutError, OSError):
            complete = False
            continue
        for line in data.splitlines():
            try:
                event = json.loads(line)
            except (ValueError, TypeError):
                continue
            if not isinstance(event, dict) or event.get('event_type') != 'chat.final':
                continue
            rid = event.get('request_id')
            row = by_id.get(rid) if isinstance(rid, str) else None
            timestamp, completed = event.get('timestamp'), event.get('completed_at')
            if not row or not isinstance(event.get('content'), str) or not event['content'].strip():
                continue
            if (isinstance(timestamp, bool) or isinstance(completed, bool)
                    or not isinstance(timestamp, (int, float)) or not isinstance(completed, (int, float))
                    or not math.isfinite(timestamp) or not math.isfinite(completed) or completed <= timestamp):
                continue
            start = dt.datetime.fromisoformat(row['start_time']).timestamp()
            offset = (timestamp - start) * 1000
            if not 0 <= offset <= row['gateway']:
                continue
            old = row.get('answer_first_history_ms')
            if old is None or offset < old:
                row['answer_first_history_ms'] = round(offset, 1)
    return complete


def request_daily_metrics(records, date, generated_at, incomplete, usage=None):
    """Summarize the same finished requests used for the slow-request ranking."""
    def summary(field, members=None):
        values = sorted(row[field] for _, _, row in (records if members is None else members)
                        if isinstance(row.get(field), (int, float))
                        and not isinstance(row[field], bool) and math.isfinite(row[field]) and row[field] >= 0)
        if not values:
            return {'n': 0}
        return {'n': len(values), 'sum': sum(values), 'mean': round(sum(values) / len(values), 1),
                'p50': round(values[int(round(.5 * (len(values) - 1)))], 1),
                'p95': round(values[int(round(.95 * (len(values) - 1)))], 1),
                'histogram': metric_histogram([(value, 1) for value in values])}

    ordered = sorted((record for record in records if anomaly_value(record[2], 'gateway') is not None),
                     key=lambda record: record[2]['gateway'], reverse=True)
    partial = incomplete or date == dt.datetime.now(CST).date().isoformat()
    distributions = {
        'schema': 'digitalmate/request-latency-distributions@1',
        'observed_at': generated_at, 'partial': partial,
        'all': summary('gateway', ordered),
        'failed': summary('gateway', [record for record in ordered
                                     if record[2].get('gateway_stream_status') == 'exception']),
        'slow': summary('gateway', ordered[:slow_trace_count(len(ordered))]),
        'slow_policy': {'ratio': .1, 'minimum': 10},
    }
    statuses = collections.Counter(row.get('gateway_stream_status', 'unknown') for _, _, row in records)
    observed = statuses['normal'] + statuses['exception']
    usage = usage or new_usage()
    network = {}
    for key in NETWORK_BUCKETS:
        values = sorted(usage.get('network', {}).get(key, []))
        network[key] = ({'n': len(values), 'sum': sum(values),
                         'mean': round(sum(values) / len(values), 1),
                         'p50': values[math.ceil(.5 * len(values)) - 1],
                         'p95': values[math.ceil(.95 * len(values)) - 1],
                         'histogram': metric_histogram([(value, 1) for value in values])}
                        if values else {'n': 0})
    pairs = sorted(usage['tpot_pairs'])
    weight = sum(w for _, w in pairs)
    safe_weight = weight if weight <= 2**53 - 1 else None
    tpot = {'n': len(pairs), 'tokens': safe_weight}
    if safe_weight:
        def quantile(q):
            target = q * weight
            seen = 0
            for value, count in pairs:
                seen += count
                if seen >= target:
                    return round(value, 2)
        weighted_sum = sum(value * w for value, w in pairs)
        tpot.update(weighted_sum=weighted_sum, mean=round(weighted_sum / weight, 2),
                    p50=quantile(.5), p95=quantile(.95), histogram=metric_histogram(pairs))
    tokens = {key: usage[key] if usage[key + '_samples'] and usage[key] <= 2**53 - 1 else None
              for key in ('input', 'output', 'total')}
    tokens['samples'] = {key: usage[key + '_samples'] for key in ('input', 'output', 'total')}
    return {'date': date, 'n': len(records),
            'partial': incomplete or date == dt.datetime.now(CST).date().isoformat(),
            'observed_at': generated_at, 'telemetry_observed_at': generated_at,
            'telemetry_partial': incomplete or date == dt.datetime.now(CST).date().isoformat(),
            'source': 'workspace_request_logs',
            **network, 'network_partial': incomplete or usage.get('network_partial', False),
            'model_usage_events': usage['events'], 'tokens': tokens, 'tpot': tpot,
            'gateway_stream': {'normal': statuses['normal'], 'exception': statuses['exception'],
                               'cancelled': statuses['cancelled'], 'unknown': statuses['unknown'],
                               'observed': observed, 'population': len(records),
                               'exception_rate': statuses['exception'] / observed if observed else None},
            'request_latency_distributions': distributions,
            **{key: summary(key) for key in ('gateway', 'first_token', 'answer_first', 'react')},
            'answer_first_history': summary('answer_first_history_ms')}


def anomaly_value(row, field):
    if field == 'answer_tail':
        end, answer = anomaly_value(row, 'gateway'), anomaly_value(row, 'answer_first')
        return end - answer if end is not None and answer is not None and answer <= end else None
    value = row.get(field)
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value < 0:
        return None
    return value if field == 'gateway' or value <= row.get('gateway', -1) else None


def anomaly_request(row):
    result = {key: row[key] for key in ('request_id', 'date', 'start_time') if key in row}
    for key in ('gateway', 'first_token', 'answer_first', 'react'):
        value = anomaly_value(row, key)
        if value is not None:
            result[key] = value
    return result


def request_anomalies(grouped, telemetry, observed_at, incomplete=False, today=None):
    """Analyse all observed requests on the workspace, publishing aggregates only.

    Closed calendar days can have incomplete workspace coverage. Keep those
    samples usable and explicitly scoped to readable logs; requiring every
    binding to be readable would suppress the baseline indefinitely.
    """
    today = today or dt.datetime.now(CST).date()
    cutoff = (today - dt.timedelta(days=TRACE_DAYS - 1)).isoformat()
    rows = {day: [item[2] for item in records] for day, records in grouped.items()}
    result = {}
    for day in sorted(set(grouped) | set(telemetry)):
        current = rows.get(day, [])
        first = (dt.date.fromisoformat(day) - dt.timedelta(days=7)).isoformat()
        refs = [date for date in sorted(rows) if first <= date < day and date < today.isoformat() and rows[date]]
        baseline = [row for date in refs for row in rows[date]]
        metrics = {}
        for key in ('gateway', 'first_token', 'answer_first', 'react'):
            values = [v for row in current if (v := anomaly_value(row, key)) is not None]
            previous = sorted(v for row in baseline if (v := anomaly_value(row, key)) is not None)
            metric = {'n': len(values), 'baseline_n': len(previous)}
            if len(previous) >= 20:
                threshold = previous[math.ceil(.95 * len(previous)) - 1]
                count = sum(value > threshold for value in values)
                metric.update(baseline_p95=threshold, outliers=count if values else None,
                              rate=count / len(values) if values else None)
            else:
                metric['insufficient_baseline'] = True
            metrics[key] = metric
        ordered = sorted(current, key=lambda row: row['gateway'], reverse=True)
        slow_count = math.ceil(len(ordered) * .05)
        recent = day >= cutoff
        latency = {'n': len(current), 'max_ms': ordered[0]['gateway'] if ordered else None,
                   'max_request': anomaly_request(ordered[0]) if ordered and recent else None,
                   'slow_count': slow_count, 'details_retained': recent,
                   'slow_requests': [anomaly_request(row) for row in ordered[:min(slow_count, 50)]] if recent else []}
        usage = telemetry.get(day, {})
        known, unlinked = usage.get('timeout_count', 0), usage.get('timeout_unlinked', 0)
        timeouts = {'count': known if not unlinked else None, 'identified': known,
                    'records': usage.get('timeout_events', 0), 'unlinked_records': unlinked,
                    'source': 'workspace_error_logs',
                    'requests': sorted(usage.get('timeout_rows', []), key=lambda row: row.get('gateway', -1), reverse=True)[:50] if recent else []}
        available = 'baseline_p95' in metrics['gateway']
        record = {'available': available, 'source': 'workspace_request_logs', 'observed_at': observed_at,
                  'partial': incomplete or day == today.isoformat(),
                  'baseline': {'from': refs[0] if refs else None, 'to': refs[-1] if refs else None,
                               'days': len(refs), 'min_samples': 20, 'scope': 'readable_logs',
                               'partial': incomplete},
                  'metrics': metrics, 'latency': latency, 'timeouts': timeouts, 'error_categories': {}}
        if available:
            threshold = metrics['gateway']['baseline_p95']
            normal = [row for row in current if row['gateway'] <= threshold]
            outlier = [row for row in current if row['gateway'] > threshold]
            phases = {}
            for phase in ('gateway', 'first_token', 'react', 'answer_tail'):
                phases[phase] = {}
                for name, members in (('normal', normal), ('outlier', outlier)):
                    values = [v for row in members if (v := anomaly_value(row, phase)) is not None]
                    phases[phase][name] = {'n': len(values), 'sum': sum(values),
                                           'mean': sum(values) / len(values) if values else None}
            deltas = [(values['outlier']['mean'] - values['normal']['mean'], phase)
                      for phase, values in phases.items() if phase != 'gateway'
                      and values['outlier']['n'] and values['normal']['n']]
            delta, driver = max(deltas, default=(0, None))
            record['cohort'] = {'outliers': len(outlier), 'normal': len(normal), 'phases': phases,
                                'driver': driver if delta > 0 else None,
                                'driver_delta_ms': delta if delta > 0 else None}
        else:
            record['reason'] = 'insufficient_baseline'
        result[day] = record
    return result


def slow_trace_count(population):
    """Daily diagnostic rows: rounded-up 10%, at least 10 when available."""
    return min(population, max((population + 9) // 10, 10))


def collect():
    if not TOKEN:
        raise SystemExit('ADX_TOKEN required')
    items = binding_list()
    if not items:
        raise SystemExit('no production bindings')
    snapshots, problems = [], {}
    inventories = {index: [] for index in range(len(items))}
    usage_by_day = {}
    request_log_diagnostics = collections.Counter()
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        future_map = {pool.submit(read_log, item, request_inventory=inventories[idx]): idx
                      for idx, item in enumerate(items)}
        for count, future in enumerate(concurrent.futures.as_completed(future_map), 1):
            idx = future_map[future]
            try:
                query, rows, status, usage = future.result()
                if status == 'ok':
                    snapshots.append((idx, query, rows))
                    for day, values in usage.items():
                        if day == '_request_log_diagnostics':
                            request_log_diagnostics.update(values)
                            continue
                        pooled = usage_by_day.setdefault(day, new_usage())
                        for key in ('events', 'input', 'output', 'total', 'input_samples', 'output_samples', 'total_samples'):
                            pooled[key] += values[key]
                        pooled['tpot_pairs'].extend(values['tpot_pairs'])
                        for key in NETWORK_BUCKETS:
                            pooled['network'][key].extend(values.get('network', {}).get(key, []))
                        pooled['network_partial'] |= values.get('network_partial', False)
                        for key in ('timeout_events', 'timeout_unlinked'):
                            pooled[key] = pooled.get(key, 0) + values.get(key, 0)
                        pooled['timeout_count'] = pooled.get('timeout_count', 0) + len(values.get('timeout_requests', {}))
                        pooled.setdefault('timeout_rows', []).extend(values.get('timeout_requests', {}).values())
                else: problems[status] = problems.get(status, 0) + 1
            except Exception as error:
                category = 'http_' + str(error.code) if isinstance(error, urllib.error.HTTPError) else type(error).__name__
                problems[category] = problems.get(category, 0) + 1
            if count % 20 == 0 or count == len(items):
                print(f'bindings {count}/{len(items)}; logs read {len(snapshots)}; unavailable {sum(problems.values())}', flush=True)
    if not snapshots:
        raise SystemExit('no production logs could be read; retain previous snapshot')
    answer_coverage = collections.Counter()
    for _, query, rows in snapshots:
        try:
            answer_coverage['complete' if attach_answer_estimates(query, rows) else 'partial'] += 1
        except (OSError, ValueError, KeyError, TypeError, urllib.error.HTTPError):
            answer_coverage['partial'] += 1
    grouped = {}
    for idx, query, rows in snapshots:
        for row in rows:
            grouped.setdefault(row['date'], []).append((idx, query, row))
    days, chosen, daily_metrics = [], [], []
    generated_at = dt.datetime.now(UTC).isoformat()
    trace_cutoff = (dt.datetime.now(CST).date() - dt.timedelta(days=TRACE_DAYS - 1)).isoformat()
    anomalies = request_anomalies(grouped, usage_by_day, generated_at, bool(problems))
    for date in sorted(set(grouped) | set(usage_by_day)):
        records = grouped.get(date, [])
        daily_metrics.append({**request_daily_metrics(records, date, generated_at, bool(problems), usage_by_day.get(date)),
                              'anomaly': anomalies[date]})
        if not records or date < trace_cutoff:
            continue
        records.sort(key=lambda item:item[2]['gateway'],reverse=True)
        slow_count = slow_trace_count(len(records))
        slow = records[:slow_count]
        chosen.extend(slow)
        days.append({'date': date, 'anomaly': {'latency': {'n':len(records),'slow_count':slow_count,
            'slow_requests':[row for _,_,row in slow]}, 'timeouts': anomalies[date]['timeouts']}})
    chosen.sort(key=lambda item:(item[2]['date'], item[2]['gateway']), reverse=True)
    by_binding = {}
    for idx, query, row in chosen[:MAX_TRACE_REQUESTS]:
        by_binding.setdefault(idx, (query, []))[1].append(row)
    details_ok = details_failed = native_count = 0
    for index,(query, rows) in enumerate(by_binding.values(),1):
        native_count += attach_native_trajectories(query, rows)
        try:
            if attach_tool_events(query, rows): details_ok += 1
            else: details_failed += 1
        except Exception:
            details_failed += 1
        print(f'trace workspaces {index}/{len(by_binding)}',flush=True)
    # Session and trace correlation metadata are temporary and never published.
    for _, _, rows in snapshots:
        for row in rows:
            row.pop('_native_correlation', None)
            row.pop('_native_correlation_conflict', None)
    output = {'schema':'digitalmate/cloud-traces@1','generated_at':generated_at,
              'request_daily_metrics':daily_metrics,
              'request_inventory': {'schema': 'digitalmate/request-inventory@1',
                  'generated_at': generated_at, 'source': 'workspace_request_logs',
                  'window': {'start': trace_cutoff, 'end': dt.datetime.now(CST).date().isoformat()},
                  'binding_count': len(items), 'read_log_count': len(snapshots), 'errors': problems,
                  'requests': [row for idx, _, _ in snapshots for row in inventories[idx]]},
              'binding_count':len(items),'read_log_count':len(snapshots),'errors':problems,
              'detail_workspaces_complete':details_ok,'detail_workspaces_partial':details_failed,
              'answer_workspaces_complete':answer_coverage['complete'],
              'answer_workspaces_partial':answer_coverage['partial'],
              'native_trace_count':native_count,
              'trace_request_limit':MAX_TRACE_REQUESTS,
              'slow_trace_sampling': {'ratio': .1, 'minimum': 10, 'population': 'finished_gateway_requests'},
              'days':days}
    if VALIDATION_DIAGNOSTICS:
        output['request_log_diagnostics'] = dict(request_log_diagnostics)
    print('output: days',len(days),'slow requests',sum(len(d['anomaly']['latency']['slow_requests']) for d in days),
          'requests with tool events',sum(bool(row.get('tool_events')) for d in days for row in d['anomaly']['latency']['slow_requests']),flush=True)
    return output


def main():
    if len(sys.argv) != 2:
        raise SystemExit('output path required')
    Path(sys.argv[1]).write_text(json.dumps(collect(),ensure_ascii=False,indent=2),encoding='utf-8')


if __name__ == '__main__':
    main()
