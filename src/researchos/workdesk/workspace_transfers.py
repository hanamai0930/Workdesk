"""Resolve authorized file records for the local UI. Client strings are never OS paths."""
from contextlib import contextmanager
from hashlib import sha256
import json
from pathlib import Path
import re
import secrets
import tempfile
import time

from . import workspace
from .store import digest
from .workspace_objects import blob_record, checked_record, project_file, upload_name

_EXPIRY = 24 * 3600
_TOKEN = re.compile('[a-f0-9]{48}')


def _uploads(service):
    data = service.locations.data.resolve()
    user = service.locations.user or data.parent
    folder = user / 'workspace-uploads' / digest(str(data))
    if folder.is_relative_to(data):
        raise ValueError('文件暂存位置不能与资料库重叠。')
    workspace.plain(folder, Path(folder.anchor), missing=True)
    folder.mkdir(parents=True, exist_ok=True)
    return folder


def _slot(service, key):
    if not isinstance(key, str) or not _TOKEN.fullmatch(key):
        raise ValueError('无效的上传标识。')
    root = _uploads(service)
    return workspace.plain(root / key, root, missing=True)


def cancel(service, key):
    folder = _slot(service, key)
    if folder.is_dir():
        for name in ('receipt.json', 'payload'):
            workspace.plain(folder / name, folder, missing=True).unlink(missing_ok=True)
        folder.rmdir()
    return {'cancelled': True}


def cleanup_uploads(service):
    root = _uploads(service)
    reclaimed = 0
    for folder in root.iterdir():
        if not _TOKEN.fullmatch(folder.name):
            continue
        try:
            workspace.plain(folder, root)
            payload = workspace.plain(folder / 'payload', folder, missing=True)
            stamp = payload.stat() if payload.exists() else None
            if max(folder.stat().st_mtime, stamp.st_mtime if stamp else 0) < time.time() - _EXPIRY:
                cancel(service, folder.name)
                reclaimed += stamp.st_size if stamp else 0
        except (OSError, ValueError):
            continue
    return reclaimed


def _begin(service, name, size):
    from .workspace_space import GIB, policy, verify_volume
    name = upload_name(name)
    if type(size) != int or not 0 < size < 2**53:
        raise ValueError('请选择有明确大小的非空文件。')
    cleanup_uploads(service)
    key = secrets.token_hex(24)
    slot = _slot(service, key)
    with service.store.read() as db:
        verify_volume(slot.parent, policy(db)['volume_reserve_gib'] * GIB, size)
    slot.mkdir()
    return {'upload_id': key, 'file': name, 'path': str(slot / 'payload'), 'bytes': size}


def _finish(service, params):
    key = params['upload_id']
    slot = _slot(service, key)
    path = workspace.plain(slot / 'payload', slot)
    if (workspace.file_stamp(path.lstat())[2] != params['bytes'] or
            not re.fullmatch('[a-f0-9]{64}', params['sha256'])):
        raise ValueError('上传未完成，请重新选择原文件。')
    receipt = {'upload_id': key, 'file': upload_name(params['file']),
               'bytes': params['bytes'], 'sha256': params['sha256']}
    with (slot / 'receipt.json').open('x', encoding='utf8') as f:
        json.dump(receipt, f, ensure_ascii=False)
    return receipt


def uploaded(service, upload_id, file):
    slot = _slot(service, upload_id)
    try:
        path = workspace.plain(slot / 'receipt.json', slot)
        if path.stat().st_mtime < time.time() - _EXPIRY or path.stat().st_size > 4096:
            raise ValueError()
        receipt = json.loads(path.read_text(encoding='utf8'))
        if receipt['file'] != upload_name(file) or receipt['upload_id'] != upload_id:
            raise ValueError()
        record = checked_record(slot, 'payload', receipt)
        return {**record, 'file': file}
    except (KeyError, OSError, TypeError, ValueError):
        raise ValueError('附件暂存已失效或原件发生变化，请重新选择。') from None


def _handoff(service, ref):
    from .workspace_delegation import handoff_view
    return handoff_view(service, *(ref[k] for k in ('chat_id', 'channel', 'reply_id', 'version')),
                        file=ref.get('file'), registered=True)


def _work(service, ref, name):
    from .workspace_work import KIND
    work_id, attempt = ref['work'], ref['attempt']
    tab = ref.get('tab', 'after')
    with service.store.read() as db:
        work = service.collaboration.get(db, KIND, work_id)
        service.work_records.guard(db, 'task', work['task_id'])
        if tab == 'current':
            # The old current-tab endpoint checks the instruction, membership and project relocation.
            return service.workspace_work.version(work_id, attempt, name, 'current',
                                                  sha256_expected=ref.get('sha256'), metadata=True)
        if tab not in ('before', 'after'):
            raise ValueError('回合文件版本无效。')
        pair = service.workspace_work.version_pair(db, work, attempt, name, read_before=tab == 'before', metadata=True)
        record = pair[0 if tab == 'before' else 1]
        if not record:
            raise ValueError('所选回合没有这个版本。')
        if tab == 'after':
            result = service.collaboration.get(db, 'work_result', work['versions'][attempt]['result_id'])
            record['direct'] = result['snapshot'].get('storage') == 'project'
        return record


def _resolve(service, ref, name, expected):
    source = ref['source']
    if source == 'handoff':
        from .workspace_fingerprints import version
        folder, manifest, direct = _handoff(service, ref)
        if name not in manifest:
            raise ValueError('文件不属于此交付版本。')
        fields = version(service, folder, name, manifest[name])
        if fields['sha256'] != expected:
            raise ValueError('文件与交付版本不符。')
        return dict(checked_record(folder, name, fields), direct=direct)
    if source == 'project':
        with service.store.read() as db:
            project = service.file_inspector.project(db, ref['project'])
            root = Path(project['root'])
        project_file(service, root, name)
        return dict(workspace.describe_file(root, name), direct=True)
    if source == 'object':
        with service.store.read() as db:
            row = blob_record(service, db, ref['id'])
            return dict(row, direct=row.get('storage') == 'project')
    if source == 'work':
        return _work(service, ref, name)
    if source == 'unarchived':
        from .workspace_delivery_receipt import current_file
        return dict(current_file(service, ref['work'], ref['attempt'], name, metadata=True), direct=True)
    if source == 'result':
        with service.store.read() as db:
            row = service.collaboration.get(db, 'work_result', ref['id'])
            service.work_records.guard(db, 'task', row['task_id'])
            if row['snapshot_hash'] != ref['snapshot_hash'] or name not in row['snapshot']['manifest']:
                raise ValueError('文件不属于所选成果。')
            root = service.results.file_root(db, row)
            path = service.results.location(row, name)
            return dict(checked_record(root, path, row['snapshot']['manifest'][name]), file=name,
                        direct=row['snapshot'].get('storage') == 'project')
    if source == 'team':
        return service.work_artifacts.workspace_preview(ref['team'], ref['run'], name, expected, metadata=True)
    if source == 'unit':
        return service.work_artifacts.preview(ref['item'], ref['run'], ref['version'], name, metadata=True)
    if source in ('preview', 'resource', 'native'):
        from .workspace_file_actions import _resolve as legacy
        return legacy(service, ref, name, expected)[1]
    raise ValueError('文件来源无法核对。')


def resolve(service, ref):
    if not isinstance(ref, dict) or not all(isinstance(v, str) for v in ref.values()):
        raise ValueError('文件标识无效。')
    name = workspace.relative(ref['file'])
    expected = ref.get('sha256')
    if not expected and ref['source'] not in ('project', 'unarchived'):
        raise ValueError('请从原记录重新选择文件版本。')
    record = _resolve(service, ref, name, expected)
    if record['file'] != name or (expected and record['sha256'] != expected):
        raise ValueError('文件与所选版本不一致，请核对原件。')
    if 'raw' in record:
        if sha256(record['raw']).hexdigest() != record['sha256']:
            raise ValueError('已保存的文件版本不一致。')
        record['bytes'] = len(record['raw'])
    else:
        path = Path(record['path']).absolute()
        workspace.plain(path, Path(path.anchor))
    return record


@contextmanager
def _preview_source(record):
    if 'path' in record:
        yield record
    else:
        with tempfile.TemporaryDirectory(prefix='workdesk-preview-') as tmp:
            path = Path(tmp) / 'payload'
            path.write_bytes(record['raw'])
            yield {**record, 'path': path}


def info(service, request):
    with workspace.verified_view():
        record = resolve(service, request['ref'])
    fields = {k:record[k] for k in ('file','bytes','sha256')}
    fields['storage'] = record.get('storage') or ('project' if record.get('direct') else 'snapshot')
    if request.get('preview') is True:
        from .workspace_previews import preview
        with _preview_source(record) as source:
            return {**preview(source, request), **fields}
    return fields


def _descriptor(record):
    from .workspace_previews import stream_mime
    fields = {k:record[k] for k in ('file','bytes','sha256')}
    if 'path' in record:
        path = workspace.io_path(record['path'])
        proof = record['_proof']
        fields.update(inode=proof[1], modified=int(proof[3]), changed=int(proof[4]))
        return {**fields, 'path': str(path), 'mime': stream_mime(record['file'])}
    import base64
    return {**fields, 'data': base64.b64encode(record['raw']).decode('ascii'),
            'mime': stream_mime(record['file'])}


def dispatch(service, params):
    """Private pipe to the owner core only. Never relay paths in HTTP JSON."""
    action = params['action']
    if action == 'begin':
        return _begin(service, params['file'], params['bytes'])
    if action == 'finish':
        return _finish(service, params)
    if action == 'cancel':
        return cancel(service, params['upload_id'])
    if action == 'read':
        with workspace.verified_view():
            return _descriptor(resolve(service, params['ref']))
    if action == 'pack' and params['ref'].get('source') == 'handoff' and 'file' not in params['ref']:
        from .workspace_fingerprints import version
        root, manifest, _ = _handoff(service, params['ref'])
        files = []
        for name, fields in manifest.items():
            path = workspace.plain(root / workspace.relative(name), Path(root.anchor))
            fields = version(service, root, name, fields)
            if workspace.file_stamp(workspace.io_path(path).lstat())[2] != fields['bytes']:
                raise ValueError('原件已变化，无法打包。')
            files.append({'file': name, 'path': str(workspace.io_path(path)), **fields})
        return {'files': files}
    raise ValueError('无法取回指定文件。')
