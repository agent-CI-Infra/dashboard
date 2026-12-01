"""Content-free daily Hive timings, independent of the legacy stream-log clock."""
import collections
import contextlib
import datetime as dt
import json
import math
import re
import sqlite3
import time

HIVE_SCHEMA = 'digitalmate/hive-daily@1'
HIVE_REQUEST_SCHEMA = 'digitalmate/hive-request-lifecycle@1'
HIVE_TZ = dt.timezone(dt.timedelta(hours=8))
HIVE_DAYS = 30
HIVE_ROWS = 100_000
HIVE_SECONDS = 240
HIVE_METRICS = ('normal_claim', 'quick_commit', 'bee_queue_wait', 'bee_run_natural', 'bee_run_ended')
HIVE_COUNTS = ('user_inputs', 'runs_started', 'runs_unended', 'tasks_created', 'failure_attempts')
# Per-request lifecycle traces are sampled from the same Hive image as the
# daily aggregates. They are deliberately bounded: only the slowest completed
# runs in the recent trace window are published, and only lifecycle timestamps
# plus fixed labels leave the host.
HIVE_TRACE_DAYS = 7
HIVE_TRACE_LIMIT = 100
HIVE_TRACE_CANDIDATES = 5000
HIVE_TRACE_PER_WORKSPACE = 200
HIVE_TRACE_SECONDS = 120
HIVE_TRACE_JSON_BYTES = 2_000_000
HIVE_REQUEST_ID = re.compile(r'^digitalmate-[A-Za-z0-9_-]{1,128}$')
HIVE_RUN_ID = re.compile(r'^run_[0-9a-f]{32}$')


def hive_bucket(values):
    values = sorted(values)
    n = len(values)
    bins = collections.Counter(-1001 if value == 0 else math.floor(math.log(value, 1.02)) for value in values)
    return {'n': n, 'sum_ms': sum(values), 'histogram': sorted(bins.items()),
            'mean_ms': sum(values) / n if n else None,
            'p50_ms': values[math.ceil(n * .5) - 1] if n else None,
            'p95_ms': values[math.ceil(n * .95) - 1] if n else None}


def hive_day():
    return {'counts': collections.Counter(), 'run_states': collections.Counter(),
            'task_states': collections.Counter(), 'failure_kinds': collections.Counter(),
            'samples': collections.defaultdict(list), 'invalid_timestamps': 0}


def read_hive_image(local, start_ms, end_ms, request_limit=0):
    """Only a private, observed-stable copy may be opened with SQLite."""
    days = collections.defaultdict(hive_day)
    with contextlib.closing(sqlite3.connect(local.as_uri() + '?mode=ro', uri=True, timeout=1)) as con:
        con.row_factory = sqlite3.Row
        con.execute('PRAGMA query_only=ON')
        deadline = time.monotonic() + 15
        con.set_progress_handler(lambda: int(time.monotonic() > deadline), 10000)
        con.execute('BEGIN')
        if con.execute('PRAGMA quick_check').fetchone()[0] != 'ok':
            raise ValueError('invalid image')
        tables = {r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if 'dm_hive_inputs' not in tables:
            return {}, False, []

        def rows(sql):
            cursor = con.execute(sql, (start_ms, end_ms))
            for index, row in enumerate(cursor):
                if index >= HIVE_ROWS:
                    raise ValueError('row limit')
                yield row

        def target(stamp):
            if type(stamp) is not int or not start_ms <= stamp < end_ms:
                raise ValueError('invalid cohort timestamp')
            return days[dt.datetime.fromtimestamp(stamp / 1000, HIVE_TZ).date().isoformat()]

        def sample(day, metric, start, end):
            if end is None:
                return
            if type(end) is not int or end < start or end >= end_ms:
                day['invalid_timestamps'] += 1
                return
            day['samples'][metric].append(end - start)

        reply_columns = {r[1] for r in con.execute('PRAGMA table_info(dm_hive_reply_records)')}
        replies = {'normal_claimed_at_ms', 'quick_committed_at_ms', 'quick_state'} <= reply_columns
        sql = '''SELECT i.created_at_ms,i.workspace_id,i.principal_id,i.message_id,i.target_session_ref
                 FROM dm_hive_inputs i WHERE i.kind='user' AND i.role='USER'
                 AND i.created_at_ms>=? AND i.created_at_ms<?'''
        for row in rows(sql):
            day = target(row['created_at_ms'])
            day['counts']['user_inputs'] += 1
            if replies:
                reply = con.execute('''SELECT normal_claimed_at_ms,quick_committed_at_ms,quick_state
                    FROM dm_hive_reply_records WHERE workspace_id=? AND principal_id=?
                    AND message_id=? AND session_ref=? LIMIT 1''',
                    (row['workspace_id'], row['principal_id'], row['message_id'], row['target_session_ref'])).fetchone()
                if reply:
                    sample(day, 'normal_claim', row['created_at_ms'], reply[0])
                    if reply[2] == 'COMMITTED':
                        sample(day, 'quick_commit', row['created_at_ms'], reply[1])

        if {'dm_hive_runs', 'dm_hive_turn_queue'} <= tables:
            for row in rows('''SELECT q.created_at_ms,r.started_at_ms FROM dm_hive_turn_queue q
                LEFT JOIN dm_hive_runs r ON r.workspace_id=q.workspace_id AND r.principal_id=q.principal_id
                AND r.run_id=q.run_id AND r.queue_seq=q.seq
                WHERE q.created_at_ms>=? AND q.created_at_ms<?'''):
                sample(target(row[0]), 'bee_queue_wait', row[0], row[1])
        if 'dm_hive_runs' in tables:
            for row in rows('''SELECT started_at_ms,ended_at_ms,state,end_kind FROM dm_hive_runs
                WHERE started_at_ms>=? AND started_at_ms<?'''):
                day = target(row[0])
                day['counts']['runs_started'] += 1
                state = row[2] if row[2] in ('ENDED', 'RUNNING', 'RESERVED') else 'other'
                kind = row[3] if row[3] in ('natural', 'stopped') else 'other'
                day['run_states'][state + '/' + kind] += 1
                if row[1] is None:
                    day['counts']['runs_unended'] += 1
                elif state == 'ENDED':
                    sample(day, 'bee_run_ended', row[0], row[1])
                    if kind == 'natural':
                        sample(day, 'bee_run_natural', row[0], row[1])
        if 'dm_hive_tasks' in tables:
            for row in rows('SELECT created_at_ms,state FROM dm_hive_tasks WHERE created_at_ms>=? AND created_at_ms<?'):
                day = target(row[0])
                day['counts']['tasks_created'] += 1
                state = row[1] if row[1] in ('completed', 'failed', 'cancelled', 'running', 'queued', 'waiting_user') else 'other'
                day['task_states'][state] += 1
        if 'dm_hive_beebou_turn_failures' in tables:
            for row in rows('''SELECT created_at_ms,kind FROM dm_hive_beebou_turn_failures
                WHERE created_at_ms>=? AND created_at_ms<?'''):
                day = target(row[0])
                day['counts']['failure_attempts'] += 1
                kind = row[1] if row[1] in ('model', 'interrupted', 'tool', 'timeout') else 'other'
                day['failure_kinds'][kind] += 1
        candidates = []
        if request_limit and {'dm_hive_bee_run_runtimes', 'dm_hive_runs'} <= tables:
            candidates = read_hive_request_candidates(con, start_ms, end_ms, request_limit)
    return days, True, candidates


def _valid_stamp(value):
    return type(value) is int and value > 0


def _safe_one(con, sql, params=()):
    try:
        return con.execute(sql, params).fetchone()
    except sqlite3.Error:
        return None


def read_hive_request_candidates(con, start_ms, end_ms, limit):
    """Bounded slow-run candidates; no content or ownership identifiers leave."""
    candidates = []
    sql = '''SELECT rt.run_id,rt.request_id,r.started_at_ms,r.ended_at_ms,r.state,r.end_kind,r.session_ref
             FROM dm_hive_bee_run_runtimes rt
             JOIN dm_hive_runs r ON r.workspace_id=rt.workspace_id AND r.principal_id=rt.principal_id
              AND r.run_id=rt.run_id AND r.run_generation=rt.run_generation
             WHERE r.started_at_ms>=? AND r.started_at_ms<? AND r.ended_at_ms IS NOT NULL AND r.state='ENDED'
             ORDER BY (r.ended_at_ms-r.started_at_ms) DESC LIMIT ?'''
    try:
        rows = con.execute(sql, (start_ms, end_ms, limit)).fetchall()
    except sqlite3.Error:
        return []
    for row in rows:
        run_id, request_id, started, ended, state, end_kind, session_ref = row
        if not isinstance(request_id, str) or not HIVE_REQUEST_ID.fullmatch(request_id):
            continue
        if not isinstance(run_id, str) or not HIVE_RUN_ID.fullmatch(run_id):
            continue
        if not (_valid_stamp(started) and _valid_stamp(ended)) or not start_ms <= started <= end_ms + 60_000:
            continue
        candidates.append({'run_id': run_id, 'request_id': request_id,
                           'started_at_ms': started, 'ended_at_ms': ended,
                           'state': state if state in ('ENDED', 'RUNNING', 'RESERVED') else 'other',
                           'end_kind': end_kind if end_kind in ('natural', 'stopped') else 'other',
                           'session_ref': session_ref if isinstance(session_ref, str) else '',
                           '_workspace': ''})
    return candidates


def _dispatch_source(con, message_id, task_ref):
    """Find the BeeBou run that actually dispatched this exact message.

    Later context runs replay history and contain the same tool result, so the
    smallest source sequence that carries the exact dispatch result is the run
    that produced it.
    """
    try:
        rows = con.execute('''SELECT source_seq,session_ref,final_json FROM dm_hive_beebou_context_runs
            WHERE instr(final_json,?)>0 ORDER BY source_seq ASC LIMIT 8''', (message_id,)).fetchall()
    except sqlite3.Error:
        return None
    for source_seq, session_ref, final_json in rows:
        if type(source_seq) is not int:
            continue
        if not isinstance(final_json, str) or len(final_json) > HIVE_TRACE_JSON_BYTES:
            continue
        try:
            messages = json.loads(final_json)
        except (ValueError, TypeError):
            continue
        if not isinstance(messages, list):
            continue
        for message in messages:
            if not isinstance(message, dict) or message.get('role') != 'tool':
                continue
            content = message.get('content')
            if not isinstance(content, str) or len(content) > 4096:
                continue
            try:
                result = json.loads(content)
            except (ValueError, TypeError):
                continue
            if (isinstance(result, dict) and result.get('message_id') == message_id
                    and (not task_ref or result.get('task_ref') == task_ref)):
                return source_seq, session_ref if isinstance(session_ref, str) else ''
    return None


def _request_span(label, layer, start, finish, origin, detail):
    if type(start) is not int or type(finish) is not int or finish < start:
        return None
    return {'label': label, 'kind': 'lifecycle', 'layer': layer,
            'start_ms': start - origin, 'duration_ms': finish - start, 'detail': detail}


def _iso_ms(value):
    return dt.datetime.fromtimestamp(value / 1000, dt.timezone.utc).isoformat(timespec='milliseconds')


def _cst_date(value):
    return dt.datetime.fromtimestamp(value / 1000, HIVE_TZ).date().isoformat()


def _build_hive_request_lifecycle(con, candidate, start_ms, end_ms):
    run_id = candidate['run_id']
    started = candidate['started_at_ms']
    ended = candidate['ended_at_ms']
    if not (_valid_stamp(started) and _valid_stamp(ended)) or not start_ms <= started < ended <= end_ms + 60_000:
        return None
    queue = _safe_one(con, 'SELECT created_at_ms FROM dm_hive_turn_queue WHERE run_id=? ORDER BY seq DESC LIMIT 1', (run_id,))
    queue_ms = queue[0] if queue and _valid_stamp(queue[0]) and start_ms <= queue[0] <= started else None
    context = _safe_one(con, "SELECT task_ref,input_seq FROM dm_hive_bee_contexts WHERE run_id=? AND kind='completed' ORDER BY revision DESC LIMIT 1", (run_id,))
    if not context:
        context = _safe_one(con, 'SELECT task_ref,input_seq FROM dm_hive_bee_contexts WHERE run_id=? ORDER BY revision DESC LIMIT 1', (run_id,))
    task_ref = context[0] if context and isinstance(context[0], str) else None
    input_seq = context[1] if context and type(context[1]) is int else None
    bee_input = _safe_one(con, 'SELECT message_id,created_at_ms,target_session_ref FROM dm_hive_inputs WHERE seq=? LIMIT 1', (input_seq,)) if input_seq is not None else None
    if bee_input and bee_input[2] != candidate['session_ref']:
        bee_input = None
    delivery = _safe_one(con, 'SELECT created_at_ms,sender_ns,task_ref,target_session_ref FROM dm_hive_deliveries WHERE message_id=? LIMIT 1', (bee_input[0],)) if bee_input and isinstance(bee_input[0], str) else None
    beebou = None
    if (delivery and task_ref and delivery[2] == task_ref and isinstance(delivery[1], str)
            and delivery[3] == candidate['session_ref'] and 'beebou' in delivery[1]
            and _valid_stamp(delivery[0]) and delivery[0] <= started
            and (queue_ms is None or delivery[0] <= queue_ms + 5000)):
        dispatch = _dispatch_source(con, bee_input[0], task_ref)
        if dispatch:
            source_seq, session_ref = dispatch
            user = _safe_one(con, "SELECT message_id,created_at_ms,target_session_ref FROM dm_hive_inputs WHERE seq=? AND kind='user' AND role='USER' LIMIT 1", (source_seq,))
            reply = _safe_one(con, 'SELECT normal_claimed_at_ms,quick_committed_at_ms,quick_state FROM dm_hive_reply_records WHERE message_id=? AND session_ref=? LIMIT 1', (user[0], session_ref)) if user and isinstance(user[0], str) else None
            if (user and isinstance(user[0], str) and _valid_stamp(user[1]) and user[2] == session_ref
                    and start_ms <= user[1] <= delivery[0]):
                claim = reply[0] if reply and _valid_stamp(reply[0]) and user[1] <= reply[0] <= delivery[0] else None
                quick = reply[1] if (reply and reply[2] == 'COMMITTED' and _valid_stamp(reply[1])
                                     and user[1] <= reply[1] <= delivery[0]) else None
                beebou = {'input_ms': user[1], 'claim_ms': claim, 'quick_ms': quick,
                          'dispatch_ms': delivery[0], 'session_ref': session_ref}
    origin = min(value for value in (
        beebou['input_ms'] if beebou else None, beebou['claim_ms'] if beebou else None,
        beebou['quick_ms'] if beebou else None, beebou['dispatch_ms'] if beebou else None,
        queue_ms, started) if value is not None)
    spans = []
    if beebou:
        spans.extend(filter(None, [
            _request_span('Beebou 普通回合认领', 'beebou', beebou['input_ms'], beebou['claim_ms'], origin,
                          '用户输入入库 → 普通回合认领；发生在模型处理前'),
            _request_span('Beebou 快回提交', 'beebou', beebou['input_ms'], beebou['quick_ms'], origin,
                          '用户输入入库 → 快回提交；与普通回合认领可重叠'),
            _request_span('Beebou 处理与派发', 'beebou', beebou['claim_ms'] or beebou['input_ms'],
                          beebou['dispatch_ms'], origin, '认领后 → 向 Bee 派发任务'),
        ]))
    spans.extend(filter(None, [
        _request_span('Bee 排队等待', 'bee', queue_ms, started, origin, '任务入队 → Run 开始'),
        _request_span('Bee Run 执行', 'bee', started, ended, origin, 'Run 开始 → 结束；包含内部模型、工具和等待'),
    ]))
    if not spans:
        return None
    return {'request_id': candidate['request_id'], 'date': _cst_date(origin),
            'start_time': _iso_ms(origin), 'duration_ms': ended - origin,
            'run_duration_ms': ended - started,
            'end_kind': candidate['end_kind'] if candidate['end_kind'] in ('natural', 'stopped') else None,
            'chain': 'beebou+bee' if beebou else 'bee',
            'partial': not bool(beebou), 'spans': spans}


def build_hive_request_lifecycles(candidates, path_for, snapshot, *, now=None, coverage=None, limit=HIVE_TRACE_LIMIT):
    """Second pass: open only the workspaces that own selected slow runs."""
    now = (now or dt.datetime.now(dt.timezone.utc)).astimezone(dt.timezone.utc)
    today = now.astimezone(HIVE_TZ).date()
    start = today - dt.timedelta(days=HIVE_TRACE_DAYS - 1)
    low = int(dt.datetime.combine(start, dt.time.min, HIVE_TZ).timestamp() * 1000)
    high = int(now.timestamp() * 1000) + 1
    by_id = {}
    for candidate in candidates:
        previous = by_id.get(candidate['request_id'])
        if previous is None or candidate['ended_at_ms'] - candidate['started_at_ms'] > previous['ended_at_ms'] - previous['started_at_ms']:
            by_id[candidate['request_id']] = candidate
    selected = sorted(by_id.values(), key=lambda row: row['ended_at_ms'] - row['started_at_ms'], reverse=True)[:limit]
    groups = collections.defaultdict(list)
    for candidate in selected:
        groups[candidate['_workspace']].append(candidate)
    requests, errors, chains, handled = [], 0, 0, 0
    deadline = time.monotonic() + HIVE_TRACE_SECONDS
    for name, rows in groups.items():
        if time.monotonic() >= deadline:
            break
        try:
            db = path_for(name, 'digitalmate/digitalmate.db')
            with snapshot(db) as local:
                with contextlib.closing(sqlite3.connect(local.as_uri() + '?mode=ro', uri=True, timeout=1)) as con:
                    con.row_factory = sqlite3.Row
                    con.execute('PRAGMA query_only=ON')
                    for candidate in rows:
                        handled += 1
                        item = _build_hive_request_lifecycle(con, candidate, low, high)
                        if item is None:
                            errors += 1
                        else:
                            requests.append(item)
                            chains += item['chain'] == 'beebou+bee'
        except (FileNotFoundError, sqlite3.Error, OSError, ValueError, TypeError, OverflowError):
            errors += len(rows)
            handled += len(rows)
    errors += max(0, len(selected) - handled)
    requests.sort(key=lambda row: (row['date'], row['duration_ms']), reverse=True)
    counts = dict(coverage or {})
    counts.update({'candidates': len(candidates), 'selected': len(selected),
                   'published': len(requests), 'beebou_chain': chains, 'request_errors': errors})
    return {'schema': HIVE_REQUEST_SCHEMA, 'observed_at': now.isoformat(),
            'window': {'start': start.isoformat(), 'end': today.isoformat()},
            'coverage': counts, 'requests': requests}


def retain_hive_requests(previous, current):
    """Never replace a good sample with a partial read."""
    if not isinstance(current, dict) or current.get('schema') != HIVE_REQUEST_SCHEMA:
        return previous
    coverage = current.get('coverage') or {}
    expected, read = coverage.get('expected'), coverage.get('read')
    if type(expected) is int and type(read) is int and expected > 0 and read / expected >= 0.95:
        return current
    return previous if isinstance(previous, dict) and previous.get('schema') == HIVE_REQUEST_SCHEMA else current


def _collect_hive(names, path_for, snapshot, *, now=None, request_limit=0):
    if len(names) != len(set(names)) or any(not re.fullmatch(r'(?:digitalmate-)?w-[0-9a-f]{64}', n) for n in names):
        raise ValueError('invalid workspace allowlist')
    now = (now or dt.datetime.now(dt.timezone.utc)).astimezone(dt.timezone.utc)
    today = now.astimezone(HIVE_TZ).date()
    start = today - dt.timedelta(days=HIVE_DAYS - 1)
    low = int(dt.datetime.combine(start, dt.time.min, HIVE_TZ).timestamp() * 1000)
    high = int(now.timestamp() * 1000) + 1
    days = collections.defaultdict(hive_day)
    candidates = []
    coverage = collections.Counter(expected=len(names), read=0, with_hive=0, missing=0, incomplete=0)
    deadline = time.monotonic() + HIVE_SECONDS
    for index, name in enumerate(names):
        if time.monotonic() >= deadline:
            coverage['incomplete'] += len(names) - index
            break
        try:
            db = path_for(name, 'digitalmate/digitalmate.db')
            with snapshot(db) as local:
                local_days, present, local_candidates = read_hive_image(
                    local, low, high, request_limit if len(candidates) < HIVE_TRACE_CANDIDATES else 0)
            coverage['read'] += 1
            coverage['with_hive'] += present
            # Store scope IDs and sequence numbers can repeat in different
            # workspace DBs. Never deduplicate them across the allowlist.
            for date, row in local_days.items():
                day = days[date]
                for key in ('counts', 'run_states', 'task_states', 'failure_kinds'):
                    day[key].update(row[key])
                day['invalid_timestamps'] += row['invalid_timestamps']
                day['active_workspaces'] = day.get('active_workspaces', 0) + bool(row['counts']['user_inputs'])
                for key, samples in row['samples'].items():
                    day['samples'][key].extend(samples)
            for candidate in local_candidates:
                if len(candidates) >= HIVE_TRACE_CANDIDATES:
                    break
                candidate['_workspace'] = name
                candidates.append(candidate)
        except FileNotFoundError:
            coverage['missing'] += 1
        except (sqlite3.Error, OSError, ValueError, TypeError, OverflowError):
            coverage['incomplete'] += 1
    partial = bool(coverage['incomplete'] or coverage['missing'])
    output = []
    for date, row in sorted(days.items()):
        output.append({'date': date, 'observed_at': now.isoformat(), 'partial': partial or date == today.isoformat(),
                       'retained': False, 'active_workspaces': row.get('active_workspaces', 0),
                       'counts': {key: row['counts'][key] for key in HIVE_COUNTS},
                       **{key: dict(row[key]) for key in ('run_states', 'task_states', 'failure_kinds')},
                       'invalid_timestamps': row['invalid_timestamps'],
                       'metrics': {key: hive_bucket(row['samples'][key]) for key in HIVE_METRICS}})
    daily = {'schema': HIVE_SCHEMA, 'observed_at': now.isoformat(), 'start': start.isoformat(),
             'today': today.isoformat(), 'consistency': 'observed_stable',
             'coverage': dict(coverage), 'days': output}
    return daily, candidates


def collect_hive_daily(names, path_for, snapshot, *, now=None):
    daily, _ = _collect_hive(names, path_for, snapshot, now=now)
    return daily


def collect_hive(names, path_for, snapshot, *, now=None, limit=HIVE_TRACE_LIMIT):
    """One pass for daily aggregates and candidates, then one bounded pass for
    the selected slow runs. Candidate rows never leave the host."""
    daily, candidates = _collect_hive(names, path_for, snapshot, now=now,
                                      request_limit=HIVE_TRACE_PER_WORKSPACE)
    requests = build_hive_request_lifecycles(candidates, path_for, snapshot, now=now,
                                             coverage=daily['coverage'], limit=limit)
    return {'daily': daily, 'requests': requests}


def retain_hive_daily(previous, current):
    """Retain missing days without combining overlapping populations."""
    rows = {row['date']: row for row in current['days']}
    if previous and previous.get('schema') == HIVE_SCHEMA:
        for old in previous.get('days', []):
            if not current['start'] <= old['date'] <= current['today']:
                continue
            fresh = rows.get(old['date'])
            incomplete = current['coverage'].get('incomplete', 0) or current['coverage'].get('missing', 0)
            # Prefer a complete fresh cohort; after a failed read keep the
            # entire old cohort instead of constructing a mixed distribution.
            shrank = fresh is not None and any(old.get('counts', {}).get(key, 0) > fresh.get('counts', {}).get(key, 0)
                                                for key in ('user_inputs', 'runs_started', 'tasks_created', 'failure_attempts'))
            if fresh is None or shrank or (incomplete and not old.get('partial')):
                rows[old['date']] = dict(old, retained=True)
    return dict(current, days=[rows[date] for date in sorted(rows)])
