import datetime as dt
import importlib.util
import io
import json
from pathlib import Path
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('local_traces', Path(__file__).with_name('collect-production-workspace-traces.py'))
collector = importlib.util.module_from_spec(spec)
spec.loader.exec_module(collector)

class ProductionTraceTests(unittest.TestCase):
    def test_network_p99_uses_its_own_frame_population(self):
        usage = collector.new_usage()
        usage['network']['uplink_send'] = list(range(1, 101))
        day = collector.request_daily_metrics([], '2026-12-02', '2026-12-03T00:00:00Z', False, usage)
        self.assertEqual(day['uplink_send']['p99'], 99)
        self.assertEqual(day['uplink_send']['p95'], 95)
        self.assertEqual(day['downlink_terminal'], {'n': 0})

    def test_model_timeout_never_treats_user_body_as_a_request_identifier(self):
        now = dt.datetime.now(dt.timezone.utc).replace(microsecond=0)
        line = now.strftime('%Y-%m-%d %H:%M:%S') + ' | llm | default_trace_id | ERROR | ' + json.dumps({
            'event_type': 'llm_call_error', 'exception': 'TimeoutError request_id=digitalmate-PRIVATEERROR',
            'messages': [{'content': 'request_id=digitalmate-PRIVATECONTENT'}]})
        with patch.object(collector, 'query_for', return_value={}), \
             patch.object(collector, 'listing', return_value=[{'name': 'process.log', 'type': 'file', 'size': len(line)}]), \
             patch.object(collector, 'download_log', return_value=iter([line])):
            _, _, _, usage = collector.read_log({})
        day = now.astimezone(collector.CST).date().isoformat()
        self.assertEqual(usage[day]['timeout_events'], 1)
        self.assertEqual(usage[day]['timeout_unlinked'], 1)
        self.assertNotIn('PRIVATE', json.dumps(usage))
        collector.record_timeout(usage[day], 'INFO chat: quoted [llm_call_error] request_id=digitalmate-PRIVATE timeout')
        self.assertEqual(usage[day]['timeout_events'], 1)

    def test_real_model_error_timestamp_without_milliseconds_reaches_daily_reasons(self):
        now = dt.datetime.now(dt.timezone.utc).replace(microsecond=0)
        line = now.strftime('%Y-%m-%d %H:%M:%S') + ' | llm | default_trace_id | ERROR | ' + json.dumps({
            'event_type': 'llm_call_error', 'exception': 'AuthenticationError 401 PRIVATE', 'messages': ['timeout budget']})
        with patch.object(collector, 'query_for', return_value={}), \
             patch.object(collector, 'listing', return_value=[{'name': 'process.log', 'type': 'file', 'size': len(line)}]), \
             patch.object(collector, 'download_log', return_value=iter([line])):
            _, rows, status, usage = collector.read_log({})
        self.assertEqual(status, 'ok')
        self.assertEqual(rows, [])
        day = now.astimezone(collector.CST).date().isoformat()
        result = collector.request_anomalies({}, usage, now.isoformat())[day]
        self.assertEqual(result['error_categories'], {'unauthorized': 1})
        self.assertEqual(result['timeouts']['records'], 0)
        self.assertNotIn('PRIVATE', json.dumps(result))

    def test_inventory_includes_unfinished_requests_without_changing_finished_metrics(self):
        now = dt.datetime.now(dt.timezone.utc).replace(microsecond=0)
        old = now - dt.timedelta(days=8)
        stamp = lambda value: value.strftime('%Y-%m-%d %H:%M:%S.000')
        lines = [f'{stamp(old)} [MessageHandler] dispatch: request_id=digitalmate-old',
                 f'{stamp(now)} [MessageHandler] dispatch: request_id=digitalmate-finished PRIVATE',
                 f'{stamp(now)} [MessageHandler] Stream 被取消: request_id=digitalmate-finished total_chunks=1',
                 f'{stamp(now)} [MessageHandler] dispatch: request_id=digitalmate-unfinished']
        inventory = []
        with patch.object(collector, 'query_for', return_value={}), \
             patch.object(collector, 'listing', return_value=[{'name': 'process.log', 'type': 'file', 'size': 100}]), \
             patch.object(collector, 'download_log', return_value=iter(lines)):
            query, rows, status, _ = collector.read_log({}, request_inventory=inventory)
        self.assertEqual(status, 'ok')
        self.assertEqual(len(rows), 1)
        self.assertEqual([row['log_state'] for row in inventory], ['finished', 'unfinished'])
        self.assertEqual(inventory[0]['stream_status'], 'cancelled')
        self.assertNotIn('end_time', inventory[1])
        self.assertEqual(query, {})
        self.assertNotIn('PRIVATE', json.dumps(inventory))
        self.assertNotIn('digitalmate-old', json.dumps(inventory))

    def test_collected_inventory_has_every_request_before_slow_sample_limits(self):
        today = dt.datetime.now(collector.CST).date()
        start = dt.datetime.combine(today, dt.time.min, collector.CST).astimezone(collector.UTC)
        stamp = lambda value: value.strftime('%Y-%m-%d %H:%M:%S.000')
        lines = []
        for number in range(101):
            lines.extend([f'{stamp(start)} [MessageHandler] dispatch: request_id=digitalmate-{number}',
                          f'{stamp(start + dt.timedelta(seconds=1))} [MessageHandler] Stream done request_id=digitalmate-{number} total_chunks=1'])
        with patch.object(collector, 'TOKEN', 'test'), \
             patch.object(collector, 'binding_list', return_value=[{}]), \
             patch.object(collector, 'query_for', return_value={}), \
             patch.object(collector, 'listing', return_value=[{'name': 'process.log', 'type': 'file', 'size': 100}]), \
             patch.object(collector, 'download_log', return_value=iter(lines)), \
             patch.object(collector, 'attach_answer_estimates', return_value=True), \
             patch.object(collector, 'attach_native_trajectories', return_value=0), \
             patch.object(collector, 'attach_tool_events', return_value=True):
            result = collector.collect()
        inventory = result['request_inventory']
        self.assertEqual(len(inventory['requests']), 101)
        self.assertEqual(inventory['window']['end'], today.isoformat())
        self.assertEqual(inventory['source'], 'workspace_request_logs')
        self.assertEqual(len(result['days'][0]['anomaly']['latency']['slow_requests']), 11)

    def test_daily_metrics_use_every_finished_request_without_leaking_ids(self):
        rows = [(0, {}, {'gateway': 100.0, 'first_token': 20.0, 'request_id': 'secret-id'}),
                (1, {}, {'gateway': 300.0, 'first_token': 40.0, 'request_id': 'other-id'})]
        day = collector.request_daily_metrics(rows, '2026-11-10', '2026-11-11T01:00:00Z', True)
        self.assertEqual({key: day['gateway'][key] for key in ('n', 'mean', 'p50', 'p95')},
                         {'n': 2, 'mean': 200.0, 'p50': 100.0, 'p95': 300.0})
        self.assertEqual(day['first_token']['mean'], 30.0)
        self.assertEqual(day['answer_first'], {'n': 0})
        self.assertTrue(day['partial'])
        self.assertNotIn('secret-id', json.dumps(day))

    def test_log_parser_pairs_same_request_and_limits_fields(self):
        now = dt.datetime.now(dt.timezone.utc).replace(microsecond=0)
        start = now - dt.timedelta(seconds=10)
        stamp = lambda t: t.strftime('%Y-%m-%d %H:%M:%S.000')
        log = '\n'.join([
            f'{stamp(start)} [MessageHandler] dispatch: request_id=digitalmate-valid private prompt',
            f'{stamp(start + dt.timedelta(seconds=2))} [MessageHandler] process_stream chunk #1: request_id=digitalmate-valid event_type=chat.reasoning',
            f'{stamp(start + dt.timedelta(seconds=7))} [MessageHandler] process_stream chunk #2: request_id=digitalmate-valid event_type=chat.delta',
            f'{stamp(now)} [MessageHandler] Stream done request_id=digitalmate-valid total_chunks=2',
            f'{stamp(start)} [MessageHandler] dispatch: request_id=digitalmate-unfinished',
        ])
        with patch.object(collector, 'query_for', return_value={}), \
             patch.object(collector, 'listing', return_value=[{'name':'process.log','type':'file','size':len(log)}]), \
             patch.object(collector, 'download_log', return_value=iter(log.splitlines())):
            _, rows, status, usage = collector.read_log({})
        self.assertEqual(status, 'ok')
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]['gateway'], 10000)
        self.assertEqual(rows[0]['react'], 5000)
        self.assertNotIn('private prompt', json.dumps(rows))
        self.assertEqual(usage, {})

    def test_native_correlation_requires_unique_matching_request_and_is_not_published(self):
        now = dt.datetime.now(dt.timezone.utc).replace(microsecond=0)
        stamp = lambda t: t.strftime('%Y-%m-%d %H:%M:%S.000')
        rid = 'digitalmate-valid'
        corr = {'request_id':rid, 'session_id':'PRIVATE_SESSION', 'trace_id':'a'*32, 'span_id':'b'*16}
        lines = [f'{stamp(now)} [MessageHandler] dispatch: request_id={rid}',
                 f'{stamp(now)} [TrajectoryCorrelation] {json.dumps(corr)}',
                 f'{stamp(now + dt.timedelta(seconds=2))} [MessageHandler] Stream done request_id={rid} total_chunks=2']
        with patch.object(collector,'query_for',return_value={}), \
             patch.object(collector,'listing',return_value=[{'name':'process.log','type':'file','size':100}]), \
             patch.object(collector,'download_log',return_value=iter(lines)):
            _, rows, _, _ = collector.read_log({})
        self.assertEqual(rows[0]['_native_correlation'],corr)
        with patch.object(collector,'read_native_trajectory',return_value={'duration_ms':100,'spans':[]}):
            collector.attach_native_trajectories({},rows)
        self.assertNotIn('PRIVATE_SESSION',json.dumps(rows))
        self.assertIn('native_trajectory',rows[0])

    def test_conflicting_native_correlations_are_not_guessed(self):
        now = dt.datetime.now(dt.timezone.utc).replace(microsecond=0)
        stamp = lambda t: t.strftime('%Y-%m-%d %H:%M:%S.000')
        rid = 'digitalmate-valid'
        first = {'request_id':rid,'session_id':'session','trace_id':'a'*32,'span_id':'b'*16}
        second = dict(first,trace_id='c'*32)
        lines = [f'{stamp(now)} [MessageHandler] dispatch: request_id={rid}',
                 f'{stamp(now)} [TrajectoryCorrelation] {json.dumps(first)}',
                 f'{stamp(now)} [TrajectoryCorrelation] {json.dumps(second)}',
                 f'{stamp(now + dt.timedelta(seconds=2))} [MessageHandler] Stream done request_id={rid} total_chunks=2']
        with patch.object(collector,'query_for',return_value={}), \
             patch.object(collector,'listing',return_value=[{'name':'process.log','type':'file','size':100}]), \
             patch.object(collector,'download_log',return_value=iter(lines)):
            _, rows, _, _ = collector.read_log({})
        self.assertNotIn('_native_correlation', rows[0])

    def test_usage_records_and_gateway_outcomes_have_distinct_scopes(self):
        now = dt.datetime.now(dt.timezone.utc).replace(microsecond=0)
        stamp = lambda t: t.strftime('%Y-%m-%d %H:%M:%S.000')
        log = [
            f"{stamp(now)} [JiuWenSwarmDeepAdapter] llm_usage chunk: type='llm_usage' payload='PRIVATE'",
            f"{stamp(now)} tool output mentions llm_usage but is not a usage event",
            f'{stamp(now)} [MessageHandler] dispatch: request_id=digitalmate-a',
            f'{stamp(now)} [MessageHandler] Stream 异常: request_id=digitalmate-a total_chunks=1 error=PRIVATE',
            f'{stamp(now)} [MessageHandler] dispatch: request_id=digitalmate-b',
            f'{stamp(now)} [MessageHandler] Stream 正常完成: request_id=digitalmate-b total_chunks=1',
            f'{stamp(now)} [MessageHandler] dispatch: request_id=digitalmate-c',
            f'{stamp(now)} [MessageHandler] Stream 被取消: request_id=digitalmate-c total_chunks=1',
        ]
        with patch.object(collector, 'query_for', return_value={}), \
             patch.object(collector, 'listing', return_value=[{'name':'process.log','type':'file','size':100}]), \
             patch.object(collector, 'download_log', return_value=iter(log)):
            _, rows, status, usage = collector.read_log({})
        self.assertEqual(status, 'ok')
        self.assertEqual(sum(item['events'] for item in usage.values()), 1)
        date = rows[0]['date']
        day = collector.request_daily_metrics([(0, {}, row) for row in rows], date, now.isoformat(), False, usage[date])
        self.assertEqual(day['model_usage_events'], 1)
        self.assertEqual(day['gateway_stream'], {'normal': 1, 'exception': 1, 'cancelled': 1,
                                                'unknown': 0, 'observed': 2, 'population': 3, 'exception_rate': 0.5})
        self.assertNotIn('PRIVATE', json.dumps(day))
        self.assertNotIn('failure_rate', day)

    def test_usage_token_totals_and_weighted_tpot_exclude_bad_values(self):
        usage = collector.new_usage()
        collector.record_usage(usage, "'input_tokens': 100, 'output_tokens': 3, 'total_tokens': 103, 'tpot_ms': 2")
        collector.record_usage(usage, "'input_tokens': 200, 'output_tokens': 5, 'total_tokens': 205, 'tpot_ms': 8")
        collector.record_usage(usage, "'input_tokens': -1, 'output_tokens': 1, 'total_tokens': 1, 'tpot_ms': 1e9999")
        day = collector.request_daily_metrics([], '2026-11-10', '2026-11-11T00:00:00Z', True, usage)
        self.assertEqual(day['model_usage_events'], 3)
        self.assertEqual(day['tokens']['input'], 300)
        self.assertEqual(day['tokens']['output'], 9)
        self.assertEqual(day['tokens']['samples']['input'], 2)
        self.assertEqual(day['tpot']['n'], 2)
        self.assertEqual(day['tpot']['tokens'], 6)
        self.assertEqual(day['tpot']['mean'], 6.0)
        self.assertEqual(day['tpot']['p50'], 8.0)
        self.assertEqual(sum(weight for _, weight in day['tpot']['histogram']), 6)
        self.assertIsNone(collector.metric_histogram([(1e-10, 1)]))
        self.assertEqual(collector.metric_histogram([(0, 1)]), [[-1001, 1]])

    def test_unknown_gateway_outcomes_do_not_become_zero_failure(self):
        row = {'gateway': 10, 'gateway_stream_status': 'cancelled'}
        day = collector.request_daily_metrics([(0, {}, row)], '2026-11-10', '2026-11-11T00:00:00Z', True)
        self.assertIsNone(day['gateway_stream']['exception_rate'])

    def test_streamed_log_must_match_advertised_length(self):
        class Response(io.BytesIO):
            headers = {'Content-Length': '10'}
        with patch.object(collector.OPENER, 'open', return_value=Response(b'abc\n')):
            with self.assertRaisesRegex(ValueError, 'incomplete'):
                list(collector.download_log({}))

    def test_older_days_publish_aggregate_only_and_keep_trace_details_for_seven_days(self):
        today = dt.datetime.now(collector.CST).date()
        old = (today - dt.timedelta(days=10)).isoformat()
        recent = today.isoformat()
        rows = [{'request_id': 'digitalmate-old-private', 'date': old, 'gateway': 100},
                {'request_id': 'digitalmate-new', 'date': recent, 'gateway': 200}]
        with patch.object(collector, 'TOKEN', 'test'), \
             patch.object(collector, 'binding_list', return_value=[{}]), \
             patch.object(collector, 'read_log', return_value=({}, rows, 'ok', {})), \
             patch.object(collector, 'attach_tool_events', return_value=True):
            result = collector.collect()
        self.assertIn(old, [row['date'] for row in result['request_daily_metrics']])
        self.assertNotIn(old, [row['date'] for row in result['days']])
        self.assertNotIn('digitalmate-old-private', json.dumps(result))

    def test_history_pairs_exact_request_and_drops_private_fields(self):
        start = dt.datetime.now(dt.timezone.utc).replace(microsecond=0)
        row = {'request_id':'digitalmate-a','gateway':10000,'start_time':start.isoformat()}
        event = lambda rid, ts, typ, **fields: {'request_id':rid,'timestamp':start.timestamp()+ts,'event_type':typ,**fields}
        records = [
            event('digitalmate-a', 1, 'chat.tool_call', tool_call={'tool_call_id':'1','name':'bash','arguments':{'command':'PRIVATE_COMMAND'}}),
            event('digitalmate-b', 2, 'chat.tool_result', tool_call_id='1', success=False, result='PRIVATE_OTHER'),
            event('digitalmate-a', 3, 'chat.tool_result', tool_call_id='1', success=False, result='PRIVATE_RESULT'),
        ]
        with patch.object(collector,'listing',return_value=[{'type':'directory','name':'session'}]), \
             patch.object(collector,'fetch',return_value='\n'.join(map(json.dumps,records))):
            collector.attach_tool_events({},[row])
        self.assertEqual(row['tool_events'],[{'name':'bash','start_ms':1000.0,'duration_ms':2000.0,'status':'error'}])
        self.assertNotIn('PRIVATE_',json.dumps(row))
        self.assertFalse(row['trace_complete'])

    def test_answer_history_estimate_requires_segment_start_and_matching_request(self):
        start = dt.datetime.now(dt.timezone.utc).replace(microsecond=0)
        row = {'request_id': 'digitalmate-a', 'gateway': 10000, 'first_token': 1000,
               'start_time': start.isoformat()}
        records = [
            {'request_id': 'digitalmate-a', 'event_type': 'chat.final', 'timestamp': start.timestamp() + 4,
             'completed_at': start.timestamp() + 8, 'content': 'PRIVATE ANSWER'},
            {'request_id': 'digitalmate-a', 'event_type': 'chat.final', 'timestamp': start.timestamp() + 2,
             'content': 'PRIVATE WITHOUT COMPLETION'},
            {'request_id': 'digitalmate-other', 'event_type': 'chat.final', 'timestamp': start.timestamp() + 1,
             'completed_at': start.timestamp() + 9, 'content': 'PRIVATE OTHER'},
        ]
        with patch.object(collector, 'listing', return_value=[{'type': 'directory', 'name': 'session'}]), \
             patch.object(collector, 'fetch', return_value='\n'.join(map(json.dumps, records))):
            self.assertTrue(collector.attach_answer_estimates({}, [row]))
        self.assertEqual(row['answer_first_history_ms'], 4000)
        self.assertNotIn('answer_first', row)
        self.assertNotIn('react', row)
        self.assertNotIn('PRIVATE', json.dumps(row))

    def test_direct_answer_wins_over_history_estimate(self):
        start = dt.datetime.now(dt.timezone.utc).replace(microsecond=0)
        row = {'request_id': 'digitalmate-a', 'gateway': 10000, 'first_token': 1000,
               'answer_first': 2500, 'start_time': start.isoformat()}
        record = {'request_id': 'digitalmate-a', 'event_type': 'chat.final',
                  'timestamp': start.timestamp() + 4, 'completed_at': start.timestamp() + 8, 'content': 'secret'}
        with patch.object(collector, 'listing', return_value=[{'type': 'directory', 'name': 'session'}]), \
             patch.object(collector, 'fetch', return_value=json.dumps(record)):
            collector.attach_answer_estimates({}, [row])
        self.assertEqual(row['answer_first'], 2500)
        self.assertEqual(row['answer_first_history_ms'], 4000)

    def test_history_does_not_pair_across_sessions_or_duplicate_starts(self):
        start = dt.datetime.now(dt.timezone.utc).replace(microsecond=0)
        row = {'request_id': 'digitalmate-a', 'gateway': 10000, 'start_time': start.isoformat()}
        event = lambda ts, typ, **fields: {'request_id': 'digitalmate-a', 'timestamp': start.timestamp()+ts,
                                          'event_type': typ, **fields}
        histories = {
            'one': [event(1, 'chat.tool_call', tool_call={'tool_call_id': 'cross', 'name': 'bash'}),
                    event(2, 'chat.tool_call', tool_call={'tool_call_id': 'dup', 'name': 'bash'}),
                    event(3, 'chat.tool_call', tool_call={'tool_call_id': 'dup', 'name': 'bash'}),
                    event(4, 'chat.tool_result', tool_call_id='dup', success=True),
                    event(5, 'chat.tool_call', tool_call={'tool_call_id': 'good', 'name': 'bash'}),
                    event(6, 'chat.tool_result', tool_call_id='good')],
            'two': [event(7, 'chat.tool_result', tool_call_id='cross', success=True)],
        }
        def fetch(_path, params, **_kwargs):
            name = params['path'].split('/')[-2]
            return '\n'.join(map(json.dumps, histories[name]))
        with patch.object(collector, 'listing', return_value=[{'type': 'directory', 'name': 'one'},
                                                               {'type': 'directory', 'name': 'two'}]), \
             patch.object(collector, 'fetch', side_effect=fetch):
            collector.attach_tool_events({}, [row])
        self.assertEqual(row['tool_events'], [{'name': 'bash', 'start_ms': 5000.0,
                                               'duration_ms': 1000.0, 'status': 'unknown'}])

if __name__ == '__main__':
    unittest.main()
