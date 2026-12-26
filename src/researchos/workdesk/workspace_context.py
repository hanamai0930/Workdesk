"""Read original workspace records and preserve their locators in native turns."""
import json
import re
from typing import NamedTuple
from urllib.parse import quote

from . import memory_privacy
from .discussion_references import workspace_message_href
from .discussion_rooms import KIND, excerpt, term_position, text_hash, topic_terms
from .result_records import delivered_answer
from .work_records import WorkRecords


HANDOFF_ORIGINAL_LIMIT = 4
HANDOFF_ORIGINAL_BYTES = 64 * 1024
HANDOFF_EXCERPT = 240


def originals(db, room, *, include_index=False, inherited=()):
    # Independent chats share no project. Look across channels in this chat
    # and consult a handoff's source only when verifying its exact references.
    query = """SELECT data FROM collaboration WHERE kind=? AND id<>?
        AND json_extract(data,'$.project_id') IS ? AND json_extract(data,'$.location.chat_id') IS NOT NULL"""
    params = [KIND, room['id'], room['project_id']]
    if room['project_id'] is None and not include_index:
        allowed = [room['location']['chat_id'], *(ref['location']['chat_id'] for ref in inherited)]
        query += " AND data->>'$.location.chat_id' IN (SELECT value FROM json_each(?))"
        params.append(json.dumps(allowed))
    rows = db.execute(query + " ORDER BY updated DESC", params)
    for source in (room, *(json.loads(raw) for raw, in rows)):
        # Every path downstream (including chapter/follow-on references and
        # materialised originals) sees the same projection before ranking.
        for message in reversed(list(memory_privacy.shared_messages(source))):
            place = message.get('location', source['location'])
            yield place, message, workspace_message_href(place, message['id'])
    if room['project_id'] is None:
        return
    for _, place, record, href in work_sources(db, [room['project_id']], include_index=include_index):
        if isinstance(record, AnswerReference):
            for answer in attempt_original(db, *record):
                yield place, answer, href
        else:
            yield place, record, href


class AnswerReference(NamedTuple):
    task_id: str
    attempt_id: str


def work_sources(db, projects, *, include_index):
    """Share task, version and visibility rules with the local search reader."""
    if not projects:
        return
    params = (json.dumps(list(projects)),)
    visible=WorkRecords.visible('task', 't.id')
    rows = db.execute(f"""SELECT json_remove(c.data,'$.source_messages') FROM collaboration c
        JOIN tasks t ON t.id=json_extract(c.data,'$.task_id')
        LEFT JOIN record_scopes s ON s.kind='task' AND s.record_id=t.id
        WHERE c.kind='workspace_work' AND json_extract(c.data,'$.project_id') IN (SELECT value FROM json_each(?))
        AND EXISTS(SELECT 1 FROM collaboration origin WHERE origin.kind='workspace_chat'
                   AND origin.id=c.data->>'$.origin.chat_id')
        AND COALESCE(s.project_id,t.project_id)=json_extract(c.data,'$.project_id')
        AND {visible} ORDER BY c.updated DESC""", params)
    for raw, in rows:
        work = json.loads(raw)
        if memory_privacy.protected_work(work):
            continue
        # Work messages are located in the task's owning conversation. A later instruction can
        # originate in another channel, so keep its original user location for ranking.
        origin=work['origin']
        href = '#workspace/' + '/'.join(quote(part,safe='') for part in (origin['chat_id'],origin['channel'],'work','task',work['id']))
        if include_index:
            from .workspace_work import delivery_attempts, delivery_manifest
            place = {**origin, 'side':'work'}
            yield work['project_id'], place, {'role':'task','text':work['title'],'at':work['created']}, href
            for number, attempt in enumerate(delivery_attempts(work), 1):
                version = work['versions'][attempt]
                names = list(delivery_manifest(work, version))
                if names:
                    yield work['project_id'], place, {'role':'file','text':'、'.join(names),'at':version['at'],'version':number}, href+'/file/'+quote(attempt,safe='')
        for instruction in reversed(work['instructions']):
            place={**instruction['origin'],'side':'work'}
            yield work['project_id'], place, {**instruction,'revision':1,'role':'user','addressed_to':work['partner_id']}, href+'/instruction/'+quote(instruction['id'],safe='')
            ref = AnswerReference(work['task_id'],instruction['attempt_id'])
            yield work['project_id'], {**origin,'side':'work'},ref,href+'/activity/'+quote(instruction['attempt_id'],safe='')
    visible=WorkRecords.visible('item',"json_extract(c.data,'$.item_id')")
    rows=db.execute(f"""SELECT c.data->>'$.project_id', c.data->>'$.origin', c.data->>'$.item_id',
        c.data->>'$.created', json_extract(v.snapshot,'$.goal') AS goal
        FROM collaboration c JOIN work_item_versions v ON v.item_id=json_extract(c.data,'$.item_id') AND v.revision=1
        WHERE c.kind='workspace_collaboration' AND json_extract(c.data,'$.project_id') IN (SELECT value FROM json_each(?))
        AND json_extract(c.data,'$.memory_privacy') IS NULL
        AND EXISTS (SELECT 1 FROM collaboration origin WHERE origin.kind='workspace_chat'
                    AND origin.id=c.data->>'$.origin.chat_id') AND {visible}""", params)
    for project, origin, item, created, goal in rows:
        if isinstance(goal, str) and goal.strip():
            href = '#work-items/item/' + quote(item, safe='') + '/record'
            yield project, {**json.loads(origin),'side':'work'}, {'id':item,'revision':1,'role':'user',
                 'text':goal,'at':created}, href
    rows=db.execute(f"""SELECT c.data->>'$.project_id', c.data->>'$.origin', c.data->>'$.item_id',
        u.data->>'$.task_id', u.data->>'$.attempt_id' FROM collaboration c JOIN collaboration u
        ON u.kind='work_unit_run' AND json_extract(u.data,'$.item_id')=json_extract(c.data,'$.item_id')
        WHERE c.kind='workspace_collaboration' AND json_extract(c.data,'$.project_id') IN (SELECT value FROM json_each(?))
        AND json_extract(c.data,'$.memory_privacy') IS NULL
        AND EXISTS (SELECT 1 FROM collaboration origin WHERE origin.kind='workspace_chat'
                    AND origin.id=c.data->>'$.origin.chat_id') AND {visible}
        ORDER BY u.updated DESC""", params)
    for project, origin, item, task, attempt in rows:
        if task and attempt:
            yield project, {**json.loads(origin),'side':'work'}, AnswerReference(task, attempt), '#work-items/item/'+quote(item,safe='')+'/record'


def attempt_original(db,task_id,attempt_id):
    row=db.execute("""SELECT a.id,a.result,a.started,a.session_id,
        json_extract(a.baseline,'$.memory_context.knowledge') AS knowledge,json_extract(t.spec,'$.provider') AS provider
        FROM attempts a JOIN tasks t ON t.id=a.task_id WHERE a.id=? AND t.id=? AND a.state='COMPLETED'""",
        (attempt_id,task_id)).fetchone()
    if row is None:
        return
    result=json.loads(row['result'] or '{}')
    answer=delivered_answer(db,{'id':row['id'],'result':result,'session_id':row['session_id'],'task_id':task_id,'state':'COMPLETED'})
    if isinstance(answer,str) and answer.strip():
        yield {'id':attempt_id,'revision':1,'role':'assistant','text':answer,'at':result.get('ended_at') or row['started'],
               'member':{'provider':row['provider']},'source':{'task_id':task_id,'attempt_id':attempt_id,
               'knowledge_references':result.get('knowledge_used', json.loads(row['knowledge'] or '[]'))}}


def locate(place, message, href):
    return {'location': place, 'message_id': message['id'], 'revision': message['revision'],
            'text_sha256': text_hash(message['text']), 'href': href, 'at': message['at'],
            'author': (message.get('member') or {}).get('provider'), 'role': message['role']}


def context_for(db, room, provider, topic, excluded, *, inherited=(), historical=(), message_id=None):
    terms = topic_terms(topic)
    named_channel = focus_channel(topic)
    chapter = (room.get('chapters') or [None])[-1]
    found = []
    for place, message, href in originals(db, room):
        if message_id and message['id'] != message_id:
            continue
        if message['id'] in excluded or message['id'] in historical or message['role'] not in ('user', 'assistant'):
            continue
        if (message.get('source') or {}).get('in_reply_to') in excluded and place==room['location']:
            continue
        same_session = (place['chat_id'], place['channel']) == (room['location']['chat_id'], room['location']['channel'])
        same_session = same_session and (chapter is None or message['at'] >= chapter['at'])
        author = (message.get('member') or {}).get('provider')
        named = {member['provider'] for member in message.get('mentions',[])}
        own = author == provider or message.get('addressed_to')==provider or provider in named or (author is None and place['channel'] == provider)
        layer = (0 if same_session else 2) + (0 if own else 1)
        sample = message['text'].lower()
        score = sum(term_position(sample,term) >= 0 for term in terms)
        if named_channel and place['channel']==named_channel:
            score+=8
        if score or message_id:
            found.append((layer, -score, -message['at'], place, message, href))
    result = []
    if not message_id and (chapter or inherited):
        saved=[*inherited, *(chapter.get('handoff',[]) if chapter else [])]
        # Check current visibility and exact originals. A moved/deleted record cannot be
        # pulled back into the prompt just because it was once in a chapter's handoff.
        wanted={value['message_id']:value for value in saved}
        for place,message,href in originals(db,room,inherited=saved):
            prior=wanted.get(message['id'])
            if (prior and message['id'] not in excluded and message['id'] not in historical
                    and prior['text_sha256']==text_hash(message['text'])):
                author=(message.get('member') or {}).get('provider')
                layer=1 if author==provider or place['channel']==provider or message.get('addressed_to')==provider else 2
                found.append((layer-1,0,-message['at'],place,message,href))
    seen=set()
    for layer, _, _, place, message, href in sorted(found, key=lambda item:item[:3]):
        # The room handles these answers separately, rechecking grants on send.
        # An automatic cross-room or handoff match cannot bypass that check.
        if (message.get('source') or {}).get('knowledge_references'):
            continue
        if message['id'] in seen:
            continue
        seen.add(message['id'])
        body, cut = excerpt(message['text'],terms,8192 if message_id else 950)
        result.append({**locate(place,message,href), 'text':body, 'layer':layer + 1,
                       **({'excerpt':cut} if cut else {})})
        if len(result)==12:
            break
    return result


def focus_channel(topic):
    if not re.search(r'私聊|单独(?:聊|说)|一对一', topic):
        return None
    from .cooperation_followup_members import ALIASES
    lowered=topic.casefold()
    found=[provider for provider,names in ALIASES.items() if any(name.casefold() in lowered for name in (provider,*names))]
    if len(found)==1:
        return found[0]
    return None


def handoff_sources(related, topic, enabled):
    """Keep short matching records inline and reference older or longer ones."""
    if not enabled:
        return related, []
    terms = topic_terms(topic)
    inline, originals = [], []
    for item in related:
        text = item['text']
        matches = any(term_position(text.casefold(),term) >= 0 for term in terms)
        cut = item.get('excerpt')
        length = cut['original_length'] if cut else len(text)
        if (not cut and matches or length * 4 > HANDOFF_ORIGINAL_BYTES
                or len(originals) >= HANDOFF_ORIGINAL_LIMIT):
            inline.append(item)
            continue
        ref = {key: value for key, value in item.items() if key not in ('text', 'excerpt')}
        ref['original_length'] = length
        originals.append(ref)
        if matches:
            snippet, span = excerpt(text, terms, HANDOFF_EXCERPT)
            if not span:
                inline.append(item)
                continue
            start = cut['start'] + span['start']
            inline.append({**item, 'text': snippet, 'excerpt': {**cut, 'start': start, 'end': start + len(snippet)}})
    return inline, originals


def source_receipts(related, inline):
    sent = {row['message_id']: row for row in inline}
    receipts = []
    for source in related:
        row = sent.get(source['message_id'])
        receipt = {key: value for key, value in (row or source).items() if key != 'text'}
        if row is None:
            receipt.pop('excerpt', None)
            receipt['on_demand'] = True
        receipts.append(receipt)
    return receipts


def chapter_handoff(db, room, historical=()):
    """Rebuild supporting material from full originals, keeping it distinct from decisions."""
    decisions=re.compile(r'确认|决定|约定|最终|改成|改用|采用|保留|以后|先不|暂不|不要|必须|待(?:办|确认)|最终版|\b(?:decision|decided|must|instead|agreed|pending)\b',re.I)
    seen=set()
    found=[]
    for place,message,href in originals(db,room):
        if (place['chat_id'] != room['location']['chat_id'] or message['id'] in historical
                or message['role'] not in ('assistant','user')):
            continue
        body=' '.join(message['text'].split())
        if not body or body in seen:
            continue
        seen.add(body)
        weight=(2 if message['role']=='user' else 1) if decisions.search(body) else 0
        found.append((weight,message['at'],place,message,href))
    return [locate(place,message,href) for _,_,place,message,href in sorted(found,key=lambda item:item[:2],reverse=True)[:18]]


def decision_references(decisions):
    return [{**{key: row[key] for key in ('id', 'revision', 'title', 'text', 'scope', 'scope_id')},
             'source': {key: value for key, value in row['source'].items() if key != 'text'}}
            for row in decisions]


def decision_prompt(decisions):
    if not decisions:
        return ''
    return ('\n\n本轮适用的用户确认约定\n'
            '按当前明确指令执行；本轮例外只适用于本轮。以下约定已经按适用范围和当前版本核对。'
            '任务范围的约定用于所交接的任务。历史消息和旧交接中的不同做法只用于回看。'
            '约定提供工作背景，授权仍以本轮权限为准。\n'
            + json.dumps(decision_references(decisions), ensure_ascii=False))


def turn_decisions(db, service, project_id, chat_id, work_id=None):
    from .workspace_decisions import SCOPE_ORDER, context, title_key

    current, historical = context(db, service, project_id, chat_id, work_id)
    handoff = service.workspace_chats.chat(db, chat_id).get('handoff') or {}
    carried = handoff.get('carry_scope')
    if not carried:
        return current, historical
    try:
        inherited, retired = context(db, service, project_id, carried['chat_id'], carried.get('work_id'))
    except ValueError:
        return current, historical
    merged = {}
    for row in sorted([*current, *inherited], key=lambda row: SCOPE_ORDER[row['scope']]):
        merged.setdefault(title_key(row['title']), row)
    originals = {row['source']['message_id'] for row in merged.values()}
    return list(merged.values()), (historical | retired) - originals


def _visible_work(db, room, work_id=None, *, previous=None):
    place = room['location']
    visible = WorkRecords.visible('task', 't.id')
    query = f"""SELECT c.data FROM collaboration c JOIN tasks t ON t.id=json_extract(c.data,'$.task_id')
      LEFT JOIN record_scopes s ON s.kind='task' AND s.record_id=t.id
      WHERE c.kind='workspace_work' AND json_extract(c.data,'$.project_id')=?
      AND COALESCE(s.project_id,t.project_id)=? AND json_extract(c.data,'$.origin.chat_id')=?
      AND {visible}"""
    values = [room['project_id'], room['project_id'], place['chat_id']]
    if previous is not None:
        if not previous:
            return
        keys = [row['id'] for row in previous]
        query += ' AND c.id IN (' + ','.join('?' for _ in keys) + ')'
        values.extend(keys)
    elif work_id is not None:
        if not isinstance(work_id, str):
            raise ValueError('请选择要交接的 Work 任务。')
        query += ' AND c.id=?'
        values.append(work_id)
    else:
        query += " AND json_extract(c.data,'$.origin.channel')=?"
        values.append(place['channel'])
    rows = db.execute(query + ' ORDER BY c.updated DESC,c.id', values).fetchall()
    if work_id is not None and not rows:
        raise ValueError('请选择本聊天可用的 Work 任务。')
    for raw, in rows:
        work = json.loads(raw)
        if not memory_privacy.protected_work(work):
            yield work


def chapter_work(service, db, room, work_id=None, *, previous=None):
    pending = []
    for work in _visible_work(db, room, work_id, previous=previous):
        instruction = work['instructions'][-1]
        attempt = service.store.attempt(instruction['attempt_id'], db)
        state = service.workspace_work.round_state(work, instruction, attempt)
        if state == 'DELIVERED':
            continue
        href = '#workspace/' + '/'.join(quote(part,safe='') for part in
            (work['origin']['chat_id'], work['origin']['channel'], 'work', 'task', work['id']))
        pending.append({'id': work['id'], 'title': work['title'], 'state': state, 'href': href,
                        'requirement': instruction['text'][:600]})
        if len(pending) == 6:
            break
    return pending


def chapter_pending_prompt(service, db, room):
    chapter = (room.get('chapters') or [{}])[-1]
    pending = chapter_work(service, db, room, previous=chapter.get('pending_work', ()))
    return ('\n\n续篇仍未完成的原任务（只供交接参考）：\n' + json.dumps(pending, ensure_ascii=False)) if pending else ''


def follow_on_pending_prompt(db, handoff):
    # A handoff is a snapshot, not a grant. Do not replay a superseded
    # instruction or text the partner has since marked private.
    snapshots = handoff.get('pending_work') or []
    if not snapshots:
        return ''
    source = db.execute("SELECT data->>'$.project_id' FROM collaboration WHERE kind='workspace_chat' AND id=?",
                        (handoff.get('chat_id'),)).fetchone()
    if not source:
        return ''
    room = {'project_id':source[0], 'location':handoff}
    current = {work['id']:work for work in _visible_work(db, room, previous=snapshots)}
    pending = []
    for item in snapshots:
        work = current.get(item['id'])
        if (work and (work.get('privacy_review') == 'resolved' or not memory_privacy.identify(work['title']))
                and item.get('title') == work['title']
                and item.get('requirement') == work['instructions'][-1]['text'][:600]):
            pending.append(item)
    return ('\n\n交接时尚未完成的任务（供定位原记录）：\n' + json.dumps(pending, ensure_ascii=False)) if pending else ''


def follow_on_originals(db, room, side, work_id):
    place = {**room['location'], 'side': side}
    href = '#workspace/' + '/'.join(quote(place[key], safe='') for key in ('chat_id', 'channel', 'side'))
    if work_id is not None:
        if side != 'work' or not isinstance(work_id, str):
            raise ValueError('交接任务来源无效。')
        row = db.execute("SELECT data FROM collaboration WHERE kind='workspace_work' AND id=?", (work_id,)).fetchone()
        work = json.loads(row[0]) if row else {}
        if work.get('project_id') != room['project_id'] or any(
            work.get('origin', {}).get(key) != place[key] for key in ('chat_id', 'channel')
        ):
            raise ValueError('请选择当前聊天中的 Work 任务。')
        instruction = work['instructions'][-1]
        ids = {instruction['id'], instruction['attempt_id']}
        found = [locate(location, message, link) for location, message, link in originals(db, room)
                 if message['id'] in ids]
        if not found:
            raise ValueError('原任务已无法回读。')
        return href + '/task/' + quote(work_id, safe=''), sorted(found, key=lambda item: item['at'])
    rows = (locate(location, message, link) for location, message, link in originals(db, room)
            if location == place and message['role'] in ('user', 'assistant'))
    return href, sorted(rows, key=lambda item: item['at'], reverse=True)[:2]


def search(db, room, query):
    query = query.strip().casefold()
    found = []
    for place, message, href in originals(db, room):
        if message['role'] not in ('user', 'assistant') or (query and query not in message['text'].casefold()):
            continue
        found.append({**locate(place,message,href), 'text':message['text']})
    return sorted(found,key=lambda value:value['at'],reverse=True)[:40]
