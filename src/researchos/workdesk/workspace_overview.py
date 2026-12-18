"""Read-only project navigation. Views never schedule, claim acceptance or scan live files."""
from collections import defaultdict
from itertools import chain, islice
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
    if scope not in (None,'recent'):
        raise ValueError('请选择有效的项目总览范围。')
    recent = scope=='recent'
    with service.store.read() as db:
        if not formal(service,db,project_id):
            raise ValueError('请选择可用的正式工作区。')
        name = db.execute('SELECT name FROM projects WHERE id=?',(project_id,)).fetchone()[0]
        rooms = list(group_rows(db,project_id,limit=RECENT+1 if recent else None))
        work,origins = works(db,project_id)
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
        items = public_files(db,project_id,chain(rooms,sources))
        paths = {item['msg']['handoff']['directory']:item for item in items.values()}
        chats = []
        for title,room in rooms:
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
        chats.sort(key=lambda c:c['updated'],reverse=True)
        result = dict(project_id=project_id,name=name,no_dispatch=True,decisions=decision_view(service,db,project_id),
                      chats=chats[:RECENT] if recent else chats)
        if recent:
            result['more'] = more or len(chats)>RECENT
        return result
