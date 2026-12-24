"""Bind a maintenance ticket and its editable working copy to an ordinary native Work turn."""
import json
from pathlib import Path
import time
from uuid import UUID

from .maintenance_source import DELIVERY_SCOPE
from .store import canonical


def start(service, db, p):
    allowed = {'request_id', 'expected_turn', 'note', 'provider', 'model', 'connection_id', 'connection_revision'}
    if set(p) - allowed:
        raise ValueError('维护伙伴只接受本记录、补充说明和所选连接。')
    identity = p.get('request_id', '')
    if not isinstance(identity, str) or str(UUID(identity)) != identity:
        raise ValueError('维护记录编号无效。')
    key = 'maintenance_request/1/' + identity
    entry = db.execute('SELECT value FROM core_meta WHERE key=?', (key,)).fetchone()
    if not entry:
        raise ValueError('找不到维护记录。')
    row = json.loads(entry['value'])
    turn = row.get('turn', 0)
    if row.get('id') != identity or row.get('state') not in ('DRAFT', 'REVIEWED', 'REVERTED') or row.get('resolution', 'open') != 'open':
        raise ValueError('请先打开记录并准备编辑副本。')
    if type(p.get('expected_turn')) is not int or p['expected_turn'] != turn:
        raise ValueError('维护轮次已变化，请刷新查看现有工作。')
    expected = Path(service.locations.user) / 'maintenance-candidates' / identity / 'edit'
    if Path(row['draft']) != expected or expected.resolve(strict=True) != expected or not expected.is_dir():
        raise ValueError('维护编辑副本位置已变化。')
    note = p.get('note', '')
    if not isinstance(note, str) or len(note) > 4000:
        raise ValueError('补充说明最多 4000 字。')
    same_access_followup = False
    needs_delivery_note = False
    if row.get('task_id'):
        prior = db.execute('SELECT id,owner,state,workspace FROM attempts WHERE task_id=? '
                           'ORDER BY started DESC,rowid DESC LIMIT 1', (row['task_id'],)).fetchone()
        if not prior or prior['state'] != 'COMPLETED' or prior['id'] != row.get('attempt_id'):
            raise ValueError('原回合未正常完成或已变化，请查看工作过程。')
        if Path(prior['workspace']) != expected:
            raise ValueError('原回合所在目录与维护编辑副本不一致，未发送。')
        if not note.strip():
            raise ValueError('请说明要继续检查什么。')
        spec = service.store.task(row['task_id'], db)['spec']
        binding = spec.get('partner_connection') or {}
        for field, current in (('connection', binding.get('id')), ('model', spec['model']), ('provider', spec['provider'])):
            if row.get(field) and row[field] != current:
                raise ValueError('维护记录与原伙伴连接或型号不一致，未发送。')
        # The ordinary Work path verifies the prior receipt and exits before reserving a new
        # session. It prefers native resume and never retries an ambiguous dispatch.
        same_access_followup = spec.get('access') == 'full'
        needs_delivery_note = DELIVERY_SCOPE not in spec['goal']
        payload = {'task_id': row['task_id'], 'owner': prior['owner'], 'attempt_id': prior['id'], 'goal': note.strip()}
    else:
        if not all(isinstance(p.get(k),str) and p[k].strip() for k in ('model','provider','connection_id','connection_revision')):
            raise ValueError('请选择可用的维护伙伴。')
        upgrade = row.get('request_type') == 'upgrade'
        topic = '升级' if upgrade else '维护'
        project = service._project(db, {'root': str(expected), 'name': f'Workdesk {topic} {identity[:8]}', 'scene': 'development'})
        origin = row.get('source_label') or '维护中心'
        request = row['request']
        goal = f'{request}\n\n来源：{origin} {row.get("source_route","")}\n'
        if upgrade:
            if row.get('acceptance'):
                goal += '用户的验收方式：' + row['acceptance'] + '\n'
            if row.get('context'):
                goal += '需求附带的参考资料：' + json.dumps(row['context'],ensure_ascii=False) + '\n'
            goal += ('这是用户提出的 Workdesk 功能升级。请结合现有实现选择方案，复用适用的扩展接口，'
                     '需要时可以增加界面、格式读取器、工作端适配或新的接口。说明用户从哪里进入和怎样验证。'
                     '在编辑副本实现，并用样例从正常入口验证需求与已有行为，暂存拟交付的新文件。')
        else:
            goal += ('请诊断所报告的 Workdesk 问题，说明依据。需要改动时在当前编辑副本修复、运行相关检查，'
                     '暂存要交付的新文件。')
        goal += '请在答复中给出结果或具体阻碍。切换正在使用的程序由维护中心处理。'
        payload = {'project_id': project['project_id'], 'work_scene': 'development', 'goal': goal + '\n\n' + DELIVERY_SCOPE,
                   'connection_id':p['connection_id'], 'connection_revision':p['connection_revision'],
                   'provider':p['provider'], 'model':p['model']}
    payload['access'] = 'full'
    service.monitor.guard(db, payload)
    payload, selection = service.resources.before(db, 'independent.send', payload)
    receipt = service.file_inspector.send(db, payload, workspace_followup=same_access_followup)
    # Service.command records the ordinary resource receipt and launches after this transaction commits.
    if selection is not None:
        raise ValueError('维护会话应绑定所选连接。')
    if needs_delivery_note:
        # Legacy tickets lack the delivery policy in their goal. Supply it to the worker
        # without attributing it to the user in execution_reserved or single_task_continued.
        receipt['note'] += '\n\n' + DELIVERY_SCOPE
    row.update(task_id=receipt['task_id'], attempt_id=receipt['launch_attempt'], turn=turn + 1,
               state='DRAFT', digest='', patch='', files='', updated=int(time.time()*1000))
    if not turn:
        row.update(provider=p['provider'], model=p['model'], connection=p['connection_id'])
    db.execute('UPDATE core_meta SET value=? WHERE key=?', (canonical(row), key))
    return {**receipt, 'request_id': identity}
