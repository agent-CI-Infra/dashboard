import contextlib
import io
import json
import unittest
import tempfile
from pathlib import Path
import urllib.error
from unittest.mock import patch

import production_sfs_api as api
import production_telemetry_inspection as inspection


class SfsApiTests(unittest.TestCase):
    def remote(self, payload, opener):
        output = io.StringIO()
        with patch('sys.stdin', io.StringIO(json.dumps(payload))), \
                patch('urllib.request.build_opener', return_value=opener), \
                contextlib.redirect_stdout(output):
            exec(compile(api.REMOTE, '<remote-api>', 'exec'), {})
        return json.loads(output.getvalue())

    def test_binding_inventory_pages_and_excludes_unneeded_configuration(self):
        requests = []

        class Opener:
            def open(self, req, timeout):
                requests.append(req)
                page = {'items': [{'binding': {'scope': {'tenant': 'jiuwen'}, 'volumes': {},
                                               'secret_configuration': 'PRIVATE'}}]}
                if len(requests) == 1:
                    page['next_page_token'] = 'next'
                return io.BytesIO(json.dumps(page).encode())

        result = self.remote({'action': 'bindings', 'token': 'SECRET'}, Opener())
        self.assertTrue(result['ok'])
        self.assertEqual(len(result['data']), 2)
        self.assertNotIn('PRIVATE', json.dumps(result))
        self.assertTrue(all(r.full_url.startswith('http://adx-console/api/bindings?') for r in requests))
        self.assertIn('page_token=next', requests[1].full_url)

    def test_gateway_reads_only_the_fixed_service_and_path(self):
        requests = []

        class Opener:
            def open(self, req, timeout):
                requests.append(req)
                return io.BytesIO(b'{"data": [], "total": 0}')

        self.assertTrue(self.remote({'action': 'gateway_logs', 'token': 'SECRET',
                                     'params': {'page': 1}}, Opener())['ok'])
        self.assertEqual(requests[0].full_url, 'http://litellm:4000/spend/logs/ui?page=1')
        self.assertEqual(requests[0].get_method(), 'GET')
        self.assertFalse(self.remote({'action': 'gateway_logs', 'token': 'SECRET',
                                      'params': {'url': 'https://other-host'}}, Opener())['ok'])
        self.assertEqual(len(requests), 1)

    def test_error_bodies_and_credentials_are_never_returned(self):
        class Opener:
            def open(self, req, timeout):
                raise urllib.error.HTTPError(req.full_url, 401, 'SECRET', {}, io.BytesIO(b'PRIVATE'))

        result = self.remote({'action': 'bindings', 'token': 'SECRET'}, Opener())
        self.assertEqual(result, {'ok': False, 'status': 401})

    def test_remote_refuses_redirects(self):
        namespace = {}
        with patch('sys.stdin', io.StringIO('{"action":"invalid","token":"SECRET"}')), \
                contextlib.redirect_stdout(io.StringIO()):
            exec(compile(api.REMOTE, '<remote-api>', 'exec'), namespace)
        self.assertIsNone(namespace['NoRedirect']().redirect_request(None, None, 302, '', {}, 'https://other-host'))

    def test_transport_failure_never_falls_back_to_https(self):
        calls = []

        def operation(payload, **kwargs):
            calls.append(payload)
            return {'ok': False, 'status': 401, 'detail': 'PRIVATE'}

        with self.assertRaises(urllib.error.HTTPError) as error:
            api.binding_list('SECRET', operation=operation)
        self.assertEqual(error.exception.code, 401)
        self.assertNotIn('PRIVATE', str(error.exception))
        self.assertNotIn('SECRET', str(error.exception))
        self.assertEqual(len(calls), 1)

    def test_gateway_rejects_unexpected_api_paths(self):
        with self.assertRaises(ValueError):
            api.gateway_json('/key/generate', 'SECRET')


class InspectionTests(unittest.TestCase):
    def test_inspection_only_runs_for_explicit_manual_no_publication_validation(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'event.json'
            for event, value, expected in [('push', True, False), ('schedule', True, False),
                                            ('workflow_dispatch', False, False), ('workflow_dispatch', 'false', False),
                                            ('workflow_dispatch', True, True), ('workflow_dispatch', 'true', True)]:
                path.write_text(json.dumps({'inputs': {'validate_only': value}}), encoding='utf-8')
                with patch.dict('os.environ', {'GITHUB_EVENT_NAME': event, 'GITHUB_EVENT_PATH': str(path)}, clear=True):
                    self.assertEqual(inspection.manual_validation_requested(), expected)

    def test_unreadable_or_invalid_validation_event_does_not_enable_inspection(self):
        with patch.dict('os.environ', {'GITHUB_EVENT_NAME': 'workflow_dispatch'}, clear=True):
            self.assertFalse(inspection.manual_validation_requested())
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'event.json'
            path.write_text('invalid', encoding='utf-8')
            with patch.dict('os.environ', {'GITHUB_EVENT_NAME': 'workflow_dispatch', 'GITHUB_EVENT_PATH': str(path)}, clear=True):
                self.assertFalse(inspection.manual_validation_requested())

    def remote(self, pages):
        calls = []

        class Opener:
            def open(self, request, timeout):
                calls.append(request)
                return io.BytesIO(json.dumps(pages.pop(0)).encode())

        output = io.StringIO()
        with patch('sys.stdin', io.StringIO('{"token":"SECRET"}')), \
                patch('urllib.request.build_opener', return_value=Opener()), contextlib.redirect_stdout(output):
            exec(compile(inspection.REMOTE, '<inspection>', 'exec'), {})
        return json.loads(output.getvalue()), calls

    def binding(self, version=1, tenant='jiuwen'):
        return {'binding': {'scope': {'tenant': tenant, 'template': 'digitalmate',
                                     'template_ref': {'alias': 'production'}, 'binding_id': 'PRIVATE'},
                            'current': {'environment_id': 'PRIVATE', 'version': version}}}

    def test_scoped_weighted_projection_omits_credentials_and_template_contents(self):
        result, calls = self.remote([
            {'items': [self.binding(), self.binding(), self.binding(99, 'other')], 'next_page_token': 'next'},
            {'items': [self.binding(2)]},
            {'name': 'digitalmate', 'version': '1', 'template': {
                'env': {'API_KEY': 'PRIVATE', 'DIGITALMATE_NETWORK_METRICS_ENABLED': 'true',
                        'DIGITALMATE_WORKSPACE': '/data/state/digitalmate'},
                'volumes': [{'id': 'PRIVATE', 'source': {'storage_domain': 'sfs'}}],
                'mounts': [{'volume_id': 'PRIVATE', 'target': '/data/state'}]}},
            {'template': {'env': {'DIGITALMATE_NETWORK_METRICS_ENABLED': 'false',
                                 'DIGITALMATE_WORKSWARM_TRAJECTORY_ENABLED': 'true'}}},
        ])
        self.assertTrue(result['ok'])
        data = result['data']
        self.assertEqual(data['bindings'], 3)
        self.assertEqual(data['templates_read'], 2)
        self.assertEqual(data['flags']['network_metrics'], {'enabled': 2, 'disabled': 1})
        self.assertEqual(data['flags']['native_trajectory'], {'unset': 2, 'enabled': 1})
        self.assertEqual(data['workspace_mounts'], {'sfs_data_state': 2, 'not_confirmed': 1})
        self.assertNotIn('PRIVATE', json.dumps(result))
        self.assertNotIn('SECRET', json.dumps(result))
        self.assertTrue(all(r.get_method() == 'GET' and r.full_url.startswith('http://adx-console/api/') for r in calls))

    def test_invalid_version_never_becomes_an_arbitrary_url(self):
        result, calls = self.remote([{'items': [self.binding('https://other/private')]}])
        self.assertEqual(result, {'ok': False, 'status': 502})
        self.assertEqual(len(calls), 1)

    def test_pagination_cycles_fail_closed(self):
        result, calls = self.remote([{'items': [self.binding()], 'next_page_token': 'same'},
                                     {'items': [self.binding()], 'next_page_token': 'same'}])
        self.assertFalse(result['ok'])
        self.assertEqual(len(calls), 2)

    def test_template_mismatch_fails_closed(self):
        result, _ = self.remote([{'items': [self.binding()]}, {'name': 'other', 'template': {}}])
        self.assertEqual(result, {'ok': False, 'status': 502})



if __name__ == '__main__':
    unittest.main()
