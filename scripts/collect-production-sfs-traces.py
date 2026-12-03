"""Collect DigitalMate production workspace metrics over the read-only SFS SSH host."""
from collections import Counter
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import urllib.request

from production_prefix_cache import retain_prefix_cache
from production_hive_metrics import retain_hive_daily
from production_reply_ttft import retain_reply_ttft_daily

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('production_kube', HERE / 'collect-production-kube-traces.py')
collector = importlib.util.module_from_spec(spec)
spec.loader.exec_module(collector)
collector.traces.OPENER = urllib.request.build_opener()

WORKSPACE_VOLUME = re.compile(r'digitalmate-workspace-sfs-((?:digitalmate-)?w-[0-9a-f]{64})')


def ssh_operation(payload, *, remote_source=None):
    key = os.environ.get('SFS_SSH_KEY_FILE')
    known_hosts = os.environ.get('SFS_KNOWN_HOSTS_FILE')
    if not key or not known_hosts:
        raise RuntimeError('SFS_SSH_KEY_FILE and SFS_KNOWN_HOSTS_FILE are required')
    # Send code through stdin too: the full archive reader exceeds Windows'
    # command-line limit. Never interpolate credentials or paths into code.
    command = 'python3 -c "import sys,json,io; e=json.load(sys.stdin); sys.stdin=io.StringIO(json.dumps(e[\'payload\'])); exec(compile(e[\'source\'],\'<collector>\',\'exec\'))"'
    args = ['ssh', '-i', key, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes',
            '-o', 'StrictHostKeyChecking=yes', '-o', 'UserKnownHostsFile="' + known_hosts + '"',
            '-o', 'ConnectTimeout=30', '-p', '2222']
    if os.environ.get('SFS_SSH_JUMP'):
        args += ['-J', os.environ['SFS_SSH_JUMP']]
    args += ['root@190.92.232.35', command]
    try:
        source = remote_source or collector.REMOTE
        if payload.get('prefix_cache'):
            source = (HERE / 'production_prefix_cache.py').read_text(encoding='utf-8') + '\n' + source
        command_data = json.dumps({'source': source, 'payload': payload}).encode('utf-8')
        for attempt in range(3):
            result = subprocess.run(args, input=command_data, capture_output=True, timeout=900, check=False)
            if result.returncode != 255:
                break
            stderr = getattr(result, 'stderr', b'') or b''
            if isinstance(stderr, str):
                stderr = stderr.encode()
            transient = any(marker in stderr.lower() for marker in
                            (b'connection reset', b'connection closed', b'connection timed out',
                             b'connection refused', b'kex_exchange_identification'))
            if not transient or attempt == 2:
                break
            time.sleep(2 ** attempt)
    except (OSError, subprocess.TimeoutExpired) as error:
        raise RuntimeError('SFS SSH collection failed') from error
    if result.returncode:
        stderr = getattr(result, 'stderr', b'') or b''
        if isinstance(stderr, str):
            stderr = stderr.encode()
        kind = ('authentication' if b'permission denied' in stderr.lower() else
                'host verification' if b'host key verification' in stderr.lower() else
                'transport' if result.returncode == 255 else 'remote reader')
        raise RuntimeError('SFS SSH collection failed (' + kind + '); previous snapshot retained')
    try:
        return json.loads(result.stdout)
    except ValueError as error:
        raise RuntimeError('SFS SSH returned invalid collection data') from error


def select_workspaces():
    if not collector.traces.TOKEN:
        raise RuntimeError('ADX_TOKEN is required to select production bindings')
    if os.environ.get('ADX_BINDING_TRANSPORT') == 'sfs-ssh':
        from production_sfs_api import binding_list
        inventory = binding_list(collector.traces.TOKEN, operation=ssh_operation)
    else:
        inventory = collector.traces.binding_list()
    bindings = [item for item in inventory
                if (item.get('binding') or {}).get('scope', {}).get('tenant') == 'jiuwen']
    if not bindings:
        raise RuntimeError('no production bindings')
    names, errors, legacy = set(), Counter(), []
    for item in bindings:
        binding = item['binding']
        scope = binding['scope']
        reference = scope.get('template_ref') or {}
        if scope.get('template') != 'digitalmate' or reference.get('alias') != 'production':
            errors['unexpected_binding_scope'] += 1
            continue
        if not (binding.get('current') or {}).get('environment_id'):
            errors['missing_current_environment'] += 1
            continue
        volumes = binding.get('volumes')
        if not isinstance(volumes, dict):
            volumes = {}
        # ADX records the provisioned SFS volume as a key in the binding.
        # The value is the volume instance ID. The key encodes its workspace directory.
        matches = [m[1] for key, volume_id in volumes.items()
                   if isinstance(volume_id, str) and volume_id and (m := WORKSPACE_VOLUME.fullmatch(key))]
        if not matches:
            legacy.append(item)
        elif len(matches) > 1:
            errors['ambiguous_workspace_volume'] += 1
        elif matches[0] in names:
            errors['duplicate_workspace'] += 1
        else:
            names.add(matches[0])
    if legacy:
        fallback, failures = collector.match_workspaces_from_logs(legacy, ssh_operation)
        errors.update(failures)
        errors['duplicate_workspace'] += len(names & fallback)
        names.update(fallback)
    if not names:
        raise RuntimeError('no unambiguous production workspaces')
    return sorted(names), len(bindings), +errors


def collect_hive_streams(names, binding_count, errors):
    """Current persisted streams keep their own coverage gate, independent of logs."""
    result = {}
    remote = '\n'.join((HERE / file).read_text(encoding='utf-8').rsplit('\nif __name__', 1)[0]
                       for file in ('kube-workspace-remote.py', 'sfs-trajectory-remote.py',
                                    'production_hive_metrics.py', 'production_reply_ttft.py'))
    remote += '\n' + (HERE / 'sfs-hive-remote.py').read_text(encoding='utf-8')
    result['hive_daily'] = ssh_operation({'names': names}, remote_source=remote)
    reply_ttft = result['hive_daily'].pop('reply_ttft_daily', None)
    hive_coverage = result['hive_daily'].get('coverage', {})
    expected, read = hive_coverage.get('expected'), hive_coverage.get('read')
    if (type(expected) is not int or type(read) is not int or expected != len(names)
            or type(binding_count) is not int or binding_count <= 0
            or expected <= 0 or not 0 <= read <= expected <= binding_count
            or read / binding_count < 0.95):
        raise RuntimeError('Hive SFS coverage below 95%; previous snapshot retained')
    print(f'Hive SFS database coverage: {read}/{expected}; Hive tables: '
          f'{hive_coverage.get("with_hive", 0)}; incomplete: {hive_coverage.get("incomplete", 0)}', file=sys.stderr)
    result['hive_daily']['binding_count'] = binding_count
    result['hive_daily']['coverage']['unresolved_bindings'] = max(0, binding_count - len(names))
    if errors:
        for day in result['hive_daily']['days']:
            day['partial'] = True
    if isinstance(reply_ttft, dict) and reply_ttft.get('schema') == 'digitalmate/reply-ttft-daily@1':
        reply_ttft['binding_count'] = binding_count
        reply_ttft.setdefault('coverage', {})['unresolved_bindings'] = max(0, binding_count - len(names))
        if errors:
            for day in reply_ttft.get('days') or []:
                day['partial'] = True
        result['reply_ttft_daily'] = reply_ttft
        ttft_cov = reply_ttft.get('coverage', {})
        print(f'Reply TTFT SFS coverage: {ttft_cov.get("read", 0)}/{ttft_cov.get("expected", 0)}; '
              f'with_reply_ttft: {ttft_cov.get("with_reply_ttft", 0)}', file=sys.stderr)
    return result


def collect():
    names, binding_count, errors = select_workspaces()
    result = collector.collect_workspaces(ssh_operation, names, binding_count, errors, prefix_cache=True)
    count, read = result.get('binding_count'), result.get('read_log_count')
    if type(count) is not int or type(read) is not int or count <= 0 or read / count < 0.95:
        raise RuntimeError('SFS coverage below 95%; previous snapshot retained')
    result['collection_source'] = 'production_sfs_ssh'
    result.update(collect_hive_streams(names, binding_count, errors))
    return result


def main():
    if len(sys.argv) != 3:
        raise SystemExit('usage: collect-production-sfs-traces.py OUTPUT PREVIOUS')
    cloud_spec = importlib.util.spec_from_file_location('cloud_metrics', HERE / 'collect-cloud-request-metrics.py')
    cloud = importlib.util.module_from_spec(cloud_spec)
    cloud_spec.loader.exec_module(cloud)
    previous = json.loads(Path(sys.argv[2]).read_text(encoding='utf-8'))
    if previous.get('schema') != 'digitalmate/env-request-latency-daily@1' or previous.get('env') != 'adx-jiuwen':
        raise SystemExit('invalid production seed; previous snapshot retained')
    from production_telemetry_inspection import collect as inspect_telemetry, manual_validation_requested
    if manual_validation_requested():
        print(json.dumps(inspect_telemetry(collector.traces.TOKEN, operation=ssh_operation)))
    traces = collect()
    prefix_cache = traces.pop('prefix_cache', None)
    hive_daily = traces.pop('hive_daily', None)
    reply_ttft_daily = traces.pop('reply_ttft_daily', None)
    result = cloud.with_workspace_traces(previous, traces)
    if prefix_cache is not None:
        result['prefix_cache'] = retain_prefix_cache(previous.get('prefix_cache'), prefix_cache)
    if hive_daily is not None:
        result['hive_daily'] = retain_hive_daily(previous.get('hive_daily'), hive_daily)
    if reply_ttft_daily is not None:
        result['reply_ttft_daily'] = retain_reply_ttft_daily(previous.get('reply_ttft_daily'), reply_ttft_daily)
    Path(sys.argv[1]).write_text(json.dumps(result, ensure_ascii=False, indent=1) + '\n', encoding='utf-8')
    print('SFS collection complete; sanitized aggregate prepared', file=sys.stderr)


if __name__ == '__main__':
    main()
