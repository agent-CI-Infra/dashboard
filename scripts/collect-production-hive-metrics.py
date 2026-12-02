"""Refresh aggregate Hive failures/timings without depending on legacy process logs."""
import importlib.util
import json
from pathlib import Path
import sys

from production_hive_metrics import retain_hive_daily
from production_reply_ttft import retain_reply_ttft_daily

spec = importlib.util.spec_from_file_location('independent_hive_sfs', Path(__file__).with_name('collect-production-sfs-traces.py'))
sfs = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sfs)


def refresh(previous):
    if previous.get('schema') != 'digitalmate/env-request-latency-daily@1' or previous.get('env') != 'adx-jiuwen':
        raise ValueError('invalid production seed')
    names, binding_count, errors = sfs.select_workspaces()
    streams = sfs.collect_hive_streams(names, binding_count, errors)
    result = dict(previous)
    result['hive_daily'] = retain_hive_daily(previous.get('hive_daily'), streams['hive_daily'])
    if 'reply_ttft_daily' in streams:
        result['reply_ttft_daily'] = retain_reply_ttft_daily(previous.get('reply_ttft_daily'), streams['reply_ttft_daily'])
    return result


if __name__ == '__main__':
    if len(sys.argv) != 2:
        raise SystemExit('usage: collect-production-hive-metrics.py METRICS')
    path = Path(sys.argv[1])
    result = refresh(json.loads(path.read_text(encoding='utf-8')))
    temporary = path.with_suffix('.hive-next.json')
    temporary.write_text(json.dumps(result, ensure_ascii=False, indent=1) + '\n', encoding='utf-8')
    temporary.replace(path)
    print('Independent production Hive aggregate refreshed; legacy log snapshot unchanged')
