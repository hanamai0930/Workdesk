"""Operate one registered development instance without adopting another owner."""
from __future__ import annotations

import argparse
from contextlib import closing, contextmanager
from datetime import datetime, timezone
from hashlib import sha256
import json
import os
from pathlib import Path, PurePosixPath
import sqlite3
import socket
import subprocess
import sys
import tempfile
import time
from urllib.error import HTTPError, URLError
from urllib.parse import quote
from urllib.request import Request
import uuid

BASE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BASE / 'src'))
from researchos.workdesk.client import urlopen
from researchos.workdesk.instance import configure_environment, load_profile
from researchos.workdesk.paths import atomic_json, process_identity
from researchos.workdesk.store import digest
from researchos.workdesk.workspace import io_path


IDLE_EXIT_PAYLOAD = {'desktop_exit': True}


class RequestRejected(RuntimeError):
    """The local service returned an explicit rejection."""


class RequestUncertain(RuntimeError):
    """Transport failed; a submitted command must not be repeated automatically."""


class BackendHealthUnknown(ValueError):
    """The registered listener disappeared while its owning process was still present."""


class DesktopWorkActive(RuntimeError):
    """Exit code 20 asks the desktop to obtain consent before pausing work."""


def read_json(path, *, max_bytes=1024 * 1024):
    path = Path(path)
    physical = io_path(path)
    if physical.is_symlink() or (hasattr(physical, 'is_junction') and physical.is_junction()):
        raise ValueError('开发状态文件不能使用链接。')
    if physical.stat().st_size > max_bytes:
        raise ValueError('开发状态文件过大。')
    value = json.loads(physical.read_text(encoding='utf-8'))
    if not isinstance(value, dict):
        raise ValueError('开发状态文件格式无效。')
    return value


def request_json(url, *, token=None, payload=None, origin=None, timeout=3):
    headers = {'Content-Type': 'application/json'}
    if token:
        headers['Authorization'] = 'Bearer ' + token
    if origin:
        headers['Origin'] = origin
    raw = None if payload is None else json.dumps(payload, ensure_ascii=False).encode('utf-8')
    try:
        with urlopen(Request(url, data=raw, headers=headers), timeout=timeout) as response:
            value = json.loads(response.read(4 * 1024 * 1024 + 1))
    except HTTPError as exc:
        # The request URL may contain an entry token. Never print it.
        try:
            rejected = json.loads(exc.read(65536))
            error = rejected.get('error', '本地服务拒绝请求。')
        except (ValueError, AttributeError):
            rejected = {}
            error = '本地服务拒绝请求。'
        if exc.code >= 500 or (rejected.get('no_resend') is True and rejected.get('explicit_rejection') is not True):
            raise RequestUncertain('本地服务回执未知；保留原命令与停止意图，未自动重发。') from None
        raise RequestRejected('HTTP ' + str(exc.code) + '：' + str(error)) from None
    except (OSError, ValueError) as exc:
        raise RequestUncertain('本地服务连接或回执异常（' + type(exc).__name__ + '）；未自动重发。') from None
    if not isinstance(value, dict):
        raise RequestUncertain('本地服务回执格式异常；未自动重发。')
    return value


def same_path(value, expected):
    return isinstance(value, str) and Path(value).is_absolute() and Path(value).resolve() == Path(expected).resolve()


def checked_backend(profile):
    path = Path(profile['data_root']) / 'backend.json'
    if not path.is_file():
        return None
    state = read_json(path)
    if (state.get('app') != 'workdesk-control-v1' or state.get('protocol') not in (1, 2)
            or type(state.get('port')) is not int or not 1024 <= state['port'] <= 65535
            or type(state.get('pid')) is not int
            or any(not isinstance(state.get(k), str) or len(state[k]) != 43 for k in ('control', 'viewer'))):
        raise ValueError('开发控制服务状态无效；未发送控制命令。')
    origin = 'http://127.0.0.1:' + str(state['port'])
    try:
        health = request_json(origin + '/health')
    except RequestUncertain:
        if process_identity(state['pid'])['alive'] is False:
            return None
        raise BackendHealthUnknown('开发服务健康状态未知；保留原进程，未发送控制命令。') from None
    if (health.get('app') != state['app'] or health.get('protocol') != state.get('protocol')
            or health.get('instance') != state.get('instance')
            or not same_path(health.get('program_base'), profile['program_root'])):
        raise ValueError('开发控制服务身份不符；未发送控制命令。')
    identity = request_json(origin + '/api/v1/instance', token=state['viewer'])
    if (identity.get('schema') != 1 or identity.get('channel') != profile['channel']
            or identity.get('instance_id') != profile['instance_id']
            or identity.get('process_instance') != state['instance']
            or any(not same_path(identity.get(field), profile[field])
                   for field in ('program_root', 'user_root', 'data_root'))):
        raise ValueError('开发服务的程序或资料归属不符；未发送控制命令。')
    return {'state': state, 'origin': origin, 'identity': identity, 'process': process_identity(state['pid'])}


def checked_ui(profile):
    root = Path(profile['user_root']) / 'runtime/ui'
    if not root.is_dir():
        return None
    for path in sorted(root.glob('instance-*.json')):
        state = read_json(path)
        if state.get('port') != profile['ui_port']:
            continue
        if (not isinstance(state.get('token'), str) or len(state['token']) != 32
                or type(state.get('pid')) is not int):
            raise ValueError('开发界面入口回执无效。')
        origin = 'http://127.0.0.1:' + str(profile['ui_port'])
        try:
            health = request_json(origin + '/health')
        except RequestUncertain:
            if type(state.get('pid')) is int and process_identity(state['pid'])['alive'] is False:
                continue
            raise ValueError('开发界面健康状态未知；未终止原进程。') from None
        if (health.get('app') != 'workdesk-ui-02' or health.get('instance') != state.get('instance')
                or health.get('revision') != state.get('revision')):
            # Another revision may have left an old state file at the same port.
            continue
        if (health.get('instance_id') != profile['instance_id']
                or health.get('channel') != profile['channel']
                or any(not same_path(health.get(field), profile[field])
                       for field in ('program_root', 'user_root', 'data_root'))):
            raise ValueError('开发界面归属不符；未发送退出请求。')
        return {'state': state, 'origin': origin, 'process': process_identity(state['pid'])}
    return None


def command(profile, backend, kind, payload, *, operation_id=None):
    from researchos.workdesk.persistence import BACKUP_SECONDS
    identity = operation_id or str(uuid.uuid4())
    record = Path(profile['user_root']) / 'runtime/dev-operations' / (identity + '.json')
    if operation_id and record.exists():
        prior = read_json(record)
        if prior.get('kind') != kind or prior.get('instance_id') != profile['instance_id']:
            raise ValueError('暂停记录与本实例不符，请核对原任务。')
        if prior.get('state') == 'RECEIVED':
            return prior['result']['receipt']
        if prior.get('state') != 'REJECTED':
            saved = request_json(backend['origin'] + '/api/v1/receipt?id=' + identity,
                                 token=backend['state']['viewer'])
            if saved.get('state') != 'RECORDED' or saved.get('kind') != kind or not isinstance(saved.get('receipt'), dict):
                raise RequestUncertain('暂停回执待核，请回到原任务核对。命令 ' + identity)
            atomic_json(record, {**prior, 'state': 'RECEIVED', 'result': saved})
            return saved['receipt']
    value = {'id': identity, 'kind': kind, 'instance_id': profile['instance_id'],
             'process_instance': backend['state']['instance'], 'state': 'INTENT', 'at': time.time()}
    atomic_json(record, value)
    try:
        result = request_json(backend['origin'] + '/api/v1/command', token=backend['state']['control'],
                              payload={'id': identity, 'kind': kind, 'payload': payload},
                              timeout=BACKUP_SECONDS+30 if kind in {'backup.create','backup.restore'} else 25)
    except RequestRejected:
        atomic_json(record, {**value, 'state': 'REJECTED'})
        raise
    except RequestUncertain:
        atomic_json(record, {**value, 'state': 'UNKNOWN'})
        raise RequestUncertain('本次操作回执未知，命令 ' + identity + ' 已保留；未自动重发。') from None
    receipt = result.get('receipt')
    if not isinstance(receipt, dict):
        atomic_json(record, {**value, 'state': 'UNKNOWN'})
        raise RequestUncertain('操作回执格式无效，命令 ' + identity + ' 已保留；未自动重发。')
    atomic_json(record, {**value, 'state': 'RECEIVED', 'result': result})
    return receipt


def stop_marker(profile):
    return Path(profile['user_root']) / 'runtime/development-stop.json'


def retirement_snapshot(profile, backend, ui):
    if os.name != 'nt' or profile['channel'] != 'development' or not backend or not ui:
        return None
    state = backend['state']
    revision = backend['identity'].get('implementation_revision')
    if (state.get('core_engine') != 'go' or ui['state']['pid'] != state['pid']
            or ui['state'].get('instance') != state.get('instance') or not isinstance(revision, str)
            or len(revision) != 64 or any(c not in '0123456789abcdef' for c in revision)):
        return None
    return {'pid': state['pid'], 'creation': backend['process']['creation'], 'instance': state['instance'],
            'port': state['port'], 'revision': revision}


def listener_closed(port):
    try:
        # Windows may delay the local refusal for about two seconds.
        with socket.create_connection(('127.0.0.1', port), timeout=2.5):
            return False
    except ConnectionRefusedError:
        return True
    except OSError:
        return False


def accepted_retirement(profile, desktop_instance=None):
    """Find the exact stop command even when both of its listeners have closed."""
    if os.name != 'nt' or profile['channel'] != 'development':
        return None
    try:
        marker = read_json(stop_marker(profile))
        if marker.get('instance_id') != profile['instance_id']:
            return None
        target = marker['go_backend']
        identity, at = marker['operation_id'], marker['at']
        if str(uuid.UUID(identity)) != identity or type(at) not in (int, float):
            return None
        data = Path(profile['data_root'])
        state = read_json(data / 'backend.json')
        if (state.get('core_engine') != 'go' or type(target['pid']) is not int or target['pid'] <= 0
                or type(target['port']) is not int or not 1024 <= target['port'] <= 65535
                or not all(state.get(key) == target[key] for key in ('pid', 'port', 'instance'))
                or (desktop_instance is not None and target['instance'] != desktop_instance)):
            return None
        current = process_identity(target['pid'])
        if (current['alive'] is not True or not isinstance(target.get('creation'), str)
                or current['creation'] != target['creation']):
            return None
        revision = target['revision']
        if not isinstance(revision, str) or len(revision) != 64 or any(c not in '0123456789abcdef' for c in revision):
            return None
        db_path = data / 'tasks.sqlite3'
        if db_path.resolve() != db_path or not db_path.is_file():
            return None
        with closing(sqlite3.connect(db_path.as_uri() + '?mode=ro', uri=True, timeout=1)) as db:
            saved = db.execute('SELECT receipt,created FROM commands WHERE id=? AND kind=? AND payload_hash=?',
                               (identity, 'service.reload', digest(IDLE_EXIT_PAYLOAD))).fetchone()
        if not saved or saved[1] < at:
            return None
        receipt = json.loads(saved[0])
        if (receipt.get('instance') != target['instance'] or receipt.get('retire_service') is not True
                or receipt.get('no_dispatch') is not True or receipt.get('history_preserved') is not True
                or not listener_closed(target['port']) or not listener_closed(profile['ui_port'])):
            return None
        executable = Path(profile['program_root']) / 'runtime/workdesk-core' / revision / 'workdesk-core.exe'
        if executable.resolve() != executable or not executable.is_file():
            return None
        return {**target, 'accepted_at': saved[1], 'executable': executable}
    except (KeyError, TypeError, ValueError, AttributeError, OSError, sqlite3.Error):
        return None


def finish_retirement(profile, target):
    """Finish the already retired Go owner by its verified Windows process handle."""
    import ctypes as c
    from ctypes import wintypes as w

    kernel = c.WinDLL('kernel32', use_last_error=True)
    kernel.OpenProcess.argtypes = [w.DWORD, w.BOOL, w.DWORD]
    kernel.OpenProcess.restype = w.HANDLE
    kernel.GetProcessTimes.argtypes = [w.HANDLE] + [c.POINTER(w.FILETIME)] * 4
    kernel.QueryFullProcessImageNameW.argtypes = [w.HANDLE, w.DWORD, w.LPWSTR, c.POINTER(w.DWORD)]
    kernel.WaitForSingleObject.argtypes = [w.HANDLE, w.DWORD]
    kernel.WaitForSingleObject.restype = w.DWORD
    kernel.TerminateProcess.argtypes = [w.HANDLE, w.UINT]
    kernel.CloseHandle.argtypes = [w.HANDLE]
    handle = kernel.OpenProcess(0x100000 | 0x1000 | 0x0001, False, target['pid'])
    if not handle:
        return process_identity(target['pid'])['alive'] is False
    try:
        size = w.DWORD(32768)
        image = c.create_unicode_buffer(size.value)
        created, ended, kernel_time, user_time = (w.FILETIME() for _ in range(4))
        if (not kernel.GetProcessTimes(handle, c.byref(created), c.byref(ended), c.byref(kernel_time), c.byref(user_time))
                or str((created.dwHighDateTime << 32) | created.dwLowDateTime) != target['creation']
                or not kernel.QueryFullProcessImageNameW(handle, 0, image, c.byref(size))
                or not same_path(image.value, target['executable'])):
            return False
        grace = max(0, min(10, target['accepted_at'] + 10 - time.time()))
        event = kernel.WaitForSingleObject(handle, int(grace * 1000))
        if event == 0:
            return True
        if event != 258 or not listener_closed(target['port']) or not listener_closed(profile['ui_port']):
            return False
        # The Go owner has already retired. Closing it also closes its
        # non-inheritable kill-on-close Job handle for the compatibility bridge.
        return kernel.TerminateProcess(handle, 137) and kernel.WaitForSingleObject(handle, 3000) == 0
    finally:
        kernel.CloseHandle(handle)


def status(profile):
    stopping = False
    try:
        backend, ui = checked_backend(profile), checked_ui(profile)
    except BackendHealthUnknown:
        if accepted_retirement(profile) is None:
            raise
        backend, ui, stopping = None, None, True
    return {'channel': profile['channel'], 'instance_id': profile['instance_id'],
            'program_root': profile['program_root'], 'user_root': profile['user_root'],
            'data_root': profile['data_root'], 'ui_origin': ui['origin'] if ui else None,
            'ui_state': 'RUNNING' if ui else 'STOPPED',
            'backend_state': 'STOPPING' if stopping else 'RUNNING' if backend else 'STOPPED',
            'backend_identity': backend['identity'] if backend else None,
            'stop_requested': stop_marker(profile).exists()}


@contextmanager
def lifecycle_file_lock(path, create=True, *, wait=False):
    import msvcrt
    if path.resolve() != path:
        raise ValueError('实例锁位置无效。')
    mode = 'a+b' if create else 'r+b'
    with path.open(mode) as handle:
        handle.seek(0)
        try:
            msvcrt.locking(handle.fileno(), msvcrt.LK_LOCK if wait else msvcrt.LK_NBLCK, 1)
        except OSError:
            raise ValueError('该实例正在运行或处理其他操作。') from None
        try:
            yield
        finally:
            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)


def _snapshot_process_name(pid):
    """Read only the image name for a PID that cannot be queried directly."""
    if os.name != 'nt':
        return None
    import ctypes as c
    from ctypes import wintypes as w

    class ProcessEntry(c.Structure):
        _fields_ = [
            ('dwSize', w.DWORD), ('cntUsage', w.DWORD), ('th32ProcessID', w.DWORD),
            ('th32DefaultHeapID', c.c_size_t), ('th32ModuleID', w.DWORD), ('cntThreads', w.DWORD),
            ('th32ParentProcessID', w.DWORD), ('pcPriClassBase', w.LONG), ('dwFlags', w.DWORD),
            ('szExeFile', w.WCHAR * 260),
        ]

    kernel = c.WinDLL('kernel32', use_last_error=True)
    kernel.CreateToolhelp32Snapshot.argtypes = [w.DWORD, w.DWORD]
    kernel.CreateToolhelp32Snapshot.restype = w.HANDLE
    kernel.Process32FirstW.argtypes = kernel.Process32NextW.argtypes = [w.HANDLE, c.POINTER(ProcessEntry)]
    kernel.CloseHandle.argtypes = [w.HANDLE]
    snapshot = kernel.CreateToolhelp32Snapshot(0x00000002, 0)  # TH32CS_SNAPPROCESS
    if snapshot == w.HANDLE(-1).value:
        return None
    try:
        entry = ProcessEntry()
        entry.dwSize = c.sizeof(entry)
        found = kernel.Process32FirstW(snapshot, c.byref(entry))
        while found:
            if entry.th32ProcessID == pid:
                return entry.szExeFile or None
            found = kernel.Process32NextW(snapshot, c.byref(entry))
        return None
    finally:
        kernel.CloseHandle(snapshot)


def active_desktop(profile):
    record = Path(profile['user_root']) / 'runtime/desktop/launch-identity.json'
    if not record.exists():
        return None
    saved = read_json(record)
    root = Path(profile['program_root']) / 'runtime/workdesk-desktop'
    if (not same_path(saved.get('user_root'), profile['user_root']) or type(saved.get('pid')) is not int
            or not Path(saved.get('executable', '')).resolve().is_relative_to(root)):
        raise ValueError('桌面窗口归属待核对。')
    current = process_identity(saved['pid'])
    if current['alive'] is False or (current['creation'] and current['creation'] != saved.get('creation')):
        return None
    if not current['creation'] or current['alive'] is not True:
        # A protected service may have reused the PID after a reboot. A different
        # name rules out the old desktop. A matching name never proves ownership.
        expected = Path(saved['executable']).name.casefold()
        if expected == 'workdesk.desktop.exe' and saved.get('creation'):
            name = _snapshot_process_name(saved['pid'])
            if name and name.casefold() != expected:
                return None
        raise ValueError('桌面进程身份待核对。')
    return saved


def activate_window(saved):
    import ctypes
    from ctypes import wintypes
    api = ctypes.WinDLL('user32', use_last_error=True)
    callback = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    api.EnumWindows.argtypes = [callback, wintypes.LPARAM]
    api.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
    api.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
    api.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
    api.AllowSetForegroundWindow.argtypes = [wintypes.DWORD]
    api.IsWindowVisible.argtypes = api.IsIconic.argtypes = api.SetForegroundWindow.argtypes = [wintypes.HWND]
    api.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]
    api.AllowSetForegroundWindow(saved['pid'])

    @callback
    def activate(hwnd, unused):
        owner = wintypes.DWORD()
        api.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
        if owner.value != saved['pid']:
            return True
        title = ctypes.create_unicode_buffer(256)
        api.GetWindowTextW(hwnd, title, len(title))
        if title.value != saved.get('title', 'Workdesk · 工作台'):
            return True
        if api.IsWindowVisible(hwnd):
            if api.IsIconic(hwnd):
                api.ShowWindow(hwnd, 9)
            api.SetForegroundWindow(hwnd)
        else:
            api.PostMessageW(hwnd, 0x851B, 0, 0)  # The tray host restores its original main window.
        return False

    api.EnumWindows(activate, 0)


def _desktop_host(profile):
    from importlib.util import module_from_spec, spec_from_file_location
    spec = spec_from_file_location('workdesk_desktop_host', Path(profile['program_root']) / 'workdesk-ui/desktop_host.py')
    host = module_from_spec(spec)
    spec.loader.exec_module(host)
    return host


def _prepare_desktop(profile):
    if os.name != 'nt' or not (Path(profile['user_root']) / 'config/core.json').is_file():
        return None
    if active_desktop(profile):
        return None
    title = 'Workdesk · 开发' if profile['channel'] == 'development' else None
    return _desktop_host(profile).prepare(profile['program_root'], profile['user_root'], title=title,
                                          lifecycle_profile=profile)


def open_desktop(profile, ui):
    previous = active_desktop(profile)
    if ui and previous:
        if previous.get('process_instance') == ui['state']['instance']:
            activate_window(previous)
            return
        if not previous.get('process_instance'):
            activate_window(previous)
            raise ValueError('此窗口使用旧版启动记录，请在原窗口完成当前操作并关闭，再打开 Workdesk。')
        if _close_desktop(profile)['state'] == 'CLOSE_REQUESTED':
            raise ValueError('请先关闭原有 Workdesk 窗口。')
    host = _desktop_host(profile)
    title = 'Workdesk · 开发' if profile['channel'] == 'development' else None
    if not ui or not host.launch(ui['origin'] + '/s/' + ui['state']['token'] + '/', profile['program_root'], profile['user_root'], title=title, lifecycle_profile=profile):
        raise ValueError('桌面窗口未能打开，请核对 WebView2 运行环境。')
    record = Path(profile['user_root']) / 'runtime/desktop/launch-identity.json'
    atomic_json(record, {**read_json(record), 'process_instance': ui['state']['instance']})


def _development_inputs(base, previous):
    """Only switch complete, same-schema builds. Recheck at publication."""
    from researchos.workdesk import core_runtime
    files = core_runtime.development_sources(base)
    for name in ('core/go.mod', 'core/cmd/workdesk-core/main.go', 'contracts/core-v2.json',
                 'src/researchos/workdesk/core_runtime.py', 'workdesk-ui/static/ui-modules.js',
                 'workdesk-ui/dist/index.html', 'workdesk-ui/dist/.vite/manifest.json'):
        if name not in files:
            raise ValueError('开发构建尚不完整，保留原版本。缺少 ' + name)
    if any(path.resolve() != path for path in files.values()):
        raise ValueError('开发源码中有重定向路径，保留原版本。')
    contract = read_json(files['contracts/core-v2.json'])
    if (contract.get('storage_schema') != previous['storage_schema']
            or contract.get('control_protocol') != previous['protocol']):
        raise ValueError('资料格式或控制协议已变化，需要单独升级。未自动迁移资料。')
    assets = read_json(files['workdesk-ui/dist/.vite/manifest.json'])
    try:
        required = {name for entry in assets.values()
                    for name in (entry['file'], *entry.get('css', []), *entry.get('assets', []))}
        index = files['workdesk-ui/dist/index.html'].read_text(encoding='utf-8')
        complete = assets['index.html']['file'] in index and all('workdesk-ui/dist/' + name in files for name in required)
    except (KeyError, TypeError, AttributeError):
        complete = False
    if not complete:
        raise ValueError('开发界面尚未构建完整，保留原版本。请完成界面构建后再启动。')
    return {name: sha256(path.read_bytes()).hexdigest() for name, path in files.items()}


def _build_development_core(base, stage, inputs):
    # Use the registered local toolchain and module cache. No package downloads
    # or machine-wide changes on the path from the desktop shortcut.
    executable = stage / 'workdesk-core.exe'
    shell = Path(os.environ['SystemRoot']) / 'System32/WindowsPowerShell/v1.0/powershell.exe'
    args = [str(shell), '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned',
            '-File', str(base / 'tools/build_core.ps1'), '-Output', str(executable)]
    env = dict(os.environ, GOPROXY='off', GOWORK='off', GOMAXPROCS='2', GOFLAGS='-p=2 -mod=readonly')
    # A launch via PowerShell 7 can otherwise shadow Windows PowerShell's
    # built-in Utility module (including Get-FileHash) with an incompatible one.
    env.pop('PSMODULEPATH', None)
    try:
        result = subprocess.run(args, cwd=base, env=env, stdin=subprocess.DEVNULL, capture_output=True,
                                timeout=180, creationflags=subprocess.CREATE_NO_WINDOW)
    except subprocess.TimeoutExpired:
        raise ValueError('开发核心编译超时，保留原版本。') from None
    if result.returncode:
        log = stage.parent / 'development-core-build.log'
        log.write_text((result.stdout + result.stderr).decode('oem', errors='replace'), encoding='utf-8')
        raise ValueError('开发核心编译失败，保留原版本。请检查本地 Go 工具链和编译记录 ' + str(log))
    build = read_json(executable.with_suffix('.exe.build.json'))
    if build.get('source_files') != inputs or build.get('sha256') != sha256(executable.read_bytes()).hexdigest():
        raise ValueError('编译结果与当前 Go 源码不一致，未切换开发核心。')
    return executable, build['sha256']


def prepare_development_core(profile):
    """Called under the explicit launcher lock. Never retire a running owner."""
    from researchos.workdesk import core_runtime
    from researchos.workdesk.paths import Locations, data_owner_lock
    base = Path(profile['program_root'])
    if profile['channel'] != 'development' or load_profile(base) != profile:
        raise ValueError('仅可为已登记的开发副本准备核心。')
    locations = Locations.resolve(base)
    config = locations.user / 'config/core.json'
    original = read_json(config)
    if (config.resolve() != config or original.get('instance_id') != profile['instance_id']
            or locations.data != Path(profile['data_root']) or locations.user != Path(profile['user_root'])):
        raise ValueError('开发核心选择不属于当前实例，未切换。')
    state = status(profile)
    if state['backend_state'] != 'STOPPED' or state['ui_state'] != 'STOPPED':
        raise ValueError('开发版仍在运行。请保存工作并关闭开发窗口，重新打开时会自动更新。')
    previous = core_runtime.selection(locations)
    if not previous:
        raise ValueError('尚未选择 Go 核心，未自动安装。')
    old = previous['implementation_revision']
    previous_files = previous['source_files']
    proof = {**previous_files, 'core/workdesk-core.exe': previous['binary_sha256']}
    expected = base / 'runtime/workdesk-core' / old
    if (sha256(json.dumps(proof, sort_keys=True).encode()).hexdigest() != old
            or Path(original['manifest']).resolve() != expected / 'manifest.json'
            or Path(previous['executable']) != expected / 'workdesk-core.exe'):
        raise ValueError('原开发核心的版本、路径与清单不符，保留原选择。')
    core_runtime._verify_python_cache(locations, previous)
    inputs = _development_inputs(base, previous)
    if inputs == previous_files:
        core_runtime.verified_selection(locations)
        return {'state': 'CURRENT', 'implementation_revision': old}
    go_inputs = {name: value for name, value in inputs.items() if name.startswith('core/')}
    rebuild = go_inputs != {name: value for name, value in previous_files.items() if name.startswith('core/')}
    runtime = locations.user / 'runtime'
    with tempfile.TemporaryDirectory(dir=runtime, prefix='core-build-') as temporary:
        if rebuild:
            binary, binary_hash = _build_development_core(base, Path(temporary), go_inputs)
        else:
            binary, binary_hash = Path(previous['executable']), previous['binary_sha256']
        with data_owner_lock(locations.data):
            if load_profile(base) != profile or read_json(config) != original:
                raise ValueError('准备期间开发实例或核心选择已变化，未切换。')
            path, candidate = core_runtime.install_candidate(locations, binary)
            new = candidate['implementation_revision']
            if (candidate['binary_sha256'] != binary_hash or candidate['source_files'] != inputs
                    or not core_runtime.snapshot_matches(locations, new)
                    or _development_inputs(base, previous) != inputs):
                raise ValueError('准备期间开发文件已变化，保留原版本。请待构建结束后重新打开。')
            if load_profile(base) != profile or read_json(config) != original:
                raise ValueError('发布前开发实例或核心选择已变化，未切换。')
            selected = {**original, 'manifest': str(path)}
            receipt = {'state': 'PREPARED', 'previous': original, 'previous_revision': old,
                       'implementation_revision': new, 'rebuilt_go': rebuild}
            atomic_json(runtime / 'development-core-update.json', receipt)
            atomic_json(config, selected)
            try:
                if core_runtime.verified_selection(locations) != candidate:
                    raise ValueError('新开发版本校验失败。')
                atomic_json(runtime / 'development-core-update.json', {**receipt, 'state': 'UPDATED'})
            except BaseException:
                if read_json(config) == selected:
                    atomic_json(config, original)
                raise
    return {'state': 'UPDATED', 'implementation_revision': new, 'rebuilt_go': rebuild}


def _ensure_launch_core(profile):
    from researchos.workdesk.client import ensure_ui_core
    from researchos.workdesk.core_runtime import SourceMismatch
    try:
        return ensure_ui_core(profile)
    except SourceMismatch:
        if profile['channel'] != 'development':
            raise
    # Only a failed source check can reach here, before a new process starts.
    # Verify again through the normal startup path; never replay a user action.
    prepare_development_core(profile)
    try:
        core = ensure_ui_core(profile)
    except SourceMismatch:
        raise ValueError('启动期间开发代码再次变化，请待构建完成后重新打开开发版。') from None
    if core is None:
        raise ValueError('开发核心选择已变化，未回退到其他服务。')
    return core


def start(profile, *, open_window=True):
    marker = stop_marker(profile)
    if marker.exists():
        saved = read_json(marker)
        if saved.get('instance_id') != profile['instance_id']:
            raise ValueError('停止意图不属于此开发实例；保留原文件。')
        if accepted_retirement(profile):
            raise ValueError('原开发进程仍在退出，请从开发停止入口完成退出后再启动。')
        # A fresh, explicit start is the only operation which clears the fence.
        marker.unlink()
    configured = configure_environment(profile['program_root'])
    if configured != profile:
        raise ValueError('实例配置已变化，请重新启动。')
    # Prepare WebView while verifying the selected build and opening the
    # library. A failed or cancelled start closes the pipe without publishing
    # a bearer URL. Existing windows and older hosts keep the reuse path.
    pending = _prepare_desktop(profile) if open_window else None
    try:
        if _ensure_launch_core(profile) is not None:
            ui = checked_ui(profile)
            if ui is None:
                raise ValueError('Go核心已连接但界面身份未核对。')
            if pending:
                pending.attach(ui)
            elif open_window:
                open_desktop(profile, ui)
            return {'state': 'STARTED', 'instance_id': profile['instance_id'], 'ui_origin': ui['origin'], 'core_engine': 'go'}
    finally:
        if pending:
            pending.close_input()
    if profile['channel'] == 'release':
        raise ValueError('安装版核心选择缺失，请重新运行安装程序。')
    python = Path(profile['python_executable'])
    if not python.is_file():
        raise ValueError('登记的开发 Python 解释器不存在。')
    windowless = python.with_name('pythonw.exe')
    if os.name == 'nt' and windowless.is_file():
        python = windowless
    args = [str(python), '-B', '-X', 'utf8', str(Path(profile['program_root']) / 'workdesk-ui/server.py'),
            '--port', str(profile['ui_port'])]
    if open_window:
        args.append('--open')
    log = Path(profile['user_root']) / 'runtime/development-launch.log'
    log.parent.mkdir(parents=True, exist_ok=True)
    with log.open('ab') as stream:
        process = subprocess.Popen(args, cwd=profile['program_root'], env=os.environ.copy(),
                                   stdin=subprocess.DEVNULL, stdout=stream, stderr=stream,
                                   creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0)
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        ui = checked_ui(profile)
        if ui:
            return {'state': 'STARTED', 'instance_id': profile['instance_id'], 'ui_origin': ui['origin']}
        if process.poll() is not None:
            raise ValueError('开发入口已退出，尚未确认界面；请查看开发启动日志。')
        time.sleep(.15)
    raise ValueError('开发启动尚未确认；保留进程和日志，不重复启动。')


def _close_desktop(profile):
    record = Path(profile['user_root']) / 'runtime/desktop/launch-identity.json'
    if os.name != 'nt' or not record.is_file():
        return {'state': 'NO_NATIVE_WINDOW'}
    saved = read_json(record)
    if (not same_path(saved.get('user_root'), profile['user_root']) or type(saved.get('pid')) is not int
            or not isinstance(saved.get('creation'), str) or not isinstance(saved.get('executable'), str)):
        raise ValueError('桌面启动回执身份不完整；未关闭窗口。')
    executable = Path(saved['executable']).resolve()
    if not executable.is_relative_to(Path(profile['program_root']) / 'runtime/workdesk-desktop'):
        raise ValueError('桌面启动程序越出开发宿主目录；未关闭窗口。')
    current = process_identity(saved['pid'])
    if current['alive'] is False:
        return {'state': 'ALREADY_CLOSED'}
    if current['alive'] is not True or current['creation'] != saved['creation']:
        raise ValueError('桌面进程身份已经变化；未向旧 PID 发消息。')
    import ctypes as c
    from ctypes import wintypes as w
    kernel, user = c.WinDLL('kernel32', use_last_error=True), c.WinDLL('user32', use_last_error=True)
    kernel.OpenProcess.argtypes = [w.DWORD, w.BOOL, w.DWORD]; kernel.OpenProcess.restype = w.HANDLE
    kernel.QueryFullProcessImageNameW.argtypes = [w.HANDLE, w.DWORD, w.LPWSTR, c.POINTER(w.DWORD)]
    kernel.CloseHandle.argtypes = [w.HANDLE]
    handle = kernel.OpenProcess(0x1000, False, saved['pid'])
    if not handle:
        raise ValueError('无法核对桌面程序位置；未关闭窗口。')
    try:
        size = w.DWORD(32768); buffer = c.create_unicode_buffer(size.value)
        if not kernel.QueryFullProcessImageNameW(handle, 0, buffer, c.byref(size)) or Path(buffer.value).resolve() != executable:
            raise ValueError('桌面进程实际程序位置不符；未关闭窗口。')
    finally:
        kernel.CloseHandle(handle)
    callback_type = c.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)
    user.GetWindowThreadProcessId.argtypes = [w.HWND, c.POINTER(w.DWORD)]
    user.PostMessageW.argtypes = [w.HWND, w.UINT, w.WPARAM, w.LPARAM]
    user.EnumWindows.argtypes = [callback_type, w.LPARAM]
    user.GetWindowTextW.argtypes = [w.HWND, w.LPWSTR, c.c_int]
    closed = []
    def close(hwnd, unused):
        pid = w.DWORD(); user.GetWindowThreadProcessId(hwnd, c.byref(pid))
        if pid.value == saved['pid']:
            title = c.create_unicode_buffer(256)
            user.GetWindowTextW(hwnd, title, len(title))
            if title.value != saved.get('title', 'Workdesk · 工作台'):
                return True
            # Normal window close only; never terminate a process by name or PID.
            user.PostMessageW(hwnd, 0x0010, 0x5744434C, 0); closed.append(int(hwnd))
        return True
    user.EnumWindows(callback_type(close), 0)
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        if process_identity(saved['pid'])['alive'] is False:
            return {'state': 'CLOSED', 'windows': len(closed)}
        time.sleep(.1)
    return {'state': 'CLOSE_REQUESTED', 'windows': len(closed)}


def stop(profile, *, desktop_instance=None):
    # Validate all reachable owners before creating the stop fence.
    try:
        backend, ui = checked_backend(profile), checked_ui(profile)
    except BackendHealthUnknown:
        target = accepted_retirement(profile, desktop_instance)
        if target is None:
            raise
        if not finish_retirement(profile, target):
            raise RequestUncertain('原开发服务已接受退出，仍未确认进程结束；保留停止回执。') from None
        backend, ui = checked_backend(profile), checked_ui(profile)
        if backend or ui:
            raise RequestUncertain('原开发服务正在退出时发现其他入口，保留实例状态以待核对。') from None
    if desktop_instance is not None:
        for owner in (ui, backend if backend and backend['state'].get('core_engine') == 'go' else None):
            if owner and owner['state'].get('instance') != desktop_instance:
                raise ValueError('工作服务已更换，请在当前窗口核对后退出。')
    for owner in (backend, ui):
        if owner and (owner['process']['alive'] is not True or owner['process']['creation'] is None):
            raise ValueError('开发进程创建身份未核对；未请求停止。')
    marker = stop_marker(profile)
    operation = str(uuid.uuid4())
    target = retirement_snapshot(profile, backend, ui)
    marker.parent.mkdir(parents=True, exist_ok=True)
    if marker.exists():
        if read_json(marker).get('instance_id') != profile['instance_id']:
            raise ValueError('停止意图不属于此开发实例。')
        if backend:
            raise ValueError('开发停止意图已存在，原服务仍在；请核对原回执。')
    else:
        stop_intent = {'instance_id': profile['instance_id'], 'operation_id': operation, 'at': time.time()}
        if target:
            stop_intent['go_backend'] = target
        with marker.open('x', encoding='utf-8') as stream:
            json.dump(stop_intent, stream)
    can_undo_stop = backend is not None
    try:
        if backend:
            payload = IDLE_EXIT_PAYLOAD if desktop_instance is not None or target else {}
            receipt = command(profile, backend, 'service.reload', payload, operation_id=operation if target else None)
            if not receipt.get('retire_service'):
                raise RequestUncertain('开发服务尚未确认退休；保留停止意图与命令回执。')
            can_undo_stop = False
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                current = process_identity(backend['state']['pid'])
                if current['alive'] is False or (current['creation'] and current['creation'] != backend['process']['creation']):
                    break
                if current['alive'] is not True:
                    raise RequestUncertain('开发控制进程状态未知；保留停止意图，未关闭界面。')
                time.sleep(.1)
            else:
                target = accepted_retirement(profile, desktop_instance)
                if target is None or not finish_retirement(profile, target):
                    raise RequestUncertain('开发控制服务仍未退出；保留停止意图，不关闭未知后台。')
        if ui and not (backend and ui['state']['pid'] == backend['state']['pid']
                       and backend['state'].get('core_engine') == 'go'):
            request_json(ui['origin'] + '/s/' + ui['state']['token'] + '/api/dev-exit',
                         payload={'instance_id': profile['instance_id']}, origin=ui['origin'])
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                current = process_identity(ui['state']['pid'])
                if current['alive'] is False or (current['creation'] and current['creation'] != ui['process']['creation']):
                    break
                time.sleep(.1)
            else:
                raise RequestUncertain('开发界面服务退出尚未确认；保留停止意图和回执。')
        desktop = {'state': 'CALLER_WILL_CLOSE'} if desktop_instance is not None else _close_desktop(profile)
        if desktop['state'] == 'CLOSE_REQUESTED':
            raise RequestUncertain('后台已停止，桌面窗口仍在。请在原窗口确认关闭。')
        return {'state': 'STOPPED', 'instance_id': profile['instance_id'], 'desktop': desktop,
                'history_preserved': True, 'scope': 'development_only'}
    except RequestRejected:
        if can_undo_stop and marker.exists() and read_json(marker).get('operation_id') == operation:
            marker.unlink()
        raise


def required_backend(profile):
    backend = checked_backend(profile)
    if backend is None:
        raise ValueError('开发控制服务未运行；先通过开发入口打开界面。')
    return backend


EXIT_CONTROLS = {
    'task.pause': {}, 'partner.stop': {}, 'chat.api-stop': {}, 'tool.cancel': {},
    'native.control-stop': {}, 'extension.stop': {}, 'discussion.stop': {},
    'coordination.pause': {}, 'work-item.flow': {'action': 'pause'},
    'work-item.cooperation-intervene': {'action': 'interrupt'},
    'plan.queue': {'action': 'pause'}, 'planning.state': {'state': 'PAUSED'},
}


def describe_exit(activity):
    lines = []
    for entry in activity.get('details') or []:
        label = ' '.join(str(entry.get('label', '')).split())[:100]
        started = entry.get('started')
        if isinstance(started, (int, float)) and 0 < started <= time.time():
            elapsed = int(time.time()-started)
            label += f' · {elapsed//60} 分钟' if elapsed >= 60 else f' · {elapsed} 秒'
        if label:
            lines.append(label)
    lines.extend(str(item) for item in activity['waiting'])
    if not lines:
        lines.append('工作台正在运行或收尾。')
    if len(lines) > 5:
        lines = lines[:5] + [f'另有 {len(lines)-5} 项，请查看运行监控。']
    return '\n'.join(lines)


def exit_activity(backend):
    activity = request_json(backend['origin'] + '/api/v1/exit-activity', token=backend['state']['viewer'])
    if (type(activity.get('active')) is not bool or not isinstance(activity.get('actions'), list)
            or not isinstance(activity.get('waiting'), list)):
        raise ValueError('无法读取任务的退出状态，请稍后重试。')
    return activity


def pause_for_exit(profile, backend, activity):
    deadline = time.monotonic() + 40
    sent = set()
    while activity['active']:
        for action in activity['actions']:
            kind, key, payload = action.get('kind'), action.get('key'), action.get('payload')
            if (kind not in EXIT_CONTROLS or not isinstance(key, str) or not key or not isinstance(payload, dict)
                    or any(payload.get(k) != v for k, v in EXIT_CONTROLS[kind].items())):
                raise ValueError('暂停请求与本次任务不符，请在原任务核对。')
            identity = str(uuid.uuid5(uuid.UUID(profile['instance_id']), 'desktop-exit:' + kind + ':' + key))
            if identity in sent:
                continue
            sent.add(identity)
            try:
                command(profile, backend, kind, payload, operation_id=identity)
            except RequestRejected:
                # A task may have completed after the snapshot, or its owner may have changed.
                if any(a.get('key') == key and a.get('kind') == kind for a in exit_activity(backend)['actions']):
                    raise
            break  # Recheck ownership and state before the next control.
        else:
            time.sleep(.25)
        activity = exit_activity(backend)
        if activity['active'] and time.monotonic() >= deadline:
            reasons = describe_exit(activity)
            raise ValueError('仍在等待任务安全退出，请在工作台核对进度。' + reasons)


def close_desktop(profile, pid, *, probe=False, pause_running=False):
    # A stale desktop must not retire a replacement service or another instance.
    owner = active_desktop(profile)
    if not owner or pid != owner.get('pid'):
        raise ValueError('当前窗口与实例的桌面登记不符，请核对本机运行状态。')
    try:
        backend, ui = checked_backend(profile), checked_ui(profile)
    except BackendHealthUnknown:
        desktop_instance = owner.get('process_instance')
        if not desktop_instance or accepted_retirement(profile, desktop_instance) is None:
            raise
        if probe:
            return {'state': 'FINISHING_RETIREMENT'}
        stop(profile, desktop_instance=desktop_instance)
        backend, ui = None, None
    if ui and ui['state'].get('instance') != owner.get('process_instance'):
        raise ValueError('界面服务已更换，请在当前实例核对后退出。')
    if backend:
        if backend['state'].get('core_engine') == 'go' and backend['state'].get('instance') != owner.get('process_instance'):
            raise ValueError('工作服务已更换，请在当前实例核对后退出。')
        activity = exit_activity(backend)
        if activity['active']:
            if probe or not pause_running:
                raise DesktopWorkActive(describe_exit(activity))
            pause_for_exit(profile, backend, activity)
    if probe:
        return {'state': 'IDLE'}
    if backend or ui:
        try:
            stop(profile, desktop_instance=owner['process_instance'])
        except RequestRejected:
            if not pause_running and backend:
                activity = exit_activity(backend)
                if activity['active']:
                    raise DesktopWorkActive(describe_exit(activity)) from None
            raise
    data_lock = Path(profile['data_root']) / 'backend.lock'
    if data_lock.exists():
        with lifecycle_file_lock(data_lock, create=False):
            pass
    return {'state': 'STOPPED'}


def package_files(root, manifest, *, target=None):
    """Verify and optionally copy the same stream. Yield metadata, never a whole database."""
    from researchos.workdesk.persistence import MAX_TOTAL, check_file_count, snapshot_file_limit, snapshot_file
    if manifest.get('schema') != 1 or not isinstance(manifest.get('files'), dict):
        raise ValueError('开发备份清单格式无效。')
    body = {k: v for k, v in manifest.items() if k != 'manifest_hash'}
    digest = sha256(json.dumps(body, ensure_ascii=False, sort_keys=True, separators=(',', ':'), allow_nan=False).encode()).hexdigest()
    check_file_count(manifest['files'])
    if digest != manifest.get('manifest_hash') or 'tasks.sqlite3' not in manifest['files']:
        raise ValueError('开发备份清单摘要无效。')
    total = 0
    for name, item in manifest['files'].items():
        parts = PurePosixPath(name)
        if (not name or parts.is_absolute() or '\\' in name or ':' in name
                or any(p in {'', '.', '..'} for p in name.split('/'))):
            raise ValueError('开发备份文件位置越界。')
        if name != 'tasks.sqlite3' and not name.startswith(('tasks/', 'implementations/', 'integration-journals/', 'capabilities/', 'results/')):
            raise ValueError('开发备份文件不在应用状态范围。')
        if any(p.lower() in {'.env', 'auth.json', 'credentials.json', 'backend.json', 'home'} for p in parts.parts):
            raise ValueError('开发备份不能包含认证或运行状态文件。')
        path = (root / 'state' / name).resolve()
        if not path.is_relative_to((root / 'state').resolve()):
            raise ValueError('开发备份文件位置越界。')
        for candidate in (root / 'state' / name, *(root / 'state' / name).parents):
            physical = io_path(candidate)
            if physical.is_symlink() or (hasattr(physical, 'is_junction') and physical.is_junction()):
                raise ValueError('开发备份文件不能使用链接。')
        limit = snapshot_file_limit(name)
        physical = io_path(path)
        size = physical.stat().st_size; total += size
        if size > limit or total > MAX_TOTAL:
            raise ValueError('开发备份超过文件或总量上限。')
        if not isinstance(item,dict) or item.get('bytes')!=size or not item.get('sha256'):
            raise ValueError('开发备份文件与清单不符。')
        yield name, snapshot_file(physical, limit=size, expected=item, target=target/name if target else None,
                                  mismatch='开发备份文件与清单不符。')


def recovery_root(profile):
    root = Path(profile['program_root']).parent
    if profile.get('development_root') and Path(profile['development_root']).resolve() != root.resolve():
        raise ValueError('开发恢复根与程序所在开发根不符。')
    recovery = root / 'recovery'
    for path in (recovery, *recovery.parents):
        physical = io_path(path)
        if physical.is_symlink() or (hasattr(physical, 'is_junction') and physical.is_junction()):
            raise ValueError('开发恢复根不能使用链接。')
    return recovery


def backup(profile):
    backend = required_backend(profile)
    receipt = command(profile, backend, 'backup.create', {})
    return export_ready_backup(profile, receipt)


def export_ready_backup(profile, receipt):
    """Resume export from an already recorded READY receipt; never create again."""
    source = Path(receipt.get('root', '')).resolve()
    if receipt.get('state') != 'READY' or source.parent != Path(profile['data_root']) / 'backups':
        raise ValueError('开发备份回执位置或状态无效。')
    from researchos.workdesk.persistence import MANIFEST_LIMIT, write_manifest
    manifest = read_json(source / 'manifest.json', max_bytes=MANIFEST_LIMIT)
    if manifest.get('manifest_hash') != receipt.get('manifest_hash'):
        raise ValueError('开发备份回执和清单不符。')
    recovery = recovery_root(profile)
    target = recovery / ('data-' + datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ') + '-' + str(uuid.uuid4()))
    io_path(target).mkdir(parents=True, exist_ok=False)
    for unused in package_files(source, manifest, target=target/'state'):
        pass
    write_manifest(target,manifest)
    atomic_json(target / 'development-export.json', {'schema': 1, 'instance_id': profile['instance_id'],
                'source_data': profile['data_root'], 'backup_id': receipt['backup_id'],
                'manifest_hash': receipt['manifest_hash'], 'source_backup': str(source), 'created': time.time()})
    return {'state': 'EXPORTED', 'source': str(target), 'backup_id': receipt['backup_id'],
            'manifest_hash': receipt['manifest_hash'], 'files': len(manifest['files']), 'no_activation': True}


def restore_check(profile, source):
    recovery = recovery_root(profile)
    source = Path(source).resolve()
    if not source.is_relative_to(recovery.resolve()) or source == recovery.resolve():
        raise ValueError('恢复检查只接受开发 recovery 内的明确备份副本。')
    from researchos.workdesk.persistence import MANIFEST_LIMIT
    exported, manifest = read_json(source / 'development-export.json'), read_json(source / 'manifest.json', max_bytes=MANIFEST_LIMIT)
    if exported.get('instance_id') != profile['instance_id'] or exported.get('manifest_hash') != manifest.get('manifest_hash'):
        raise ValueError('恢复副本不属于此开发实例。')
    for unused in package_files(source, manifest):
        pass
    backend = required_backend(profile)
    receipt = command(profile, backend, 'backup.restore', {'source': str(source), 'manifest_hash': manifest['manifest_hash']})
    target = Path(receipt.get('target', '')).resolve()
    if (receipt.get('state') != 'STAGED' or not receipt.get('no_dispatch')
            or target.parent != Path(profile['user_root']) / 'libraries' or target == Path(profile['data_root'])):
        raise ValueError('恢复暂存结果的位置或状态无效；未激活。')
    with closing(sqlite3.connect('file:' + quote(str(io_path(target / 'tasks.sqlite3'))) + '?mode=ro', uri=True)) as connection:
        if connection.execute('PRAGMA integrity_check').fetchone()[0] != 'ok':
            raise ValueError('开发恢复暂存库完整性检查失败；未激活。')
        counts = {table: connection.execute('SELECT COUNT(*) FROM ' + table).fetchone()[0]
                  for table in ('projects', 'tasks', 'attempts')}
    result = {**receipt, 'state': 'VERIFIED_STAGED', 'counts': counts, 'active_data_unchanged': profile['data_root']}
    atomic_json(source / ('restore-check-' + receipt['restore_id'] + '.json'), result)
    return result


def main(argv=None):
    parser = argparse.ArgumentParser(description='仅操作已登记的 Workdesk 开发实例；不切换日用资料。')
    parser.add_argument('action', choices=('start', 'status', 'stop', 'prepare-core', 'backup', 'restore-check', 'close-desktop'))
    parser.add_argument('--desktop-pid', type=int)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument('--probe', action='store_true')
    modes.add_argument('--pause-running', action='store_true')
    parser.add_argument('--source', help='restore-check 的开发备份导出目录')
    parser.add_argument('--no-open', action='store_true', help='启动本地服务但不打开桌面窗口')
    parser.add_argument('--notify', action='store_true', help='启动失败时显示窗口提示')
    args = parser.parse_args(argv)
    try:
        profile = load_profile(BASE)
        if profile is None:
            raise ValueError('本仓库没有已登记的开发实例；未启动或控制其他实例。')
        if args.action == 'restore-check' and not args.source:
            raise ValueError('恢复检查需要 --source 指定开发备份导出目录。')
        if args.action == 'close-desktop':
            lock = Path(profile['user_root']) / 'runtime/development-lifecycle.lock'
            with lifecycle_file_lock(lock, create=False):
                result = close_desktop(profile, args.desktop_pid, probe=args.probe, pause_running=args.pause_running)
        elif args.action in ('start', 'stop', 'prepare-core'):
            runtime = Path(profile['user_root']) / 'runtime'
            runtime.mkdir(parents=True, exist_ok=True)
            with lifecycle_file_lock(runtime / 'development-lifecycle.lock', wait=True):
                if args.action == 'prepare-core':
                    result = prepare_development_core(profile)
                else:
                    result = start(profile, open_window=not args.no_open) if args.action == 'start' else stop(profile)
        elif args.action == 'status':
            result = status(profile)
        elif args.action == 'backup':
            result = backup(profile)
        else:
            result = restore_check(profile, args.source)
        if sys.stdout:
            print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0
    except DesktopWorkActive as exc:
        if sys.stderr is not None:
            print(str(exc), file=sys.stderr)
        return 20
    except (ValueError, OSError, RuntimeError, sqlite3.Error) as exc:
        message = str(exc)
        if sys.stderr:
            print('开发操作未完成：' + message, file=sys.stderr)
        if args.notify and os.name == 'nt':
            import ctypes
            ctypes.windll.user32.MessageBoxW(None, message, 'Workdesk · 开发操作未完成', 16)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
