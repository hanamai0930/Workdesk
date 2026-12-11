"""Bind a new independent Work to the stopped collaboration selected in its room."""

import json

from .execution_constraints import blockers
from .workspace_collaboration import for_item, record_href


def successor(db, identity):
    return db.execute("""SELECT id FROM collaboration WHERE kind='workspace_work'
        AND json_extract(data,'$.instructions[0].source_collaboration.item_id')=?
        ORDER BY updated DESC LIMIT 1""", (identity,)).fetchone()


def prepare(service, db, reference, origin, project_id):
    if (not isinstance(reference, dict) or set(reference) != {'item_id', 'revision'}
            or not all(isinstance(value, str) and value for value in reference.values())):
        raise ValueError('请从已暂停的协作任务重新选择接续来源。')
    identity = reference['item_id']
    contract = for_item(db, identity)
    if (not contract or contract['project_id'] != project_id or origin['side'] != 'work'
            or any(contract['origin'][key] != origin[key] for key in ('chat_id', 'channel'))):
        raise ValueError('只能在协作原会话和原频道中接续。')
    service.work_records.guard(db, 'item', identity)
    item = db.execute('SELECT * FROM work_items WHERE id=?', (identity,)).fetchone()
    flow = service.work_flows.current(db, identity)
    waiting = bool(flow and flow['state'] == 'RUNNING' and flow.get('quota_wait'))
    if (not flow or not (flow['state'] == 'PAUSED' or waiting) or flow['revision'] != reference['revision']
            or flow['plan'] != contract['plan'] or item['state'] != 'OPEN'
            or flow['item_revision'] != item['revision']):
        raise ValueError('协作状态或要求已变化，请刷新后重新选择。')
    if successor(db, identity):
        raise ValueError('已有接续任务，请从原协作查看接手伙伴和最新结果。')
    runtime = service.work_runtime.view(db, item)
    if runtime['state'] != 'IDLE':
        raise ValueError('原任务仍在执行、处于人工接管或退出情况待确认，请先在任务详情核对。')
    rows = []
    for unit in service.work_units.rows(db, identity):
        if (unit['plan_id'], unit['plan_version']) != (flow['plan']['id'], flow['plan']['version']):
            continue
        service.work_records.guard(db, 'task', unit['task_id'])
        task = service.store.task(unit['task_id'], db)
        attempt = service.store.attempt(unit['attempt_id'], db)
        if (attempt['task_id'] != task['id'] or task['spec'].get('cooperative') != unit['cooperative']
                or blockers(service, db, task, attempt)):
            raise ValueError('关联执行尚未核实，请先在任务详情核对。')
        result = attempt.get('result') or {}
        artifact = service.work_artifacts.current(db, unit['id'])
        files = artifact['snapshot']['manifest'] if artifact else result.get('manifest') or {}
        rows.append({'step': unit['unit_key'], 'partner': task['spec']['provider'], 'task_id': task['id'],
                     'attempt_id': attempt['id'], 'state': attempt['state'], 'answer': result.get('answer') or '',
                     'manifest': files, 'artifact': service.work_artifacts.reference(artifact)})
    original = db.execute("SELECT json_extract(snapshot, '$.goal') FROM work_item_versions WHERE item_id=? AND revision=1",
                          (identity,)).fetchone()
    context = {'item_id': identity, 'requirement': original[0] if original else item['goal'],
               'quotes': [q['text'] for q in contract['quotes']], 'reason': flow.get('reason'),
               'output': contract.get('output'), 'candidate': contract.get('candidate'), 'rounds': rows}
    prompt = ('\n\n原协作的历史材料（仅作参考，以本轮委托、权限和交付清单为准。'
              '核对工作区当前文件后继续，勿将进度说明视为已交付）：\n' + json.dumps(context, ensure_ascii=False))
    proof = {**reference, 'href': record_href(identity), 'title': contract['title'],
             'output': context['output'], 'candidate': context['candidate'],
             'attempt_ids': [row['attempt_id'] for row in rows]}
    reason = (flow.get('quota_wait') or {}).get('message') if waiting else flow.get('reason')
    if reason:
        proof['reason'] = reason
    if waiting:
        # Same command transaction as target checks and the successor reservation.
        # A rejected send rolls back this change, retaining the original quota wait.
        service.work_flows.save(db, {**flow, 'state':'PAUSED', 'quota_wait':None,
                                     'reason':'已按本次选择结束额度等待，改由新任务继续。'}, 'quota_handoff_selected')
    return prompt, proof
