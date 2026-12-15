#!/usr/bin/env python3
"""Read test-7 telemetry; publish aggregates and content-free request timelines.

Workspace contents and SQLite images exist only in a temporary directory. The
console's read-only file API is used; no runtime is woken and no command runs in it.
"""
import contextlib
import datetime as dt
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

from production_hive_metrics import collect_hive_daily
from production_reply_ttft import collect_reply_ttft_daily
from production_rpc_failures import collect_rpc_daily, aggregate_legacy
from test7_request_analysis import collect_request_analysis
from test7_performance import checked, collect_check
from test7_runs import collect_runs
from test7_console_observations import copy_cache_logs, collect_native_workspace, native_reader
from production_prefix_cache import collect_prefix_cache, retain_prefix_cache

HERE = Path(__file__).resolve().parent
BASE = 'https://onlineswarm.openjiuwen.com:31479'
ENVIRONMENT = 'adx-jiuwen-test-7'
JSONL = re.compile(r'(?:client-network|reply-ttft|tool-calls|product-admissions|product-turns|rpc-results)-\d{4}-\d{2}-\d{2}\.jsonl')
FILE_BYTES = 8 * 1024 * 1024
WORKSPACE_BYTES = 32 * 1024 * 1024
DB_BYTES = 512 * 1024 * 1024
LEGACY_LOG_BYTES = 80 * 1024 * 1024
# The shared console answers a repeated query within a short window with 400
# ``unknown or duplicate query parameter``. A single throttled read used to drop
# the whole binding — and with it the day — so an idempotent read is retried.
TRANSIENT_STATUSES = frozenset({400, 408, 425, 429, 500, 502, 503, 504})
RETRY_DELAY_SECONDS = (2, 5)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *_args, **_kwargs):
        raise ValueError('console redirect refused')


class Console:
    def __init__(self, token):
        if not token:
            raise ValueError('TEST7_ADX_TOKEN is required')
        self.token = token
        self.opener = urllib.request.build_opener(NoRedirect())

    def read(self, path, query, limit=FILE_BYTES, binary=False):
        for delay in (0, *RETRY_DELAY_SECONDS):
            if delay:
                time.sleep(delay)
            try:
                return self._read(path, query, limit, binary)
            except urllib.error.HTTPError as error:
                if error.code not in TRANSIENT_STATUSES:
                    raise
                last = error
        raise last

    def _read(self, path, query, limit, binary):
        request = urllib.request.Request(BASE + path + '?' + urllib.parse.urlencode(query),
                                         headers={'Authorization': 'Bearer ' + self.token,
                                                  'X-ADX-Console-Environment': 'test7'})
        with self.opener.open(request, timeout=45) as response:
            size = int(response.headers.get('Content-Length', 0))
            if size > limit:
                raise ValueError('file exceeds bound')
            body = response.read(limit + 1)
            if len(body) > limit or (size and len(body) != size):
                raise ValueError('incomplete or oversized response')
        return body if binary else json.loads(body)

    def bindings(self):
        result, seen, cursor = [], set(), None
        for _ in range(20):
            query = {'template': 'digitalmate', 'kind': 'aliases', 'reference': 'production', 'page_size': 100}
            if cursor:
                query['page_token'] = cursor
            page = self.read('/api/bindings', query)
            for row in page['items']:
                scope = row['binding']['scope']
                if scope.get('tenant') != 'jiuwen-test-7' or scope.get('template') != 'digitalmate':
                    raise ValueError('unexpected binding environment')
                result.append(row)
            cursor = page.get('next_page_token')
            if not cursor:
                return result
            if cursor in seen:
                raise ValueError('repeated binding cursor')
            seen.add(cursor)
        raise ValueError('binding limit')

    def query(self, row):
        binding = row['binding']
        scope = binding['scope']
        if scope['template_ref'].get('alias') != 'production':
            raise ValueError('unexpected alias')
        query = {'template': 'digitalmate', 'kind': 'aliases', 'reference': 'production',
                 'binding_id': scope['binding_id'], 'generation': binding['generation'],
                 'environment': 'current', 'environment_id': binding['current']['environment_id']}
        mounts = self.read('/api/workspace-files', query)['mounts']
        mount = next(x for x in mounts if x.get('target') == '/data/state')
        return {**query, 'mount': mount['id']}

    def listing(self, query, path):
        entries, seen, offset = [], set(), 0
        for _ in range(100):
            page = self.read('/api/workspace-files', {**query, 'path': path, 'action': 'list', 'offset': offset})
            entries.extend(page['entries'])
            offset = page.get('next_offset')
            if offset is None:
                return entries
            if offset in seen:
                raise ValueError('repeated listing cursor')
            seen.add(offset)
        raise ValueError('listing limit')

    def download(self, query, path, limit):
        return self.read('/api/workspace-files', {**query, 'path': path, 'action': 'download'}, limit, True)


def database_signature(entries):
    names = {'digitalmate.db', 'digitalmate.db-wal', 'digitalmate.db-journal'}
    selected = sorted((x['name'], x.get('type'), x.get('size'), x.get('modified_at'))
                      for x in entries if x.get('name') in names)
    if not any(x[0] == 'digitalmate.db' for x in selected) or any(x[0].endswith('-journal') for x in selected):
        raise ValueError('missing database or rollback journal')
    if any(x[1] != 'file' or not isinstance(x[2], int) or x[2] < 0 or not x[3] for x in selected):
        raise ValueError('invalid database metadata')
    if sum(x[2] for x in selected) > DB_BYTES:
        raise ValueError('database exceeds bound')
    return selected


def copy_database(api, query, folder):
    for _ in range(3):
        before = database_signature(api.listing(query, 'digitalmate'))
        blobs = {name: api.download(query, 'digitalmate/' + name, size)
                 for name, _kind, size, _stamp in before}
        after = database_signature(api.listing(query, 'digitalmate'))
        if before != after or any(len(blobs[name]) != size for name, _kind, size, _stamp in before):
            continue
        folder.mkdir(parents=True)
        for name, body in blobs.items():
            (folder / name).write_bytes(body)
        return
    raise ValueError('database changed during bounded copy')


def performance_layout(api, query):
    """Confirm the layout from root metadata only. Never list trace contents."""
    try:
        entries = api.listing(query, '')
        if not any(e.get('name') in ('digitalmate', 'workswarm') for e in entries):
            return {e.get('name') for e in entries if e.get('type') == 'directory'
                    and e.get('name') in ('request-performance', 'session_store')}
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        pass
    return set()


def collect(api, *, now=None):
    fixed_now = now is not None
    now = now or dt.datetime.now(dt.timezone.utc)
    stamp = now.isoformat()
    rows = api.bindings()
    if not rows:
        raise ValueError('no test-7 bindings')
    spec = importlib.util.spec_from_file_location('test7_network', HERE / 'collect-production-workspace-traces.py')
    network = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(network)
    pooled, errors = {}, {'workspace': 0, 'database': 0, 'telemetry': 0}
    origins = {'hk_protocol_probe': {}, 'other_clients': {}}
    streams = {'database': 0, 'reply': 0, 'network': 0, 'rpc': 0, 'legacy': 0, 'requests': 0, 'prefix_cache': 0}
    legacy_days, legacy_errors = {}, 0
    missing_legacy = 0
    run_jobs = []
    cache_failures, native_jobs = {'bees': 0, 'beebou': 0}, []
    with tempfile.TemporaryDirectory(prefix='test7-metrics-') as temporary:
        root, names = Path(temporary), []
        for row in rows:
            name = 'w-' + hashlib.sha256(row['binding']['scope']['binding_id'].encode()).hexdigest()
            if name in names:
                raise ValueError('duplicate binding')
            names.append(name)
            try:
                query = api.query(row)
            except Exception:
                errors['workspace'] += 1
                continue
            native_jobs.append((name, query))
            for source, count in copy_cache_logs(api, query, root / name).items():
                cache_failures[source] += count
            missing_db = False
            try:
                copy_database(api, query, root / name / 'digitalmate')
                streams['database'] += 1
            except Exception as exc:
                missing_db = isinstance(exc, urllib.error.HTTPError) and exc.code == 404
                errors['database'] += 1
            files = None
            try:
                files = api.listing(query, 'workswarm')
                legacy = next((entry for entry in files if entry.get('name') == 'process.log'), None)
                if legacy:
                    try:
                        if legacy.get('type') != 'file' or type(legacy.get('size')) is not int or not 0 <= legacy['size'] <= LEGACY_LOG_BYTES:
                            raise ValueError('invalid legacy file')
                        aggregate_legacy(api.download(query, 'workswarm/process.log', LEGACY_LOG_BYTES), legacy_days, now=now)
                        streams['legacy'] += 1
                    except Exception:
                        legacy_errors += 1
                folder = root / name / 'workswarm'
                folder.mkdir(parents=True)
                used = {}
                incomplete = False
                readable = set()
                cutoff = (now.date() - dt.timedelta(days=31)).isoformat()
                for entry in sorted(files, key=lambda x: x.get('name', ''), reverse=True):
                    filename = entry.get('name', '')
                    if not JSONL.fullmatch(filename) or entry.get('type') != 'file':
                        continue
                    if filename[-16:-6] < cutoff:
                        continue
                    stream = filename[:-17]
                    size = entry.get('size')
                    if type(size) is not int or not 0 <= size <= FILE_BYTES or used.get(stream, 0) + size > WORKSPACE_BYTES:
                        incomplete = True
                        continue
                    try:
                        body = api.download(query, 'workswarm/' + filename, FILE_BYTES)
                    except Exception:
                        incomplete = True
                        continue
                    used[stream] = used.get(stream, 0) + len(body)
                    if used[stream] > WORKSPACE_BYTES:
                        incomplete = True
                        continue
                    (folder / filename).write_bytes(body)
                    if filename.startswith('reply-ttft-'):
                        readable.add('reply')
                    if filename.startswith('client-network-'):
                        readable.add('network')
                    if filename.startswith('rpc-results-'):
                        readable.add('rpc')
                for stream in readable:
                    streams[stream] += 1
                if incomplete:
                    errors['telemetry'] += 1
                usage = {}
                network.fetch = lambda _path, params, **_kw: (root / name / params['path']).read_text(encoding='utf-8')
                local_files = [{'name': p.name, 'type': 'file', 'size': p.stat().st_size} for p in folder.iterdir()]
                network.read_network({}, local_files, usage, now.astimezone(network.CST).date())
                for origin, origin_days in origins.items():
                    def origin_fetch(_path, params, **_kw):
                        kept = []
                        for line in (root / name / params['path']).read_text(encoding='utf-8').splitlines():
                            try:
                                record = json.loads(line)
                            except ValueError:
                                continue
                            if not isinstance(record, dict):
                                continue
                            probe = str(record.get('request_id', '')).startswith('digitalmate-hkprobe-')
                            if probe == (origin == 'hk_protocol_probe'):
                                kept.append(line)
                        return '\n'.join(kept)
                    network.fetch = origin_fetch
                    subset = {}
                    network.read_network({}, local_files, subset, now.astimezone(network.CST).date())
                    for day, values in subset.items():
                        counts = origin_days.setdefault(day, {key: 0 for key in network.NETWORK_BUCKETS})
                        for key in network.NETWORK_BUCKETS:
                            counts[key] += len(values['network'][key])
                for day, values in usage.items():
                    target = pooled.setdefault(day, network.new_usage())
                    for key in network.NETWORK_BUCKETS:
                        target['network'][key].extend(values['network'][key])
                    target['network_partial'] |= incomplete or values.get('network_partial', False)
            except Exception as exc:
                errors['telemetry'] += 1
                if missing_db and files is None and isinstance(exc, urllib.error.HTTPError) and exc.code == 404:
                    layout = performance_layout(api, query)
                    if layout:
                        missing_legacy += 1
                    if 'session_store' in layout:
                        workspace = row['binding'].get('parameters', {}).get('workspace')
                        run_jobs.append((name, query, workspace))
        runs = collect_runs(api, run_jobs, root, now) if run_jobs else None
        path_for = lambda name, relative: root / name / relative
        native = {'databases': 0, 'read': 0, 'errors': 0, 'omitted_databases': 0, 'rows': []}
        reader = native_reader()
        budget = {'databases': 0, 'bytes': 256*1024*1024, 'deadline': time.monotonic()+600}
        for name, query in native_jobs:
            snapshot = collect_native_workspace(api, query, name, root/name,
                now=now if fixed_now else None, reader=reader, budget=budget)
            native['rows'].extend(snapshot.pop('rows'))
            for key, count in snapshot.items():native[key] += count
        @contextlib.contextmanager
        def snapshot(db):
            if not db.is_file():
                raise FileNotFoundError('database unavailable')
            yield db
        hive = collect_hive_daily(names, path_for, snapshot, now=now)
        replies = collect_reply_ttft_daily(names, path_for, now=now)
        # Files can include calls completed while the downloads were running.
        # Validate against the captured snapshot time, preserving explicit as-of runs.
        rpc_now = now if fixed_now else dt.datetime.now(dt.timezone.utc)
        rpc = collect_rpc_daily(names, path_for, now=rpc_now)
        requests = collect_request_analysis(names, path_for, now=rpc_now)
        native_rows = native.pop('rows')
        requests['rows'] = sorted(requests['rows'] + native_rows, key=lambda row: (row['start_time'], row['id']), reverse=True)
        requests['omitted_records'] += max(0, len(requests['rows']) - requests['row_limit'])
        requests['rows'] = requests['rows'][:requests['row_limit']]
        requests['native_coverage'] = native
        streams['requests'] = requests['coverage']['read'] or int(native['read'] > 0)
        cache = collect_prefix_cache(names, path_for, now=rpc_now)
        for source, count in cache_failures.items():cache['coverage'][source]['incomplete'] += count + errors['workspace']
        for day in cache['days']:
            day['incomplete_sources'] = sorted(source for source, counts in cache['coverage'].items() if counts['incomplete'])
        cache['source'] = 'test7_console_read_only'
        streams['prefix_cache'] = sum(x['read'] for x in cache['coverage'].values())
        cache = retain_prefix_cache(None, cache)
        streams['rpc'] = rpc['coverage']['read']
        streams['database'] = hive['coverage']['read']
    hive['consistency'] = 'console_metadata_observed_stable'
    replies['source'] = 'test7_workspace_reply_ttft'
    replies['coverage']['transport_incomplete'] = errors['workspace'] + errors['telemetry']
    if replies['coverage']['transport_incomplete']:
        for day in replies['days']:
            day['partial'] = True
    days = [network.request_daily_metrics([], day, stamp, any(errors.values()), values)
            for day, values in sorted(pooled.items())]
    for day in days:
        day['source'] = 'test7_workspace_telemetry'
    rpc['coverage']['transport_incomplete'] = errors['workspace'] + errors['telemetry']
    requests['coverage']['transport_incomplete'] = errors['workspace'] + errors['telemetry']
    for day in rpc['days']:
        day['partial'] |= bool(rpc['coverage']['transport_incomplete'])
    legacy = {'schema': 'digitalmate/legacy-failures-daily@1', 'source': 'workspace_process_logs',
              'observed_at': stamp, 'coverage': {'expected': len(rows), 'read': streams['legacy'], 'read_errors': legacy_errors},
              'days': [dict(value, partial=True) for _, value in sorted(legacy_days.items())]}
    result = {'schema': 'digitalmate/env-request-latency-daily@1', 'env': ENVIRONMENT,
            'generated_at': stamp, 'days': days, 'hive_daily': hive, 'reply_ttft_daily': replies,
            'rpc_daily': rpc, 'legacy_failure_daily': legacy, 'request_analysis': requests, 'prefix_cache': cache,
            'collection_source': 'test7_console_read_only', 'coverage': {'expected': len(rows), **errors},
            'network_sample_sources': origins,
            'readable_streams': streams,
            'sample_context': 'test-7 validation traffic; not a production latency population'}
    if missing_legacy == len(rows) and not any(streams.values()):
        result['legacy_sources_absent_at'] = stamp
    if runs:
        result['agent_runs'] = runs
    return result


def retain_unreadable_streams(result, previous):
    same = previous.get('env') == ENVIRONMENT and previous.get('schema') == result['schema']
    runs = result.get('agent_runs')
    if same and previous.get('agent_runs') and (not runs or runs['read'] < runs['expected']):
        runs = dict(previous['agent_runs'], retained=True)
        result['agent_runs'] = runs
    if not any(result['readable_streams'].values()):
        # A layout check is not a new latency sample. Keep the last snapshot's
        # original timestamps and never promote an empty or foreign document.
        if (result.get('legacy_sources_absent_at') and previous.get('env') == ENVIRONMENT
                and previous.get('schema') == result['schema'] and isinstance(previous.get('days'), list)
                and previous.get('generated_at')):
            kept = {**previous, 'legacy_sources_absent_at': result['legacy_sources_absent_at']}
            if runs:
                kept['agent_runs'] = runs
            if 'performance_check' in kept:
                kept['performance_check'] = checked(kept['performance_check'])
            return kept
        if result.get('legacy_sources_absent_at') and runs and runs['read'] and not runs.get('retained'):
            return result
        raise ValueError('No telemetry stream readable; retain previous snapshot')
    result['retained_streams'] = []
    if previous.get('env') != ENVIRONMENT or previous.get('schema') != result['schema']:
        return result
    # A consented emulator check has its own timestamp, independent of daily reads.
    if 'performance_check' in previous and 'performance_check' not in result:
        try:
            result['performance_check'] = checked(previous['performance_check'])
        except (ValueError, KeyError, TypeError, AttributeError, OverflowError):
            pass
    fields = {'database': ['hive_daily'], 'reply': ['reply_ttft_daily'],
              'network': ['days', 'network_sample_sources'], 'rpc': ['rpc_daily'], 'legacy': ['legacy_failure_daily'],
              'requests': ['request_analysis'], 'prefix_cache': ['prefix_cache']}
    for stream, keys in fields.items():
        if result['readable_streams'][stream] == 0:
            for key in keys:
                if key in previous:
                    result[key] = previous[key]
            result['retained_streams'].append(stream)
    if result['readable_streams'].get('prefix_cache'):
        result['prefix_cache'] = retain_prefix_cache(previous.get('prefix_cache'), result['prefix_cache'])
    return result


def main():
    import sys
    # Explicit offline opt-in. Scheduled collection never enumerates private traces.
    if len(sys.argv) == 4 and sys.argv[1] == '--check':
        scope, client = (json.loads(Path(path).read_bytes()) for path in sys.argv[2:])
        print(json.dumps(collect_check(Console(os.environ.get('TEST7_ADX_TOKEN', '')), scope, client)))
        return
    if len(sys.argv) not in (2, 3):
        raise SystemExit('usage: collect-test7-metrics.py OUTPUT [PREVIOUS] | --check SCOPE CLIENT')
    result = collect(Console(os.environ.get('TEST7_ADX_TOKEN', '')))
    previous = json.loads(Path(sys.argv[2]).read_bytes()) if len(sys.argv) == 3 else {}
    result = retain_unreadable_streams(result, previous)
    if 'agent_runs' in result:
        runs = result['agent_runs']
        print('test-7 run metrics', 'retained' if runs.get('retained') else 'collected',
              runs['read'], 'of', runs['expected'], 'days', len(runs['days']))
    Path(sys.argv[1]).write_text(json.dumps(result, ensure_ascii=False, indent=1) + '\n', encoding='utf-8')


if __name__ == '__main__':
    main()
