import json
import sqlite3
import unittest

from test7_trace import attach, reduce_trace


class TraceTest(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(':memory:')
        self.addCleanup(self.db.close)
        self.db.execute('CREATE TABLE runs(workspace_id, principal_id, run_id, path, authority_admitted, '
                        'admitted_at_ms, terminal_at_ms, terminal_state)')
        self.db.execute("INSERT INTO runs VALUES ('PRIVATE_W','PRIVATE_USER','PRIVATE_R','agent',1,1000,2123,'COMPLETED')")
        self.binding = dict(scope=dict(binding_id='PRIVATE_B', tenant='jiuwen-test-7'),
                            parameters=dict(workspace='PRIVATE_W'))
        owner = dict(workspace_id='PRIVATE_W', principal_id='PRIVATE_USER')
        capture = dict(run_id='PRIVATE_BATCH', mode='trace')
        self.scope = dict(**owner, run_id='PRIVATE_BATCH', source_id='PRIVATE_C', scope_id='PRIVATE_SCOPE',
                          server_source_id='PRIVATE_S', operation_id='PRIVATE_OP', observed_at='2026-12-14T20:00:00Z')
        self.client = dict(**capture, schema='dm-client-performance/v1', source_id='PRIVATE_C',
                           scope_id='PRIVATE_SCOPE', dropped_records=0, truncated=False, observations=[
                               dict(operation_id='PRIVATE_OP', kind='span', data=dict(
                                   component='client', stage='tap_to_final_visible', extra='PRIVATE_TEXT',
                                   start=dict(clock_id='PRIVATE_C', ns=400), end=dict(clock_id='PRIVATE_C', ns=900)))])
        fact = dict(**owner, clock_id='PRIVATE_CLOCK', source_id='PRIVATE_S', run_id='PRIVATE_R')
        admission = dict(**fact, component='agent_service_delivery', stage='home_admission',
                         operation_id='PRIVATE_OP', status='admitted', outcome='accepted', start_ns=20, end_ns=50)
        self.server = dict(**owner, **capture, schema='dm-server-performance/v1', versions={'server': 'version'},
                           clock_id='PRIVATE_CLOCK', source_id='PRIVATE_S', batches=[],
                           capture=dict(conflicted_runs=[], losses={}, expired=False, export_truncated=0),
                           observations=[admission, dict(admission, status='replayed'),
                                         dict(**fact, component='model_gateway', stage='provider_attempt',
                                              start_ns=80, end_ns=400),
                                         dict(**fact, component='session_store', stage='claim_queue_dequeue', end_ns=70),
                                         dict(**fact, component='session_manager', stage='home_dispatch_set_sealed'),
                                         dict(**fact, component='agent_service_backend', stage='harness_h1',
                                              outcome='accepted', status='acknowledged', harness_source_id='PRIVATE_SOURCE',
                                              start_ns=90, end_ns=100),
                                         dict(**fact, component='harness', stage='PRIVATE_STAGE', end_ns=99),
                                         dict(admission, principal_id='OTHER', start_ns=1),
                                         dict(admission, operation_id='OTHER', run_id='OTHER', start_ns=2)])
        self.harness = dict(**capture, schema='dm-harness-performance/v1', component='beebou',
                            source_id='PRIVATE_SOURCE', clock_id='PRIVATE_H', server_version='version', capture=dict(expired=False, losses={}),
                            observations=[dict(run_id='PRIVATE_R', stage='execution', start_ns=900, end_ns=1800),
                                          dict(run_id='OTHER', stage='execution', start_ns=10, end_ns=100)])
        self.daily = dict(schema='digitalmate/env-request-latency-daily@1', env='adx-jiuwen-test-7',
                          agent_runs=dict(schema='digitalmate/test7-agent-runs@1', rows=[]))

    def reduce(self):
        return reduce_trace(self.scope, self.client, self.server, self.db, self.binding, self.harness)

    def test_scoped_relative_only(self):
        trace = self.reduce()
        self.assertNotIn('PRIVATE', json.dumps(trace))
        self.assertEqual(trace['latency_ms'], 1123)
        self.assertEqual(trace['skipped'], 2)
        self.assertEqual([(e['offset_ns'], e['duration_ns']) for e in trace['events']],
                         [(0, 500), (0, 30), (0, 30), (60, 320), (50, None), (70, 10), (0, 900)])

    def test_other_admission_and_clock_mismatch_rejected(self):
        first = self.server['observations'][0]
        self.server['observations'].append(dict(first, run_id='OTHER'))
        with self.assertRaises(ValueError):
            self.reduce()
        self.server['observations'].pop()
        first['clock_id'] = 'OTHER'
        with self.assertRaises(ValueError):
            self.reduce()

    def test_wrong_principal_or_same_public_times_rejected(self):
        self.db.execute("UPDATE runs SET principal_id='OTHER'")
        with self.assertRaises(ValueError):
            self.reduce()
        self.db.execute("INSERT INTO runs VALUES ('PRIVATE_W','PRIVATE_USER','PRIVATE_R','agent',1,1000,2123,'COMPLETED')")
        with self.assertRaises(ValueError):
            self.reduce()

    def test_first_response_and_unambiguous_queue_endpoints(self):
        rows = self.server['observations']
        model = rows[2]
        model['first_response_ns'] = 105
        rows[3].update(status='first_claim_committed', outcome='accepted')
        entry = dict(rows[3], stage='admission_transaction', status='admitted', start_ns=25, end_ns=40)
        rows.extend([entry, dict(entry, status='replayed', end_ns=55),
                     dict(model, component='agent_service', stage='host_model_call', first_response_ns=80)])

        def phases():
            return {e['stage']:e['duration_ns'] for e in self.reduce()['events']}

        self.assertEqual(phases()['queue_wait'], 30)
        self.assertEqual(phases()['provider_first_response'], 25)
        self.assertEqual(phases()['host_first_text'], 0)
        rows.append(dict(entry))
        model['first_response_ns'] = 450
        self.assertNotIn('queue_wait', phases())
        self.assertNotIn('provider_first_response', phases())
        self.assertEqual(phases()['provider_attempt'], 320)
        self.harness['source_id'] = 'OTHER'
        with self.assertRaises(ValueError):
            self.reduce()

    def test_mobile_requires_its_own_scope_and_shared_server_clock(self):
        capture = dict(component='mobile_gateway', clock_id='PRIVATE_CLOCK', source_id='PRIVATE_M',
                       dropped_rows=0, mode='trace', truncated=False, window_expired=False)
        row = dict(kind='span', source_id='PRIVATE_M', workspace_id='PRIVATE_W', principal_id='PRIVATE_USER',
                   operation_id='PRIVATE_OP', data=dict(component='mobile_gateway', stage='reply_read',
                   start=dict(clock_id='PRIVATE_CLOCK', ns=10), end=dict(clock_id='PRIVATE_CLOCK', ns=15)))
        self.server['batches'] = [dict(run_id='PRIVATE_BATCH', capture=capture,
                                       observations=[row, dict(row, principal_id='OTHER')])]
        events = self.reduce()['events']
        self.assertEqual([e['offset_ns'] for e in events if e['component'] == 'mobile_gateway'], [0])
        self.assertEqual(events[1]['offset_ns'], 10)
        row['data']['start']['clock_id'] = 'OTHER'
        with self.assertRaises(ValueError):
            self.reduce()

    def test_wrong_binding_or_harness_rejected(self):
        self.harness['run_id'] = 'OTHER'
        with self.assertRaises(ValueError):
            self.reduce()
        self.harness['run_id'] = self.scope['run_id']
        self.binding['scope']['tenant'] = 'other'
        with self.assertRaises(ValueError):
            self.reduce()

    def test_publish_requires_exact_match_and_expires(self):
        trace = self.reduce()
        row = {k: trace[k] for k in ('id', 'start_time', 'status', 'latency_ms')}
        self.daily['agent_runs']['rows'].append(row)
        published = attach(self.daily, [trace])
        self.assertEqual(published['agent_runs']['traces'], [trace])
        self.assertNotIn('traces', self.daily['agent_runs'])
        self.assertEqual(attach(published, [])['agent_runs']['traces'], [])
        for field in row:
            changed = dict(row, **{field: 'different'})
            for rows in ([], [changed], [row, row]):
                published['agent_runs']['rows'] = rows
                self.assertEqual(attach(published, [trace])['agent_runs']['traces'], [])

    def test_production_and_unexpected_fields_rejected(self):
        trace = self.reduce()
        with self.assertRaises(ValueError):
            attach(dict(self.daily, env='adx-jiuwen'), [trace])
        for bad in (dict(stage='PRIVATE'), dict(offset_ns=-1), dict(duration_ns=True), dict(text='PRIVATE')):
            t = dict(trace, events=[dict(trace['events'][0], **bad)])
            with self.assertRaises(ValueError):
                attach(self.daily, [t])
