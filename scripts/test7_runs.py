"""Content-free daily counts from the test-7 Agent Service session store."""
import contextlib
import datetime as dt
import hashlib
import sqlite3
import time

MAX_ROWS = 2000
DB = 'agent_service.sqlite3'
ZONE = dt.timezone(dt.timedelta(hours=8))
SCHEMA = 'digitalmate/test7-agent-runs@1'
MAX_SIZE = 64 * 1024 * 1024


def _signature(api, query):
    files = [entry for entry in api.listing(query, 'session_store')
             if entry['name'] in (DB, DB + '-wal', DB + '-journal')]
    if len(files) != 1 or files[0]['name'] != DB or files[0]['type'] != 'file':
        raise ValueError('missing or busy session store')
    size = files[0]['size']
    if type(size) is not int or not 0 < size <= MAX_SIZE or not files[0]['modified_at']:
        raise ValueError('unexpected session store metadata')
    return size, files[0]['modified_at']


def _snapshot(api, query, target):
    for _ in range(3):
        size, stamp = _signature(api, query)
        body = api.download(query, 'session_store/' + DB, size)
        if len(body) == size and _signature(api, query) == (size, stamp):
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(body)
            return
    raise ValueError('session store changed during collection')


def _read(path, workspace, now):
    # Only a transient, stable copy. Never select message bodies, identifiers or traces.
    deadline = time.monotonic() + 8
    today = now.astimezone(ZONE).date()
    start = dt.datetime.combine(today - dt.timedelta(days=30), dt.time(), ZONE)
    with contextlib.closing(sqlite3.connect(path.as_uri() + '?mode=ro&immutable=1', uri=True)) as db:
        db.execute('PRAGMA trusted_schema=OFF')
        db.execute('PRAGMA query_only=ON')
        db.set_progress_handler(lambda: int(time.monotonic() > deadline), 5000)
        if db.execute("SELECT type FROM sqlite_master WHERE name='runs'").fetchone() != ('table',):
            raise ValueError('expected runs table')
        # The detail cap must never truncate the daily aggregates.
        scope = """
              FROM runs
             WHERE workspace_id = ? AND path = 'agent' AND authority_admitted = 1
               AND typeof(admitted_at_ms) = 'integer' AND admitted_at_ms BETWEEN ? AND ?
               AND typeof(terminal_at_ms) = 'integer' AND terminal_at_ms BETWEEN admitted_at_ms AND ?
               AND terminal_state COLLATE BINARY IN ('COMPLETED', 'FAILED', 'CANCELLED')
        """
        end = int(now.timestamp() * 1000)
        params = (workspace, int(start.timestamp() * 1000), end, end)
        totals = db.execute("""
            SELECT date(admitted_at_ms / 1000, 'unixepoch', '+8 hours'),
                   terminal_state, count(*), sum(terminal_at_ms - admitted_at_ms)
        """ + scope + ' GROUP BY 1, 2', params).fetchall()
        samples = db.execute('SELECT admitted_at_ms, terminal_at_ms, terminal_state' + scope
                             + ' ORDER BY 1 DESC, 2 DESC, 3 LIMIT ?', (*params, MAX_ROWS)).fetchall()
        return totals, samples


def public_row(name, start, end, state, duplicate):
    """The same pseudonym must be used for separately authorized trace imports."""
    key = hashlib.sha256(f'{name}:{start}:{end}:{state}:{duplicate}'.encode()).hexdigest()
    stamp = dt.datetime.fromtimestamp(start / 1000, ZONE)
    return dict(id=key, start_time=stamp.isoformat(timespec='milliseconds'),
                status=state.lower(), latency_ms=end-start)


def collect_runs(api, jobs, root, now):
    days, details = {}, []
    total = 0
    read = 0
    for name, query, workspace in jobs:
        path = root / name / DB
        try:
            if not isinstance(workspace, str) or not workspace:
                raise ValueError('missing workspace')
            _snapshot(api, query, path)
            rows, samples = _read(path, workspace, now)
        except (OSError, sqlite3.Error, ValueError, KeyError, TypeError):
            continue
        finally:
            path.unlink(missing_ok=True)
        read += 1
        # Distinguish simultaneous runs without selecting or exposing their source IDs.
        duplicate = 0
        previous = None
        for start, end, state in samples:
            record = (start, end, state)
            duplicate = duplicate + 1 if record == previous else 0
            previous = record
            details.append(public_row(name, start, end, state, duplicate))
        details.sort(key=lambda row: row['start_time'], reverse=True)
        del details[MAX_ROWS:]
        for date, state, count, duration in rows:
            total += count
            row = days.setdefault(date, dict(date=date, completed=0, failed=0, cancelled=0, completed_ms=0))
            row[state.lower()] += count
            if state == 'COMPLETED':
                row['completed_ms'] += duration
    return dict(schema=SCHEMA, observed_at=now.isoformat(), expected=len(jobs), read=read,
                rows=details, omitted=total-len(details),
                days=[days[key] for key in sorted(days)])
