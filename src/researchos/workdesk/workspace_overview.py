"""Read-only project navigation. Views never schedule, claim acceptance or scan live files."""
from collections import defaultdict
from itertools import chain, islice
import json
import re
from urllib.parse import quote

from . import workspace_decisions as decisions
from .discussion_references import workspace_message_href
from .discussion_rooms import text_hash
from .work_records import WorkRecords
from .workspace_project import formal, group_rows, public_files


STATE = {'running':'执行中','queued':'排队中','completed':'已回复','action_pending':'等待授权',
         'unknown':'回执待核对','stopped':'已停止','skipped':'未执行','paused':'已暂停','failed':'失败',
         'RUNNING':'执行中','RESERVED':'已受理','SEND_INTENT':'正在提交','WAITING_APPROVAL':'等待审批',
         'WAITING_INPUT':'等待补充','STOP_REQUESTED':'正在停止','FAILED_NO_SEND':'未发送',
         'COMPLETED':'已完成','FAILED':'失败','CANCELLED':'已取消','STOPPED_RUNTIME':'已停止',
         'SEND_UNKNOWN':'回执待核对','STOP_UNKNOWN':'停止待核对','ORPHANED_UNKNOWN':'回执待核对'}
WAIT = {'等待授权','等待审批','等待补充','回执待核对','停止待核对','未发送','失败','已暂停'}
LIVE = {'执行中','已受理','正在提交','排队中','正在停止'}
RECENT = 32
LEGACY_SOURCE = re.compile(r'(协作成果/[a-f0-9-]{12}/\d{2}-[\w.-]+)\s*[（(]交付指纹\s*([a-f0-9]{12,64})[）)]')


# A discussion needs just its first visible goal and completed respondents.
# Task, delivery, approval and dependency cases still use module() below.
# Escaped legacy records also use the original parser for exact references.
_COMPLEX = r"""json_array_length(r.data,'$.reply_active')>0
    OR r.data->>'$.location.side' IS NOT 'chat'
    OR r.data->>'$.messages[0].role' IS NOT 'user'
    OR coalesce(r.data->>'$.messages[0].location.channel','group')!='group'
    OR instr(r.data,'"project_base"') OR instr(r.data,'"project_sources"')
    OR instr(r.data,'交付指纹') OR instr(r.data,'\u')"""
_PLAIN = """NOT instr(r.data,'"handoff"') AND NOT instr(r.data,'"choice"')
      AND NOT instr(r.data,'"boundary_warning"')"""
_DETAIL = f"""CASE WHEN {_COMPLEX} THEN 1
    WHEN coalesce(json_array_length(r.data,'$.replies'),0)=0 THEN 0
    WHEN json_array_length(r.data,'$.replies')=1
      AND r.data->>'$.replies[0].status'='completed'
      AND r.data->>'$.replies[0].message_id'=r.data->>'$.messages[0].id'
      AND r.data->>'$.replies[0].member.provider' IS NOT NULL
      AND NOT coalesce(r.data->>'$.messages[0].flow.work',0)
      AND {_PLAIN} THEN 0
    ELSE 1 END"""


# Store only the byte range of the rendered goal. A direct slice avoids
# parsing the entire transcript on each read. Escaped text that isn't present
# literally in the JSON goes through SQLite's original extraction path.
_GOAL = "substr(r.data->>'$.messages[0].text',1,420)"
_OFFSET = f"instr(CAST(r.data AS BLOB),CAST({_GOAL} AS BLOB))"
_SIZE = f"length(CAST({_GOAL} AS BLOB))"


def _completed_rows(condition):
    # Only store the set of providers and latest reply time. Check every
    # origin against visible group messages, including after import or edit.
    # Materialize identifiers, never the bodies of a large batch of rooms.
    return f"""INSERT INTO overview_completed(room,stamp,providers,latest)
        WITH rooms AS MATERIALIZED (
          SELECT r.id FROM collaboration r WHERE {condition} AND r.kind='discussion_room'
            AND r.data->>'$.location.channel'='group' AND json_array_length(r.data,'$.replies')>1
            AND NOT coalesce(({_COMPLEX}),0) AND {_PLAIN}
        ), origins AS MATERIALIZED (
          SELECT r.id AS room,m.value->>'$.id' AS message FROM rooms ids
          CROSS JOIN collaboration r ON r.id=ids.id CROSS JOIN json_each(r.data,'$.messages') m
          WHERE coalesce(m.value->>'$.location.channel','group')='group'
            AND NOT coalesce(m.value->>'$.flow.work',0)
        )
        SELECT r.id,r.updated,json_group_array(DISTINCT p.value->>'$.member.provider'),
               max(coalesce(nullif(p.value->>'$.ended_at',0),p.value->>'$.at'))
        FROM rooms ids CROSS JOIN collaboration r ON r.id=ids.id CROSS JOIN json_each(r.data,'$.replies') p
        LEFT JOIN origins o ON o.room=r.id AND o.message=p.value->>'$.message_id'
        GROUP BY r.id HAVING min(CASE WHEN o.message IS NOT NULL AND p.value->>'$.status'='completed'
            AND json_type(p.value,'$.member.provider')='text' THEN 1 ELSE 0 END)=1"""


def ensure_index(db):
    # Metadata and offsets only. Never duplicate titles or message bodies.
    db.execute(f"""CREATE INDEX IF NOT EXISTS overview_group_rows ON collaboration(
        json_extract(data,'$.project_id'),updated DESC,id,data->>'$.location.chat_id',
        data->>'$.updated',data->>'$.replies[0].member.provider',data->>'$.replies[0].ended_at',
        data->>'$.replies[0].at',{_DETAIL.replace('r.data','data')},
        {_OFFSET.replace('r.data','data')},{_SIZE.replace('r.data','data')})
        WHERE kind='discussion_room' AND data->>'$.location.channel'='group'""")
    # Rebuild existing rooms once. Snapshots permit plain tables and indexes
    # only. New summaries are maintained by the room writer, in its transaction.
    if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='overview_completed'").fetchone():
        return
    db.execute("""CREATE TABLE overview_completed(
        room TEXT PRIMARY KEY REFERENCES collaboration(id) ON DELETE CASCADE,
        stamp REAL NOT NULL,providers TEXT NOT NULL,latest REAL) WITHOUT ROWID""")
    db.execute(_completed_rows('1'))


def update_room(db,room):
    db.execute("DELETE FROM overview_completed WHERE room=?",(room['id'],))
    if len(room.get('replies') or ())>1 and not room.get('reply_active'):
        db.execute(_completed_rows('r.id=?'),(room['id'],))


def project_rows(db,pid,work):
    """Keep original room ordering and visibility without shipping every transcript."""
    detail = f"({_DETAIL}) AND multi.room IS NULL"
    params = [pid,pid]
    if work:
        # A linked task can change the status, time and pending actions even
        # for a room with no saved reply. Keep its exact original messages.
        detail += " OR r.data->>'$.location.chat_id' IN (SELECT value FROM json_each(?1))"
        params.insert(0,json.dumps(list(work)))
    sql = f"""SELECT c.data->>'$.title',r.data->>'$.location.chat_id',r.data->>'$.updated',
        {detail},CASE WHEN ({detail}) THEN r.data
            WHEN {_OFFSET}>0 THEN CAST(substr(CAST(r.data AS BLOB),{_OFFSET},{_SIZE}) AS TEXT)
            ELSE {_GOAL} END,
        r.data->>'$.replies[0].member.provider',r.data->>'$.replies[0].ended_at',r.data->>'$.replies[0].at',
        multi.providers,multi.latest
        FROM collaboration r CROSS JOIN collaboration c
        LEFT JOIN overview_completed multi ON multi.room=r.id AND multi.stamp=r.updated
        WHERE r.kind='discussion_room' AND r.data->>'$.location.channel'='group'
          AND json_extract(r.data,'$.project_id')=?
          AND c.kind='workspace_chat' AND c.id=r.data->>'$.location.chat_id'
          AND c.data->>'$.project_id'=? AND COALESCE(c.data->>'$.archived',0)=0
        ORDER BY r.updated DESC,r.id"""
    groups = {}
    for title,chat,updated,detailed,value,partner,ended,at,group,latest in db.execute(sql,params):
        if detailed:
            yield title,json.loads(value)
        elif group:
            if group not in groups:
                groups[group] = sorted(json.loads(group))
            yield title,(chat,title,max(updated,latest),value,*groups[group])
        elif partner:
            yield title,(chat,title,max(updated,ended or at),value,partner)
        else:
            yield title,(chat,title,updated,value)


def discussion(row):
    chat,title,updated,goal,*partners = row
    place = dict(chat_id=chat,channel='group',side='chat')
    return dict(id=chat,title=title,goal=goal,updated=updated,partners=partners,
                state='已回复' if partners else '讨论',problem='',href=workspace_message_href(place),
                activity=[],pending=[],depends_on=[],deliveries=[],tasks=[])


def decision_view(service,db,pid):
    present = decisions.available_sources(db,service,pid)
    active = decisions.project_records(db,pid,{'project':pid},history=False)
    return [{'title':r['title'],'text':r['text'],'href':r['source']['href']}
            for r in decisions.select_effective(active)
            if r['source']['channel']=='group' and present(r['source']).get('available')]


def works(db, pid):
    visible = WorkRecords.visible('task','t.id')
    result = defaultdict(list)
    origins = {}
    for key,chat,title,partner,state,at,name,updated in db.execute(f"""SELECT c.id,c.data->>'$.origin.chat_id',
            c.data->>'$.title',c.data->>'$.partner_id',t.state,t.updated,
            ch.data->>'$.title',ch.data->>'$.updated' FROM collaboration c
            JOIN tasks t ON t.id=c.data->>'$.task_id'
            JOIN collaboration ch ON ch.kind='workspace_chat' AND ch.id=c.data->>'$.origin.chat_id'
                AND ch.data->>'$.project_id'=c.data->>'$.project_id' AND COALESCE(ch.data->>'$.archived',0)=0
            LEFT JOIN record_scopes r ON r.kind='task' AND r.record_id=t.id
            WHERE c.kind='workspace_work' AND c.data->>'$.project_id'=? AND COALESCE(r.project_id,t.project_id)=?
            AND c.data->>'$.origin.channel'='group' AND {visible} ORDER BY t.updated DESC""",(pid,pid)):
        href = workspace_message_href(dict(chat_id=chat,channel='group',side='work'))+'/task/'+quote(key,safe='')
        result[chat].append(dict(title=title,state=STATE.get(state,state),href=href,partner=partner,at=at))
        origins[chat] = (name,updated)
    return result,origins


def delivery(item):
    original = item['msg']
    m = {k:original[k] for k in ('id','role','at','revision','location') if k in original}
    m.update(text=original['text'][:1200],handoff={k:original['handoff'][k]
             for k in ('status','stage','version','directory','count')})
    m['text_sha256'] = text_hash(original['text'])
    return dict(message=m,files=item['files'],paths=item['paths'],current=False,
                href=workspace_message_href(m['location'],m['id']))


def references(room):
    for m in room['messages']:
        if m['role']!='user' or m.get('location',room['location'])['channel']!='group':
            continue
        flow = m.get('flow') or {}
        for ref in [flow.get('project_base'),*flow.get('project_sources',())]:
            if ref:
                yield ref
        # Pre-index records may have both an exact directory and a version
        # prefix together in the user's message. Display only, no execution.
        if '交付指纹' in m['text']:
            for path,version in LEGACY_SOURCE.findall(m['text'].replace('\\','/')):
                yield {'path':path,'version':version}


def dependencies(room,items,paths):
    picked = {}
    for ref in references(room):
        if 'id' in ref:
            if ref['id'] in items and items[ref['id']]['msg']['handoff']['version']==ref['version']:
                picked[ref['id']]=items[ref['id']]
        else:
            source = paths.get(ref['path'])
            if source and source['msg']['handoff']['version'].startswith(ref['version']):
                picked.setdefault(source['msg']['id'],source)
    return [dict(title=r['title'],href=workspace_message_href(r['msg']['location'],r['msg']['id']),
                 version=r['msg']['handoff']['version'])
            for r in picked.values() if r['chat_id']!=room['location']['chat_id']]


def module(title,room,items,paths,tasks):
    place = room['location']
    chat_id = place['chat_id']
    messages = {m['id']:m for m in room['messages'] if m.get('location',place)['channel']=='group'}
    users = [m for m in messages.values() if m['role']=='user']
    if not users and not tasks:
        return
    goal = users[0]['text'] if users else tasks[0]['title']
    partners = {t['partner'] for t in tasks}
    handoffs = [delivery(items[m]) for m in reversed(messages) if m in items]
    if handoffs:
        handoffs[0]['current']=True
    pending = []
    activity = []
    states = []
    problem = ''
    for task in tasks:
        states.append((task.pop('at'),task['state']))
        if task['state'] in WAIT:
            pending.append(dict(label=task['title']+' · '+task['state'],href=task['href']))
        elif task['state'] in LIVE:
            activity.append(task)
    seen = set()
    for r in reversed(room.get('replies',[])):
        origin = messages.get(r['message_id'])
        if not origin:
            continue
        partner = r['member']['provider']
        partners.add(partner)
        reply = messages.get(r.get('reply_id'))
        href = workspace_message_href((reply or origin).get('location',place),(reply or origin)['id'])
        raw = r.get('state') if r['status']=='running' and r.get('state') in STATE else r['status']
        state = '已交付' if r.get('reply_id') in items else STATE.get(raw,raw)
        if state in LIVE or raw in ('action_pending','unknown','WAITING_APPROVAL','WAITING_INPUT'):
            request = next((q for q in room.get('reply_active',()) if q['id']==r['id']),{})
            activity.append(dict(partner=partner,stage=r.get('stage','assign'),state=state,href=href,
                                 waiting_for=[frame['partner'] for frame in request.get('stack',())]))
        if r.get('boundary_warning'):
            pending.append(dict(label='核对目录变化',href=href))
        if (raw in ('action_pending','unknown','WAITING_APPROVAL','WAITING_INPUT')
                or state in WAIT and users and origin==users[-1] and r['message_id'] not in seen):
            pending.append(dict(label=state,href=href))
            problem = problem or r.get('problem','')
        if (reply or {}).get('choice') and not reply['choice'].get('answer_id') and users and origin==users[-1]:
            pending.append(dict(label='待回答',href=href))
        states.append((r.get('ended_at') or r['at'],state))
        if r['message_id'] not in seen and origin.get('flow',{}).get('work'):
            tasks.append(dict(title=origin['text'].splitlines()[0][:90],href=href,partner=partner,state=state))
        seen.add(r['message_id'])
    active = [s for _,s in states if s in LIVE]
    state = ('执行中' if '执行中' in active else active[0] if active else
             '待处理' if pending else max(states,default=(0,'讨论'))[1])
    return dict(id=chat_id,title=title,goal=goal[:420],updated=max([room['updated'],*(t for t,_ in states)]),
                partners=sorted(partners),state=state,problem=problem,href=workspace_message_href(place),
                activity=activity,pending=pending,depends_on=dependencies(room,items,paths),deliveries=handoffs,tasks=tasks)


def source_rooms(db,project_id,rooms):
    seen = {room['location']['chat_id'] for _,room in rooms}
    needed = set()
    for _,room in rooms:
        for ref in references(room):
            if not ref.get('chat_id'):
                # Legacy references have only a directory and fingerprint.
                # Look up candidate deliveries, still applying the full ledger checks.
                return group_rows(db,project_id,deliveries_only=True)
            needed.add(ref['chat_id'])
    return group_rows(db,project_id,chat_ids=needed-seen)


def overview(service,project_id,*,scope=None):
    if scope not in (None,'recent','compact'):
        raise ValueError('请选择有效的项目总览范围。')
    recent = scope=='recent'
    with service.store.read() as db:
        if not formal(service,db,project_id):
            raise ValueError('请选择可用的正式工作区。')
        name = db.execute('SELECT name FROM projects WHERE id=?',(project_id,)).fetchone()[0]
        work,origins = works(db,project_id)
        rooms = list(group_rows(db,project_id,limit=RECENT+1) if recent else project_rows(db,project_id,work))
        more = False
        if recent:
            more = len(rooms)>RECENT or len(work)>RECENT
            rooms = rooms[:RECENT]
            # A recent Work task can belong to a much older group. Include its
            # actual discussion and deliveries before ranking the combined list.
            shown = {room['location']['chat_id'] for _,room in rooms}
            active = set(islice(work,RECENT))
            work = {key:value for key,value in work.items() if key in shown or key in active}
            rooms.extend(group_rows(db,project_id,chat_ids=active-shown))
        sources = source_rooms(db,project_id,rooms) if more else ()
        detailed = ((title,room) for title,room in rooms if isinstance(room,dict))
        items = public_files(db,project_id,chain(detailed,sources))
        paths = {item['msg']['handoff']['directory']:item for item in items.values()}
        chats = []
        for title,room in rooms:
            if isinstance(room,tuple):
                chats.append(room if scope=='compact' else discussion(room))
                continue
            if room.get('reply_active'):
                service.workspace_chats.replies.enrich(db,room)
            row = module(title,room,items,paths,work.pop(room['location']['chat_id'],[]))
            if row:
                chats.append(row)
        # A Work-only chat need not have a saved group room yet.
        for chat_id,tasks in work.items():
            title,updated = origins[chat_id]
            room = dict(location=dict(chat_id=chat_id,channel='group',side='chat'),messages=[],updated=updated)
            chats.append(module(title,room,items,paths,tasks))
        chats.sort(key=lambda c:c[2] if isinstance(c,tuple) else c['updated'],reverse=True)
        result = dict(project_id=project_id,name=name,no_dispatch=True,decisions=decision_view(service,db,project_id),
                      chats=chats[:RECENT] if recent else chats)
        if recent:
            result['more'] = more or len(chats)>RECENT
        return result
