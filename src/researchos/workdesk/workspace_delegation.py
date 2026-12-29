"""Locate current working files by content and retain older read-only handoffs."""
from datetime import datetime
from pathlib import Path
import json

from . import workspace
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


def capture(service, db, row, task, attempt, info, reply_id, outputs=None):
    checks = service.work_file_rework_applications
    root = Path(checks.root(db, row))
    base = root / info['directory']
    if base != Path(attempt['workspace']):
        raise ValueError('协作目录已变化，交接暂停。')
    workspace.plain(base, root)
    from .workspace_project import check_sources, SOURCE_FOLDER
    for i,ref in enumerate(check_sources(service,db,task,info,root),1):
        directory_root = workspace.plain(base / SOURCE_FOLDER / str(i),base)
        if workspace.current_manifest(directory_root,ref['paths']) != ref['manifest']:
            raise ValueError('本轮参考副本被修改，已暂停交接，原始版本仍可核对。')
    check_prior(service, db, row['project_id'], root, info)
    names, _ = workspace.select_files(base, [f.name for f in base.iterdir()
        if f.name.lower() not in workspace.PRIVATE | workspace.SKIP_DIRS and
        not f.name.lower().startswith(('.env.', workspace.TURN_INPUT_PREFIX))], service.locations.data)
    if outputs is not None and (not isinstance(outputs, list) or len(outputs)>64
                                or any(not isinstance(n,str) or n not in names for n in outputs)
                                or len(set(outputs)) != len(outputs)):
        raise ValueError('伙伴列出的交付文件有重复、缺失或超出本步目录，请核对原答复。')
    if not names:
        if info['previous'] and info['stage'] != 'review':
            raise ValueError('本步未保留任何前序文件，已暂停交接。')
        return {}, {}
    baseline = checks.observe(str(base), names)
    if baseline['missing']:
        raise ValueError('交接期间有成果文件缺失。')
    manifest = baseline['manifest']
    # Working copies serve the actual handoff. Save only paths and fingerprints here.
    baseline['reference'] = True
    baseline['outputs'] = outputs or []
    baseline['version'] = digest({k:v for k,v in baseline.items() if k != 'version'})
    service.collaboration.put(db, FILES, {'id': FILES + ':' + reply_id, 'project_id': row['project_id'],
        'message_id': info['message_id'], 'stage': info['stage'], 'baseline': baseline})
    return {'directory': info['directory'], 'count': len(names), 'outputs': baseline['outputs'], 'version': baseline['version']}, manifest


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


def handoff_view(service, chat_id, channel, reply_id, version, *, file=None, sha256=None, sheet=None, mode=None, local=False):
    """Resolve only registered files, then verify their identities before returning bytes."""
    from .store import digest
    from .workspace_objects import checked_blob, present_blob

    with service.store.read() as db:
        room = service.workspace_chats.room(db, chat_id, channel)
        message = next((m for m in room['messages'] if m['id'] == reply_id and m['role'] == 'assistant'), None)
        meta = (message or {}).get('handoff') or {}
        if message and not room.get('project_id') and not meta.get('version') and version and not mode:
            from .workspace_chat_files import resolve
            folder, manifest = resolve(service, db, room, message, version)
            if file is None:
                return {'version':version, 'root':str(folder), 'standalone':True,
                        'files':[{'file':name, **fields} for name,fields in manifest.items()]}
            name = workspace.relative(file)
            expected = manifest.get(name)
            if not expected or expected['sha256'] != sha256:
                raise ValueError('文件不属于原回复或内容已变化。')
            blob = checked_blob(folder, name, expected)
            # Desktop actions use a verified copy, never reveal the record store.
            return (None, blob) if local else _present_file(blob, sheet)
        if not version or meta.get('version') != version or not meta.get('directory'):
            raise ValueError('这条回复没有对应的交付版本。')
        source = message['source']
        service.work_records.guard(db, 'task', source['task_id'])
        saved = service.collaboration.get(db, FILES, FILES + ':' + reply_id)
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
                    'files':[{'file':name, **details, 'declared':name in baseline.get('outputs', []), 'inherited':previous.get(name) == details}
                             for name, details in sorted(manifest.items())]}

    if mode == 'preview':
        for image in preview_images(service.locations.user, reply_id, version):
            if file == image['file'] and sha256 == image['sha256']:
                return present_blob(image, objects=True)
        raise ValueError('该版本的实测预览已变化或不可用。')
    if mode == 'zip' and file is None:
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
