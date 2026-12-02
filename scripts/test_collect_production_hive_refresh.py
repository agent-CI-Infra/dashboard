import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('hive_refresh', Path(__file__).with_name('collect-production-hive-metrics.py'))
refresh = importlib.util.module_from_spec(spec)
spec.loader.exec_module(refresh)


class IndependentHiveRefresh(unittest.TestCase):
    def test_legacy_logs_are_never_read_or_required(self):
        previous = {'schema': 'digitalmate/env-request-latency-daily@1', 'env': 'adx-jiuwen',
                    'generated_at': 'old', 'days': [{'date': '2026-11-24'}]}
        hive = {'schema': 'digitalmate/hive-daily@1', 'start': '2026-11-03', 'today': '2026-12-02',
                'observed_at': '2026-12-02T10:00:00Z', 'coverage': {'expected': 1, 'read': 1},
                'days': [{'date': '2026-12-02', 'counts': {'failure_attempts': 69}}]}
        with patch.object(refresh.sfs, 'select_workspaces', return_value=(['w-' + 'a' * 64], 1, {})), \
             patch.object(refresh.sfs, 'ssh_operation', return_value=hive), \
             patch.object(refresh.sfs.collector, 'collect_workspaces', side_effect=AssertionError('legacy read')):
            result = refresh.refresh(previous)
        self.assertEqual(result['days'], previous['days'])
        self.assertEqual(result['generated_at'], 'old')
        self.assertEqual(result['hive_daily']['days'][0]['counts']['failure_attempts'], 69)
        self.assertNotIn('hive_daily', previous)

    def test_independent_database_coverage_gate_still_rejects_partial_reads(self):
        previous = {'schema': 'digitalmate/env-request-latency-daily@1', 'env': 'adx-jiuwen'}
        with patch.object(refresh.sfs, 'select_workspaces', return_value=(['w-' + 'a' * 64], 1, {})), \
             patch.object(refresh.sfs, 'ssh_operation', return_value={'coverage': {'expected': 1, 'read': 0}}):
            with self.assertRaisesRegex(RuntimeError, 'Hive SFS coverage below 95%'):
                refresh.refresh(previous)

    def test_test7_seed_is_rejected(self):
        with self.assertRaisesRegex(ValueError, 'invalid production seed'):
            refresh.refresh({'schema': 'digitalmate/env-request-latency-daily@1', 'env': 'adx-jiuwen-test-7'})

    def test_unresolved_bindings_cannot_shrink_the_coverage_denominator(self):
        previous = {'schema': 'digitalmate/env-request-latency-daily@1', 'env': 'adx-jiuwen',
                    'hive_daily': {'observed_at': 'prior'}}
        with patch.object(refresh.sfs, 'select_workspaces', return_value=(['w-' + 'a' * 64], 100, {'missing_current_environment': 99})), \
             patch.object(refresh.sfs, 'ssh_operation', return_value={'coverage': {'expected': 1, 'read': 1}}):
            with self.assertRaisesRegex(RuntimeError, 'Hive SFS coverage below 95%'):
                refresh.refresh(previous)
        self.assertEqual(previous['hive_daily'], {'observed_at': 'prior'})

    def test_invalid_binding_counts_are_rejected(self):
        for binding_count in (0, -1, True, None, '1'):
            with self.subTest(binding_count=binding_count), \
                 patch.object(refresh.sfs, 'ssh_operation', return_value={'coverage': {'expected': 1, 'read': 1}}):
                with self.assertRaisesRegex(RuntimeError, 'Hive SFS coverage below 95%'):
                    refresh.sfs.collect_hive_streams(['w-' + 'a' * 64], binding_count, {})


if __name__ == '__main__':
    unittest.main()
