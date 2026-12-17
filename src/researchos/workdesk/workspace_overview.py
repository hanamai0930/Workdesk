"""Read-only project navigation. Views never schedule, claim acceptance or scan live files."""
from collections import defaultdict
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


def decision_view(service,db,pid):
    present = decisions.available_sources(db,service,pid)
    active = decisions.project_records(db,pid,{'project':pid},history=False)
    return [{'title':r['title'],'text':r['text'],'href':r['source']['href']}
            for r in decisions.select_effective(active)
            if r['source']['channel']=='group' and present(r['source']).get('available')]


def works(db, pid):
    visible = WorkRecords.visible('task','t.id')
    result = defaultdict(list)
    for raw,state,at in db.execute(f"""SELECT c.data,t.state,t.updated FROM collaboration c
            JOIN tasks t ON t.id=c.data->>'$.task_id'
            LEFT JOIN record_scopes r ON r.kind='task' AND r.record_id=t.id
            WHERE c.kind='workspace_work' AND c.data->>'$.project_id'=? AND COALESCE(r.project_id,t.project_id)=?
            AND c.data->>'$.origin.channel'='group' AND {visible} ORDER BY t.updated DESC""",(pid,pid)):
        item = json.loads(raw)
        chat = item['origin']['chat_id']
        href = workspace_message_href(dict(chat_id=chat,channel='group',side='work'))+'/task/'+quote(item['id'],safe='')
        result[chat].append(dict(title=item['title'],state=STATE.get(state,state),
                                 href=href,partner=item['partner_id'],at=at))
    return result


def delivery(item):
    original = item['msg']
    m = {k:original[k] for k in ('id','role','at','revision','location') if k in original}
    m.update(text=original['text'][:1200],handoff={k:original['handoff'][k]
             for k in ('status','stage','version','directory','count')})
    m['text_sha256'] = text_hash(original['text'])
    return dict(message=m,files=item['files'],paths=item['paths'],current=False,
                href=workspace_message_href(m['location'],m['id']))


def dependencies(room,items,paths):
    picked = {}
    for m in room['messages']:
        if m['role']!='user':
            continue
        flow = m.get('flow') or {}
        for ref in [flow.get('project_base'),*flow.get('project_sources',())]:
            if ref and ref['id'] in items and items[ref['id']]['msg']['handoff']['version']==ref['version']:
                picked[ref['id']]=items[ref['id']]
        # Pre-index records may have both an exact directory and a version
        # prefix together in the user's message. Display only, no execution.
        for path,version in re.findall(r'(协作成果/[a-f0-9-]{12}/\d{2}-[\w.-]+)\s*[（(]交付指纹\s*([a-f0-9]{12,64})[）)]',
                                       m['text'].replace('\\','/')):
            source = paths.get(path)
            if source and source['msg']['handoff']['version'].startswith(version):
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


def overview(service,project_id):
    with service.store.read() as db:
        if not formal(service,db,project_id):
            raise ValueError('请选择可用的正式工作区。')
        name = db.execute('SELECT name FROM projects WHERE id=?',(project_id,)).fetchone()[0]
        rooms = list(group_rows(db,project_id))
        items = public_files(db,project_id,rooms)
        paths = {item['msg']['handoff']['directory']:item for item in items.values()}
        work = works(db,project_id)
        chats = []
        for title,room in rooms:
            if room.get('reply_active'):
                service.workspace_chats.replies.enrich(db,room)
            row = module(title,room,items,paths,work.pop(room['location']['chat_id'],[]))
            if row:
                chats.append(row)
        # A Work-only chat need not have a saved group room yet.
        for chat_id,tasks in work.items():
            source = db.execute("""SELECT data FROM collaboration WHERE kind='workspace_chat'
                        AND id=? AND data->>'$.project_id'=?""",(chat_id,project_id)).fetchone()
            if source and not (chat:=json.loads(source[0])).get('archived'):
                room = service.workspace_chats.room(db,chat_id,'group')
                chats.append(module(chat['title'],room,items,paths,tasks))
        return dict(project_id=project_id,name=name,no_dispatch=True,decisions=decision_view(service,db,project_id),
                    chats=sorted(chats,key=lambda c:c['updated'],reverse=True))
