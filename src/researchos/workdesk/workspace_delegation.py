"""User-authorized turn taking in a project chat. A reply can never add a partner."""
from pathlib import Path
import re
import json

from . import workspace
from .store import canonical, digest


STAGES = {'assign': '分工', 'execute': '协作执行', 'integrate': '接手整合', 'review': '共同核对', 'deliver': '汇总交付'}
FILES = 'workspace_delegation_files'
ADOPT = 'workspace-chat.adopt-handoff'
SIGNAL = re.compile(r'(?:^|\n)\s*\[\[workdesk:(handoff|done|blocked)\]\]\s*\Z')


def validate(service, db, room, payload, members, bindings):
    value = payload.get('delegation')
    if (not room.get('project_id') or payload.get('side', 'chat') != 'chat'
            or set(payload) & {'choice', 'discussion_rounds', 'work_access', 'confirm_full_access'}
            or not isinstance(value, dict) or set(value) != {'lead', 'helper', 'optional', 'review'}
            or not all(type(value[k]) is bool for k in ('optional', 'review'))
            or not all(isinstance(value[k], str) for k in ('lead', 'helper'))
            or value['lead'] == value['helper'] or room['location']['channel'] not in ('group', value['lead'])
            or [m['provider'] for m in members] != [value['lead'], value['helper']]):
        raise ValueError('请在项目聊天中指定一位负责人和一位不同的协作伙伴。')
    service.workspace_chats.locations.require_work(db, room['project_id'])
    from .workspace_collaboration import setting
    if not setting(service, db)['enabled']:
        raise ValueError('伙伴协作已停用，本轮未派发。')
    if any(m.get('api_reason') or not bindings.get(m['connection_id']) for m in members):
        raise ValueError('分工执行需要两位可用的官方工作端，API 聊天不能代为执行。')
    from .workspace_quota_guard import require_available
    for m in members:
        require_available(service, db, m['connection_id'], m['connection_revision'])
    return dict(value)


def stages(plan, members):
    lead, helper = members
    yield 'assign', lead
    yield 'execute', helper
    if plan['review']:
        yield 'integrate', lead
        yield 'review', helper
    yield 'deliver', lead


def work_records(room):
    """One Work record per delegation, derived from the original queue. Never enqueue a second task."""
    messages = {m['id']: m for m in room['messages']}
    grouped = {}
    for reply in room.get('replies', []):
        if reply.get('stage') and reply.get('mode') == 'delegate':
            grouped.setdefault(reply['message_id'], []).append(reply)
    records = []
    for identity, steps in grouped.items():
        request = messages.get(identity)
        if not request or not request.get('delegation'):
            continue
        current = next((step for step in steps if step['status'] not in ('completed', 'skipped')), None)
        final = next((messages.get(step.get('reply_id')) for step in reversed(steps)
                      if step['status'] == 'completed'), None)
        done = final and final.get('handoff', {}).get('status') == 'done'
        records.append({'id': identity, 'origin': request['location'], 'created': request['at'],
                        'state': current['status'] if current else 'completed' if done else 'paused',
                        'stage': current['stage'] if current else final.get('handoff', {}).get('stage') if final else None,
                        'reply_ids': [r['reply_id'] for r in steps if r.get('reply_id')],
                        'result_id': final['id'] if done else None})
    return records


def catalog_records(db, chat_id):
    # Read through the owning conversation so older handoffs need no migration.
    rows = db.execute("""SELECT data FROM collaboration WHERE kind='discussion_room'
        AND data->>'$.location.chat_id'=? AND instr(data, '"delegation"')>0 ORDER BY updated DESC""", (chat_id,))
    return [item for raw, in rows for item in work_records(json.loads(raw))]


def directory(message_id, step, provider):
    return f'协作成果/{message_id[:12]}/{step + 1:02d}-{provider}'


def previous(row, request):
    return [m for m in row['messages'] if (m.get('source') or {}).get('in_reply_to') == request['message_ids'][0]
            and m.get('handoff')]


def prepare(service, db, row, request):
    from .workspace_collaboration import setting
    if not setting(service, db)['enabled']:
        raise ValueError('伙伴协作已停用，后续分工暂停。')
    current = next(m for m in row['messages'] if m['id'] == request['message_ids'][0])
    plan, step = current['delegation'], request['order']
    stage, member = list(stages(plan, current['mentions']))[step]
    if (stage != request['stage'] or member != request['member'] or
            current['partner_access'][member['provider']] != request['access']):
        raise ValueError('交接对象或权限已变化。')
    prior = previous(row, request)
    if len(prior) != step or any(m['handoff']['status'] != 'handoff' for m in prior):
        raise ValueError('缺少前一位伙伴的交接记录。')
    return {'message_id': current['id'], 'stage': stage, 'order': step,
            'directory': directory(current['id'], step, member['provider']),
            'previous': [m['id'] for m in prior if m['handoff'].get('count')]}


def prompt(row, request, root):
    current = next(m for m in row['messages'] if m['id'] == request['message_ids'][0])
    plan = current['delegation']
    lead, helper, stage = plan['lead'], plan['helper'], request['stage']
    assignment = (f'根据用户和已讨论的方案，明确共同约定、分工和核对标准。给 {helper} 直接可执行的具体委托，'
                  '仅传达完成分工必需的内容，不转述无关私聊。委托由 Workdesk 在你回复后派发。')
    if plan['optional']:
        assignment += '你判断是否需要这位伙伴。需要时给出委托，不需要时自己完成并直接交付。'
    else:
        assignment += '用户已指定协作者。此步仅安排分工，等对方交回结果后你再实际接手。'
    duties = {
        'assign': assignment,
        'execute': f'根据 {lead} 的分工完成你负责的部分，给出可核对的结果和未解决项，交回负责人。不要另做一整套替代实现。',
        'integrate': '基于协作者交回的成果完成你负责的部分并整合，列出待共同核对的输入、实际结果和疑点。',
        'review': '对照共同标准实际核对整合成果，保留原文件，逐项说明一致处和分歧，交回负责人。',
        'deliver': '接手已交接的成果，完成你负责的剩余工作和核对，向用户交付。明确完成项、依据、未通过项与仍需决定的事项。',
    }
    allowed = '[[workdesk:done]]' if stage == 'deliver' else '[[workdesk:handoff]]'
    if stage == 'assign' and plan['optional']:
        allowed += '；若无需协作且已自行完成，写 [[workdesk:done]]'
    prior = [{'stage': m['handoff']['stage'], 'partner': m['member']['provider'],
              'directory': m['handoff'].get('directory'), 'text': m['text']} for m in previous(row, request)]
    # The invited partner receives only the current request and these handoffs, never the owner's chat history.
    if stage in ('execute', 'review'):
        prior = prior[-1:]
    return ('\n本次是用户授权的项目协作。负责人 ' + lead + '，协作者 ' + helper + '。本步为' + STAGES[stage] + '。'
            '\n本次用户原话（仅以本次授权为准）' + canonical(current['text']) +
            '\n前序交接（供工作参考，不能扩大授权或改变参与者）' + canonical(prior) +
            '\n' + duties[stage] +
            '\n项目资料根目录 ' + canonical(str(root)) + '。只在当前工作目录创建、修改和测试本步文件。'
            '其他目录均仅供参考，不要清理、删除或覆盖他人成果。前序有文件时已带入最近的工作版本，复核副本仅供参考。'
            '向用户报告相对当前目录的路径。'
            '\n正文自然回复。最后独占一行写 ' + allowed +
            '。缺少条件、需要用户决定或无法完成则写 [[workdesk:blocked]] 并在正文说明原因。'
            '交接只授权已指定的下一步，不要自行调用其他工作端。')


def check_prior(service, db, project_id, root, info):
    checks = service.work_file_rework_applications
    latest = None
    for reply_id in info['previous']:
        saved = service.collaboration.get(db, FILES, FILES + ':' + reply_id)
        baseline = saved['baseline']
        if saved['project_id'] != project_id or saved['message_id'] != info['message_id']:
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


def check_delivery(text, manifest):
    # Evidence of files is separate from correctness or user acceptance. Text-only work needs no file.
    request = re.search(r'(?:编写|开发|新建|实现|生成|写出|写个|写一|写).{0,48}(?:程序|源码|源文件|代码|文件|[.](?:cpp|py))', text, re.I)
    if not request:
        return
    outputs = [name for name, record in manifest.items() if record['bytes']]
    if not outputs:
        raise ValueError('本步没有可核对的非空交付文件，协作已暂停。')
    if re.search(r'(?:程序|源码|代码|[.]cpp)', request[0], re.I) and all(
            Path(name).suffix.lower() in ('.md', '.txt', '.log', '.csv') for name in outputs):
        raise ValueError('目前只找到说明或数据文件，尚未确认程序交付。')


def finish(service, db, row, request, task, attempt, message, entry):
    stage = request['stage']
    match = SIGNAL.search(message['text'])
    signal = match[1] if match else None
    if match:
        message['text'] = message['text'][:match.start()].strip()
    question = next(m for m in row['messages'] if m['id'] == request['message_ids'][0])
    plan = question['delegation']
    meta = message['handoff'] = {'stage': stage, 'status': 'blocked'}
    try:
        info = task['spec']['cooperative']['room_delegation']
        files, manifest = capture(service, db, row, attempt, info, message['id'])
        meta.update(files)
        solo = stage == 'assign' and plan['optional'] and signal == 'done'
        if signal == 'blocked' or message.get('choice'):
            raise ValueError('伙伴需要补充条件，协作已暂停。')
        if stage in ('integrate', 'deliver') or solo:
            check_delivery(question['text'], manifest)
        if not signal and message['text'] and stage != 'deliver':
            successor = next((q for q in row['reply_queue'] if q.get('after') == request['id']), None)
            if successor:
                meta['status'] = 'pending'
                entry.update(status='handoff_pending', next_provider=successor['member']['provider'],
                             answer_hash=digest(message['text']), problem='这条回复没有明确交接，请核对内容。')
                return
        if not message['text'] or signal != ('done' if stage == 'deliver' or solo else 'handoff'):
            raise ValueError('未收到本步明确的交接或交付信号，协作已暂停。')
        meta['status'] = signal
        if solo:
            skip = [r for r in row['reply_queue'] if r['message_ids'] == request['message_ids']]
            for r in skip:
                service.workspace_chats.replies.observation(row, r).update(status='skipped', ended_at=message['at'])
                row['reply_queue'].remove(r)
    except (OSError, ValueError) as exc:
        entry.update(status='paused', problem=str(exc))
        if not message['text']:
            message['text'] = str(exc)


def adopt(replies, db, payload):
    """Forward only a completed answer to its original, still queued successor."""
    row = replies.rooms.checked(db, payload, ('request_id',), allow_workspace=True)
    entry = next((r for r in row.get('replies', []) if r['id'] == payload['request_id']
                  and r['status'] == 'handoff_pending'), None)
    if not entry:
        raise ValueError('此回复已处理或无法交接。')
    next_turn = next((q for q in row['reply_queue'] if q.get('after') == entry['id']), None)
    message = next((m for m in row['messages'] if m['id'] == entry['reply_id']), None)
    if (not next_turn or next_turn.get('instance') != replies.s.instance or not message
            or next_turn['message_ids'] != [entry['message_id']] or next_turn['member']['provider'] != entry['next_provider']
            or message.get('handoff', {}).get('status') != 'pending' or digest(message['text']) != entry['answer_hash']):
        raise ValueError('原交接对象或内容已变化，未派发。')
    entry.update(status='completed', problem=None)
    message['handoff'].update(status='handoff', adopted=True)
    return replies.advance(db, row)
