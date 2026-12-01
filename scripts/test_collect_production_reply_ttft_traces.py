"""Unit tests for DigitalMate v0.1.14+ reply-ttft SFS collector."""
import datetime as dt
import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import production_reply_ttft as mod


def _h(text):
    return hashlib.sha256(text.encode('utf-8')).hexdigest()


def _record(metric, sample_key, *, start_t, ttft_ms=None, status='observed', sample_unit=None):
    return {
        'v': 1,
        'event': 'reply_ttft',
        'measurement': 'ttft',
        'metric': metric,
        'sample_id': _h(f'{metric}:{sample_key}'),
        'start_t': start_t,
        't': (start_t or 0) + ((ttft_ms or 0) / 1000.0),
        'ttft_ms': ttft_ms,
        'elapsed_ms': ttft_ms,
        'status': status,
        'clock': 'monotonic',
        'sample_unit': sample_unit or mod.REPLY_TTFT_UNITS[metric],
    }


class TestProductionReplyTtft(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.now = dt.datetime(2026, 12, 1, 10, 0, 0, tzinfo=dt.timezone.utc)  # 18:00 CST

    def tearDown(self):
        self.tmp.cleanup()

    def _path_for(self, name, rel):
        return self.root / name / rel

    def _write_jsonl(self, ws, filename, rows):
        target = self.root / ws / 'workswarm' / filename
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text('\n'.join(json.dumps(r) for r in rows) + '\n', encoding='utf-8')

    def test_collects_three_metrics_dedups_and_buckets_shanghai(self):
        # 2026-11-30 16:30 UTC == 2026-12-01 00:30 Asia/Shanghai (cross-midnight UTC vs CST)
        ts_cst_dec1 = dt.datetime(2026, 11, 30, 16, 30, 0, tzinfo=dt.timezone.utc).timestamp()
        ts_cst_nov30 = dt.datetime(2026, 11, 30, 15, 0, 0, tzinfo=dt.timezone.utc).timestamp()

        self._write_jsonl('w-1', 'reply-ttft-2026-11-30.jsonl', [
            # Non reply_ttft event must be ignored
            {'v': 1, 'event': 'reply_start', 'message_hash': _h('m1'), 'start_t': ts_cst_dec1},
            # quick_reply with duplicate: observed beats missing_start; smaller ttft_ms wins
            _record('quick_reply', 'm1', start_t=None, ttft_ms=None, status='missing_start'),
            _record('quick_reply', 'm1', start_t=ts_cst_dec1, ttft_ms=1450.5),
            _record('quick_reply', 'm1', start_t=ts_cst_dec1, ttft_ms=1200.25),
            # normal_reply_bee and final_reply on Dec 1 CST
            _record('normal_reply_bee', 'r1', start_t=ts_cst_dec1, ttft_ms=6500.0),
            _record('final_reply', 'r1', start_t=ts_cst_dec1, ttft_ms=18200.0),
            # Sample on Nov 30 CST
            _record('quick_reply', 'm0', start_t=ts_cst_nov30, ttft_ms=900.0),
            # Non-observed coverage facts
            _record('normal_reply_bee', 'r_missing', start_t=None, ttft_ms=None, status='missing_source'),
            _record('final_reply', 'r_bad_clock', start_t=ts_cst_dec1, ttft_ms=-5.0, status='observed'),
        ])
        # Second workspace with no reply-ttft files yet
        (self.root / 'w-2' / 'workswarm').mkdir(parents=True, exist_ok=True)

        doc = mod.collect_reply_ttft_daily(['w-1', 'w-2', 'w-missing'], self._path_for, now=self.now)
        self.assertEqual(doc['schema'], mod.REPLY_TTFT_SCHEMA)
        self.assertEqual(doc['coverage']['expected'], 3)
        self.assertEqual(doc['coverage']['read'], 2)
        self.assertEqual(doc['coverage']['with_reply_ttft'], 1)
        self.assertEqual(doc['coverage']['missing'], 1)
        self.assertEqual(doc['non_observed']['missing_source'], 1)
        self.assertEqual(doc['non_observed']['missing_start'], 0)
        self.assertEqual(doc['non_observed']['invalid_clock'], 1)

        by_date = {d['date']: d for d in doc['days']}
        self.assertIn('2026-11-30', by_date)
        self.assertIn('2026-12-01', by_date)
        dec1 = by_date['2026-12-01']['metrics']
        self.assertEqual(dec1['quick_reply']['n'], 1)
        self.assertEqual(dec1['quick_reply']['mean_ms'], 1200.25)
        self.assertEqual(dec1['normal_reply_bee']['n'], 1)
        self.assertEqual(dec1['normal_reply_bee']['mean_ms'], 6500.0)
        self.assertEqual(dec1['final_reply']['n'], 1)
        self.assertEqual(dec1['final_reply']['mean_ms'], 18200.0)

    def test_retain_preserves_larger_historical_cohort(self):
        prev = {
            'schema': mod.REPLY_TTFT_SCHEMA,
            'days': [{
                'date': '2026-11-29',
                'observed_at': '2026-11-29T16:00:00+00:00',
                'partial': False,
                'metrics': {
                    'quick_reply': mod.reply_ttft_bucket([1000.0, 1200.0, 1400.0]),
                    'normal_reply_bee': mod.reply_ttft_bucket([]),
                    'final_reply': mod.reply_ttft_bucket([]),
                },
            }],
        }
        curr = {
            'schema': mod.REPLY_TTFT_SCHEMA,
            'days': [{
                'date': '2026-11-29',
                'observed_at': '2026-12-01T10:00:00+00:00',
                'partial': False,
                'metrics': {
                    'quick_reply': mod.reply_ttft_bucket([1100.0]),
                    'normal_reply_bee': mod.reply_ttft_bucket([]),
                    'final_reply': mod.reply_ttft_bucket([]),
                },
            }],
        }
        merged = mod.retain_reply_ttft_daily(prev, curr)
        self.assertEqual(merged['days'][0]['metrics']['quick_reply']['n'], 3)
        self.assertTrue(merged['days'][0]['retained'])

    def test_collects_pr3058_tool_calls_admissions_and_home_response(self):
        ts = dt.datetime(2026, 12, 1, 2, 0, 0, tzinfo=dt.timezone.utc).timestamp()
        self._write_jsonl('w-1', 'tool-calls-2026-12-01.jsonl', [
            {'v': 1, 'event': 'result', 'pairing': 'matched', 'start_t': ts, 'ms': 320.5, 'status': 'ok'},
            {'v': 1, 'event': 'result', 'pairing': 'matched', 'start_t': ts, 'ms': 810.0, 'status': 'error'},
            {'v': 1, 'event': 'result', 'pairing': 'unmatched', 't': ts},
        ])
        self._write_jsonl('w-1', 'product-admissions-2026-12-01.jsonl', [
            {'v': 1, 'event': 'product_admission', 'start_t': ts, 'elapsed_ms': 12.0, 'duplicate': False},
            {'v': 1, 'event': 'product_admission', 'start_t': ts, 'elapsed_ms': 4.0, 'duplicate': True},
        ])
        self._write_jsonl('w-1', 'product-turns-2026-12-01.jsonl', [
            {'v': 1, 'event': 'product_turn', 'start_t': ts,
             'steps': [{'name': 'hive.home.response', 'start_ms': 0, 'ms': 1850.0, 'timeout': False}]},
        ])
        doc = mod.collect_reply_ttft_daily(['w-1'], self._path_for, now=self.now)
        self.assertEqual(doc['coverage']['with_cloud_extras'], 1)
        obs = doc['days'][0]['cloud_observations']
        self.assertEqual(obs['tool_calls']['n'], 2)
        self.assertEqual(obs['tool_calls']['status']['ok'], 1)
        self.assertEqual(obs['tool_calls']['status']['error'], 1)
        self.assertEqual(obs['tool_calls']['status']['unmatched'], 1)
        self.assertEqual(obs['product_admissions']['n'], 2)
        self.assertEqual(obs['product_admissions']['duplicates'], 1)
        self.assertEqual(obs['home_response']['n'], 1)
        self.assertEqual(obs['home_response']['mean_ms'], 1850.0)

    def test_groups_samples_by_stamped_cloud_build_version(self):
        ts = dt.datetime(2026, 12, 1, 2, 0, 0, tzinfo=dt.timezone.utc).timestamp()
        new = _record('quick_reply', 'm-new', start_t=ts, ttft_ms=900.0)
        new['build_version'] = 'a12a11422087'
        old = _record('quick_reply', 'm-old', start_t=ts, ttft_ms=1500.0)
        bad = _record('final_reply', 'r-bad', start_t=ts, ttft_ms=9000.0)
        bad['build_version'] = 'has spaces <script>'
        self._write_jsonl('w-1', 'reply-ttft-2026-12-01.jsonl', [new, old, bad])
        doc = mod.collect_reply_ttft_daily(['w-1'], self._path_for, now=self.now)
        day = doc['days'][0]
        self.assertEqual(day['build_versions'], {'a12a11422087': 1, 'unknown': 2})
        self.assertEqual(day['metrics_by_version']['a12a11422087']['quick_reply']['mean_ms'], 900.0)
        self.assertEqual(day['metrics_by_version']['unknown']['final_reply']['n'], 1)


if __name__ == '__main__':
    unittest.main()
