"""Versioned working copies and Work projections, including older read-only handoffs."""
from pathlib import Path
import json

from . import workspace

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


def directory(message_id, step, provider):
    return f'协作成果/{message_id[:12]}/{step + 1:02d}-{provider}'


def check_prior(service, db, project_id, root, info):
    checks = service.work_file_rework_applications
    latest = None
    for reply_id in info['previous']:
        saved = service.collaboration.get(db, FILES, FILES + ':' + reply_id)
        baseline = saved['baseline']
        if saved['project_id'] != project_id or saved['message_id'] not in (info['message_id'], info.get('base_message_id')):
            raise ValueError('交接文件所属任务已变化。')
        workspace.plain(Path(baseline['root']), root)
        checks.require_baseline(baseline)
        if workspace.current_manifest(baseline['root'], baseline['paths']) != baseline['manifest']:
            raise ValueError('前序成果已改动或缺失，已保留交接版本。请核对后再继续。')
        # A reviewer's scratch changes are evidence, never the new integration base.
        if saved['stage'] != 'review':
            latest = baseline
    return latest


def prepare_directory(service, db, task, root, info):
    # A new working copy for each turn, never an OS sandbox. Never reuse a prior directory.
    target = root / workspace.relative(info['directory'])
    workspace.plain(target, root, missing=True)
    prior = check_prior(service, db, task['project_id'], root, info)
    growth = sum(f['bytes'] for f in prior['manifest'].values()) if prior else 0
    service.workspace_chats.locations.space.guard(db, task['project_id'], root, workspace_growth=growth)
    if prior:
        workspace.copy_manifest(service.work_file_rework_applications.folder(prior), target, prior['manifest'])
    else:
        target.mkdir(parents=True, exist_ok=False)
    return workspace.plain(target, root)


def capture(service, db, row, attempt, info, reply_id):
    checks = service.work_file_rework_applications
    root = Path(checks.root(db, row))
    base = root / info['directory']
    if base != Path(attempt['workspace']):
        raise ValueError('协作目录已变化，交接暂停。')
    workspace.plain(base, root)
    check_prior(service, db, row['project_id'], root, info)
    names, _ = workspace.select_files(base, [f.name for f in base.iterdir()
        if f.name.lower() not in workspace.PRIVATE | workspace.SKIP_DIRS and
        not f.name.lower().startswith(('.env.', workspace.TURN_INPUT_PREFIX))], service.locations.data)
    if not names:
        if info['previous'] and info['stage'] != 'review':
            raise ValueError('本步未保留任何前序文件，已暂停交接。')
        return {}, {}
    baseline = checks.observe(str(base), names)
    if baseline['missing']:
        raise ValueError('交接期间有成果文件缺失。')
    manifest = baseline['manifest']
    service.workspace_chats.locations.space.guard(db, row['project_id'], root,
                                                 record_growth=sum(f['bytes'] for f in manifest.values()))
    checks.preserve(baseline)
    service.collaboration.put(db, FILES, {'id': FILES + ':' + reply_id, 'project_id': row['project_id'],
        'message_id': info['message_id'], 'stage': info['stage'], 'baseline': baseline})
    return {'directory': info['directory'], 'count': len(names), 'version': baseline['version']}, manifest
