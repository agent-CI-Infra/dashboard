import datetime as dt
import importlib.util
import json
import sqlite3
from pathlib import Path
import tempfile
import unittest
import urllib.error
from unittest import mock

spec = importlib.util.spec_from_file_location('test7_collector', Path(__file__).with_name('collect-test7-metrics.py'))
collector = importlib.util.module_from_spec(spec)
spec.loader.exec_module(collector)
NOW = dt.datetime(2026, 12, 2, 10, tzinfo=dt.timezone.utc)


class API:
    def __init__(self):
        self.files = {
            'reply-ttft-2026-12-02.jsonl': json.dumps({'v': 1, 'event': 'reply_ttft',
                'sample_id': 'a' * 64, 'metric': 'normal_reply_bee', 'status': 'observed',
                'sample_unit': 'bee_run', 'start_t': NOW.timestamp() - 60, 'ttft_ms': 1500}).encode(),
            'client-network-2026-12-02.jsonl': ('[]\n' + json.dumps({
                'schema': 'digitalmate-client-network@1', 'kind': 'sample',
                't': '2026-12-02T09:59:00Z', 'bucket': 'downlink_terminal', 'ms': 20,
                'request_id': 'digitalmate-hkprobe-PRIVATE', 'clock_error_ms': 12,
                'clock_offset_ms': 1, 'task_id': 'PRIVATE_TASK', 'execution_id': 'PRIVATE_RUN',
                'server_at_ms': 1796205540000, 'client_received_at_ms': 1796205540021})).encode(),
        }

    def bindings(self):
        return [{'binding': {'scope': {'binding_id': 'PRIVATE_BINDING'}}}]

    def query(self, _row):
        return {'mount': 'PRIVATE_MOUNT'}

    def listing(self, _query, path):
        if path == 'digitalmate':
            raise OSError('controlled database unavailability')
        return [{'name': name, 'type': 'file', 'size': len(body), 'modified_at': NOW.isoformat()}
                for name, body in self.files.items()]

    def download(self, _query, path, _limit):
        return self.files[path.split('/')[-1]]


class PerformanceLayout(API):
    status = 404
    root = [{'name': 'request-performance', 'type': 'directory'}]

    def listing(self, query, path):
        if path == '':
            return self.root
        if path.startswith('request-performance'):
            raise AssertionError('scheduled collector must not inspect traces')
        raise urllib.error.HTTPError('https://example.invalid/', self.status, 'test', {}, None)


class Test7Metrics(unittest.TestCase):
    def test_runs_are_scoped_by_workspace_and_admission_day_and_coexist_with_history(self):
        class SessionAPI(PerformanceLayout):
            root = [{'name': 'session_store', 'type': 'directory'}]
            busy = False

            def bindings(self):
                row = super().bindings()[0]
                row['binding']['parameters'] = {'workspace': 'PRIVATE'}
                return [row]

            def listing(self, query, path):
                if path == 'session_store':
                    return [{'name': 'agent_service.sqlite3' + suffix, 'type': 'file',
                             'size': len(body), 'modified_at': NOW.isoformat()}
                            for suffix in (['', '-wal'] if self.busy else [''])]
                return super().listing(query, path)

            def download(self, query, path, limit):
                assert path == 'session_store/agent_service.sqlite3'
                return body

        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'test.db'
            db = sqlite3.connect(path)
            db.execute('CREATE TABLE runs(workspace_id, path, authority_admitted, admitted_at_ms, terminal_at_ms, terminal_state)')
            midnight = int(NOW.replace(hour=0).timestamp() * 1000) - 8 * 3600000
            db.executemany('INSERT INTO runs VALUES (?,?,?,?,?,?)', [
                ('PRIVATE', 'agent', 1, midnight-1, midnight+4, 'COMPLETED'),
                ('PRIVATE', 'agent', 1, midnight, midnight+8, 'COMPLETED'),
                ('PRIVATE', 'agent', 1, midnight, midnight+12, 'COMPLETED'),
                ('PRIVATE', 'agent', 1, midnight, midnight+2, 'FAILED'),
                ('PRIVATE', 'agent', 1, midnight, midnight+3, 'CANCELLED'),
                ('OTHER', 'agent', 1, midnight, midnight+6, 'COMPLETED'),
                ('PRIVATE', 'model', 1, midnight, midnight+7, 'COMPLETED'),
                ('PRIVATE', 'agent', 0, midnight, midnight+7, 'COMPLETED'),
                ('PRIVATE', 'agent', 1, midnight, None, None),
                ('PRIVATE', 'agent', 1, midnight, midnight+86400000, 'COMPLETED'),
            ])
            db.commit()
            db.close()
            body = path.read_bytes()
        api = SessionAPI()
        previous = collector.collect(API(), now=NOW - dt.timedelta(days=1))
        current = collector.collect(api, now=NOW)
        first = collector.retain_unreadable_streams(current, {})
        self.assertEqual(first['agent_runs']['read'], 1)
        latest = collector.retain_unreadable_streams(current, previous)
        samples = latest['agent_runs']['rows']
        self.assertEqual(len(samples), 5)
        self.assertEqual(len({s['id'] for s in samples}), 5)
        self.assertEqual(latest['agent_runs']['omitted'], 0)
        self.assertEqual(sorted(s['latency_ms'] for s in samples), [2, 3, 5, 8, 12])
        self.assertEqual(samples[-1]['start_time'][:10], '2026-12-01')
        self.assertTrue(all(set(s) == {'id', 'start_time', 'status', 'latency_ms'} for s in samples))
        self.assertEqual(latest['agent_runs']['days'], [
            dict(date='2026-12-01', completed=1, completed_ms=5, cancelled=0, failed=0),
            dict(date='2026-12-02', completed=2, completed_ms=20, cancelled=1, failed=1)])
        self.assertEqual(latest['generated_at'], previous['generated_at'])
        self.assertEqual(latest['days'], previous['days'])
        self.assertNotIn('PRIVATE', json.dumps(latest))
        api.busy = True
        retry = collector.collect(api, now=NOW + dt.timedelta(hours=1))
        kept = collector.retain_unreadable_streams(retry, latest)
        self.assertEqual(kept['agent_runs'], dict(latest['agent_runs'], retained=True))

    def test_confirmed_layout_retains_time_and_clears_notice_after_recovery(self):
        previous = collector.collect(API(), now=NOW - dt.timedelta(days=1))
        api = PerformanceLayout()
        with mock.patch.object(api, 'listing', wraps=api.listing) as listing:
            empty = collector.collect(api, now=NOW)
        paths = [call.args[1] for call in listing.call_args_list]
        self.assertIn('', paths)
        self.assertFalse(any(path.startswith('request-performance') for path in paths))
        kept = collector.retain_unreadable_streams(empty, previous)
        self.assertEqual(kept, dict(previous, legacy_sources_absent_at=NOW.isoformat()))
        fresh = collector.retain_unreadable_streams(collector.collect(API(), now=NOW), kept)
        self.assertNotIn('legacy_sources_absent_at', fresh)
        for invalid in ({}, dict(previous, env='adx-jiuwen'), dict(previous, days=None)):
            with self.assertRaisesRegex(ValueError, 'retain previous'):
                collector.retain_unreadable_streams(empty, invalid)

    def test_unconfirmed_layout_or_access_error_still_fails(self):
        previous = collector.collect(API(), now=NOW)
        for status, root in ((401, PerformanceLayout.root), (503, PerformanceLayout.root),
                             (404, []), (404, [{'name': 'request-performance', 'type': 'file'}]),
                             (404, PerformanceLayout.root + [{'name': 'workswarm', 'type': 'directory'}])):
            api = PerformanceLayout()
            api.status, api.root = status, root
            with self.subTest(status=status, root=root), self.assertRaisesRegex(ValueError, 'retain previous'):
                collector.retain_unreadable_streams(collector.collect(api, now=NOW), previous)

    def test_shared_console_selects_test7_and_rejects_foreign_bindings(self):
        console = collector.Console('test-value')
        with mock.patch.object(console.opener, 'open') as op:
            response = op.return_value.__enter__.return_value
            response.headers = {}
            response.read.return_value = b'{"items":[{"binding":{"scope":{"tenant":"other"}}}]}'
            with self.assertRaisesRegex(ValueError, 'unexpected binding environment'):
                console.bindings()
            request = op.call_args.args[0]
            self.assertEqual(request.host, 'onlineswarm.openjiuwen.com:31479')
            self.assertEqual(request.get_header('X-adx-console-environment'), 'test7')

    def test_old_check_keeps_original_time_and_strips_unapproved_fields(self):
        previous = collector.collect(API(), now=NOW)
        previous['performance_check'] = dict(schema='digitalmate/test7-performance-check@1',
            observed_at=NOW.isoformat(), server_facts=2, owner_spans=1, rpc_spans=1, client_dropped=0,
            server_losses=0, ms={'tap_to_wire': 0, 'debug': 'PRIVATE'}, operation_id='PRIVATE')
        result = collector.retain_unreadable_streams(collector.collect(API(), now=NOW + dt.timedelta(hours=1)), previous)
        self.assertEqual(result['performance_check']['observed_at'], NOW.isoformat())
        self.assertNotIn('PRIVATE', json.dumps(result['performance_check']))

    def test_cache_transport_failure_marks_daily_baselines_incomplete(self):
        class PartialCache(API):
            def __init__(self):
                super().__init__()
                rows = []
                for day in range(4):
                    for call in range(22):
                        rows.append({'schema':'digitalmate/beebou-prefix-cache@1',
                            'at_ms':int((NOW-dt.timedelta(days=day,seconds=60-call)).timestamp()*1000),
                            'call_id':f'{day*100+call:032x}', 'session_key':'PRIVATE',
                            'model':'test/model', 'input_tokens':2048, 'cache_read_tokens':1024})
                self.files['beebou-prefix-cache.jsonl'] = ('\n'.join(map(json.dumps,rows))+'\n').encode()
                self.files['beebou-prefix-cache.jsonl.1'] = b'{}\n'

            def download(self, query, path, limit):
                if path == 'beebou-prefix-cache.jsonl.1':raise OSError('rotation unreadable')
                return super().download(query,path,limit)
        result=collector.collect(PartialCache(),now=NOW)
        cache=result['prefix_cache']
        self.assertEqual(cache['coverage']['beebou']['incomplete'],1)
        self.assertEqual(len(cache['days']),4)
        for day in cache['days']:
            self.assertIn('beebou',day['incomplete_sources'])
            self.assertEqual(day['watch']['beebou']['status'],'incomplete')
            self.assertEqual(day['watch']['beebou']['baseline_days'],0)
        self.assertNotIn('PRIVATE',json.dumps(result))

    def test_calls_during_download_are_valid_but_future_calls_remain_rejected(self):
        from test_production_rpc_failures import record
        real_datetime = dt.datetime
        class SnapshotClock(real_datetime):
            readings = iter([NOW, NOW + dt.timedelta(seconds=10), NOW + dt.timedelta(seconds=10)])

            @classmethod
            def now(cls, tz=None):
                return next(cls.readings)

        api = API()
        api.files = {'rpc-results-2026-12-02.jsonl': '\n'.join(map(json.dumps, [
            record(t=NOW.timestamp() + 5),
            record(observation_id='c' * 32, t=NOW.timestamp() + 20),
        ])).encode()}
        with mock.patch.object(collector.dt, 'datetime', SnapshotClock):
            result = collector.collect(api)
        rpc = result['rpc_daily']
        self.assertEqual(rpc['days'][0]['failed'], 1)
        self.assertEqual(rpc['coverage']['invalid_records'], 1)
        self.assertEqual(rpc['observed_at'], (NOW + dt.timedelta(seconds=10)).isoformat())
        self.assertEqual(result['generated_at'], NOW.isoformat())
        self.assertEqual(collector.collect(api, now=NOW)['rpc_daily']['days'], [])

    def test_corrupt_rpc_file_preserves_rpc_snapshot_without_blocking_other_streams(self):
        from test_production_rpc_failures import record
        api = API(); api.files['rpc-results-2026-12-02.jsonl'] = json.dumps(record()).encode()
        previous = collector.collect(api, now=NOW)
        api.files['rpc-results-2026-12-02.jsonl'] = b'\xff'
        result = collector.retain_unreadable_streams(collector.collect(api, now=NOW + dt.timedelta(minutes=1)), previous)
        self.assertEqual(result['rpc_daily'], previous['rpc_daily'])
        self.assertEqual(result['readable_streams']['rpc'], 0)
        self.assertIn('rpc', result['retained_streams'])
        self.assertNotIn('network', result['retained_streams'])
        self.assertEqual(result['reply_ttft_daily']['observed_at'], (NOW + dt.timedelta(minutes=1)).isoformat())

    def test_rpc_only_refresh_and_separate_retention(self):
        from test_production_rpc_failures import record
        api = API(); api.files = {'rpc-results-2026-12-02.jsonl': json.dumps(record()).encode()}
        previous = collector.collect(api, now=NOW)
        self.assertEqual(previous['rpc_daily']['days'][0]['failed'], 1)
        self.assertEqual(previous['readable_streams']['rpc'], 1)
        current = collector.retain_unreadable_streams(collector.collect(API(), now=NOW), previous)
        self.assertEqual(current['rpc_daily'], previous['rpc_daily'])
        self.assertIn('rpc', current['retained_streams'])
        self.assertNotIn('PRIVATE', json.dumps(current))

    def test_reply_and_network_refresh_without_legacy_logs_or_database(self):
        result = collector.collect(API(), now=NOW)
        self.assertEqual(result['env'], 'adx-jiuwen-test-7')
        self.assertEqual(result['coverage']['database'], 1)
        self.assertEqual(result['reply_ttft_daily']['days'][0]['metrics']['normal_reply_bee']['n'], 1)
        self.assertEqual(result['days'][0]['downlink_terminal']['n'], 1)
        self.assertEqual(result['days'][0]['downlink_terminal']['p99'], 20)
        self.assertEqual(result['network_sample_sources']['hk_protocol_probe']['2026-12-02']['downlink_terminal'], 1)
        self.assertNotIn('PRIVATE', json.dumps(result))
        self.assertEqual(result['days'][0]['downlink_first_text']['n'], 0)

    def test_changed_database_metadata_is_retried_before_any_image_is_used(self):
        class Changing:
            calls = 0

            def listing(self, *_args):
                self.calls += 1
                return [{'name': 'digitalmate.db', 'type': 'file', 'size': 4, 'modified_at': str(self.calls)}]

            def download(self, *_args):
                return b'data'

        api = Changing()
        with tempfile.TemporaryDirectory() as folder:
            target = Path(folder) / 'private'
            with self.assertRaisesRegex(ValueError, 'changed'):
                collector.copy_database(api, {}, target)
            self.assertFalse(target.exists())
        self.assertEqual(api.calls, 6)

    def test_one_unreadable_stream_does_not_discard_network_samples(self):
        class Partial(API):
            def download(self, query, path, limit):
                if 'reply-ttft-' in path:
                    raise OSError('controlled stream failure')
                return super().download(query, path, limit)
        result = collector.collect(Partial(), now=NOW)
        self.assertEqual(result['days'][0]['downlink_terminal']['n'], 1)
        self.assertEqual(result['coverage']['telemetry'], 1)
        self.assertTrue(result['days'][0]['partial'])

    def test_database_symlink_and_rollback_journal_are_rejected(self):
        normal = {'name': 'digitalmate.db', 'type': 'file', 'size': 4, 'modified_at': 'observed'}
        for entries in [[{**normal, 'type': 'symlink'}], [normal, {**normal, 'name': 'digitalmate.db-journal'}]]:
            with self.assertRaises(ValueError):
                collector.database_signature(entries)

    def test_all_download_failures_refuse_publication(self):
        class Offline(API):
            def download(self, *_args):
                raise OSError('controlled download failure')
        result = collector.collect(Offline(), now=NOW)
        with self.assertRaisesRegex(ValueError, 'retain previous'):
            collector.retain_unreadable_streams(result, {})

    def test_failed_reply_stream_retains_old_data_with_original_timestamp(self):
        class NoReply(API):
            def download(self, query, path, limit):
                if 'reply-ttft' in path:
                    raise OSError('controlled reply failure')
                return super().download(query, path, limit)
        previous = collector.collect(API(), now=NOW - dt.timedelta(minutes=1))
        result = collector.retain_unreadable_streams(collector.collect(NoReply(), now=NOW), previous)
        self.assertEqual(result['reply_ttft_daily'], previous['reply_ttft_daily'])
        self.assertIn('reply', result['retained_streams'])
        self.assertEqual(result['days'][0]['downlink_terminal']['n'], 1)


class LatencyPercentileTests(unittest.TestCase):
    def test_exact_nearest_rank_across_reply_and_hive_collectors(self):
        from production_hive_metrics import hive_bucket
        from production_reply_metrics import reply_bucket
        from production_reply_ttft import reply_ttft_bucket
        for bucket in (hive_bucket, reply_bucket, reply_ttft_bucket):
            with self.subTest(collector=bucket.__name__):
                result = bucket(list(range(100, 0, -1)))
                self.assertEqual([result[key] for key in ('n', 'p50_ms', 'p95_ms', 'p99_ms')],
                                 [100, 50, 95, 99])
                self.assertIsNone(bucket([])['p99_ms'])
                self.assertEqual(bucket([0])['p99_ms'], 0)


class ConsoleReadRetryTests(unittest.TestCase):
    """A throttled console read must not cost the whole binding (and the day)."""

    def console(self, outcome):
        console = collector.Console('PRIVATE_TOKEN')
        calls = []

        def read(*_args, **_kwargs):
            calls.append(1)
            result = outcome(len(calls))
            if isinstance(result, Exception):
                raise result
            return result

        console._read = read
        return console, calls

    def throttled(self):
        return urllib.error.HTTPError('https://example.invalid/', 400, 'duplicate query', {}, None)

    def test_a_duplicate_query_error_is_retried_and_then_succeeds(self):
        console, calls = self.console(lambda attempt: self.throttled() if attempt == 1 else {'ok': True})
        with mock.patch.object(collector.time, 'sleep', lambda _seconds: None):
            self.assertEqual(console.read('/api/bindings', {}), {'ok': True})
        self.assertEqual(len(calls), 2)

    def test_a_persistent_throttle_surfaces_after_the_last_attempt(self):
        console, calls = self.console(lambda _attempt: self.throttled())
        with mock.patch.object(collector.time, 'sleep', lambda _seconds: None):
            with self.assertRaises(urllib.error.HTTPError):
                console.read('/api/bindings', {})
        self.assertEqual(len(calls), 1 + len(collector.RETRY_DELAY_SECONDS))

    def test_a_missing_file_is_not_retried(self):
        console, calls = self.console(
            lambda _attempt: urllib.error.HTTPError('https://example.invalid/', 404, 'missing', {}, None))
        with mock.patch.object(collector.time, 'sleep', lambda _seconds: None):
            with self.assertRaises(urllib.error.HTTPError):
                console.read('/api/workspace-files', {})
        self.assertEqual(len(calls), 1)

    def test_an_authorization_failure_is_not_retried(self):
        console, calls = self.console(
            lambda _attempt: urllib.error.HTTPError('https://example.invalid/', 401, 'expired', {}, None))
        with mock.patch.object(collector.time, 'sleep', lambda _seconds: None):
            with self.assertRaises(urllib.error.HTTPError):
                console.read('/api/bindings', {})
        self.assertEqual(len(calls), 1)


if __name__ == '__main__':
    unittest.main()
