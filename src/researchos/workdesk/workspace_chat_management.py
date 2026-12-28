"""Workspace chat organization. Execution and historical records keep their own identities."""
import json
from itertools import islice

from .contracts import bounded_text
from .discussion_rooms import KIND as ROOM
from .store import ACTIVE, UNKNOWN, uid
from .discussion_references import workspace_message_href
from .workspace_context import locate
from .workspace_decisions import move_chat
from .workspace_transcript import entries


SECTION = 'workspace_chat_section'


def section_name(value):
    return bounded_text(value, '分区名', 60)


def create_section(chats, db, payload):
    if set(payload) != {'name'}:
        raise ValueError('请核对分区名称。')
    name = section_name(payload['name'])
    if not db.execute('SELECT 1 FROM collaboration WHERE kind=? AND data->>\'$.name\'=?',(SECTION,name)).fetchone():
        chats.s.collaboration.put(db, SECTION, {'id':uid(), 'name':name})
    return {'name':name,'no_dispatch':True}


def rooms_for(db, chat):
    return [json.loads(raw) for raw, in db.execute(
        "SELECT data FROM collaboration WHERE kind=? AND data->>'$.location.chat_id'=?", (ROOM,chat['id']))]


def require_idle(chats, db, chat, rooms):
    if any(room.get(k) for room in rooms for k in ('pending','queue','reply_active','reply_queue')):
        raise ValueError('请先结束或核对此聊天的在途回复。')
    ids = set()
    for task_id, queued in db.execute("""SELECT data->>'$.task_id',json_array_length(data,'$.supplements')
           FROM collaboration WHERE kind='workspace_work' AND data->>'$.origin.chat_id'=?""", (chat['id'],)):
        if queued:
            raise ValueError('请先处理此聊天排队的任务补充。')
        ids.add(task_id)
    for item in chats.locations.collaboration_items(db,chat['project_id'],chat['id']):
        flow = chats.s.work_flows.current(db,item['item_id']) or {}
        if flow.get('state') in ('RUNNING','SCHEDULED'):
            raise ValueError('请先暂停此聊天中的协作流程。')
        ids.update(row['task_id'] for row in chats.s.work_units.rows(db,item['item_id']))
    for task_id in ids:
        if chats.s.store.task(task_id,db)['state'] in ACTIVE | UNKNOWN:
            raise ValueError('请先结束或核对此聊天的在途任务。')


def move(chats, db, chat, target):
    if not isinstance(target,str) or not target:
        raise ValueError('请选择目标项目。')
    chats.s.work_items.project(db,target)
    if target == chat['project_id']:
        chat.pop('workspace_owner_id',None)
        return
    chats.locations.require_work(db,target)
    rooms = rooms_for(db,chat)
    require_idle(chats,db,chat,rooms)
    bound = db.execute("""SELECT 1 FROM collaboration WHERE kind IN ('workspace_work','workspace_collaboration')
        AND data->>'$.origin.chat_id'=? LIMIT 1""", (chat['id'],)).fetchone()
    linked = any(room.get('chapters') or room.get('history') or room.get('replies') or
                 any(msg.get(key) for msg in room['messages'] for key in
                     ('source','object_references','references','quotes','attachments','work_id','output_images'))
                 for room in rooms)
    if bound or linked or chat.get('handoff'):
        raise ValueError('此聊天关联原项目的任务、材料或交接记录。请在目标项目创建分支，原任务保留在原目录。')
    move_chat(db,chats.s,chat['project_id'],target,chat['id'],[])
    db.execute("UPDATE collaboration SET data=json_set(data,'$.project_id',?) WHERE kind=? AND data->>'$.location.chat_id'=?",
               (target,ROOM,chat['id']))
    chat['project_id'] = target
    chat.pop('workspace_owner_id',None)


def branch_entries(service, db, chat_id, channel, omit_source=None):
    snapshot = entries(service, db, chat_id, channel, for_handoff=True).get(channel, [])
    if omit_source:
        # A control receipt arrives after the preview. Never copy the proposing reply.
        return [entry for entry in snapshot if entry.source_ids[:1] != (omit_source,)]
    return snapshot


def branch(chats, db, payload, *, omit_source=None):
    if set(payload)-{'chat_id','revision','channel','side','project_id'} or payload.get('side') not in ('chat','work'):
        raise ValueError('请核对聊天分支来源。')
    source = chats.organizing(db,payload)
    channel,side = payload.get('channel'),payload['side']
    room = chats.room(db,source['id'],channel)
    target = payload.get('project_id',source['project_id'])
    if target is None and (source['project_id'] is not None or side != 'chat'):
        raise ValueError('请选择分支项目。')
    if target is not None and (not isinstance(target,str) or not target):
        raise ValueError('请选择分支项目。')
    pure = target is not None and target==source['project_id'] and chats.locations.kind(db,target)=='pure'
    snapshot = branch_entries(chats.s, db, source['id'], channel, omit_source)
    if snapshot and not any(entry.side == side for entry in snapshot):
        side = snapshot[-1].side
    href = workspace_message_href({**room['location'], 'side':side})
    receipt = chats.create(db,{'project_id':None if pure else target,'channel':channel,'title':source['title'][:154]+' · 分支',
                               **({'location':{'kind':'pure'}} if pure else {})})
    row = receipt['chat']
    copy = chats.room(db, row['id'], channel)
    for entry in snapshot:
        message = {'id':uid(), 'revision':1, 'at':entry.at, 'role':entry.role, 'text':entry.text,
                   'location':{**copy['location'], 'side':entry.side}}
        if entry.provider:
            message['member'] = {'provider':entry.provider}
        if entry.label:
            message['branch_label'] = entry.label
        if entry.source_ids:
            message['branch_source_ids'] = entry.source_ids
            message['privacy_review'] = 'resolved'
        copy['messages'].append(message)
    if snapshot:
        chats.s.discussion_rooms.save(db, copy)
    recent = (msg for msg in reversed(copy['messages']) if msg['role'] in ('user','assistant'))
    refs = [locate(msg['location'], msg, workspace_message_href(msg['location'], msg['id']))
            for msg in islice(recent, 2)]
    note = '\n\n'.join(entry.heading()+' · '+entry.text[:360] for entry in snapshot[-2:])
    if target==source['project_id'] and source.get('workspace_owner_id'):
        row['workspace_owner_id'] = source['workspace_owner_id']
    row['handoff'] = {'chat_id':source['id'],'title':source['title'],'href':href,
                      'note':note or '源位置暂无可交接的消息。','references':refs,
                      'branch_message_count':len(snapshot)}
    row['derived_title_from'] = source.get('title_source_command') or source.get('derived_title_from')
    row['handoff']['title_source_command'] = row['derived_title_from']
    row['last_side'] = 'chat' if pure or target is None else side
    if source.get('section'):
        row['section'] = source['section']
    chats.s.collaboration.put(db,'workspace_chat',row)
    return {**receipt,'side':row['last_side']}


def delete(chats, db, payload):
    if set(payload)!={'chat_id','revision','confirm'} or payload['confirm'] is not True:
        raise ValueError('请确认永久删除选中的聊天。')
    chat = chats.organizing(db,payload)
    rooms = rooms_for(db,chat)
    require_idle(chats,db,chat,rooms)
    db.execute("DELETE FROM collaboration WHERE kind=? AND data->>'$.location.chat_id'=?", (ROOM,chat['id']))
    db.execute("DELETE FROM collaboration WHERE kind='workspace_control' AND data->>'$.source.chat_id'=?", (chat['id'],))
    db.execute("""DELETE FROM collaboration WHERE kind='workspace_decision' AND data->>'$.scope'='chat'
                  AND data->>'$.scope_id'=?""", (chat['id'],))
    # Revoking a chat removes the authorization, even if the service keeps running.
    from .store import uid
    for plan in chats.s.collaboration.all(db,'partner_plan'):
        if plan['origin']['chat_id']==chat['id'] and plan['state'] in ('PROPOSED','ACTIVE'):
            plan.update(state='CANCELLED',trigger='原聊天已删除',revision=uid())
            plan.pop('wake',None)
            chats.s.collaboration.put(db,'partner_plan',plan)
    db.execute("DELETE FROM collaboration WHERE kind='workspace_chat' AND id=?",(chat['id'],))
    chats.s.collaboration.directory_changed(db)
    return {'id':chat['id'],'rooms_removed':len(rooms),'no_dispatch':True}
