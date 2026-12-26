"""Start, inspect and safely stop one installed Workdesk release."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import socket
import sys
import uuid

BASE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BASE / 'src'))
sys.path.insert(0, str(BASE / 'tools'))
import dev_instance as dev
from researchos.workdesk import core_runtime
from researchos.workdesk.instance import load_profile, release_marker, release_state_root
from researchos.workdesk.paths import Locations, atomic_json


def require_profile():
    if not release_marker(BASE):
        raise ValueError('缺少 Workdesk 安装版标识。')
    root = release_state_root(BASE)
    config = root / 'instance.json'
    if not config.exists():
        root.mkdir(parents=True, exist_ok=True)
        # Registration can race on the first double click. Publish only a complete,
        # unique file; another process's winning stable identity must be retained.
        with socket.socket() as probe:
            probe.bind(('127.0.0.1', 0))
            port = probe.getsockname()[1]
        user = root / 'user'
        value = dict(schema=1, channel='release', instance_id=str(uuid.uuid4()), development_root=str(root),
                     program_root=str(BASE), user_root=str(user), data_root=str(user / 'libraries/main'),
                     python_executable=str(BASE / 'runtime/python/python.exe'), ui_port=port, protected_roots=[])
        temp = root / ('register-' + str(uuid.uuid4()) + '.tmp')
        try:
            with temp.open('x', encoding='utf-8') as out:
                json.dump(value, out, ensure_ascii=False)
                out.flush()
                os.fsync(out.fileno())
            try:
                os.link(temp, config)
                (root / 'task-format-214').write_bytes(b'1')
            except FileExistsError:
                pass
        finally:
            temp.unlink(missing_ok=True)
    return load_profile(BASE)


def lifecycle_lock(profile):
    return dev.lifecycle_file_lock(Path(profile['development_root']) / 'lifecycle.lock')


def prepare_core(profile):
    locations = Locations.resolve(BASE)
    manifest_path = BASE / 'runtime/workdesk-core/manifest.json'
    manifest = core_runtime.read_json(manifest_path)
    expected = manifest['implementation_revision']
    selection_path = Path(profile['user_root']) / 'config/core.json'
    snapshot = locations.data / 'implementations' / expected / 'manifest.json'
    if not snapshot.is_file() or not core_runtime.snapshot_matches(locations, expected):
        actual = core_runtime.freeze(BASE, locations.data, manifest_path.parent / 'workdesk-core.exe',
                                     source_files=manifest['source_files'])
        if actual['implementation_revision'] != expected:
            raise ValueError('程序内容与安装版本不符，请重新运行安装程序。')
    value = {'schema': 1, 'engine': 'go', 'manifest': str(manifest_path)}
    if not selection_path.is_file() or core_runtime.read_json(selection_path) != value:
        atomic_json(selection_path, value)


def start(profile, open_window):
    # The uninstaller owns this mutex from confirmation through file removal.
    # The lifecycle lock also covers a start that began before the mutex existed.
    import ctypes
    from ctypes import wintypes
    from hashlib import sha256
    folder = os.path.normcase(str(BASE)).encode('utf-16-le')
    name = 'Local\\Workdesk.Uninstall.' + sha256(folder).hexdigest()
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel.OpenMutexW.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.LPCWSTR)
    kernel.OpenMutexW.restype = wintypes.HANDLE
    handle = kernel.OpenMutexW(0x00100000, False, name)  # SYNCHRONIZE
    if handle:
        kernel.CloseHandle.argtypes = (wintypes.HANDLE,)
        kernel.CloseHandle(handle)
        raise ValueError('正在卸载此 Workdesk 安装，请等待卸载结束。')
    if ctypes.get_last_error() != 2:  # ERROR_FILE_NOT_FOUND
        raise ValueError('无法核对安装程序状态，请稍后再打开 Workdesk。')
    intent = Path(profile['user_root']) / 'config/v101-import-intent.json'
    if intent.exists():
        raise ValueError('上一次资料导入尚未完成，请从开始菜单再次运行“导入 v1.0.1 资料”。')
    prepare_core(profile)
    # The shared launch path verifies the selected executable and sources on
    # both startup and reconnect, then passes its verified UI to the window.
    return dev.start(profile, open_window=open_window)


class InstanceRunning(ValueError):
    pass


def check_stopped(profile):
    backend = dev.checked_backend(profile)
    if backend or dev.checked_ui(profile):
        raise InstanceRunning('此安装的 Workdesk 服务仍在运行。')
    if dev.active_desktop(profile):
        raise InstanceRunning('此安装的 Workdesk 桌面窗口仍在运行。')
    owner = Path(profile['data_root']) / 'backend.lock'
    if owner.exists():
        with dev.lifecycle_file_lock(owner, create=False):
            pass


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=['start', 'status', 'stop', 'check-stopped', 'prepare-update', 'prepare-uninstall', 'close-desktop'])
    parser.add_argument('--desktop-pid', type=int)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument('--probe', action='store_true')
    modes.add_argument('--pause-running', action='store_true')
    parser.add_argument('--no-open', action='store_true')
    args = parser.parse_args()
    if not release_marker(BASE):
        raise ValueError('安装版身份无效。')
    root = release_state_root(BASE)
    cfg = root / 'instance.json'
    if args.action != 'start' and not cfg.exists():
        if root.exists() and any(root.iterdir()):
            raise ValueError('安装资料的实例登记不完整。')
        return {'state': 'STOPPED'}
    profile = require_profile()
    if args.action == 'status':
        return dev.status(profile)
    if args.action == 'check-stopped':
        lock = root / 'lifecycle.lock'
        if lock.exists():
            with dev.lifecycle_file_lock(lock, create=False):
                check_stopped(profile)
        else:
            check_stopped(profile)
        return {'state': 'STOPPED'}
    with lifecycle_lock(profile):
        if args.action == 'close-desktop':
            return dev.close_desktop(profile, args.desktop_pid, probe=args.probe, pause_running=args.pause_running)
        if args.action == 'prepare-uninstall':
            try:
                check_stopped(profile)
            except InstanceRunning:
                dev.stop(profile)
                check_stopped(profile)
            return {'state': 'STOPPED'}
        if args.action == 'prepare-update':
            backend = dev.required_backend(profile)
            backup = dev.command(profile, backend, 'backup.create', {})
            if backup.get('state') != 'READY' or not backup.get('backup_id'):
                raise ValueError('资料备份尚未确认，更新已延期。')
            stopped = dev.stop(profile)
            return dict(stopped, backup_id=backup['backup_id'])
        if args.action == 'stop':
            return dev.stop(profile)
        return start(profile, not args.no_open)


if __name__ == '__main__':
    try:
        result = main()
        if sys.stdout is not None:
            print(json.dumps(result, ensure_ascii=False))
    except dev.DesktopWorkActive as exc:
        if sys.stderr is not None:
            print(str(exc), file=sys.stderr)
        sys.exit(20)
    except (OSError, ValueError, RuntimeError) as error:
        if sys.stderr is not None:
            print(str(error), file=sys.stderr)
        sys.exit(1)
