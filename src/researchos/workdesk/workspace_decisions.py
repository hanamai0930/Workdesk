"""Human-confirmed workspace decisions and their exact original sources."""

import json
import time
from unicodedata import normalize
from urllib.parse import quote

from . import memory_privacy
from .contracts import bounded_text
from .discussion_references import workspace_message_href
from .discussion_rooms import text_hash
from .store import uid


KIND = 'workspace_decision'
SCOPE_ORDER = {'work': 0, 'chat': 1, 'project': 2}
MAX_ACTIVE = 12
MAX_SCOPE_TEXT = 4000


def title_key(value):
    return ' '.join(normalize('NFKC', value).casefold().split())


def work_record(db, service, project_id, work_id):
    if not isinstance(work_id, str) or not work_id:
        raise ValueError('请选择本工作区的 Work 任务。')
    row = db.execute("""SELECT c.data, t.id FROM collaboration c
        JOIN tasks t ON t.id=json_extract(c.data,'$.task_id')
        LEFT JOIN record_scopes s ON s.kind='task' AND s.record_id=t.id
        WHERE c.kind='workspace_work' AND c.id=? AND json_extract(c.data,'$.project_id')=?
        AND COALESCE(s.project_id,t.project_id)=?""", (work_id, project_id, project_id)).fetchone()
    if row is None:
        raise ValueError('请选择本工作区的 Work 任务。')
    service.work_records.guard(db, 'task', row[1])
    return json.loads(row[0])


def freeze_source(db, service, project_id, source):
    required = {'chat_id', 'channel', 'side', 'message_id', 'revision', 'text_sha256'}
    if (not isinstance(source, dict) or not required <= set(source) <= required | {'work_id'}
            or type(source['revision']) is not int
            or not all(isinstance(source[key], str) and source[key] for key in required - {'revision'})):
        raise ValueError('请选择约定对应的原文和版本。')
    room = service.workspace_chats.room(db, source['chat_id'], source['channel'])
    if room['project_id'] != project_id:
        raise ValueError('请选择本工作区的原文。')
    identity = source['message_id']
    if source['side'] == 'chat' and 'work_id' not in source:
        if identity in memory_privacy.room_markers(room):
            raise ValueError('受限原文不能用于共享约定。')
        message = next((row for row in room['messages'] if row['id'] == identity), None)
        href = workspace_message_href(room['location'], identity)
    elif source['side'] == 'work' and 'work_id' in source:
        work = work_record(db, service, project_id, source['work_id'])
        if memory_privacy.protected_work(work):
            raise ValueError('受限工作不能用于共享约定。')
        message, href = work_source(db, work, room['location'], identity)
    else:
        raise ValueError('请选择 Chat 消息或已归属任务的 Work 原文。')
    if message is None or message['role'] not in ('user', 'assistant'):
        raise ValueError('原文不在指定聊天位置。')
    original = message['text']
    if source['revision'] != message['revision'] or source['text_sha256'] != text_hash(original):
        raise ValueError('原文版本已变化，请重新选择。')
    if len(original) > 100000:
        raise ValueError('约定来源原文过长，请选择较短的原文。')
    return {**source, 'href': href, 'text': original}


def work_source(db, work, location, identity):
    owner = work['origin']
    href = '#workspace/' + '/'.join(quote(part, safe='') for part in (
        owner['chat_id'], owner['channel'], 'work', 'task', work['id']))
    for instruction in work['instructions']:
        where = instruction['origin']
        if identity == instruction['id'] and all(where[key] == location[key] for key in ('chat_id', 'channel')):
            return {**instruction, 'role': 'user', 'revision': 1}, href + '/instruction/' + quote(identity, safe='')
        if identity == instruction['attempt_id'] and all(owner[key] == location[key] for key in ('chat_id', 'channel')):
            from .workspace_context import attempt_original
            message = next(attempt_original(db, work['task_id'], identity), None)
            return message, href + '/activity/' + quote(identity, safe='')
    return None, ''


def project_records(db, project_id, scopes=None, *, history=True):
    columns = 'data' if history else "json_remove(data,'$.history')"
    params = [KIND, project_id]
    where = "kind=? AND json_extract(data,'$.project_id') IS ?"
    if scopes:
        where += ' AND (' + ' OR '.join(
            "(json_extract(data,'$.scope')=? AND json_extract(data,'$.scope_id')=?)" for _ in scopes) + ')'
        params.extend(value for entry in scopes.items() for value in entry)
    rows = db.execute(f'SELECT {columns} FROM collaboration WHERE {where} ORDER BY updated DESC,id', params)
    return [json.loads(row[0]) for row in rows]


def scoped(scope_ids, decision):
    return decision['scope'] in scope_ids and scope_ids[decision['scope']] == decision['scope_id']


def selection(db, service, chat_id, work_id):
    chat = service.workspace_chats.chat(db, chat_id)
    project_id = chat['project_id']
    scopes = {'chat': chat['id']}
    if project_id is not None:
        scopes['project'] = project_id
    if work_id is not None:
        work = work_record(db, service, project_id, work_id)
        scopes.update(chat=work['origin']['chat_id'], work=work['id'])
    return project_id, scopes


def snapshot(decision):
    return {key: value for key, value in decision.items() if key not in ('history', 'title_key')}


def select_effective(records):
    active = sorted((record for record in records if record['state'] == 'active'),
                    key=lambda record: (SCOPE_ORDER[record['scope']], record['title_key']))
    selected = {}
    for record in active:
        selected.setdefault(record['title_key'], snapshot(record))
    return list(selected.values())


def available_sources(db, service, project_id):
    chats = {}
    works = {}

    def present(source):
        chat_id = source['chat_id']
        if chat_id not in chats:
            row = db.execute("""SELECT json_extract(data,'$.project_id') FROM collaboration
                WHERE kind='workspace_chat' AND id=?""", (chat_id,)).fetchone()
            chats[chat_id] = bool(row and row[0] == project_id)
        if not chats[chat_id]:
            return {**source, 'href': '', 'text': '', 'available': False}
        if source['side'] == 'work':
            work_id = source['work_id']
            if work_id not in works:
                try:
                    work = work_record(db, service, project_id, work_id)
                    works[work_id] = None if memory_privacy.protected_work(work) else work
                except ValueError:
                    works[work_id] = None
            work = works[work_id]
            message = work_source(db, work, source, source['message_id'])[0] if work else None
            if not message or text_hash(message['text']) != source['text_sha256']:
                return {**source, 'href': '', 'text': '', 'available': False}
        return {**source, 'available': True}

    return present


def catalog(db, service, chat_id, work_id=None):
    project_id, scopes = selection(db, service, chat_id, work_id)
    present = available_sources(db, service, project_id)
    records = project_records(db, project_id, scopes)
    effective_ids = {record['id'] for record in effective(db, service, project_id, chat_id, work_id)}
    decisions = []
    for record in records:
        decisions.append({**snapshot(record), 'effective': record['id'] in effective_ids,
                          'source': present(record['source']), 'history': [
            {**prior, 'project_id': project_id, 'source': present(prior['source'])} for prior in record['history']]})
    return {'decisions': decisions, 'no_dispatch': True}


def context(db, service, project_id, chat_id, work_id=None):
    """Active confirmed decisions and original IDs excluded from automatic recall."""
    selected = effective(db, service, project_id, chat_id, work_id)
    hidden = {identity for identity, in db.execute("""WITH decisions(data) AS (
        SELECT data FROM collaboration WHERE kind=? AND json_extract(data,'$.project_id') IS ?
            AND (? IS NOT NULL OR json_extract(data,'$.scope_id')=?)
    ) SELECT json_extract(data,'$.source.message_id') FROM decisions UNION
      SELECT json_extract(prior.value,'$.source.message_id') FROM decisions, json_each(data,'$.history') AS prior""",
        (KIND, project_id, project_id, chat_id))}
    hidden.difference_update(decision['source']['message_id'] for decision in selected)
    return selected, hidden


def effective(db, service, project_id, chat_id, work_id=None):
    actual_project, scopes = selection(db, service, chat_id, work_id)
    if project_id != actual_project:
        raise ValueError('上下文与任务工作区不一致。')
    present = available_sources(db, service, project_id)
    decisions = select_effective(project_records(db, project_id, scopes, history=False))
    if not decisions:
        return []
    # Project from the current original. A later instruction can tighten
    # even an already approved decision, including one based on Work.
    rooms = {}
    active = []
    for decision in decisions:
        source = present(decision['source'])
        if source['side'] == 'work':
            if not source['available']:
                continue
        else:
            key = (source['chat_id'], source['channel'])
            if key not in rooms:
                room = service.workspace_chats.room(db, *key) if source['available'] else {'messages':[]}
                hidden = memory_privacy.room_markers(room)
                rooms[key] = {m['id']:m for m in room['messages'] if m['id'] not in hidden}
            message = rooms[key].get(source['message_id'])
            if not message or text_hash(message['text']) != source['text_sha256']:
                continue
        active.append({**decision, 'source':source})
    return active


def prior_active(db, service, scopes, payload):
    if not isinstance(payload.get('id'), str) or type(payload.get('revision')) is not int:
        raise ValueError('请选择要更新的约定及其版本。')
    decision = service.collaboration.get(db, KIND, payload['id'])
    if decision['project_id'] != scopes.get('project') or not scoped(scopes, decision):
        raise ValueError('请选择当前范围内的约定。')
    if payload['revision'] != decision['revision'] or decision['state'] != 'active':
        raise ValueError('约定版本已变化，请刷新后核对。')
    return decision


def save(db, service, payload):
    required = {'chat_id', 'scope', 'title', 'text', 'source'}
    if (not required <= set(payload) <= required | {'work_id', 'id', 'revision'}
            or ('id' in payload) != ('revision' in payload)):
        raise ValueError('请选择约定范围并填写名称、内容和来源。')
    project_id, scopes = selection(db, service, payload['chat_id'], payload.get('work_id'))
    scope = payload['scope']
    if not isinstance(scope, str) or scope not in scopes:
        raise ValueError('请选择工作区、聊天或具体 Work 任务。')
    prior = prior_active(db, service, scopes, payload) if 'id' in payload else None
    if prior and prior['scope'] != scope:
        raise ValueError('更新约定须沿用原作用范围。')
    title = bounded_text(payload['title'], '约定名称', 160)
    key = title_key(title)
    if prior and prior['title_key'] != key:
        raise ValueError('替换约定须沿用原名称。')
    text = bounded_text(payload['text'], '约定内容', MAX_SCOPE_TEXT)
    active = db.execute("""SELECT json_extract(data,'$.title_key'), json_extract(data,'$.text')
        FROM collaboration WHERE kind=? AND id<>?
        AND json_extract(data,'$.project_id') IS ? AND json_extract(data,'$.scope')=?
        AND json_extract(data,'$.scope_id')=? AND json_extract(data,'$.state')='active'""",
        (KIND, prior['id'] if prior else '', project_id, scope, scopes[scope])).fetchall()
    if any(other_key == key for other_key, _ in active):
        raise ValueError('该范围已有同名生效约定，请更新原约定。')
    if len(active) >= MAX_ACTIVE or sum(len(body) for _, body in active) + len(text) > MAX_SCOPE_TEXT:
        raise ValueError('该范围最多保留 12 条生效约定，合计 4,000 字。请先归档或精简。')
    identity = prior['id'] if prior else 'workspace-decision:' + uid()
    decision = {'id': identity, 'project_id': project_id, 'scope': scope, 'scope_id': scopes[scope],
                'title': title, 'title_key': key, 'text': text,
                'source': freeze_source(db, service, project_id, payload['source']), 'state': 'active',
                'revision': prior['revision'] + 1 if prior else 1, 'updated': time.time(),
                'history': [snapshot(prior), *prior['history']] if prior else []}
    service.collaboration.put(db, KIND, decision)
    return {'id': identity, 'revision': decision['revision'], 'decision': snapshot(decision), 'no_dispatch': True}


def archive(db, service, payload):
    required = {'chat_id', 'id', 'revision'}
    if not required <= set(payload) <= required | {'work_id'}:
        raise ValueError('请选择要归档的约定版本。')
    _, scopes = selection(db, service, payload['chat_id'], payload.get('work_id'))
    prior = prior_active(db, service, scopes, payload)
    decision = {**prior, 'state': 'archived', 'revision': prior['revision'] + 1, 'updated': time.time(),
                'history': [snapshot(prior), *prior['history']]}
    service.collaboration.put(db, KIND, decision)
    present = available_sources(db, service, prior['project_id'])
    return {'id': decision['id'], 'revision': decision['revision'],
            'decision': {**snapshot(decision), 'source': present(decision['source'])}, 'no_dispatch': True}


def move_chat(db, service, project_id, destination_id, chat_id, work_ids):
    moved = {'chat': {chat_id}, 'work': set(work_ids)}
    for record in project_records(db, project_id):
        if record['scope_id'] in moved.get(record['scope'], ()):
            service.collaboration.put(db, KIND, {**record, 'project_id': destination_id})
