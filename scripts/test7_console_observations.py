"""Read allowlisted cache logs and observed-stable native trace copies via Console."""
import collections
import datetime as dt
import hashlib
import json
from pathlib import Path
import re
import time
import types

from production_prefix_cache import CACHE_LOGS
from production_reply_ttft import _record_version
from test7_request_analysis import CST, HASH, MAX_MS, digest

HERE = Path(__file__).parent
NATIVE_PATH = 'workswarm/.jiuwenswarm/.trace/sessions'


def copy_cache_logs(api, query, folder):
    failures = collections.Counter()
    for source, (relative, limit) in CACHE_LOGS.items():
        parent, filename = relative.rsplit('/', 1) if '/' in relative else ('', relative)
        try:
            entries = {row['name']: row for row in api.listing(query, parent)}
            for suffix in ('', '.1', '.2', '.3'):
                entry = entries.get(filename + suffix)
                if entry is None:
                    continue
                if entry.get('type') != 'file' or type(entry.get('size')) is not int or not 0 <= entry['size'] <= limit:
                    failures[source] += 1
                    continue
                path = relative + suffix
                body = api.download(query, path, limit)
                target = folder / path
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(body)
        except Exception:
            failures[source] += 1
    return failures


def native_reader():
    module = types.ModuleType('test7_native_projection')
    exec((HERE / 'kube-workspace-remote.py').read_text(encoding='utf-8').rsplit('\nif __name__', 1)[0]
         + '\n' + (HERE / 'sfs-trajectory-remote.py').read_text(encoding='utf-8'), module.__dict__)
    return module


def copy_native_image(api, query, parent, filename, folder, remaining):
    def signature():
        selected = sorted((r['name'], r.get('type'), r.get('size'), r.get('modified_at'))
                          for r in api.listing(query, parent)
                          if r.get('name') in (filename, filename+'-wal', filename+'-shm', filename+'-journal'))
        if not any(r[0] == filename for r in selected) or any(r[0].endswith('-journal') for r in selected):
            raise ValueError('missing database or journal')
        if any(kind != 'file' or type(size) is not int or size < 0 or not stamp for _, kind, size, stamp in selected):
            raise ValueError('unsafe database metadata')
        return selected
    before = signature()
    sources = [(name, size) for name, _, size, _ in before if not name.endswith('-shm')]
    total = sum(size for _, size in sources)
    if total > min(16*1024*1024, remaining):
        raise ValueError('database exceeds bounded read')
    bodies = {name: api.download(query, parent+'/'+name, size) for name, size in sources}
    for name, size in sources:
        repeat = api.download(query, parent+'/'+name, size)
        if len(bodies[name]) != size or hashlib.sha256(bodies[name]).digest() != hashlib.sha256(repeat).digest():
            raise ValueError('database changed during read')
    if signature() != before:
        raise ValueError('database metadata changed')
    folder.mkdir(parents=True, exist_ok=True)
    for name, body in bodies.items():
        (folder/name).write_bytes(body)
    return folder/filename, total


def collect_native_workspace(api, query, workspace, folder, *, now, reader, budget):
    result = {'rows': [], 'databases': 0, 'read': 0, 'errors': 0, 'omitted_databases': 0}
    try:
        directories = api.listing(query, NATIVE_PATH)
    except Exception:
        result['errors'] += 1
        return result
    versions = collections.defaultdict(set)
    for path in (folder/'workswarm').glob('product-turns-*.jsonl'):
        for line in path.read_text(encoding='utf-8', errors='replace').splitlines():
            try:
                row = json.loads(line)
                if not isinstance(row, dict) or row.get('event') != 'product_turn':continue
                for identity in (row.get('request_hashes') or [])[:16]:
                    if isinstance(identity, str) and HASH.fullmatch(identity):versions[identity].add(_record_version(row))
            except (ValueError, TypeError):continue
    grouped = collections.defaultdict(list)
    partial = set()
    inventory = []
    for directory in sorted(directories, key=lambda row: row.get('name', '')):
        if directory.get('type') != 'directory' or not re.fullmatch('[a-f0-9]{2}', directory.get('name', '')):continue
        parent = NATIVE_PATH+'/'+directory['name']
        try:entries = api.listing(query, parent)
        except Exception:
            result['errors'] += 1
            continue
        for entry in sorted(entries, key=lambda row: row.get('name', '')):
            filename = entry.get('name', '')
            if not re.fullmatch(r'[a-f0-9]{64}\.sqlite3', filename) or not filename.startswith(directory['name']):continue
            inventory.append((str(entry.get('modified_at') or ''), parent, filename))
    result['databases'] = len(inventory)
    # Prefer recently written databases when the bounded scan cannot cover all.
    for _, parent, filename in sorted(inventory, reverse=True):
        if budget['databases'] >= 128 or budget['bytes'] <= 0 or time.monotonic() > budget['deadline']:
            result['omitted_databases'] += 1
            continue
        budget['databases'] += 1
        try:
            local, used = copy_native_image(api, query, parent, filename, folder/'native'/filename[:2], budget['bytes'])
            budget['bytes'] -= used
            data = reader.archive_page(local, digest(workspace, filename), 0, 16000)
            if not data['done'] or data['invalid']:
                result['errors'] += 1
                partial.update(span['trace_key'] for span in data['rows'])
            result['read'] += 1
            for span in data['rows']:grouped[span['trace_key']].append(span)
        except Exception:
            result['errors'] += 1
    # A live read may contain spans that ended while the copies were downloading.
    # Explicit as-of callers retain their fixed boundary.
    now = now if now is not None else dt.datetime.now(dt.timezone.utc)
    low = now - dt.timedelta(days=30)
    for key, spans in grouped.items():
        roots = [r for r in spans if not r['parent_span_id']]
        if len(roots) != 1:
            result['errors'] += 1
            continue
        root = roots[0]
        stamp = dt.datetime.fromtimestamp(root['start_ms']/1000, dt.timezone.utc)
        if not low <= stamp <= now:continue
        labels = set()
        for span in spans:
            if span['request_id']:labels.update(versions[hashlib.sha256(span['request_id'].encode()).hexdigest()])
        labels = sorted(labels or {'unknown'})
        duration = root['end_ms'] - root['start_ms']
        reached = {root['span_id']}
        while True:
            children = {r['span_id'] for r in spans if r['parent_span_id'] in reached} - reached
            if not children: break
            reached.update(children)
        ended = (key not in partial and len(reached) == len(spans)
                 and root['lifecycle'] == 'final' and all(r['lifecycle']=='final' for r in spans)
                 and all(root['start_ms'] <= r['start_ms'] <= r['end_ms'] <= root['end_ms'] for r in spans)
                 and 0 <= duration <= MAX_MS and root['end_ms'] <= now.timestamp()*1000)
        phases = []
        for span in sorted(spans, key=lambda r: (r['start_ms'], r['span_id'])):
            offset, length = span['start_ms'] - root['start_ms'], span['end_ms'] - span['start_ms']
            if span['lifecycle'] != 'final' or not 0 <= offset <= MAX_MS or not 0 <= length <= MAX_MS:continue
            phases.append({'name': span['label'], 'start_ms': offset, 'duration_ms': length,
                           'build_version': labels[0] if len(labels)==1 else 'mixed', 'category': span['kind']})
        result['rows'].append({'id': key, 'kind': 'native', 'start_time': stamp.isoformat(),
            'date': stamp.astimezone(CST).date().isoformat(), 'build_versions': labels,
            'build_version': labels[0] if len(labels)==1 else 'mixed',
            'status': ('failed' if any(r['error'] for r in spans) else 'observed') if ended else 'incomplete',
            'latency_ms': round(duration,3) if ended else None, 'phases': phases[:300],
            'span_count': len(spans), 'phases_truncated': len(phases)>300, 'consistency': 'observed_stable'})
    return result
