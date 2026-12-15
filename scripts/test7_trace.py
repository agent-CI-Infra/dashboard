"""Reduce ONE explicitly consented test-7 capture locally, never in the collector.

Pass reduce_trace() the scoped binding and its read-only stable session store.
Only its reviewed result may enter the publish job. In the staging directory:
python scripts/test7_trace.py --attach DAILY APPROVED_TRACE OUTPUT
Repeat after each refresh. An aged-out or unmatched run receives no overlay.
"""
import json
from pathlib import Path
import re
import sys

SCHEMA = 'digitalmate/test7-run-trace@1'
DAY_NS = 86400 * 10**9
MAX_EVENTS = 2048
# Only these pairs may leave the private capture, never arbitrary stage names.
STAGES = {
    'client': 'tap_to_persist tap_to_wire tap_to_ack tap_to_first_receive tap_to_first_visible '
              'tap_to_final_receive tap_to_final_visible rpc_round_trip',
    'mobile_gateway': 'frame_decode request_handling operation_register delivery_invoke '
                      'operation_receipt_read delivery_reconcile reply_read terminal_response_prepare '
                      'response_send_prepare response_socket_write terminal_projection_commit '
                      'state_changed_socket_write terminal_reply_read terminal_state_sync_read',
    'agent_service_delivery': 'home_command_resolve home_admission',
    'session_store': 'admission_lock admission_transaction admission_commit admission_rollback '
                     'claim_queue_dequeue queue_wait claim_lock claim_commit claim_transaction start_seal_lock '
                     'start_seal_commit start_seal_transaction home_final_lock home_final_commit home_final_transaction',
    'session_manager': 'run_claim wake_dispatch claim_current_check start_preparation start_dispatch_prepare '
                       'home_terminal_commit bee_report_schedule_wait home_dispatch_set_sealed bee_report_prepare',
    'agent_service_backend': 'start_preflight start_seal_readback start_seal run_start_prepare harness_acquire '
                             'harness_launch_prepare harness_h1 terminal_handoff_prepare',
    'harness': 'harness_readiness',
    'agent_service': 'host_model_call host_first_text host_tool_call host_h8_candidate',
    'model_gateway': 'provider_attempt provider_first_response',
    'plugin_gateway': 'provider_attempt',
    'beebou': 'context_commit execution h8',
}


def _scope(row, scope):
    return all(row.get(k) == scope[k] for k in ('workspace_id', 'principal_id'))


def _match_run(db, binding, scope, run):
    from test7_runs import public_row
    import hashlib

    workspace = scope['workspace_id']
    if (binding['scope']['tenant'] != 'jiuwen-test-7' or not binding['scope']['binding_id']
            or binding['parameters']['workspace'] != workspace):
        raise ValueError('wrong binding')
    name = 'w-' + hashlib.sha256(binding['scope']['binding_id'].encode()).hexdigest()
    base = " FROM runs WHERE workspace_id=? COLLATE BINARY AND path='agent' AND authority_admitted=1"
    rows = db.execute('SELECT admitted_at_ms, terminal_at_ms, terminal_state' + base
                      + ' AND principal_id=? COLLATE BINARY AND run_id=? COLLATE BINARY',
                      (workspace, scope['principal_id'], run)).fetchall()
    if len(rows) != 1:
        raise ValueError('missing or ambiguous stored run')
    start, end, state = rows[0]
    # The public list distinguishes ties by ordinal. Never guess which ordinal.
    if (type(start) is not int or type(end) is not int or not 0 <= start <= end
            or state not in ('COMPLETED', 'FAILED', 'CANCELLED')
            or db.execute('SELECT count(*)' + base + ' AND admitted_at_ms=? AND terminal_at_ms=?'
                          ' AND terminal_state=?', (workspace, start, end, state)).fetchone()[0] != 1):
        raise ValueError('missing or ambiguous public boundaries')
    return public_row(name, start, end, state, 0)


def reduce_trace(scope, client, server, db, binding, harness=None):
    """Resolve operation -> admitted run -> unique published row before discarding IDs."""
    from test7_performance import summarize

    check = summarize(scope, client, server)
    if (not scope.get('server_source_id') or server['source_id'] != scope['server_source_id']
            or not server['clock_id'] or server['capture']['export_truncated']
            or server['capture']['expired'] or check['client_dropped'] or check['server_losses']):
        raise ValueError('mismatched or incomplete capture')
    op = scope['operation_id']
    facts = [r for r in server['observations'] if _scope(r, scope)]
    runs = {r['run_id'] for r in facts if r.get('operation_id') == op
            and r['component'] == 'agent_service_delivery' and r['stage'] == 'home_admission'
            and r.get('outcome') == 'accepted' and r.get('status') in ('admitted', 'replayed')}
    if len(runs) != 1:
        raise ValueError('expected a single admitted run')
    run = runs.pop()
    result = _match_run(db, binding, scope, run)
    clocks = {'client': scope['source_id'], 'server': server['clock_id']}
    timed, origins = [], {}
    skipped = 0

    def add(group, component, stage, start, end):
        nonlocal skipped
        if stage not in STAGES.get(component, '').split() or (start is None and end is None):
            skipped += 1
            return
        if (group == 'client') != (component == 'client') or (group == 'beebou') != (component == 'beebou'):
            raise ValueError('wrong source for component')
        points = [v for v in (start, end) if v is not None]
        if (any(type(v) is not int or not 0 <= v < 2**63 for v in points)
                or points[-1] < points[0] or len(timed) >= MAX_EVENTS):
            raise ValueError('invalid timing or oversized capture')
        origins[group] = min(origins.get(group, points[0]), points[0])
        timed.append((group, component, stage, points[0], points[-1] - points[0] if len(points) == 2 else None))

    def spans(rows, group, source):
        for r in rows:
            if r.get('operation_id') != op or r['kind'] != 'span':
                continue
            if group == 'server' and not _scope(r, scope):
                continue
            data = r['data']
            if group == 'server' and (r['source_id'] != source or data['component'] != 'mobile_gateway'):
                raise ValueError('unexpected mobile source')
            points = [data.get(side) for side in ('start', 'end')]
            if any(p is not None and p['clock_id'] != clocks[group] for p in points):
                raise ValueError('span clock mismatch')
            add(group, data['component'], data['stage'], *(p['ns'] if p is not None else None for p in points))

    spans(client['observations'], 'client', scope['source_id'])
    queue = {'admission_transaction': [], 'claim_queue_dequeue': []}
    first_stages = {('model_gateway', 'provider_attempt'): 'provider_first_response',
                    ('agent_service', 'host_model_call'): 'host_first_text'}
    granted = set()
    for r in facts:
        if r.get('operation_id') != op and not (r.get('operation_id') is None and r.get('run_id') == run):
            continue
        if (r.get('run_id') not in (None, run) or r['clock_id'] != clocks['server']
                or r['source_id'] != server['source_id']):
            raise ValueError('conflicting server attribution')
        component, stage = r['component'], r['stage']
        if stage in ('queue_wait', 'host_first_text', 'provider_first_response'):
            raise ValueError('derived phases require their original observations')
        start, first, end = r.get('start_ns'), r.get('first_response_ns'), r.get('end_ns')
        add('server', component, stage, start, end)
        if r.get('run_id') != run:
            continue
        if component == 'agent_service_backend' and stage == 'harness_h1' and r.get('status') == 'acknowledged' and r.get('outcome') == 'accepted':
            granted.add(r.get('harness_source_id'))
        if (component, stage) in first_stages and first is not None:
            if type(first) is int and start is not None and end is not None and start <= first <= end:
                add('server', component, first_stages[component, stage], start, first)
            else:
                skipped += 1
        # Same scoped Run and boot clock. A replay cannot restart queue wait.
        if (component == 'session_store' and r.get('outcome') == 'accepted'
                and ((stage == 'admission_transaction' and r.get('status') == 'admitted')
                     or (stage == 'claim_queue_dequeue' and r.get('status') == 'first_claim_committed'))):
            queue[stage].append(end)
    if all(len(points) == 1 for points in queue.values()):
        entered, left = queue['admission_transaction'][0], queue['claim_queue_dequeue'][0]
        if entered is not None and left is not None and entered <= left:
            add('server', 'session_store', 'queue_wait', entered, left)
        else:
            skipped += 1
    for batch in server['batches']:
        if batch['run_id'] != scope['run_id']:
            continue
        capture = batch['capture']
        if capture['component'] != 'mobile_gateway':
            continue
        if (capture['clock_id'] != clocks['server'] or capture['mode'] != 'trace'
                or capture['truncated'] or capture['window_expired'] or capture['dropped_rows']):
            raise ValueError('invalid mobile capture')
        spans(batch['observations'], 'server', capture['source_id'])
    if harness is not None:
        if (not harness.get('source_id') or granted != {harness['source_id']}
                or harness['schema'] != 'dm-harness-performance/v1' or harness['component'] != 'beebou'
                or harness['mode'] != 'trace' or harness['run_id'] != scope['run_id']
                or harness['server_version'] != server['versions']['server'] or not harness['clock_id']
                or harness['capture']['expired'] or any(harness['capture']['losses'].values())):
            raise ValueError('invalid harness capture')
        for r in harness['observations']:
            if r['run_id'] == run:
                add('beebou', 'beebou', r['stage'], r.get('start_ns'), r.get('end_ns'))
    events = [dict(component=c, stage=s, offset_ns=t-origins[g], duration_ns=d)
              for g, c, s, t, d in timed]
    result.update(schema=SCHEMA, events=events, skipped=skipped)
    validate(result)
    return result


def validate(trace):
    if (set(trace) != {'schema', 'id', 'start_time', 'status', 'latency_ms', 'events', 'skipped'}
            or trace['schema'] != SCHEMA or not re.fullmatch('[a-f0-9]{64}', trace['id'])
            or not isinstance(trace['start_time'], str) or type(trace['latency_ms']) is not int
            or trace['status'] not in ('completed', 'failed', 'cancelled')
            or type(trace['skipped']) is not int or not 0 <= trace['skipped'] <= MAX_EVENTS
            or not isinstance(trace['events'], list) or not 0 < len(trace['events']) <= MAX_EVENTS):
        raise ValueError('invalid trace')
    for event in trace['events']:
        t, d = event['offset_ns'], event['duration_ns']
        if (set(event) != {'component', 'stage', 'offset_ns', 'duration_ns'}
                or event['stage'] not in STAGES.get(event['component'], '').split()
                or type(t) is not int or t < 0 or (d is not None and (type(d) is not int or d < 0))
                or t + (d or 0) > DAY_NS):
            raise ValueError('invalid trace event')


def attach(daily, approved):
    """Replace the approved set on each build, including when consent is withdrawn."""
    data = daily.get('agent_runs', {})
    if (daily.get('env') != 'adx-jiuwen-test-7' or daily.get('schema') != 'digitalmate/env-request-latency-daily@1'
            or data.get('schema') != 'digitalmate/test7-agent-runs@1' or not isinstance(data.get('rows'), list)):
        raise ValueError('expected test-7 run snapshot')
    attached = {}
    for trace in approved:
        validate(trace)
        matches = [r for r in data['rows'] if r['id'] == trace['id']]
        if len(matches) != 1 or any(trace[k] != matches[0][k] for k in ('start_time', 'status', 'latency_ms')):
            continue
        if trace['id'] in attached:
            raise ValueError('duplicate trace')
        attached[trace['id']] = trace
    return {**daily, 'agent_runs': {**data, 'traces': list(attached.values())}}


if __name__ == '__main__':
    if len(sys.argv) < 5 or sys.argv[1] != '--attach':
        raise SystemExit('usage: test7_trace.py --attach DAILY APPROVED_TRACE... OUTPUT')
    source, *files, output = map(Path, sys.argv[2:])
    snapshot = attach(json.loads(source.read_bytes()), [json.loads(p.read_bytes()) for p in files])
    with output.open('x', encoding='utf-8') as f:
        json.dump(snapshot, f, ensure_ascii=False, allow_nan=False, indent=1)
        f.write('\n')
