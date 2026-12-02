"""Collect production workspace metrics via SFS, with direct API and Kubernetes fallbacks."""
from collections import Counter
import base64
import binascii
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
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
SAFE_ERROR_CATEGORY = re.compile(r'[A-Za-z][A-Za-z0-9_-]{0,80}')
ISO_DAY = re.compile(r'\d{4}-\d{2}-\d{2}')


def log_request_coverage(source, result):
    count, read = result.get('binding_count'), result.get('read_log_count')
    errors = result.get('errors')
    missing = errors.get('missing', 0) if isinstance(errors, dict) else 0
    eligible = count - missing if type(count) is int and type(missing) is int and 0 <= missing <= count else count
    coverage = read / eligible if type(eligible) is int and eligible > 0 and type(read) is int else None
    coverage_label = f'{coverage:.1%}' if coverage is not None else 'unavailable'
    safe_errors = {}
    if isinstance(errors, dict):
        for key, value in errors.items():
            if isinstance(key, str) and SAFE_ERROR_CATEGORY.fullmatch(key) and type(value) is int and value >= 0:
                safe_errors[key] = value
    dates = [row.get('date') for row in result.get('request_daily_metrics', [])
             if isinstance(row, dict) and isinstance(row.get('date'), str)
             and ISO_DAY.fullmatch(row['date'])]
    latest_day = max(dates, default='none')
    inventory = result.get('request_inventory')
    inventory = inventory if isinstance(inventory, dict) else {}
    requests = inventory.get('requests')
    requests = [row for row in requests if isinstance(row, dict)] if isinstance(requests, list) else []
    request_states = Counter(row.get('log_state', 'unknown') for row in requests
                             if isinstance(row.get('log_state', 'unknown'), str))
    start_days = [row['start_time'][:10] for row in requests
                  if isinstance(row.get('start_time'), str) and ISO_DAY.fullmatch(row['start_time'][:10])]
    request_window = inventory.get('window')
    request_window = (f"{request_window.get('start', '?')}..{request_window.get('end', '?')}"
                      if isinstance(request_window, dict) else 'unavailable')
    print(f'{source} request log coverage: read={read!r}/{eligible!r} eligible '
          f'({coverage_label}; bindings={count!r}; no_workswarm={missing!r}); '
          f'error_counts={json.dumps(dict(sorted(safe_errors.items())), separators=(",", ":"))}; '
          f'metric_days={len(dates)}; latest_day={latest_day}; '
          f'dispatches={len(requests)}; latest_dispatch_utc_day={max(start_days, default="none")}; '
          f'dispatch_states={json.dumps(dict(sorted(request_states.items())), separators=(",", ":"))}; '
          f'dispatch_window={request_window}', file=sys.stderr, flush=True)
    return count, read, coverage


def validation_only_requested():
    event_path = os.environ.get('GITHUB_EVENT_PATH')
    if not event_path:
        return False
    try:
        event = json.loads(Path(event_path).read_text(encoding='utf-8'))
        value = (event.get('inputs') or {}).get('validate_only')
    except (OSError, ValueError, AttributeError):
        return False
    return value is True or value == 'true'


def _valid_kubeconfig(path):
    kubectl = os.environ.get('KUBECTL', 'kubectl')
    command = [kubectl]
    if path:
        command.extend(['--kubeconfig', path])
    command.extend(['config', 'view', '--minify'])
    try:
        result = subprocess.run(command,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                timeout=20, check=False)
    except (OSError, subprocess.TimeoutExpired):
        return False
    return result.returncode == 0


def _kubeconfig_candidates(credentials):
    pending = [('raw', credentials.encode('utf-8'))]
    seen = set()
    while pending and len(seen) < 8:
        label, candidate = pending.pop(0)
        if candidate in seen:
            continue
        seen.add(candidate)
        yield label, candidate
        try:
            content = candidate.decode('utf-8').strip()
        except UnicodeDecodeError:
            continue
        try:
            document = json.loads(content)
        except ValueError:
            document = None
        if isinstance(document, str):
            pending.append(('json_string', document.encode('utf-8')))
        elif isinstance(document, dict):
            for key in ('kubeconfig', 'kube_config', 'config', 'content'):
                if isinstance(document.get(key), str):
                    pending.append((f'json_{key}', document[key].encode('utf-8')))
        try:
            decoded = base64.b64decode(''.join(content.split()), validate=True)
        except (ValueError, binascii.Error):
            continue
        if decoded not in seen:
            pending.append(('base64', decoded))


def _prepare_kube_fallback():
    original_kubeconfig = os.environ.get('KUBECONFIG')
    original_fallback = os.environ.pop('PRODUCTION_KUBE_FALLBACK', None)
    credentials = os.environ.pop('PRODUCTION_KUBE_READ_CREDENTIALS', '')
    temp_path = None
    if original_kubeconfig and _valid_kubeconfig(None):
        os.environ['PRODUCTION_KUBE_FALLBACK'] = 'true'
        print('Read-only production Kubernetes fallback is available from the runner config.',
              file=sys.stderr, flush=True)
        return temp_path, original_kubeconfig, original_fallback

    kubectl = os.environ.get('KUBECTL', 'kubectl')
    reason = 'credentials_missing' if not credentials else 'kubectl_missing'
    if credentials and (shutil.which(kubectl) or Path(kubectl).is_file()):
        reason = 'invalid_kubeconfig'
    candidates = _kubeconfig_candidates(credentials) if reason == 'invalid_kubeconfig' else ()
    for _, candidate in candidates:
        try:
            handle, candidate_path = tempfile.mkstemp(prefix='digitalmate-kubeconfig-')
        except OSError:
            reason = 'temporary_file_error'
            break
        try:
            with os.fdopen(handle, 'wb') as config_file:
                config_file.write(candidate)
            os.chmod(candidate_path, 0o600)
            if _valid_kubeconfig(candidate_path):
                temp_path = candidate_path
                os.environ['KUBECONFIG'] = temp_path
                os.environ['PRODUCTION_KUBE_FALLBACK'] = 'true'
                print('Read-only production Kubernetes fallback is available.', file=sys.stderr, flush=True)
                return temp_path, original_kubeconfig, original_fallback
        except OSError:
            reason = 'temporary_file_error'
        finally:
            if temp_path != candidate_path:
                try:
                    os.close(handle)
                except OSError:
                    pass
                Path(candidate_path).unlink(missing_ok=True)

    os.environ.pop('PRODUCTION_KUBE_FALLBACK', None)
    print(f'Production Kubernetes fallback is unavailable ({reason}); SFS remains primary.',
          file=sys.stderr, flush=True)
    return None, original_kubeconfig, original_fallback


def _restore_kube_fallback(temp_path, original_kubeconfig, original_fallback):
    if temp_path:
        Path(temp_path).unlink(missing_ok=True)
    if original_kubeconfig is None:
        os.environ.pop('KUBECONFIG', None)
    else:
        os.environ['KUBECONFIG'] = original_kubeconfig
    if original_fallback is None:
        os.environ.pop('PRODUCTION_KUBE_FALLBACK', None)
    else:
        os.environ['PRODUCTION_KUBE_FALLBACK'] = original_fallback


def ssh_operation(payload, *, remote_source=None):
    key = os.environ.get('SFS_SSH_KEY_FILE')
    known_hosts = os.environ.get('SFS_KNOWN_HOSTS_FILE')
    if not key or not known_hosts:
        raise RuntimeError('SFS_SSH_KEY_FILE and SFS_KNOWN_HOSTS_FILE are required')
    if validation_only_requested():
        payload = dict(payload, validation_diagnostics=True)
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


def collect():
    names, binding_count, errors = select_workspaces()
    if validation_only_requested():
        inventory = ssh_operation({'mode': 'diagnose', 'names': names})
        print('SFS workspace log inventory: ' + json.dumps(inventory, sort_keys=True, separators=(',', ':')),
              file=sys.stderr, flush=True)
    result = collector.collect_workspaces(ssh_operation, names, binding_count, errors, prefix_cache=True)
    parser_diagnostics = result.pop('request_log_diagnostics', None)
    if validation_only_requested() and isinstance(parser_diagnostics, dict):
        print('SFS request parser diagnostics: ' + json.dumps(parser_diagnostics, sort_keys=True, separators=(',', ':')),
              file=sys.stderr, flush=True)
    count, read, coverage = log_request_coverage('SFS', result)
    coverage_label = f'{coverage:.1%}' if coverage is not None else 'unavailable'
    if coverage is None or read < 0 or read > count or coverage < 0.95:
        raise RuntimeError(f'SFS coverage below 95% ({read!r}/{count!r}, {coverage_label}); previous snapshot retained')
    result['collection_source'] = 'production_sfs_ssh'
    remote = '\n'.join((HERE / file).read_text(encoding='utf-8').rsplit('\nif __name__', 1)[0]
                       for file in ('kube-workspace-remote.py', 'sfs-trajectory-remote.py',
                                    'production_hive_metrics.py', 'production_reply_ttft.py'))
    remote += '\n' + (HERE / 'sfs-hive-remote.py').read_text(encoding='utf-8')
    result['hive_daily'] = ssh_operation({'names': names}, remote_source=remote)
    reply_ttft = result['hive_daily'].pop('reply_ttft_daily', None)
    hive_coverage = result['hive_daily'].get('coverage', {})
    expected, read = hive_coverage.get('expected'), hive_coverage.get('read')
    hive_ratio = read / expected if type(expected) is int and expected > 0 and type(read) is int else None
    hive_ratio_label = f'{hive_ratio:.1%}' if hive_ratio is not None else 'unavailable'
    print(f'Hive SFS database coverage: read={read!r}/{expected!r} ({hive_ratio_label}); '
          f'tables={hive_coverage.get("with_hive", 0)!r}; incomplete={hive_coverage.get("incomplete", 0)!r}',
          file=sys.stderr, flush=True)
    if (type(expected) is not int or type(read) is not int or expected != len(names)
            or expected <= 0 or not 0 <= read <= expected or hive_ratio < 0.95):
        raise RuntimeError(f'Hive SFS coverage below 95% ({read!r}/{expected!r}, {hive_ratio_label}); '
                           'previous snapshot retained')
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


def collect_with_fallback():
    temp_path, original_kubeconfig, original_fallback = _prepare_kube_fallback()
    try:
        try:
            return collect()
        except (Exception, SystemExit) as sfs_error:
            reason = safe_sfs_failure_reason(sfs_error)
            print(f'SFS collection unavailable ({reason});',
                  file=sys.stderr, flush=True)
            if validation_only_requested():
                raise SystemExit(f'SFS validation-only stopped before API fallback ({reason})')
            print('Trying the direct production workspace API.', file=sys.stderr, flush=True)
            try:
                result = collector.traces.collect()
                count, read, coverage = log_request_coverage('Production workspace API', result)
                if coverage is not None and 0 <= read <= count and coverage >= 0.95:
                    result['collection_source'] = 'production_workspace_api'
                    return result
            except (Exception, SystemExit) as api_error:
                print(f'Direct production workspace API unavailable ({type(api_error).__name__}).',
                      file=sys.stderr, flush=True)

            if os.environ.get('PRODUCTION_KUBE_FALLBACK') != 'true':
                raise RuntimeError('SFS and direct production workspace API coverage are below 95%; '
                                   'previous snapshot retained')
            print('Direct production API coverage is insufficient; trying read-only Kubernetes logs.',
                  file=sys.stderr, flush=True)
            result = collector.collect()
            count, read, coverage = log_request_coverage('Production Kubernetes', result)
            coverage_label = f'{coverage:.1%}' if coverage is not None else 'unavailable'
            if coverage is None or read < 0 or read > count or coverage < 0.95:
                raise RuntimeError(f'Production Kubernetes coverage below 95% ({read!r}/{count!r}, {coverage_label}); '
                                   'previous snapshot retained')
            result['collection_source'] = 'production_kubernetes_readonly'
            return result
    finally:
        _restore_kube_fallback(temp_path, original_kubeconfig, original_fallback)


def safe_sfs_failure_reason(error):
    """Expose only allowlisted SFS failure categories and numeric coverage."""
    message = str(error)
    ssh = re.fullmatch(
        r'SFS SSH collection failed \((authentication|host verification|transport|remote reader)\); '
        r'previous snapshot retained', message)
    if ssh:
        return f'SFS SSH {ssh.group(1)} failure'
    if message == 'SFS SSH returned invalid collection data':
        return 'SFS SSH returned invalid collection data'
    coverage = re.fullmatch(
        r'(SFS|Hive SFS) coverage below 95% \((\d+)/(\d+), (?:unavailable|\d+(?:\.\d+)?%)\); '
        r'previous snapshot retained', message)
    if coverage:
        return f'{coverage.group(1)} coverage below 95% ({coverage.group(2)}/{coverage.group(3)})'
    if message in ('no production bindings', 'no unambiguous production workspaces',
                   'ADX_TOKEN is required to select production bindings',
                   'SFS_SSH_KEY_FILE and SFS_KNOWN_HOSTS_FILE are required'):
        return message
    return type(error).__name__


def main():
    if len(sys.argv) != 3:
        raise SystemExit('usage: collect-production-sfs-traces.py OUTPUT PREVIOUS')
    cloud_spec = importlib.util.spec_from_file_location('cloud_metrics', HERE / 'collect-cloud-request-metrics.py')
    cloud = importlib.util.module_from_spec(cloud_spec)
    cloud_spec.loader.exec_module(cloud)
    previous = json.loads(Path(sys.argv[2]).read_text(encoding='utf-8'))
    if previous.get('schema') != 'digitalmate/env-request-latency-daily@1' or previous.get('env') != 'adx-jiuwen':
        raise SystemExit('invalid production seed; previous snapshot retained')
    traces = collect_with_fallback()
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
    print(f'{traces.get("collection_source", "unknown")} collection complete; sanitized aggregate prepared',
          file=sys.stderr)


if __name__ == '__main__':
    main()
