import json
import unittest
from unittest.mock import Mock

from test7_performance import attach, checked, collect_check, summarize


class TestPerformance(unittest.TestCase):
    def setUp(self):
        scope = dict(workspace_id='PRIVATE_WORKSPACE', principal_id='PRIVATE_PRINCIPAL')
        self.key = dict(**scope, scope_id='PRIVATE_SCOPE', source_id='PRIVATE_PHONE',
                        operation_id='PRIVATE_OP', run_id='PRIVATE_CAPTURE',
                        observed_at='2026-12-14T20:00:00+08:00', server_source_id='a' * 32)
        point = lambda ns: dict(ns=ns, clock_id='PRIVATE_PHONE')
        self.span = dict(component='client', stage='tap_to_final_visible',
                         start=point(10000), end=point(22345000))
        self.client = dict(schema='dm-client-performance/v1', mode='trace',
                           run_id='PRIVATE_CAPTURE', source_id='PRIVATE_PHONE', scope_id='PRIVATE_SCOPE',
                           dropped_records=1, truncated=False, observations=[
                               dict(operation_id='PRIVATE_OP', kind='span', data=self.span),
                               dict(operation_id='unrelated', kind='span', data=self.span)])
        self.server = dict(**scope, schema='dm-server-performance/v1', mode='trace',
                           source_id='a' * 32, run_id='PRIVATE_CAPTURE',
                           capture=dict(conflicted_runs=[], losses={'PRIVATE_LOSS': 2}), batches=[],
                           observations=[
                               dict(**scope, operation_id='PRIVATE_OP', component='agent_service_delivery',
                                    stage='home_admission', outcome='accepted', status='admitted', run_id='R'),
                               dict(**scope, component='agent', stage='execute', run_id='R'),
                               dict(**scope, component='agent', stage='execute', run_id='X')])

    def test_scoped_counts_and_no_raw_fields(self):
        report = summarize(self.key, self.client, self.server)
        self.assertEqual(report['ms'], {'tap_to_final_visible': 22.335})
        self.assertEqual(report['server_facts'], 2)
        self.assertEqual(report['server_losses'], 2)
        self.assertEqual(report['observed_at'], '2026-12-14T12:00:00+00:00')
        self.assertNotIn('PRIVATE', json.dumps(report))
        self.assertEqual(checked(dict(report, extra='PRIVATE')), report)

    def test_explicit_client_only_check_never_claims_server_coverage(self):
        report = summarize(self.key, self.client)
        self.assertEqual(report['schema'], 'digitalmate/test7-client-check@1')
        self.assertNotIn('server_facts', checked(dict(report, server_facts=7)))
        self.client['truncated'] = True
        with self.assertRaises(ValueError):
            summarize(self.key, self.client)

    def test_mismatch_and_conflicting_links_fail_closed(self):
        for key in ('operation_id', 'source_id', 'scope_id', 'workspace_id', 'principal_id', 'run_id'):
            with self.subTest(key=key), self.assertRaises(ValueError):
                summarize({**self.key, key: 'other'}, self.client, self.server)
        self.server['observations'].append(dict(self.server['observations'][0], operation_id='other'))
        with self.assertRaises(ValueError):
            summarize(self.key, self.client, self.server)

    def test_import_while_legacy_sources_are_unreadable(self):
        baseline = dict(schema='digitalmate/env-request-latency-daily@1', env='adx-jiuwen-test-7',
                        generated_at='2026-12-04T08:26:09Z', days=[{'date': '2026-12-04'}],
                        retained_streams=['network'])
        sample = summarize(self.key, self.client)
        merged = attach(baseline, dict(sample, debug='PRIVATE'))
        self.assertNotIn('PRIVATE', json.dumps(merged))
        self.assertEqual(merged, {**baseline, 'performance_check': sample})
        with self.assertRaises(ValueError):
            attach(dict(baseline, env='adx-jiuwen'), sample)
        with self.assertRaises(ValueError):
            attach(baseline, dict(sample, ms={}))
        with self.assertRaises(ValueError):
            attach(baseline, self.client)

    def test_import_does_not_replace_newer_or_matched_evidence_with_baseline(self):
        baseline = dict(schema='digitalmate/env-request-latency-daily@1', env='adx-jiuwen-test-7', days=[])
        partial = summarize(self.key, self.client)
        full = summarize(self.key, self.client, self.server)
        daily = attach(attach(baseline, partial), full)
        self.assertEqual(daily['performance_check'], full)
        self.assertEqual(attach(daily, partial), daily)
        self.assertEqual(attach(daily, dict(partial, observed_at='2026-12-13T10:00:00Z')), daily)

    def test_invalid_clock_or_duration_is_not_reported(self):
        for value in (dict(clock_id='other', ns=30000), dict(clock_id='PRIVATE_PHONE', ns=2)):
            self.span['end'] = value
            with self.assertRaises(ValueError):
                summarize(self.key, self.client, self.server)

    def test_bounded_download_of_named_boot_only(self):
        api = Mock()
        api.bindings.return_value = [dict(binding=dict(parameters=dict(workspace='PRIVATE_WORKSPACE')))]
        body = json.dumps(self.server).encode()
        name = 'server-performance-' + 'a' * 32 + '.json'
        api.listing.return_value = [dict(name=name, type='file', size=len(body))]
        api.download.return_value = body
        self.assertEqual(collect_check(api, self.key, self.client)['server_facts'], 2)
        api.download.assert_called_once_with(api.query.return_value, 'request-performance/' + name, len(body))
        for bad in (dict(type='symlink', size=1), dict(type='file', size=2**24)):
            api.listing.return_value = [dict(name=name, **bad)]
            with self.assertRaises(ValueError):
                collect_check(api, self.key, self.client)
        api.download.assert_called_once()
