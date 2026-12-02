"""Bounded content-free test-7 request timelines from existing cloud observations.

Populations remain separate: RPC attempts, Hive turns, input/quick replies and
Bee runs. These are observed application boundaries, not gateway/OTLP traces.
"""
import collections
import datetime as dt
import hashlib
import json
import math
import re

from production_reply_ttft import _record_version, reply_ttft_bucket
from production_rpc_failures import REASONS

SCHEMA = 'digitalmate/test7-request-analysis@1'
HASH = re.compile(r'[a-f0-9]{64}')
ID = re.compile(r'[a-f0-9]{32}')
FILE = re.compile(r'(reply-ttft|product-turns|rpc-results)-\d{4}-\d{2}-\d{2}\.jsonl')
CST = dt.timezone(dt.timedelta(hours=8))
MAX_ROWS = 10000
MAX_MS = 86400000
PHASES = frozenset('session.proximity session.route session.prepare session.commit session.claim classify brief brief.memory runtime.open_session execute post.reviews post.next_steps post.citations run.start task.saved posted hive.home.response runner.idle'.split())


def number(value):
    return type(value) in (int, float) and math.isfinite(value)


def digest(*values):
    return hashlib.sha256(json.dumps(values, separators=(',', ':')).encode()).hexdigest()


def collect_request_analysis(names, path_for, *, now, max_rows=MAX_ROWS):
    now = now.astimezone(dt.timezone.utc)
    low = now - dt.timedelta(days=30)
    rows, read, invalid, errors, omitted = {}, 0, 0, 0, 0
    for workspace in names:
        readable = False
        used = 0
        folder = path_for(workspace, 'workswarm')
        for path in sorted(folder.glob('*.jsonl'), reverse=True):
            if not FILE.fullmatch(path.name):
                continue
            if path.name[-16:-6] < (low - dt.timedelta(days=1)).date().isoformat():
                continue
            try:
                size = path.lstat().st_size
                if path.is_symlink() or not path.is_file() or size > 8*1024*1024 or used + size > 96*1024*1024:
                    raise ValueError('unsafe or oversized stream')
                used += size
                lines = path.read_text(encoding='utf-8').splitlines()
                readable = True
            except (OSError, UnicodeError, ValueError):
                errors += 1
                continue
            for line in lines:
                try:
                    if len(line) > 256*1024:
                        raise ValueError('oversized record')
                    raw = json.loads(line)
                    if not isinstance(raw, dict) or type(raw.get('v')) is not int or raw['v'] != 1:
                        raise ValueError('invalid schema')
                    event, start = raw.get('event'), raw.get('start_t')
                    if event not in {'rpc-results': ('rpc_result',), 'product-turns': ('product_turn',),
                                     'reply-ttft': ('reply_start', 'reply_ttft')}[FILE.fullmatch(path.name)[1]]:
                        raise ValueError('wrong stream')
                    if not number(start):
                        raise ValueError('missing start')
                    stamp = dt.datetime.fromtimestamp(start, dt.timezone.utc)
                    if not low <= stamp <= now:
                        continue
                    version = _record_version(raw)
                    phases, latency, status = [], None, 'observed'
                    if event == 'rpc_result':
                        identity = raw.get('observation_id')
                        if (not isinstance(identity, str) or not ID.fullmatch(identity)
                                or raw.get('boundary') != 'application_dispatch_return' or raw.get('sample_unit') != 'rpc_attempt'
                                or raw.get('status') not in ('succeeded', 'failed', 'raised', 'cancelled')
                                or not number(raw.get('t')) or not start <= raw['t'] <= now.timestamp()):
                            raise ValueError('invalid RPC')
                        status = raw['status']
                        if ((status == 'succeeded' and raw.get('reason') is not None)
                                or (status != 'succeeded' and raw.get('reason') not in REASONS)):
                            raise ValueError('invalid result')
                        kind, latency = 'rpc', raw.get('elapsed_ms')
                        phases = [{'name': 'application.dispatch', 'start_ms': 0, 'duration_ms': latency, 'build_version': version}]
                    elif event == 'product_turn':
                        identity = raw.get('observation_id')
                        if not isinstance(identity, str) or not ID.fullmatch(identity):
                            task = raw.get('task_hash')
                            if not isinstance(task, str) or not HASH.fullmatch(task):
                                raise ValueError('missing turn identity')
                            identity = digest(task, start)
                        kind, latency = 'hive_turn', raw.get('elapsed_ms')
                        status = raw.get('outcome')
                        if status not in ('returned', 'raised', 'cancelled') or not isinstance(raw.get('steps'), list):
                            raise ValueError('invalid turn')
                        for phase in raw['steps'][:128]:
                            if not isinstance(phase, dict) or phase.get('name') not in PHASES:
                                continue
                            offset, duration = phase.get('start_ms'), phase.get('ms')
                            if number(offset) and number(duration) and number(latency) and 0 <= offset <= offset + duration <= latency:
                                phases.append({'name': phase['name'], 'start_ms': offset, 'duration_ms': duration, 'build_version': version})
                    elif event in ('reply_start', 'reply_ttft'):
                        message, session = raw.get('message_hash'), raw.get('session_hash')
                        if not all(isinstance(x, str) and HASH.fullmatch(x) for x in (message, session)):
                            raise ValueError('missing reply identity')
                        metric = raw.get('metric')
                        if event == 'reply_start' or metric == 'quick_reply':
                            kind, identity = 'input', digest(session, message)
                        elif metric in ('normal_reply_bee', 'final_reply'):
                            run = raw.get('run_hash')
                            if not isinstance(run, str) or not HASH.fullmatch(run):
                                raise ValueError('missing run identity')
                            kind, identity = 'bee_run', digest(session, message, run)
                        else:
                            raise ValueError('unknown reply phase')
                        status = 'incomplete'
                        if event == 'reply_ttft':
                            if raw.get('status') != 'observed':
                                continue
                            duration = raw.get('ttft_ms', raw.get('elapsed_ms'))
                            if not number(duration) or not 0 <= duration <= MAX_MS:
                                raise ValueError('invalid reply time')
                            if raw.get('sample_unit') != ('user_input' if kind == 'input' else 'bee_run'):
                                raise ValueError('invalid reply population')
                            if not number(raw.get('t')) or not start <= raw['t'] <= now.timestamp():
                                raise ValueError('invalid endpoint')
                            phases = [{'name': metric, 'start_ms': 0, 'duration_ms': duration, 'build_version': version}]
                            if metric in ('quick_reply', 'final_reply'):
                                latency, status = duration, 'observed'
                    else:
                        raise ValueError('unknown event')
                    if latency is not None and (not number(latency) or not 0 <= latency <= MAX_MS):
                        raise ValueError('invalid duration')
                    key = digest(workspace, kind, identity)
                    previous = rows.get(key)
                    if previous and abs(previous['_start'] - start) > .001:
                        raise ValueError('conflicting source start')
                    if previous and kind in ('rpc', 'hive_turn') and (previous['status'] != status or previous['latency_ms'] != latency):
                        raise ValueError('conflicting repeated result')
                    if previous is None:
                        if len(rows) >= max_rows:
                            omitted += 1
                            continue
                        previous = rows[key] = {'id': key, 'kind': kind, '_start': start,
                            'date': stamp.astimezone(CST).date().isoformat(), 'start_time': stamp.isoformat(),
                            'status': status, 'latency_ms': latency, 'phases': [], '_versions': set()}
                    previous['_versions'].add(version)
                    if latency is not None and (previous['latency_ms'] is None or latency < previous['latency_ms']):
                        previous.update(latency_ms=latency, status=status)
                    for phase in phases:
                        old = next((x for x in previous['phases'] if x['name'] == phase['name']), None)
                        if old is None:
                            previous['phases'].append(phase)
                        elif phase['duration_ms'] < old['duration_ms']:
                            previous['phases'][previous['phases'].index(old)] = phase
                except (ValueError, TypeError, OverflowError, OSError):
                    invalid += 1
        read += int(readable)
    output = []
    groups = collections.defaultdict(list)
    for row in rows.values():
        versions = sorted(row.pop('_versions'))
        row.pop('_start')
        row['build_versions'] = versions
        row['build_version'] = versions[0] if len(versions) == 1 else 'mixed'
        row['phases'].sort(key=lambda phase: (phase['start_ms'], phase['duration_ms'], phase['name']))
        output.append(row)
        if row['latency_ms'] is not None:
            groups[row['kind'], row['build_version']].append(row['latency_ms'])
    return {'schema': SCHEMA, 'source': 'test7_cloud_observations', 'observed_at': now.isoformat(),
            'coverage': {'expected': len(names), 'read': read, 'read_errors': errors, 'invalid_records': invalid},
            'row_limit': max_rows, 'omitted_records': omitted,
            'rows': sorted(output, key=lambda row: (row['start_time'], row['id']), reverse=True),
            'version_metrics': [{'kind': kind, 'build_version': version, **reply_ttft_bucket(values)}
                                for (kind, version), values in sorted(groups.items())]}
