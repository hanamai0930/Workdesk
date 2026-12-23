"""Human-only desktop actions on files already bound to Workdesk records."""
import base64
from hashlib import sha256
import os
from pathlib import Path
import re
import subprocess

from . import workspace

# Shell association verbs are never offered for programs, scripts, links or web pages.
OPENABLE = {'.png', '.jpg', '.jpeg', '.gif', '.webp', '.txt', '.md', '.pdf', '.csv',
            '.docx', '.xlsx', '.pptx', '.mp3', '.wav', '.ogg', '.mp4', '.webm'}


def _resolve(service, ref, name, fingerprint):
    """Return the registered working directory, if applicable, and exact file bytes."""
    from .workspace_delegation import handoff_view
    from .workspace_delivery_receipt import current_file
    from .workspace_work import KIND
    source = ref['source']
    root = None
    if source in ('handoff', 'preview'):
        args = [ref[k] for k in ('chat_id', 'channel', 'reply_id', 'version')]
        if source == 'handoff':
            return handoff_view(service, *args, file=name, sha256=fingerprint, local=True)
        record = handoff_view(service, *args, file=name, sha256=fingerprint, mode='preview')
    elif source == 'project':
        with service.store.read() as db:
            root = Path(service.file_inspector.project(db, ref['project'])['root'])
        workspace.select_files(root, [name], service.locations.data, directories=False)
        return root, workspace.read_blob(root, name)
    elif source in ('work', 'unarchived'):
        work, attempt = ref['work'], ref['attempt']
        if source == 'unarchived':
            record = current_file(service, work, attempt, name)
        else:
            record = service.workspace_work.version(work, attempt, name, ref.get('tab', 'after'),
                                                    sha256_expected=fingerprint)
        with service.store.read() as db:
            project = service.collaboration.get(db, KIND, work)['project_id']
            root = Path(service.file_inspector.project(db, project)['root'])
    elif source == 'team':
        record = service.work_artifacts.workspace_preview(ref['team'], ref['run'], name, fingerprint)
    elif source == 'resource':
        record = service.resource_space.file(ref['id'])['file']
        record['file'] = record['name']
    elif source == 'object':
        record = service.workspace_work.object_version(ref['id'])
    elif source == 'unit':
        record = service.work_artifacts.preview(ref['item'], ref['run'], ref['version'], name)
    elif source == 'result':
        record = service.results.preview(ref['id'], name, ref['snapshot_hash'])
    elif source == 'native':
        record = service.results.images.preview(ref['scope'], ref['owner'], ref['entry'], fingerprint)
    else:
        raise ValueError('文件来源无法核对。')
    raw = (base64.b64decode(record['data'], validate=True) if 'data' in record
           else record['content'].encode('utf-8'))
    return root, {'file': record['file'], 'raw': raw, 'sha256': record['sha256']}


def _file_path(service, ref):
    name = workspace.relative(ref['file'])
    fingerprint = ref['sha256']
    if not re.fullmatch('[0-9a-f]{64}', fingerprint):
        raise ValueError('缺少文件版本。')
    root, blob = _resolve(service, ref, name, fingerprint)
    if ref['source'] == 'native' and name == f"生成图片-{fingerprint[:10]}{Path(blob['file']).suffix.replace('.jpg', '.jpeg')}":
        # Old references can still open the same bytes, using the server-derived name.
        name = blob['file']
    if (blob['file'] != name or blob['sha256'] != fingerprint or
            sha256(blob['raw']).hexdigest() != fingerprint):
        raise ValueError('文件与所选版本不一致，请重新查看。')
    if root is not None:
        try:
            workspace.plain(root, Path(root.anchor))
            if workspace.read_blob(root, name)['sha256'] == fingerprint:
                return root / name, False
        except (ValueError, OSError):
            pass
        if ref['source'] in ('project', 'unarchived') or ref.get('tab') == 'current':
            raise ValueError('当前文件已变化，请重新查看。')
        if ref['source'] == 'handoff' and Path(name).suffix.lower() in ('.exe', '.msi', '.com'):
            raise ValueError('原目录中的程序已变化或不存在。请右键打包下载原版本。')

    # Only on an explicit desktop action. Do not expose the record store, native
    # account folder or a mutable newer file as the original version.
    folder = Path(service.locations.user) / '文件副本' / fingerprint[:20]
    target = folder / Path(name).name
    workspace.plain(target, Path(folder.anchor), missing=True)
    folder.mkdir(parents=True, exist_ok=True)
    try:
        with workspace.io_path(target).open('xb') as stream:
            stream.write(blob['raw'])
    except FileExistsError:
        pass
    if workspace.read_blob(folder, target.name)['sha256'] != fingerprint:
        raise ValueError('本地副本被修改过，已保留修改。请另存为新文件。')
    return target, True


def _launch(action, path):
    if os.name != 'nt':
        raise ValueError('本机不支持 Windows 文件操作。')
    if action == 'reveal':
        explorer = Path(os.environ.get('WINDIR', r'C:\Windows')) / 'explorer.exe'
        subprocess.Popen([str(explorer), '/select,', str(path)], stdin=subprocess.DEVNULL,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    elif action == 'open':
        os.startfile(str(path), 'open')
    else:
        import ctypes
        from ctypes import wintypes
        class OpenAsInfo(ctypes.Structure):
            _fields_ = [('file', wintypes.LPCWSTR), ('class_name', wintypes.LPCWSTR), ('flags', wintypes.DWORD)]
        # OAIF_EXEC, no change of the registered default application.
        info = OpenAsInfo(str(path), None, 4)
        ole = ctypes.windll.ole32
        initialized = ole.CoInitializeEx(None, 2)
        try:
            result = ctypes.windll.shell32.SHOpenWithDialog(None, ctypes.byref(info))
        finally:
            if initialized >= 0:
                ole.CoUninitialize()
        if result < 0 and result != -2147023673:  # cancelled
            raise ValueError('无法打开应用选择窗口。')


def perform(service, request):
    action, ref = request.get('action'), request.get('ref')
    if (action not in ('path', 'reveal', 'open', 'choose') or not isinstance(ref, dict)
            or not all(isinstance(item, str) for item in ref.values())
            or not all(ref.get(k) for k in ('source', 'file', 'sha256'))):
        raise ValueError('不支持此文件操作。')
    if action in ('open', 'choose') and Path(ref['file']).suffix.lower() not in OPENABLE:
        raise ValueError('此文件只能在资源管理器中定位。')
    path, copied = _file_path(service, ref)
    if action != 'path':
        _launch(action, path)
    return {'copy': copied, **({'path': str(path)} if action == 'path' else {})}
