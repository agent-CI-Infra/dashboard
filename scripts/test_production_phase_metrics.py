import unittest

from production_phase_metrics import host_text_phases, reader_source, refresh_status


class PhaseTests(unittest.TestCase):
    def setUp(self):
        self.event = dict(event_type='digitalmate_hive_model_call', source='host_api',
                          stream=True, host_first_text_ms=0, first_delta_ms=901, text='PRIVATE')

    def test_only_real_streaming_first_text_and_zero(self):
        self.assertEqual(host_text_phases(self.event, 200),
                         [dict(name='profile.host_first_text', start_ms=0, duration_ms=0)])
        for bad in [None, -1, 201, 0.1, True, '1']:
            self.assertEqual(host_text_phases(dict(self.event, host_first_text_ms=bad), 200), [])
        for bad in [dict(stream=False), dict(source='other'), dict(event_type='other')]:
            self.assertEqual(host_text_phases(dict(self.event, **bad), 200), [])
        self.event.pop('host_first_text_ms')
        self.assertEqual(host_text_phases(self.event, 200), [])

    def test_preserves_original_phase_and_refuses_reader_drift(self):
        original = """def profile_project(raw, phase, duration):
    return {'phases': [] if duration is None else [{'name': phase, 'start_ms': 0, 'duration_ms': duration}]}
"""
        space = {}
        transformed = reader_source(original)
        exec(transformed, space)
        row = space['profile_project'](self.event, 'profile.model.normal', 200)
        self.assertEqual([p['duration_ms'] for p in row['phases']], [200, 0])
        self.assertNotIn('PRIVATE', str(row))
        with self.assertRaises(ValueError):
            reader_source(transformed)
        with self.assertRaises(ValueError):
            reader_source('')

    def test_inventory_failure_cannot_date_a_retained_snapshot_as_fresh(self):
        doc = dict(schema='digitalmate/production-request-analysis@1', env='adx-jiuwen',
                   observed_at='2026-12-15T00:00:00+00:00')
        self.assertEqual(refresh_status(doc, doc, True), dict(state='retained', reason='inventory_503'))
        self.assertEqual(refresh_status(doc, doc)['state'], 'retained')
        self.assertEqual(refresh_status(doc, dict(doc, observed_at='2026-12-14T00:00:00Z'), True)['state'], 'updated')
        with self.assertRaises(ValueError):
            refresh_status(dict(doc, env='adx-jiuwen-test-7'), doc)

    def test_isolated_staging_records_only_binding_503_and_propagates_errors(self):
        import hashlib
        from pathlib import Path
        import tempfile
        import urllib.error
        from production_phase_metrics import stage_readers

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / 'builders').mkdir()
            (root / 'collectors').mkdir()
            files = {'builders/build_production_metrics.py': 'COLLECTORS_DIR = SCRIPTS_DIR / "collectors"',
                     'collectors/production_profile_events.py': """def profile_project(raw, phase, duration):
    return {'phases': [] if duration is None else [{'name': phase, 'start_ms': 0, 'duration_ms': duration}]}
""", 'collectors/production_sfs_api.py': """from pathlib import Path
import urllib.error
def call(action, status):
    if status:
        raise urllib.error.HTTPError('sfs-ssh://production/' + action, status,
                                     'failure', None, None)
"""}
            for path, content in files.items():
                (root / path).write_bytes(content.encode())
            profile = root / 'collectors/production_profile_events.py'
            profile.chmod(0o444)
            hashes = [hashlib.sha256(s.encode()).hexdigest() for s in files.values()]
            with self.assertRaises(ValueError):
                stage_readers(root, root / 'wrong', hashes[::-1])
            work = root / 'correct'
            stage_readers(root, work, hashes)
            self.assertFalse(profile.stat().st_mode & 0o200)
            self.assertTrue((work / 'collectors' / profile.name).stat().st_mode & 0o200)
            profile.chmod(0o644)
            api = work / 'collectors/production_sfs_api.py'
            space = {'__file__': str(api)}
            exec(api.read_text(encoding='utf-8'), space)
            for name, status in [('other', 503), ('bindings', 401), ('bindings', 503)]:
                with self.assertRaises(urllib.error.HTTPError) as error:
                    space['call'](name, status)
                self.assertEqual(error.exception.code, status)
                self.assertEqual((work / '.inventory-503').exists(), name == 'bindings' and status == 503)
            for path, content in files.items():
                self.assertEqual((root / path).read_bytes(), content.encode())
