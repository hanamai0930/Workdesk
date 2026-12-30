"""Locate current working files by content and retain older read-only handoffs."""
from datetime import datetime
from pathlib import Path
import json
import re

from . import workspace, workspace_fingerprints as fingerprints
from .store import digest

FILES = 'workspace_delegation_files'


def work_records(room):
    """One Work record per delegation, derived from the original queue. Never enqueue a second task."""
    messages = {m['id']: m for m in room['messages']}
    grouped = {}
    for reply in room.get('replies', []):
        if reply.get('stage') and reply.get('mode') in ('delegate','action'):
            grouped.setdefault(reply['message_id'], []).append(reply)
    records = []
    for identity, steps in grouped.items():
        request = messages.get(identity)
        if not request or not (request.get('delegation') or request.get('flow', {}).get('work')):
            continue
        current = next((s for s in steps if s['status'] == 'running'), None) or next(
            (s for s in steps if s['status'] not in ('completed', 'skipped')), None)
        final = next((messages.get(step.get('reply_id')) for step in reversed(steps)
                      if step['status'] == 'completed'), None)
        done = final and final.get('handoff', {}).get('status') == 'done'
        records.append({'id': identity, 'origin': request['location'], 'created': request['at'],
                        'state': current['status'] if current else 'completed' if done else 'paused',
                        'active_id': current['id'] if current else None, 'stage': current['stage'] if current else final.get('handoff', {}).get('stage') if final else None,
                        'reply_ids': [r['reply_id'] for r in steps if r.get('reply_id')],
                        'result_id': final['id'] if done else None})
    return records


def catalog_records(db, chat_id):
    # Read through the owning conversation so older handoffs need no migration.
    rows = db.execute("""SELECT data FROM collaboration WHERE kind='discussion_room'
        AND data->>'$.location.chat_id'=? AND (instr(data, '"delegation"')>0 OR instr(data, '"flow"')>0) ORDER BY updated DESC""", (chat_id,))
    return [item for raw, in rows for item in work_records(json.loads(raw))]


def directory(created, step, provider):
    stamp = datetime.fromtimestamp(created).strftime('%Y-%m-%d %H时%M分%S秒 %f')
    name = {'codex':'ChatGPT','deepseek':'DeepSeek','kimi':'Kimi','claude':'Claude',
            'gemini':'Gemini','grok':'Grok','qwen':'Qwen','glm':'GLM'}.get(provider, '伙伴')
    return f'协作成果/协作 {stamp}/{step + 1:02d} {name}'


def file_root(service, baseline):
    if baseline.get('reference'):
        return Path(baseline['root'])
    return service.work_file_rework_applications.folder(baseline)


def check_record(service, baseline):
    if baseline.get('missing'):
        raise ValueError('交付未齐，不能作为完整底稿继续派发。')
    if not baseline.get('reference'):
        service.work_file_rework_applications.require_baseline(baseline)
    elif digest({k:v for k,v in baseline.items() if k != 'version'}) != baseline['version']:
        raise ValueError('交接文件记录不一致。')


def check_prior(service, db, project_id, root, info):
    latest = None
    for reply_id in info['previous']:
        saved = service.collaboration.get(db, FILES, FILES + ':' + reply_id)
        baseline = saved['baseline']
        if saved['project_id'] != project_id or saved['message_id'] not in (info['message_id'], info.get('base_message_id')):
            raise ValueError('交接文件所属任务已变化。')
        workspace.plain(Path(baseline['root']), root)
        check_record(service, baseline)
        baseline = fingerprints.verified_baseline(service, baseline)
        if workspace.current_manifest(baseline['root'], baseline['paths']) != baseline['manifest']:
            raise ValueError('前序成果已改动或缺失，请核对项目中的原文件。')
        # A reviewer's scratch changes are evidence, never the new integration base.
        if saved['stage'] != 'review':
            latest = baseline
    return latest


def prepare_directory(service, db, task, root, info):
    # A new working copy for each turn, never an OS sandbox. Never reuse a prior directory.
    from .workspace_project import check_sources, SOURCE_FOLDER
    target = root / workspace.relative(info['directory'])
    workspace.plain(target, root, missing=True)
    references = check_sources(service,db,task,info,root)
    prior = check_prior(service, db, task['project_id'], root, info)
    growth = sum(f['bytes'] for f in prior['manifest'].values()) if prior else 0
    growth += sum(f['bytes'] for ref in references for f in ref['manifest'].values())
    service.workspace_chats.locations.space.guard(db, task['project_id'], root, workspace_growth=growth)
    if prior:
        workspace.copy_manifest(file_root(service, prior), target, prior['manifest'])
    else:
        target.mkdir(parents=True, exist_ok=False)
    for i,ref in enumerate(references,1):
        destination = workspace.plain(target / SOURCE_FOLDER / str(i), target, missing=True)
        workspace.copy_manifest(file_root(service, ref),destination,ref['manifest'])
    return workspace.plain(target, root)


def _browser_runtime(path):
    """Chromium verification profiles are local runtime data, even when small."""
    if re.fullmatch(r'chrome(?:_chrome)?_BITS_\d+_\d+', path.name, re.I):
        return True
    folder = workspace.io_path(path)
    return (folder / 'Local State').is_file() and (
        (folder / 'Default').is_dir() or (folder / 'Last Browser').is_file()
        or (folder / 'Last Version').is_file())


def _checked_folder(service, db, row, task, attempt, info):
    checks = service.work_file_rework_applications
    root = Path(checks.root(db, row))
    base = root / workspace.relative(info['directory'])
    if base != Path(attempt['workspace']):
        raise ValueError('协作目录已变化，交接暂停。')
    workspace.plain(base, root)
    from .workspace_project import check_sources, SOURCE_FOLDER
    for i,ref in enumerate(check_sources(service,db,task,info,root),1):
        directory_root = workspace.plain(base / SOURCE_FOLDER / str(i),base)
        if workspace.current_manifest(directory_root,ref['paths']) != ref['manifest']:
            raise ValueError('本轮参考副本被修改，已暂停交接，原始版本仍可核对。')
    check_prior(service, db, row['project_id'], root, info)
    return base


def capture(service, db, row, task, attempt, info, reply_id, outputs=None):
    base = _checked_folder(service, db, row, task, attempt, info)
    names, _ = workspace.select_files(base, [f.name for f in base.iterdir()
        if f.name.lower() not in workspace.PRIVATE | workspace.SKIP_DIRS and
        not f.name.lower().startswith(('.env.', workspace.TURN_INPUT_PREFIX))], service.locations.data,
        skip_directory=_browser_runtime, skip_unavailable=True)
    if outputs is not None and (not isinstance(outputs, list) or len(outputs)>64
                                or any(not isinstance(n,str) or workspace.relative(n) != n for n in outputs)
                                or len(set(outputs)) != len(outputs)):
        raise ValueError('伙伴列出的交付文件有重复、缺失或超出本步目录，请核对原答复。')
    if not names and not outputs:
        if info['previous'] and info['stage'] != 'review':
            raise ValueError('本步未保留任何前序文件，已暂停交接。')
        return {}, {}
    baseline = _observed(service, base, names, outputs)
    if not baseline['manifest'] and not baseline['missing']:
        if info['previous'] and info['stage'] != 'review':
            raise ValueError('本步未保留可核对的前序文件，已暂停交接。')
        return {}, {}
    service.collaboration.put(db, FILES, {'id': FILES + ':' + reply_id, 'project_id': row['project_id'],
        'message_id': info['message_id'], 'stage': info['stage'], 'baseline': baseline})
    return {'directory': info['directory'], 'count': len(baseline['manifest']), 'outputs': baseline['outputs'],
            **({'missing':baseline['missing']} if baseline['missing'] else {}),
            'version': baseline['version']}, baseline['manifest']


def _observed(service, base, names, outputs, *, historical=False):
    # Working copies stay in the project. No in-memory attachment budget applies here.
    manifest = {}
    for name in names:
        if historical:
            record = workspace.describe_file(base, name)
            manifest[name] = {k:record[k] for k in ('bytes', 'sha256')}
        else:
            try:
                manifest[name] = fingerprints.observe(service, base, name)
            except (ValueError, OSError):
                continue
    missing = sorted(set(outputs or []) - manifest.keys())
    baseline = {'root':str(base), 'paths':sorted(manifest), 'manifest':manifest, 'missing':missing,
                'scope':'EXACT_DECLARED_PATHS_ONLY; NOT_DIRECTORY_BACKUP_OR_OS_ISOLATION',
                'reference':True, 'outputs':outputs or []}
    baseline['version'] = digest({k:v for k,v in baseline.items() if k != 'version'})
    return baseline


def _declared_outputs(result, entry, message):
    """Only accept the actual final receipt, never infer a grant from Markdown links."""
    from .turn_receipts import notice
    from .workspace_actions import split
    text, action = split(result['answer'], entry)
    if not action or action['action'] != 'done' or set(action) != {'action', 'outputs'}:
        return
    expected = {'text': text}
    notice(expected, entry['problem'])
    outputs = action['outputs']
    if (expected['text'] == message['text'] and isinstance(outputs, list) and 1 <= len(outputs) <= 64
            and all(isinstance(n, str) for n in outputs) and len(set(outputs)) == len(outputs)):
        return outputs


def _recover_delivery(service, db, room, message):
    """Rebuild a view only. Never publish a base, clear a pause or replay an action."""
    meta = message.get('handoff') or {}
    if (not room.get('project_id') or message.get('role') != 'assistant' or message.get('choice')
            or meta.get('version') or meta.get('status') != 'blocked'):
        return
    entry = next((r for r in room.get('replies', ()) if r.get('reply_id') == message['id']), None)
    if (not entry or entry.get('mode') != 'action' or entry.get('status') != 'paused'
            or entry.get('stage') not in ('work', 'resume', 'transfer')
            or entry.get('problem') not in ('文件不是常规文件或超过所选材料大小上限。',
                                             '文件超过所选材料大小上限。', '写前基线合计超过32MB。')):
        return
    if db.execute('SELECT 1 FROM collaboration WHERE kind=? AND id=?', (FILES, FILES + ':' + message['id'])).fetchone():
        return
    try:
        source = message['source']
        original = next((m for m in room['messages'] if m['id'] == source['in_reply_to']), None)
        if (not original or not original['flow'].get('work') or original['flow'].get('cancelled')
                or original['flow']['lead'] != message['member']['provider']
                or any(message['location'][k] != room['location'][k] for k in ('chat_id', 'channel'))):
            return
        service.work_records.guard(db, 'task', source['task_id'])
        task = service.store.task(source['task_id'], db)
        attempt = service.store.attempt(source['attempt_id'], db)
        result = attempt['result']
        spec = task['spec']
        group = spec['cooperative']
        info = group['room_delegation']
        scope = attempt['baseline']['room_boundary']
        if (task['project_id'] != room['project_id'] or spec['execution'] != 'partner_native'
                or group['room_id'] != room['id'] or group['room_operation'] != 'message'
                or original['id'] not in group['source_message_ids'] or info['message_id'] != original['id']
                or entry['message_id'] != original['id'] or entry['attempt_id'] != attempt['id']
                or info['stage'] != entry['stage'] or meta['stage'] != entry['stage']
                or scope['kind'] != 'copy' or scope['workspace'] != attempt['workspace']):
            return
        if (task['state'] != 'COMPLETED' or attempt['state'] != 'COMPLETED' or result['state'] != 'COMPLETED'
                or attempt.get('stop_requested') or result.get('stop_requested')
                or attempt['task_id'] != task['id'] or result['owner'] != attempt['owner']
                or result['task_id'] != task['id'] or result['attempt_id'] != attempt['id']
                or not source['run_id'] or result['partner_run_id'] != source['run_id']):
            return
        outputs = _declared_outputs(result, entry, message)
        if not outputs:
            return
        project = service.file_inspector.project(db, room['project_id'])
        if Path(scope['project']) != Path(project['root']):
            return
        base = _checked_folder(service, db, room, task, attempt, info)
        names, _ = workspace.select_files(base, outputs, service.locations.data, directories=False)
        # A failed capture left no original fingerprints. Reject later replacements
        # and build the read-only version from the bytes still present.
        cutoff = min(message['at'], result['ended_at'])
        for name in names:
            stat = workspace.io_path(base / name).stat()
            if (any(p.startswith('.') or p.lower() in workspace.SKIP_DIRS for p in name.split('/'))
                    or any(_browser_runtime(base / p) for p in Path(name).parents if p != Path('.'))
                    or stat.st_mtime > cutoff or getattr(stat, 'st_birthtime', 0) > cutoff):
                return
        baseline = _observed(service, base, names, outputs, historical=True)
        return {'project_id': room['project_id'], 'message_id': original['id'], 'stage': info['stage'],
                'directory': info['directory'], 'baseline': baseline}
    except (LookupError, OSError, ValueError, TypeError, AttributeError):
        return  # Unavailable or changed evidence leaves the original receipt intact.


def decorate_delivery(service, db, room, message):
    recovered = _recover_delivery(service, db, room, message)
    if recovered:
        baseline = recovered['baseline']
        message['chat_files_version'] = baseline['version']
        message['handoff']['problem'] = f"已按原回执找回 {len(baseline['paths'])} 个文件，可预览和下载。"


def preview_directory(user, reply_id, version):
    from .store import digest
    key = digest([reply_id, version])
    return workspace.plain(Path(user) / 'cache' / 'handoff-previews' / key, user, missing=True)


def preview_images(user, reply_id, version):
    """Optional local acceptance screenshots. Never part of the handoff, website or ZIP."""
    from .attachments import verify_format
    if not user:
        return
    try:
        root = preview_directory(user, reply_id, version)
        if not root.is_dir():
            return
        names = sorted(p.name for p in root.iterdir() if p.suffix.lower() == '.png')[:3]
    except (ValueError, OSError):
        return
    for name in names:
        try:
            image = workspace.read_blob(root, name)
            verify_format({'file':name, 'kind':'image', 'mime':'image/png'}, image['raw'])
        except (ValueError, OSError):
            continue
        yield image


def _present_file(blob, sheet):
    from .workspace_objects import present_blob
    # SVG is only an image source for the reply viewer. Never mount the
    # document in the workbench or enable it as an input to a model.
    if Path(blob['file']).suffix.lower() == '.svg':
        import base64
        data = base64.b64encode(blob['raw']).decode('ascii')
        return {k:blob[k] for k in ('file', 'sha256', 'bytes')} | {
            'kind':'image', 'mime':'image/svg+xml', 'data':data,
            'image':'data:image/svg+xml;base64,' + data}
    return present_blob(blob, objects=True, sheet=sheet)


def handoff_view(service, chat_id, channel, reply_id, version, *, file=None, sha256=None, sheet=None, mode=None, local=False, registered=False):
    """Verify each read against a registered version or an exact, view-only final receipt."""
    from .store import digest
    from .workspace_objects import checked_blob, present_blob

    with service.store.read() as db:
        room = service.workspace_chats.room(db, chat_id, channel)
        message = next((m for m in room['messages'] if m['id'] == reply_id and m['role'] == 'assistant'), None)
        meta = (message or {}).get('handoff') or {}
        if message and not room.get('project_id') and not meta.get('version') and version and not mode:
            from .workspace_chat_files import resolve
            folder, manifest = resolve(service, db, room, message, version)
            if registered:
                return folder, manifest, False
            if file is None:
                return {'version':version, 'root':str(folder), 'standalone':True,
                        'files':[{'file':name, **fingerprints.version(service, folder, name, fields, wait=False)}
                                 for name,fields in manifest.items()]}
            name = workspace.relative(file)
            expected = manifest.get(name)
            if expected:
                expected = fingerprints.version(service, folder, name, expected)
            if not expected or expected['sha256'] != sha256:
                raise ValueError('文件不属于原回复或内容已变化。')
            blob = checked_blob(folder, name, expected)
            # Desktop actions use a verified copy, never reveal the record store.
            return (None, blob) if local else _present_file(blob, sheet)
        saved = None
        if message and version and not meta.get('version'):
            saved = _recover_delivery(service, db, room, message)
            if saved:
                meta = dict(meta, version=saved['baseline']['version'], directory=saved['directory'],
                            count=len(saved['baseline']['paths']))
        if not version or meta.get('version') != version or not meta.get('directory'):
            raise ValueError('这条回复没有对应的交付版本。')
        source = message['source']
        service.work_records.guard(db, 'task', source['task_id'])
        saved = saved or service.collaboration.get(db, FILES, FILES + ':' + reply_id)
        baseline = saved['baseline']
        manifest = baseline['manifest']
        if (saved['project_id'] != room['project_id'] or saved['message_id'] != source['in_reply_to']
                or baseline['version'] != version or version != digest({k:v for k,v in baseline.items() if k != 'version'})
                or meta.get('count') != len(manifest)
                or not any(r.get('reply_id') == reply_id and r['message_id'] == saved['message_id']
                           and r.get('attempt_id') == source['attempt_id'] for r in room.get('replies', []))):
            raise ValueError('交付版本与原任务不一致。')
        folder = file_root(service, baseline)
        if local or baseline.get('reference'):
            project = service.file_inspector.project(db, room['project_id'])
            root = Path(project['root']) / workspace.relative(meta['directory'])
            workspace.plain(root, Path(project['root']))
            if root != Path(baseline['root']):
                raise ValueError('交付目录和原记录不一致。')
        if registered:
            if baseline.get('missing') and file is None:
                raise ValueError('交付未齐，请单独取用已核实的文件。')
            return folder, manifest, bool(baseline.get('reference'))
        if not mode and file is None:
            # An earlier screenshot copied through unchanged should not be presented
            # as a new rendering of the final interface.
            previous = {}
            for item in room['messages']:
                if item['id'] == reply_id:
                    break
                if ((item.get('source') or {}).get('in_reply_to') == saved['message_id']
                        and item.get('handoff', {}).get('version') and item['handoff'].get('stage') != 'review'):
                    record = db.execute('SELECT data FROM collaboration WHERE kind=? AND id=?',
                                        (FILES, FILES + ':' + item['id'])).fetchone()
                    if record:
                        previous = json.loads(record[0])['baseline']['manifest']
            images = [{k:v for k,v in image.items() if k != 'raw'}
                      for image in preview_images(service.locations.user, reply_id, version)]
            return {'version':version, 'root':baseline['root'], 'previews':images,
                    'files':[{'file':name, **fingerprints.version(service, folder, name, details, wait=False),
                              'declared':name in baseline.get('outputs', []), 'inherited':previous.get(name) == details}
                             for name, details in sorted(manifest.items())] + [
                                 {'file':name, 'declared':True, 'sha256':'', 'error':'此项未随本次交付取得'}
                                 for name in baseline.get('missing', [])]}

    if mode == 'preview':
        for image in preview_images(service.locations.user, reply_id, version):
            if file == image['file'] and sha256 == image['sha256']:
                return present_blob(image, objects=True)
        raise ValueError('该版本的实测预览已变化或不可用。')
    if mode == 'zip' and file is None:
        if baseline.get('missing'):
            raise ValueError('交付未齐，请单独取用已核实的文件。')
        if sum(item['bytes'] for item in manifest.values()) > workspace.MAX_ATTACHMENT_TOTAL or any(
                item['bytes'] > workspace.MAX_BINARY for item in manifest.values()):
            raise ValueError('请从文件菜单流式下载整个目录。')
        from io import BytesIO
        from zipfile import ZIP_DEFLATED, ZipFile
        import base64
        payload = BytesIO()
        with ZipFile(payload, 'w', compression=ZIP_DEFLATED, compresslevel=3) as package:
            for name, expected in sorted(manifest.items()):
                package.writestr(name, checked_blob(folder, name, expected)['raw'])
        return {'file':'协作文件.zip', 'kind':'binary', 'version':version,
                'mime':'application/zip', 'data':base64.b64encode(payload.getvalue()).decode('ascii')}
    name = workspace.relative(file)
    expected = manifest.get(name)
    if expected:
        expected = fingerprints.version(service, folder, name, expected)
    if not expected or (mode != 'web' and sha256 != expected['sha256']):
        raise ValueError('文件不属于此交付版本。')
    blob = checked_blob(folder, name, expected)
    if mode == 'web':
        import base64
        return {'file':name, 'version':version, 'data':base64.b64encode(blob['raw']).decode('ascii')}
    if mode:
        raise ValueError('不支持此读取方式。')
    if local:
        return root, blob
    return _present_file(blob, sheet)
