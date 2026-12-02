import datetime as dt
import json
from pathlib import Path
import tempfile
import unittest

from production_rpc_failures import aggregate_legacy, collect_rpc_daily, legacy_event

NOW = dt.datetime(2026, 12, 2, 10, tzinfo=dt.timezone.utc)


def record(**changes):
    return {'v': 1, 'event': 'rpc_result', 'sample_unit': 'rpc_attempt', 'boundary': 'application_dispatch_return',
            'observation_id': 'a' * 32, 'request_hash': 'b' * 64, 'method_family': 'hive',
            'status': 'failed', 'reason': 'timeout', 't': NOW.timestamp() - 1,
            'start_t': NOW.timestamp() - 2, 'elapsed_ms': 1000, **changes}


class RpcFailures(unittest.TestCase):
    def test_attempt_replay_dedup_and_retry_are_distinct_without_exporting_identifiers(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            folder = root / 'PRIVATE' / 'workswarm'
            folder.mkdir(parents=True)
            rows = [record(), record(), record(observation_id='c' * 32),
                    record(observation_id='d' * 32, status='succeeded', reason=None),
                    record(observation_id='e' * 32, status='cancelled', reason='cancelled')]
            (folder / 'rpc-results-2026-12-02.jsonl').write_text('\n'.join(map(json.dumps, rows)))
            result = collect_rpc_daily(['PRIVATE', 'MISSING'], lambda n, p: root / n / p, now=NOW)
            day, = result['days']
            self.assertEqual((day['failed'], day['succeeded'], day['cancelled']), (2, 1, 1))
            self.assertEqual(day['reasons'], {'timeout': 2})
            self.assertTrue(day['partial'])
            for private in ['PRIVATE', 'MISSING', 'b' * 64, 'a' * 32]:
                self.assertNotIn(private, json.dumps(result))

    def test_invalid_or_future_records_do_not_create_zero_failure_days(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary); folder = root / 'workswarm'; folder.mkdir()
            rows = [record(v=2), record(v=True), record(t=NOW.timestamp() + 1), record(reason='PRIVATE'),
                    record(status='succeeded'), record(elapsed_ms=float('nan')), record(request_hash='PRIVATE')]
            (folder / 'rpc-results-2026-12-02.jsonl').write_text('\n'.join(map(json.dumps, rows)))
            result = collect_rpc_daily(['one'], lambda n, p: root / p, now=NOW)
            self.assertEqual(result['days'], [])
            self.assertEqual(result['coverage']['invalid_records'], len(rows))

    def test_structured_error_events_and_gateway_logs_keep_separate_populations(self):
        model = '2026-11-14 07:37:50 | llm | default_trace_id | ERROR | '
        gateway = '2026-11-14 07:37:50.753 INFO jiuwenswarm.gateway.message_handler.message_handler: [MessageHandler] Stream '
        lines = [model + json.dumps({'event_type': 'llm_call_error', 'exception': 'AuthenticationError 401 PRIVATE', 'messages': ['timeout budget 429']}),
                 model + json.dumps({'event_type': 'llm_call_error', 'exception': 'TimeoutError PRIVATE'}),
                 gateway + '正常完成: request_id=PRIVATE', gateway + '异常: error=TimeoutError PRIVATE',
                 '2026-11-14 07:37:50 INFO chat: User quoted llm_call_error and [MessageHandler] Stream 异常: timeout',
                 model + json.dumps({'event_type': 'chat', 'text': 'llm_call_error timeout'})]
        days = {}; aggregate_legacy('\n'.join(lines).encode(), days, now=NOW)
        day = days['2026-11-14']
        self.assertEqual(day['model_errors'], {'unauthorized': 1, 'timeout': 1})
        self.assertEqual(day['gateway_errors'], {'timeout': 1})
        self.assertEqual((day['gateway_succeeded'], day['gateway_failed']), (1, 1))
        self.assertNotIn('PRIVATE', json.dumps(days))
        self.assertIsNone(legacy_event(lines[-1]))


if __name__ == '__main__':
    unittest.main()
