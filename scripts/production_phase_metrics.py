"""Content-free projection for the production runtime profile reader.

The Launchpad node reader includes host_text_phases before profile_project.
Only low-dimensional numeric durations leave the reader, even on bad input.
"""


def host_text_phases(event, duration_ms):
    if (event.get('event_type') != 'digitalmate_hive_model_call'
            or event.get('source') != 'host_api' or event.get('stream') is not True):
        return []
    value = event.get('host_first_text_ms')
    # Legacy first_delta_ms starts before the slot wait, and can be a final flush.
    if (type(value) is not int or type(duration_ms) not in (int, float)
            or not 0 <= value <= duration_ms <= 86_400_000):
        return []
    return [{'name': 'profile.host_first_text', 'start_ms': 0, 'duration_ms': value}]


def reader_source(source):
    """Update just the phase projection of a compatible Launchpad reader."""
    from inspect import getsource

    marker = 'def profile_project('
    baseline = "'phases': [] if duration is None else [{'name': phase, 'start_ms': 0, 'duration_ms': duration}]"
    if source.count(marker) != 1 or source.count(baseline) != 1 or 'def host_text_phases(' in source:
        raise ValueError('review the runtime reader before updating its phase projection')
    return source.replace(marker, getsource(host_text_phases) + '\n\n' + marker).replace(
        baseline, baseline + ' + host_text_phases(raw, duration)')


def refresh_status(analysis, previous, inventory_unavailable=False):
    """Preserve the actual source timestamp, including when a model-only build succeeds."""
    import datetime as dt

    if (analysis.get('schema') != 'digitalmate/production-request-analysis@1'
            or analysis.get('env') != 'adx-jiuwen'):
        raise ValueError('expected production request analysis')
    stamp = analysis.get('observed_at')
    prior = previous.get('observed_at')
    if stamp and (not prior or dt.datetime.fromisoformat(stamp) > dt.datetime.fromisoformat(prior)):
        return {'state': 'updated'}
    return {'state': 'retained', 'reason': 'inventory_503' if inventory_unavailable else 'no_new_snapshot'}


def stage_readers(scripts, work, expected):
    """Pin all transformed sources. Never modify the shared collectors or the SSH program."""
    import hashlib
    import shutil

    collectors = work / 'collectors'
    # Launchpad mounts scripts read-only. Keep that mode on the originals only.
    shutil.copytree(scripts / 'collectors', collectors, copy_function=shutil.copyfile,
                    ignore=shutil.ignore_patterns('__pycache__', '*.pyc'))
    builder = scripts / 'builders' / 'build_production_metrics.py'
    reader = collectors / 'production_profile_events.py'
    transport = collectors / 'production_sfs_api.py'
    sources = [p.read_bytes() for p in (builder, reader, transport)]
    if [hashlib.sha256(s).hexdigest() for s in sources] != list(expected):
        raise ValueError('review changed production collector sources')

    script, profile, api = [s.decode() for s in sources]
    origin = 'COLLECTORS_DIR = SCRIPTS_DIR / "collectors"'
    error = "        raise urllib.error.HTTPError('sfs-ssh://production/' + action, status,"
    if script.count(origin) != 1 or api.count(error) != 1:
        raise ValueError('unexpected production builder layout')
    runner = work / 'build.py'
    runner.write_text(script.replace(origin, 'COLLECTORS_DIR = Path(__file__).parent / "collectors"'), encoding='utf-8')
    reader.write_text(reader_source(profile), encoding='utf-8')
    # Only the local client records this status. Propagate the original exception.
    transport.write_text(api.replace(error, """        if action == 'bindings' and status == 503:
            (Path(__file__).parent.parent / '.inventory-503').touch()
""" + error), encoding='utf-8')
    return runner


def build(expected):
    """Launchpad entry point. Run the existing builder with reviewed reader changes."""
    import json
    import os
    from pathlib import Path
    import subprocess
    import sys
    import tempfile

    out = Path(os.environ['BOARD_OUT_DIR'])
    daily = 'data/env-request-latency-daily.json'
    previous = Path(os.environ['BOARD_PREV_DIR']) / daily
    prior = json.loads(previous.read_bytes()).get('request_analysis') if previous.is_file() else {}
    with tempfile.TemporaryDirectory(prefix='board-phase-', dir=out.parent) as tmp:
        work = Path(tmp)
        runner = stage_readers(Path(os.environ['BOARD_SCRIPTS_DIR']), work, expected)
        subprocess.run([sys.executable, '-B', str(runner)], check=True)
        inventory_unavailable = (work / '.inventory-503').is_file()
    target = out / daily
    doc = json.loads(target.read_bytes())
    if doc.get('env') != 'adx-jiuwen':
        raise ValueError('expected production snapshot')
    analysis = doc.get('request_analysis')
    if not analysis:
        if prior:
            raise ValueError('refusing loss of retained production requests')
        print('production phase coverage unavailable')
        return
    if prior and prior.get('rows') and not analysis.get('rows'):
        raise ValueError('refusing empty replacement of retained production requests')
    status = refresh_status(analysis, prior or {}, inventory_unavailable)
    analysis['refresh'] = status
    target.write_text(json.dumps(doc, ensure_ascii=False, allow_nan=False, separators=(',', ':')) + '\n', encoding='utf-8')
    print('production phase coverage', status['state'], status.get('reason', 'ok'), len(analysis.get('rows', [])))


if __name__ == '__main__':
    import sys
    build(sys.argv[1:])
