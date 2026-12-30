"""Bounded background verification for registered Chat and collaboration files."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import re
from threading import Lock

from . import workspace
from .store import digest

_pool = ThreadPoolExecutor(max_workers=2, thread_name_prefix='workdesk-file')
_lock = Lock()
_jobs = {}


def _key(root, name, stamp):
    return digest([str(Path(root).absolute()), name, stamp])


def _verify(root, name, expected, target, progress):
    physical = workspace.io_path(root / name)
    if workspace.file_stamp(physical.lstat()) != expected['stamp']:
        raise ValueError('文件已变化，请核对原件。')
    record = workspace.describe_file(root, name, progress=progress)
    if workspace.file_stamp(physical.lstat()) != expected['stamp']:
        raise ValueError('校验期间原件已变化。')
    target.parent.mkdir(parents=True, exist_ok=True)
    try:
        with target.open('x', encoding='ascii') as out:
            out.write(record['sha256'])
    except FileExistsError:
        with target.open('r', encoding='ascii') as src:
            if src.read(65) != record['sha256']:
                raise ValueError('文件与已核实的版本不一致。') from None
    return record['sha256']


def _status(service, root, name, expected, wait):
    stamp = expected['stamp']
    key = _key(root, name, stamp)
    parent = (service.locations.user or service.locations.data.parent) / 'workspace-fingerprints'
    path = workspace.plain(parent / key[:2] / key, parent.parent, missing=True)
    target = workspace.io_path(path)
    with _lock:
        job = _jobs.get(key)
        if not job:
            if target.is_file():
                with target.open('r', encoding='ascii') as f:
                    checksum = f.read(65)
                if not re.fullmatch('[a-f0-9]{64}', checksum):
                    raise ValueError('原件校验记录不完整。')
                return {'sha256': checksum}
            state = {'progress': 0}
            def update(size):
                state['progress'] = min(99, size * 100 // max(1, expected['bytes']))
            future = _pool.submit(_verify, root, name, expected, target, update)
            job = _jobs[key] = (future, state)
            if len(_jobs) > 128:
                for token, (finished, _) in list(_jobs.items()):
                    if finished.done():
                        _jobs.pop(token, None)
        future, state = job
    if not wait and not future.done():
        return {'checking': True, 'progress': state['progress'], 'sha256': ''}
    try:
        return {'sha256': future.result()}
    finally:
        with _lock:
            if _jobs.get(key) is job:
                _jobs.pop(key)


def observe(service, root, name):
    root = Path(root)
    path = workspace.plain(root / workspace.relative(name), root)
    stamp = workspace.file_stamp(workspace.io_path(path).lstat())
    if stamp[2] <= workspace.MAX_BINARY:
        return {'bytes': stamp[2], 'sha256': workspace.describe_file(root, name)['sha256']}
    expected = {'bytes': stamp[2], 'stamp': stamp}
    _status(service, root, name, expected, wait=False)
    return expected


def version(service, root, name, expected, *, wait=True):
    if 'stamp' not in expected:
        return expected
    try:
        status = _status(service, Path(root), workspace.relative(name), expected, wait)
    except (OSError, ValueError):
        if wait:
            raise ValueError('交付文件缺失或版本已变化，请核对原件。') from None
        status = {'sha256': '', 'error': '无法核实交付文件，请检查原件后重试。'}
    return {'bytes': expected['bytes'], **status}


def verified_baseline(service, baseline):
    if not any('stamp' in item for item in baseline['manifest'].values()):
        return baseline
    return {**baseline, 'manifest': {
        name: version(service, baseline['root'], name, item)
        for name, item in baseline['manifest'].items()}}
