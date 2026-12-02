"""Validate the project owner's persisted claim in the actual native task transaction."""
import json


def checked(service, db, kind, payload, command_id):
    guard = payload.get('_coord_dispatch')
    if not isinstance(guard, dict) or set(guard) != {'project_id', 'node_id'}:
        raise ValueError('缺少准确的项目节点归属。')
    row = db.execute('SELECT value FROM core_meta WHERE key=?',
                     ('coordination/1/' + guard['project_id'],)).fetchone()
    plan = json.loads(row[0]) if row else {}
    node = next((n for n in plan.get('nodes', []) if n['id'] == guard['node_id']), {})
    dispatch = node.get('dispatch') or {}
    effective = {k:v for k,v in payload.items() if k != '_coord_dispatch'}
    if (plan.get('state') != 'ACTIVE' or node.get('state') != 'DISPATCHING'
            or dispatch.get('command_id') != command_id or dispatch.get('kind') != kind
            or dispatch.get('payload') != effective or dispatch.get('stop_requested')
            or effective.get('project_id') != guard['project_id']
            or kind not in ('independent.send', 'work-item.cooperation-open')):
        raise ValueError('原项目派发已暂停或改变，请核对原节点。')
    inputs = dispatch.get('inputs') or []
    if inputs:
        selection = service.file_inspector.save(db, {'project_id':guard['project_id'],
                                    'files':[i['file'] for i in inputs]})['selection']
        expected = {i['file']:i['version']['sha256'] for i in inputs}
        if {f['file']:f['sha256'] for f in selection['selected']} != expected:
            raise ValueError('交给此成员的文件已改变，请重新核对原成果。')
        effective['file_selection'] = {k:selection[k] for k in ('id','revision')}
    return effective



def bind(service, db, guard, receipt):
    if receipt.get('launch_attempt'):
        row = db.execute('SELECT value FROM core_meta WHERE key=?', ('coordination/1/' + guard['project_id'],)).fetchone()
        node = next(n for n in json.loads(row[0])['nodes'] if n['id'] == guard['node_id'])
        preset = node.get('preset') or {}
        if preset.get('parallel_readonly') is True:
            if preset.get('provider') != 'codex' or node['mode'] != 'independent' or node.get('write_paths'):
                raise ValueError('并行只读任务须使用 Codex 独立连接且没有写入范围。')
            service.collaboration.put(db, 'coord_readonly_turn', {'id':'coord-read:' + receipt['launch_attempt'],
                'task_id':receipt['task_id'], 'attempt_id':receipt['launch_attempt'], 'project_id':guard['project_id'],
                'connection_id':preset['connection_id'], 'node_id':guard['node_id']})
    item = receipt.get('work_item', {}).get('id')
    if item:
        service.collaboration.put(db, 'coordination_owner', {'id':'project-node:' + item,
            'item_id':item, 'project_id':guard['project_id'], 'node_id':guard['node_id']})
        conversation = service.cooperation_conversation.stored(db, item)
        if conversation and not conversation['authorization'].get('run_until_complete') and not conversation.get('deadline'):
            import time
            conversation['deadline'] = time.time() + conversation['authorization']['hours'] * 3600
            service.cooperation_conversation.save(db, conversation)


def owner(db, item_id):
    if not item_id:
        return None
    binding = db.execute("SELECT data FROM collaboration WHERE kind='coordination_owner' AND id=?",
                         ('project-node:' + item_id,)).fetchone()
    if not binding:
        return None
    ref = json.loads(binding[0])
    saved = db.execute('SELECT value FROM core_meta WHERE key=?',
                       ('coordination/1/' + ref['project_id'],)).fetchone()
    plan = json.loads(saved[0]) if saved else {}
    node = next((n for n in plan.get('nodes', []) if n['id'] == ref['node_id']), {})
    return plan, node


def holds(db, item_id):
    link = owner(db, item_id)
    if link is None:
        return False
    plan, node = link
    return (plan.get('state') != 'ACTIVE' or node.get('state') != 'RUNNING'
            or node.get('item_id') != item_id or (node.get('dispatch') or {}).get('stop_requested') is True)


def require_active(db, item_id):
    if holds(db, item_id):
        raise ValueError('所属项目节点尚未放行或已暂停，请先核对项目进度。')

def capture_member(service, db, task, attempt):
    unit = task['spec'].get('cooperative') or {}
    if not unit.get('unit_key') or not owner(db, unit.get('item_id')):
        return
    declared = unit.get('delivery_outputs') or []
    if not declared:
        service.results.capture_delivered(db, task, attempt)
        return
    try:
        service.results.capture(db, {'task_id':task['id'], 'attempt_id':attempt['id'],
                                'owner':attempt['owner'], 'files':declared}, finishing=True)
    except (ValueError, OSError) as exc:
        service.store.event(task['id'],attempt['id'],'work_result_capture_pending',
                            {'files':declared,'reason':str(exc)},db)
