"""Collect DigitalMate v0.1.14+ cloud reply TTFT observations from SFS workspaces.

Reads `<workspace>/workswarm/reply-ttft-YYYY-MM-DD.jsonl` produced by
`dm_performance_metrics.cloud_observations.CloudMetricsSink` (`event="reply_ttft"`).
Implements the collector contract in DigitalMate `reply-timing.md` (RTM-D4 / RTM-C4):
- Read only `event == "reply_ttft"` with `v == 1`.
- Preserve `quick_reply` (`user_input`), `normal_reply_bee` (`bee_run`), and
  `final_reply` (`bee_run`) separately.
- Deduplicate by `(workspace, sample_id)`: prefer `observed` over non-observed
  replays, and keep the smallest valid `ttft_ms` for repeated valid records.
- Bucket valid samples by `start_t` in Asia/Shanghai (UTC+8).
- Track `missing_source`, `missing_start`, `invalid_clock`, and workspace coverage
  separately without turning missing observations into zero durations.
"""
import collections
import datetime as dt
import json
import math
from pathlib import Path
import re

REPLY_TTFT_SCHEMA = 'digitalmate/reply-ttft-daily@1'
REPLY_TTFT_TZ = dt.timezone(dt.timedelta(hours=8))
REPLY_TTFT_DAYS = 30
REPLY_TTFT_METRICS = ('quick_reply', 'normal_reply_bee', 'final_reply')
REPLY_TTFT_UNITS = {
    'quick_reply': 'user_input',
    'normal_reply_bee': 'bee_run',
    'final_reply': 'bee_run',
}
REPLY_TTFT_MAX_MS = 24 * 60 * 60 * 1000
REPLY_TTFT_FILE_BYTES = 8 * 1024 * 1024
REPLY_TTFT_WORKSPACE_BYTES = 32 * 1024 * 1024
REPLY_TTFT_FILE_RE = re.compile(r'reply-ttft-(\d{4}-\d{2}-\d{2})\.jsonl')
TOOL_CALLS_FILE_RE = re.compile(r'tool-calls-(\d{4}-\d{2}-\d{2})\.jsonl')
ADMISSIONS_FILE_RE = re.compile(r'product-admissions-(\d{4}-\d{2}-\d{2})\.jsonl')
TURNS_FILE_RE = re.compile(r'product-turns-(\d{4}-\d{2}-\d{2})\.jsonl')
REPLY_TTFT_HASH_RE = re.compile(r'[0-9a-f]{64}')
BUILD_VERSION_RE = re.compile(r'[A-Za-z0-9._:/-]{1,128}')
UNKNOWN_VERSION = 'unknown'


def _record_version(row):
    """The cloud build stamped by DigitalMate (`build_version`); records from older builds are 'unknown'."""
    value = row.get('build_version') if isinstance(row, dict) else None
    return value if isinstance(value, str) and BUILD_VERSION_RE.fullmatch(value) else UNKNOWN_VERSION


def _finite_number(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    val = float(value)
    return val if math.isfinite(val) else None


def reply_ttft_bucket(values):
    """Exact nearest-rank daily percentiles plus mergeable 2%-wide log histogram."""
    ordered = sorted(values)
    n = len(ordered)
    bins = collections.Counter(-1001 if v == 0 else math.floor(math.log(v, 1.02)) for v in ordered)
    total = sum(ordered)
    return {
        'n': n,
        'sum_ms': round(total, 3),
        'mean_ms': round(total / n, 3) if n else None,
        'p50_ms': round(ordered[math.ceil(n * 0.5) - 1], 3) if n else None,
        'p95_ms': round(ordered[math.ceil(n * 0.95) - 1], 3) if n else None,
        'p99_ms': round(ordered[math.ceil(n * 0.99) - 1], 3) if n else None,
        'histogram': sorted(bins.items()),
    }


def _select_stream_files(workswarm_dir, pattern, *, min_utc_date, max_utc_date):
    """Return bounded, non-symlink JSONL files matching pattern within the UTC date window."""
    if workswarm_dir.is_symlink() or not workswarm_dir.is_dir():
        return [], False
    root_resolved = workswarm_dir.resolve()
    files = []
    partial = False
    workspace_bytes = 0
    for path in sorted(workswarm_dir.iterdir()):
        match = pattern.fullmatch(path.name)
        if not match:
            continue
        file_date = match.group(1)
        if file_date < min_utc_date or file_date > max_utc_date:
            continue
        if path.is_symlink() or not path.is_file():
            partial = True
            continue
        try:
            if path.resolve().parent != root_resolved:
                partial = True
                continue
            size = path.stat().st_size
        except OSError:
            partial = True
            continue
        if size > REPLY_TTFT_FILE_BYTES or workspace_bytes + size > REPLY_TTFT_WORKSPACE_BYTES:
            partial = True
            continue
        workspace_bytes += size
        files.append(path)
    return files, partial


def _select_reply_ttft_files(workswarm_dir, *, min_utc_date, max_utc_date):
    return _select_stream_files(workswarm_dir, REPLY_TTFT_FILE_RE,
                                min_utc_date=min_utc_date, max_utc_date=max_utc_date)


def _read_workspace_cloud_extras(workswarm_dir, *, low_s, high_s, min_utc_date, max_utc_date):
    """Read PR #3058 cloud observation streams (tool-calls, product-admissions, product-turns)."""
    tool_samples = collections.defaultdict(list)
    tool_status = collections.defaultdict(collections.Counter)
    admission_samples = collections.defaultdict(list)
    admission_dups = collections.Counter()
    home_resp_samples = collections.defaultdict(list)
    has_any = False

    tool_files, _ = _select_stream_files(workswarm_dir, TOOL_CALLS_FILE_RE,
                                         min_utc_date=min_utc_date, max_utc_date=max_utc_date)
    for path in tool_files:
        has_any = True
        try:
            with path.open('r', encoding='utf-8', errors='replace') as handle:
                for line in iter(lambda: handle.readline(65537), ''):
                    if len(line) > 65536 or '"result"' not in line:
                        continue
                    try:
                        row = json.loads(line)
                    except (ValueError, TypeError):
                        continue
                    if not isinstance(row, dict) or row.get('v') != 1 or row.get('event') != 'result':
                        continue
                    pairing = row.get('pairing')
                    ts = _finite_number(row.get('start_t')) or _finite_number(row.get('t'))
                    if ts is None or not low_s <= ts < high_s:
                        continue
                    date = dt.datetime.fromtimestamp(ts, REPLY_TTFT_TZ).date().isoformat()
                    if pairing == 'matched':
                        ms = _finite_number(row.get('ms'))
                        if ms is not None and 0.0 <= ms <= REPLY_TTFT_MAX_MS:
                            tool_samples[date].append(ms)
                            st = row.get('status') if row.get('status') in ('ok', 'error') else 'unknown'
                            tool_status[date][st] += 1
                    elif pairing in ('unmatched', 'ambiguous'):
                        tool_status[date][pairing] += 1
        except OSError:
            pass

    adm_files, _ = _select_stream_files(workswarm_dir, ADMISSIONS_FILE_RE,
                                        min_utc_date=min_utc_date, max_utc_date=max_utc_date)
    for path in adm_files:
        has_any = True
        try:
            with path.open('r', encoding='utf-8', errors='replace') as handle:
                for line in iter(lambda: handle.readline(65537), ''):
                    if len(line) > 65536 or '"product_admission"' not in line:
                        continue
                    try:
                        row = json.loads(line)
                    except (ValueError, TypeError):
                        continue
                    if not isinstance(row, dict) or row.get('v') != 1 or row.get('event') != 'product_admission':
                        continue
                    ts = _finite_number(row.get('start_t'))
                    ms = _finite_number(row.get('elapsed_ms'))
                    if ts is None or ms is None or not low_s <= ts < high_s or not 0.0 <= ms <= REPLY_TTFT_MAX_MS:
                        continue
                    date = dt.datetime.fromtimestamp(ts, REPLY_TTFT_TZ).date().isoformat()
                    admission_samples[date].append(ms)
                    if row.get('duplicate') is True:
                        admission_dups[date] += 1
        except OSError:
            pass

    turn_files, _ = _select_stream_files(workswarm_dir, TURNS_FILE_RE,
                                         min_utc_date=min_utc_date, max_utc_date=max_utc_date)
    for path in turn_files:
        has_any = True
        try:
            with path.open('r', encoding='utf-8', errors='replace') as handle:
                for line in iter(lambda: handle.readline(65537), ''):
                    if len(line) > 65536 or '"hive.home.response"' not in line:
                        continue
                    try:
                        row = json.loads(line)
                    except (ValueError, TypeError):
                        continue
                    if not isinstance(row, dict) or row.get('v') != 1 or row.get('event') != 'product_turn':
                        continue
                    ts = _finite_number(row.get('start_t'))
                    steps = row.get('steps')
                    if ts is None or not low_s <= ts < high_s or not isinstance(steps, list):
                        continue
                    date = dt.datetime.fromtimestamp(ts, REPLY_TTFT_TZ).date().isoformat()
                    for step in steps:
                        if isinstance(step, dict) and step.get('name') == 'hive.home.response':
                            ms = _finite_number(step.get('ms'))
                            if ms is not None and 0.0 <= ms <= REPLY_TTFT_MAX_MS:
                                home_resp_samples[date].append(ms)
                                break
        except OSError:
            pass

    if not has_any:
        return None
    return {
        'tool_samples': tool_samples,
        'tool_status': tool_status,
        'admission_samples': admission_samples,
        'admission_dups': admission_dups,
        'home_resp_samples': home_resp_samples,
    }


def _read_workspace_reply_ttft(workswarm_dir, *, low_s, high_s, min_utc_date, max_utc_date):
    files, partial = _select_reply_ttft_files(
        workswarm_dir, min_utc_date=min_utc_date, max_utc_date=max_utc_date
    )
    if not files:
        return None, partial
    # Deduplicate by sample_id within this workspace:
    # observed beats non-observed; smallest ttft_ms wins among valid observed records.
    observed = {}
    non_observed = {}
    for path in files:
        try:
            with path.open('r', encoding='utf-8', errors='replace') as handle:
                for line in iter(lambda: handle.readline(65537), ''):
                    if len(line) > 65536 or '"reply_ttft"' not in line:
                        continue
                    try:
                        row = json.loads(line)
                    except (ValueError, TypeError):
                        continue
                    if not isinstance(row, dict) or row.get('v') != 1 or row.get('event') != 'reply_ttft':
                        continue
                    metric = row.get('metric')
                    sample_id = row.get('sample_id')
                    status = row.get('status')
                    if (metric not in REPLY_TTFT_METRICS
                            or not isinstance(sample_id, str)
                            or not REPLY_TTFT_HASH_RE.fullmatch(sample_id)):
                        continue
                    expected_unit = REPLY_TTFT_UNITS[metric]
                    unit = row.get('sample_unit')
                    if unit is not None and unit != expected_unit:
                        continue
                    if status == 'observed':
                        start_t = _finite_number(row.get('start_t'))
                        ttft_ms = _finite_number(row.get('ttft_ms'))
                        if ttft_ms is None:
                            ttft_ms = _finite_number(row.get('elapsed_ms'))
                        if (start_t is None or ttft_ms is None
                                or not low_s <= start_t < high_s
                                or not 0.0 <= ttft_ms <= REPLY_TTFT_MAX_MS):
                            non_observed.setdefault(sample_id, (metric, 'invalid_clock'))
                            continue
                        prev = observed.get(sample_id)
                        if prev is None or ttft_ms < prev[2]:
                            observed[sample_id] = (metric, start_t, ttft_ms, _record_version(row))
                        non_observed.pop(sample_id, None)
                    elif status in ('missing_source', 'missing_start', 'invalid_clock'):
                        if sample_id not in observed:
                            non_observed.setdefault(sample_id, (metric, status))
        except OSError:
            partial = True
    return {'observed': observed, 'non_observed': non_observed}, partial


def collect_reply_ttft_daily(names, path_for, *, now=None):
    """Aggregate reply-ttft observations across selected production workspaces."""
    now = (now or dt.datetime.now(dt.timezone.utc)).astimezone(dt.timezone.utc)
    today = now.astimezone(REPLY_TTFT_TZ).date()
    start_day = today - dt.timedelta(days=REPLY_TTFT_DAYS - 1)
    low_s = dt.datetime.combine(start_day, dt.time.min, REPLY_TTFT_TZ).timestamp()
    high_s = now.timestamp() + 1.0
    # Writer rotates files by UTC date; pad +/-1 day to cover Asia/Shanghai boundaries.
    min_utc_date = (start_day - dt.timedelta(days=1)).isoformat()
    max_utc_date = (today + dt.timedelta(days=1)).isoformat()

    days = collections.defaultdict(lambda: {
        'samples': collections.defaultdict(list),
        'by_version': collections.defaultdict(lambda: collections.defaultdict(list)),
        'tool_samples': [],
        'tool_status': collections.Counter(),
        'admission_samples': [],
        'admission_dups': 0,
        'home_resp_samples': [],
        'workspaces': set(),
    })
    status_counts = collections.Counter()
    coverage = {
        'expected': len(names),
        'read': 0,
        'with_reply_ttft': 0,
        'with_cloud_extras': 0,
        'missing': 0,
        'incomplete': 0,
    }

    for name in names:
        try:
            workswarm_dir = path_for(name, 'workswarm')
        except Exception:
            coverage['incomplete'] += 1
            continue
        if not workswarm_dir.exists():
            coverage['missing'] += 1
            continue
        result, partial = _read_workspace_reply_ttft(
            workswarm_dir, low_s=low_s, high_s=high_s,
            min_utc_date=min_utc_date, max_utc_date=max_utc_date,
        )
        extras = _read_workspace_cloud_extras(
            workswarm_dir, low_s=low_s, high_s=high_s,
            min_utc_date=min_utc_date, max_utc_date=max_utc_date,
        )
        if partial:
            coverage['incomplete'] += 1
        else:
            coverage['read'] += 1
        if result is not None:
            coverage['with_reply_ttft'] += 1
            for _sample_id, (metric, start_t, ttft_ms, version) in result['observed'].items():
                date = dt.datetime.fromtimestamp(start_t, REPLY_TTFT_TZ).date().isoformat()
                day = days[date]
                day['samples'][metric].append(ttft_ms)
                day['by_version'][version][metric].append(ttft_ms)
                day['workspaces'].add(name)
            for _sample_id, (_metric, status) in result['non_observed'].items():
                status_counts[status] += 1
        if extras is not None:
            coverage['with_cloud_extras'] += 1
            for date, vals in extras['tool_samples'].items():
                days[date]['tool_samples'].extend(vals)
                days[date]['workspaces'].add(name)
            for date, counts in extras['tool_status'].items():
                days[date]['tool_status'].update(counts)
            for date, vals in extras['admission_samples'].items():
                days[date]['admission_samples'].extend(vals)
                days[date]['workspaces'].add(name)
            for date, dups in extras['admission_dups'].items():
                days[date]['admission_dups'] += dups
            for date, vals in extras['home_resp_samples'].items():
                days[date]['home_resp_samples'].extend(vals)
                days[date]['workspaces'].add(name)

    rows = []
    for date, day in sorted(days.items()):
        tool_bucket = reply_ttft_bucket(day['tool_samples'])
        tool_bucket['status'] = dict(day['tool_status'])
        adm_bucket = reply_ttft_bucket(day['admission_samples'])
        adm_bucket['duplicates'] = day['admission_dups']
        rows.append({
            'date': date,
            'observed_at': now.isoformat(),
            'partial': date == today.isoformat() or coverage['incomplete'] > 0,
            'active_workspaces': len(day['workspaces']),
            'metrics': {
                metric: reply_ttft_bucket(day['samples'][metric])
                for metric in REPLY_TTFT_METRICS
            },
            # Samples per deployed cloud build ('unknown' = produced before build stamping).
            'build_versions': {
                version: sum(len(values) for values in per_metric.values())
                for version, per_metric in sorted(day['by_version'].items())
            },
            'metrics_by_version': {
                version: {metric: reply_ttft_bucket(per_metric[metric]) for metric in REPLY_TTFT_METRICS}
                for version, per_metric in sorted(day['by_version'].items())
            },
            'cloud_observations': {
                'tool_calls': tool_bucket,
                'product_admissions': adm_bucket,
                'home_response': reply_ttft_bucket(day['home_resp_samples']),
            },
        })

    return {
        'schema': REPLY_TTFT_SCHEMA,
        'timezone': 'Asia/Shanghai',
        'observed_at': now.isoformat(),
        'source': 'production_sfs_reply_ttft',
        'sample_units': dict(REPLY_TTFT_UNITS),
        'coverage': coverage,
        'non_observed': {
            key: status_counts.get(key, 0)
            for key in ('missing_source', 'missing_start', 'invalid_clock')
        },
        'days': rows,
    }


def _row_total_samples(row):
    metrics = row.get('metrics') if isinstance(row, dict) else None
    if not isinstance(metrics, dict):
        return 0
    return sum((metrics.get(m) or {}).get('n', 0) for m in REPLY_TTFT_METRICS)


def retain_reply_ttft_daily(previous, current):
    """Retain up to 30 Shanghai days; keep larger historical cohorts across rotation."""
    if not isinstance(current, dict) or current.get('schema') != REPLY_TTFT_SCHEMA:
        return current
    if not isinstance(previous, dict) or previous.get('schema') != REPLY_TTFT_SCHEMA:
        return current
    merged = {}
    for row in previous.get('days') or []:
        if isinstance(row, dict) and isinstance(row.get('date'), str):
            merged[row['date']] = dict(row)
    for row in current.get('days') or []:
        if not isinstance(row, dict) or not isinstance(row.get('date'), str):
            continue
        date = row['date']
        prev = merged.get(date)
        if prev is not None and _row_total_samples(prev) > _row_total_samples(row):
            retained = dict(prev)
            retained['retained'] = True
            merged[date] = retained
        else:
            merged[date] = dict(row)
    ordered = [merged[d] for d in sorted(merged.keys())[-REPLY_TTFT_DAYS:]]
    return {**current, 'days': ordered}
