"""Read selected LiteLLM rows and report only allowlisted timing metadata."""
import importlib.util
import json
import math
import os
import re
import sys
from datetime import datetime, time, timedelta, timezone
from pathlib import Path


SHANGHAI = timezone(timedelta(hours=8))
REQUEST_ID = re.compile(r'^[0-9a-fA-F-]{16,64}$')


def load_collector():
    scripts = Path(__file__).resolve().parent
    sys.path.insert(0, str(scripts))
    spec = importlib.util.spec_from_file_location(
        'production_model_history', scripts / 'collect-production-model-history.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def elapsed_ms(start, end, collector):
    start_dt = collector.parse_dt(start)
    end_dt = collector.parse_dt(end)
    if not start_dt or not end_dt or end_dt < start_dt:
        return None
    return round((end_dt - start_dt).total_seconds() * 1000, 1)


def safe_count(value):
    return value if type(value) is int and value >= 0 else None


def safe_duration(value):
    if isinstance(value, bool):
        return None
    try:
        value = float(value)
    except (TypeError, ValueError):
        return None
    return round(value, 1) if math.isfinite(value) and value >= 0 else None


def target_list(value):
    targets = []
    for raw in value.split(','):
        date_text, separator, request_id = raw.strip().partition(':')
        if not separator or not REQUEST_ID.fullmatch(request_id):
            raise ValueError('Each target must be YYYY-MM-DDTHH-MM:request_id')
        at = datetime.strptime(date_text, '%Y-%m-%dT%H-%M').replace(tzinfo=SHANGHAI)
        target = (at, request_id)
        if target not in targets:
            targets.append(target)
    if not targets or len(targets) > 5:
        raise ValueError('Provide between one and five request targets')
    return targets


def safe_row(row, collector):
    metadata = row.get('metadata') if isinstance(row.get('metadata'), dict) else {}
    start = row.get('startTime')
    first = row.get('completionStartTime')
    end = row.get('endTime')
    spend = metadata.get('spend_logs_metadata')
    return {
        'request_id': row.get('request_id'),
        'litellm_call_id': metadata.get('litellm_call_id'),
        'model': row.get('model'),
        'start_time': start,
        'first_token_time': first,
        'end_time': end,
        'duration_ms': safe_duration(row.get('request_duration_ms')),
        'status': str(row.get('status') or ''),
        'stream': collector.stream_state(row),
        'prompt_tokens': safe_count(row.get('prompt_tokens')),
        'completion_tokens': safe_count(row.get('completion_tokens')),
        'ttft_ms': elapsed_ms(start, first, collector),
        'after_first_token_ms': elapsed_ms(first, end, collector),
        'metadata_field_names': sorted(str(key) for key in metadata),
        'spend_metadata_field_names': sorted(str(key) for key in spend) if isinstance(spend, dict) else [],
    }


def main():
    key = os.environ['PRODUCTION_GATEWAY_KEY']
    collector = load_collector()
    output = []
    for at, request_id in target_list(sys.argv[1]):
        start = (at - timedelta(minutes=10)).astimezone(timezone.utc)
        end = (at + timedelta(minutes=10)).astimezone(timezone.utc)
        print(json.dumps({'query_start': start.isoformat(), 'query_end': end.isoformat()}), flush=True)
        rows = collector.fetch_rows(key, start, end)
        matches = []
        for row in rows:
            metadata = row.get('metadata') if isinstance(row.get('metadata'), dict) else {}
            if row.get('request_id') == request_id or metadata.get('litellm_call_id') == request_id:
                matches.append(safe_row(row, collector))
        output.append({'date': at.date().isoformat(), 'found': len(matches) == 1,
                       'match_count': len(matches), 'request': matches[0] if len(matches) == 1 else None})
    print(json.dumps(output, ensure_ascii=False, sort_keys=True))


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        # Error messages may contain upstream details; expose only the class.
        print(json.dumps({'diagnostic_error': type(error).__name__}))
        raise SystemExit(1)

