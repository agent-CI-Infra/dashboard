"""Reduce one consented simulator operation offline, never publish raw captures.

Run python scripts/test7_performance.py SCOPE CLIENT [SERVER] > check.json with
private files. SCOPE binds run_id, workspace_id, principal_id, operation_id,
source_id (client), scope_id and observed_at (ISO timestamp of the test).
Omit SERVER only for an explicitly client-only check. Remote collection also
requires server_source_id. Store only the result under performance_check.
Use --attach DAILY CHECK OUTPUT on an already published test-7 snapshot
after the normal collection step, including when it retained the old snapshot.
"""
import datetime as dt
import json
from pathlib import Path
import re
import sys

SCHEMA = 'digitalmate/test7-performance-check@1'
CLIENT_ONLY = 'digitalmate/test7-client-check@1'
STAGES = ('tap_to_persist', 'tap_to_wire', 'tap_to_ack', 'tap_to_first_receive',
          'tap_to_final_receive', 'tap_to_first_visible', 'tap_to_final_visible')


def checked(result):
    """Only copy numeric measurements and a canonical timestamp to the site."""
    if (not isinstance(result, dict) or result.get('schema') not in (SCHEMA, CLIENT_ONLY)
            or not isinstance(result.get('observed_at'), str) or not isinstance(result.get('ms'), dict)):
        raise ValueError('invalid test-7 performance check')
    stamp = dt.datetime.fromisoformat(result['observed_at'])
    if stamp.tzinfo is None:
        raise ValueError('invalid test-7 performance check')
    output = {'schema': result['schema'], 'observed_at': stamp.astimezone(dt.timezone.utc).isoformat()}
    fields = ['rpc_spans', 'client_dropped']
    if result['schema'] == SCHEMA:
        fields.extend(['server_facts', 'owner_spans', 'server_losses'])
    for key in fields:
        value = result.get(key)
        if type(value) is not int or not 0 <= value < 2**53:
            raise ValueError('invalid count')
        output[key] = value
    output['ms'] = {}
    for key in STAGES:
        value = result['ms'].get(key)
        if value is not None:
            if type(value) not in (float, int) or not 0 <= value <= 86400000:
                raise ValueError('invalid duration')
            output['ms'][key] = round(value, 3)
    if not output['ms'] or (result['schema'] == SCHEMA and not output['server_facts']):
        raise ValueError('check lacks measurements or server evidence')
    return output


def attach(daily, check):
    """Keep the original daily coverage and timestamps when only the check changed."""
    if (daily.get('schema') != 'digitalmate/env-request-latency-daily@1'
            or daily.get('env') != 'adx-jiuwen-test-7' or not isinstance(daily.get('days'), list)):
        raise ValueError('expected an existing test-7 daily snapshot')
    new = checked(check)
    if 'performance_check' in daily:
        old = checked(daily['performance_check'])
        before = dt.datetime.fromisoformat(old['observed_at'])
        after = dt.datetime.fromisoformat(new['observed_at'])
        if after < before or (after == before and old['schema'] == SCHEMA and new['schema'] == CLIENT_ONLY):
            return {**daily, 'performance_check': old}
    return {**daily, 'performance_check': new}


def summarize(scope, client, server=None):
    fields = ['run_id', 'source_id', 'scope_id', 'operation_id']
    if server is not None:
        fields.extend(['workspace_id', 'principal_id'])
    for key in fields:
        if not isinstance(scope.get(key), str) or not scope[key]:
            raise ValueError('incomplete test scope')
    if (client['schema'] != 'dm-client-performance/v1' or client['mode'] != 'trace'
            or client['run_id'] != scope['run_id'] or client['truncated'] is not False
            or any(scope[k] != client[k] for k in ('scope_id', 'source_id'))):
        raise ValueError('capture mismatch')
    times, rpc = client_timings(scope, client)
    result = dict(schema=CLIENT_ONLY, observed_at=scope['observed_at'], ms=times,
                  rpc_spans=rpc, client_dropped=client['dropped_records'])
    if server is None:
        return checked(result)
    if (server['schema'] != 'dm-server-performance/v1' or server['mode'] != 'trace'
            or server['run_id'] != scope['run_id']):
        raise ValueError('server capture mismatch')

    def authorized(row):
        return all(row.get(k) == scope[k] for k in ('workspace_id', 'principal_id'))

    if not authorized(server):
        raise ValueError('server scope mismatch')
    op = scope['operation_id']
    facts = [row for row in server['observations'] if authorized(row)]
    admissions = [row for row in facts if row['component'] == 'agent_service_delivery'
                  and row['stage'] == 'home_admission' and row.get('outcome') == 'accepted'
                  and row.get('status') in ('admitted', 'replayed')]
    runs = {row['run_id'] for row in admissions if row.get('operation_id') == op}
    if (not runs or not all(runs) or runs.intersection(server['capture']['conflicted_runs'])
            or any(row.get('operation_id') != op and row.get('run_id') in runs for row in admissions)):
        raise ValueError('missing or conflicting admission')
    linked = sum(row.get('operation_id') == op or
                 (row.get('operation_id') is None and row.get('run_id') in runs) for row in facts)
    owners = sum(authorized(row) and row.get('operation_id') == op and row.get('kind') == 'span'
                 for batch in server['batches'] if batch['run_id'] == scope['run_id']
                 for row in batch['observations'])
    result.update(schema=SCHEMA, server_facts=linked, owner_spans=owners,
                  server_losses=sum(server['capture']['losses'].values()))
    return checked(result)


def client_timings(scope, client):
    op = scope['operation_id']
    times, rpc = {}, 0
    for row in client['observations']:
        if row.get('operation_id') != op or row.get('kind') != 'span':
            continue
        data = row['data']
        if data['component'] != 'client':
            continue
        stage = data['stage']
        if stage == 'rpc_round_trip':
            rpc += 1
        if stage not in STAGES or not data.get('start') or not data.get('end'):
            continue
        points = data['start'], data['end']
        if stage in times or any(p['clock_id'] != scope['source_id'] or type(p['ns']) is not int
                                 or not 0 <= p['ns'] < 2**63 for p in points):
            raise ValueError('duplicate stage or invalid client clock')
        times[stage] = (points[1]['ns'] - points[0]['ns']) / 1e6
    if not times:
        raise ValueError('no matching client measurement')
    return times, rpc


def collect_check(api, scope, client):
    """Fetch only the explicitly authorized Boot, without reading chat storage."""
    source = scope['server_source_id']
    if not isinstance(source, str) or not re.fullmatch('[a-f0-9]{32}', source):
        raise ValueError('invalid server source')
    matches = [row for row in api.bindings()
               if row['binding']['parameters'].get('workspace') == scope['workspace_id']]
    if len(matches) != 1:
        raise ValueError('ambiguous or missing workspace')
    query = api.query(matches[0])
    name = f'server-performance-{source}.json'
    files = [entry for entry in api.listing(query, 'request-performance') if entry.get('name') == name]
    if len(files) != 1 or files[0].get('type') != 'file':
        raise ValueError('missing server file')
    size = files[0].get('size')
    if type(size) is not int or not 0 < size <= 4 * 1024 * 1024:
        raise ValueError('invalid server file size')
    body = api.download(query, 'request-performance/' + name, size)
    if len(body) != size:
        raise ValueError('snapshot changed during download')
    server = json.loads(body)
    if server['source_id'] != source:
        raise ValueError('unexpected server boot')
    return summarize(scope, client, server)


if __name__ == '__main__':
    if len(sys.argv) == 5 and sys.argv[1] == '--attach':
        source, check, output = map(Path, sys.argv[2:])
        if output.resolve() in (source.resolve(), check.resolve()):
            raise SystemExit('output must be a new staging path')
        data = attach(json.loads(source.read_bytes()), json.loads(check.read_bytes()))
        output.write_text(json.dumps(data, ensure_ascii=False, allow_nan=False, indent=1) + '\n', encoding='utf-8')
        sys.exit(0)
    if len(sys.argv) not in (3, 4):
        raise SystemExit('usage: test7_performance.py SCOPE CLIENT [SERVER] | --attach DAILY CHECK OUTPUT')
    print(json.dumps(summarize(*(json.loads(Path(p).read_bytes()) for p in sys.argv[1:]))))
