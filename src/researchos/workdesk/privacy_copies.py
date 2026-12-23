"""Tighten dependent copies when the owner changes the previous turn's scope.

Only run on a withdrawal. Follow stored identities, never search the user's
text for a secret. Originals and user edits stay in the local record.
"""
import json

from . import memory_privacy


def _family(messages, prior):
    ids = {prior['id']}
    for m in messages:
        if ((m.get('source') or {}).get('in_reply_to') == prior['id']
                or prior.get('turn_id') and m.get('turn_id') == prior['turn_id']):
            ids.add(m['id'])
    return ids


def restrict_api_copies(service, db, row, prior):
    hidden = _family(row['messages'], prior)
    title = row.get('title_source_message') == prior['id']
    if title:
        row['title'] = '新聊天'
        row.pop('title_source_message', None)
    # Identity chains survive both a hand rename and deletion of an
    # intermediate branch. Only affected copies are loaded into Python.
    affected = db.execute("""SELECT data FROM collaboration c WHERE kind='ui_chat'
        AND data->>'$.forked_from' IS NOT NULL AND (data->>'$.derived_title_from'=? OR EXISTS (
            SELECT 1 FROM json_each(c.data,'$.messages') m, json_each(m.value,'$.branch_source_ids') src
            WHERE src.value IN (SELECT value FROM json_each(?))))""",
        (prior['id'], json.dumps(list(hidden)))).fetchall()
    for raw, in affected:
        child = json.loads(raw)
        for msg in child['messages']:
            if hidden.intersection(msg.get('branch_source_ids', ())):
                msg['memory_privacy'] = {'forbidden': True}
        if child.get('derived_title_from') == prior['id']:
            child['title'] = '新聊天'
            child.pop('derived_title_from', None)
        service.collaboration.put(db, 'ui_chat', child)


def _dependent_tasks(service, db, sources, work_id):
    """Work answers can repeat the Chat excerpts that were actually attached."""
    selected = db.execute("""WITH hidden AS (SELECT value AS id FROM json_each(?))
        SELECT data FROM collaboration w WHERE kind='workspace_work' AND EXISTS (
            SELECT 1 FROM json_each(w.data,'$.instructions') i, json_each(i.value,'$.context_sources') r
            WHERE r.value->>'$.message_id' IN hidden
            UNION ALL
            SELECT 1 FROM json_each(w.data,'$.instructions') i, json_each(i.value,'$.references') r
            WHERE r.value->>'$.message_id' IN hidden
        )""",
        (json.dumps(list(sources)),)).fetchall()
    for raw, in selected:
        work = json.loads(raw)
        if work['id'] == work_id:
            continue
        memory_privacy.inherit(work, {'forbidden': True})
        if work.get('automatic_title'):
            work['title'] = '工作任务'
        service.collaboration.put(db, 'workspace_work', work)
        sources.add(work['id'])
        for instruction in work['instructions']:
            sources.update((instruction['id'], instruction['attempt_id']))


def restrict_workspace_copies(chats, db, room, prior):
    """A branch can outlive its source. Apply changes in the same transaction."""
    service = chats.s
    sources = _family(room.get('messages', ()), prior)
    if prior.get('work_id'):
        sources.add(prior['work_id'])
    _dependent_tasks(service, db, sources, prior.get('work_id'))
    command = prior.get('command_id')
    branches = db.execute("""SELECT data FROM collaboration c WHERE kind='discussion_room'
        AND data->>'$.location.chat_id' IN (
            SELECT id FROM collaboration WHERE kind='workspace_chat' AND data->>'$.handoff.branch_message_count'>0)
        AND EXISTS (SELECT 1 FROM json_each(c.data,'$.messages') m, json_each(m.value,'$.branch_source_ids') src
                    WHERE src.value IN (SELECT value FROM json_each(?)))""",
        (json.dumps(list(sources)),)).fetchall()
    copied = {}
    for raw, in branches:
        child = json.loads(raw)
        # The caller owns the current room and persists it at transaction end.
        current = child['id'] == room.get('id')
        if current:
            child = room
        for msg in child['messages']:
            if sources.intersection(msg.get('branch_source_ids', ())):
                msg['memory_privacy'] = {'forbidden': True}
                msg.pop('public_forward', None)
                copied.setdefault(child['location']['chat_id'], set()).add(msg['id'])
        if not current:
            service.collaboration.put(db, 'discussion_room', child)

    affected = db.execute("""SELECT data FROM collaboration WHERE kind='workspace_chat'
        AND (data->>'$.derived_title_from'=? OR data->>'$.handoff.title_source_command'=?
             OR id IN (SELECT value FROM json_each(?)))""",
        (command, command, json.dumps(list(copied)))).fetchall()
    for raw, in affected:
        chat = json.loads(raw)
        handoff = chat.get('handoff') or {}
        if chat['id'] in copied:
            handoff['note'] = ''
            handoff['references'] = [r for r in handoff.get('references', ()) if r['message_id'] not in copied[chat['id']]]
        if command and handoff.get('title_source_command') == command:
            handoff['title'] = '新聊天'
            handoff.pop('title_source_command', None)
        service.collaboration.put(db, 'workspace_chat', chat)
        if command and chat.get('derived_title_from') == command:
            chats.organize(db, {'chat_id':chat['id'], 'revision':chat.get('organize_revision', 0), 'title':'新聊天'})
