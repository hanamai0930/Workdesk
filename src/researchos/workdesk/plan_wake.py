"""Explicit, conversation-scoped authorization for a partner's timed reminder."""
import time
import uuid
from .store import digest, uid
from .plan_journal import PLAN, CHANGE, _get, _rows, _ref, _scope, _snapshot, _revision, pending, _href


def _change(c, db, plan, label):
    c.put(db, CHANGE, {'id':'plan-change:'+uid(),'ref':_ref(PLAN,plan['id']), 'who':'我',
                       'title':plan['title'],'type':plan['type'],
                       'what':label,'at':time.time(),'status':plan['trigger'],
                       'text':plan['brief'],'when':plan['when']})


def _room(service, db, row):
    chat, channel, side = _scope(row['origin'])
    source = service.workspace_chats.chat(db,chat)
    if (source.get('archived') or source.get('deleted') or source['project_id']!=row['project_id'] or
        not any(p['id']==row['project_id'] and not (p.get('archived') or p.get('archived_by_parent'))
                for p in service.work_records.projects(db))):
        raise ValueError('原计划的项目或聊天已变化。')
    room = service.workspace_chats.room(db,chat,channel)
    if row.get('native_work'):
        from .memory_privacy import protected_work
        work = _get(db,'workspace_work',row.get('work_id'))
        if (not work or protected_work(work) or work['project_id']!=row['project_id'] or
                work['origin']['chat_id']!=chat or work['origin']['channel']!=channel or
                work['instructions'][-1]['attempt_id']!=row.get('work_attempt')):
            raise ValueError('原工作已变化，请回到工作中核对。')
        task, attempt = service.planning.eligible(db,work['task_id'])
        connection = task['spec'].get('partner_connection',{})
        if (attempt['id']!=row['work_attempt'] or connection.get('id')!=row['connection'] or
                str(connection.get('revision'))!=row.get('account_version') or task['spec'].get('access')!='workspace'):
            raise ValueError('原工作、连接或权限已变化。')
        return room
    if not any(m['id']==row.get('message') and m.get('plan_ref')==_ref(PLAN,row['id']) for m in room['messages']):
        raise ValueError('找不到原对话中的安排。')
    from .cooperation_followup_members import choice
    member = choice(service.discussion_rooms.member(db,row['member']))
    if (member['provider']!=row['provider'] or member.get('connection_id')!=row['connection']
            or member.get('connection_revision')!=row.get('account_version')):
        raise ValueError('伙伴连接已变化，请回原对话核对。')
    return room


def authorize(journal,db,p):
    if (set(p)!={'ref','revision','origin','allow'} or type(p['allow']) is not bool or
            not isinstance(p['ref'],str) or not p['ref'].startswith(PLAN+'/')):
        raise ValueError('请在原对话核对定时唤起范围。')
    row = _get(db, PLAN, p['ref'].split('/',1)[1])
    notes = pending(db,p['ref'])
    if (not row or row['origin']!=p['origin'] or _revision(PLAN,row,notes)!=p['revision'] or
            not row.get('wake') or row.get('state') not in ('PROPOSED','ACTIVE')):
        raise ValueError('计划已变化，请回原对话核对。')
    if p['allow']:
        if row['state']!='PROPOSED' or notes or row['wake']['due']<=time.time():
            raise ValueError('这份安排有变更或已生效、过期，未重复授权。')
        room = _room(journal.s,db,row)
        row.update(state='ACTIVE',trigger='已授权定时唤起',instance=journal.s.instance,
                   credential=journal.s.locations.credential_revision,authorized_room=room['id'])
    else:
        if row['state']!='ACTIVE':
            raise ValueError('原定时授权已失效。')
        row.update(state='PROPOSED',trigger='已撤回后续唤起授权')
    row['revision']=uid()
    journal.c.put(db,PLAN,row)
    _change(journal.c,db,row,'授权定时唤起' if p['allow'] else '撤回定时授权')
    return {'no_dispatch':True}


def _identity(plan):
    return str(uuid.uuid5(uuid.NAMESPACE_URL,digest(['partner.wake',plan['id'],plan['revision'],plan['wake']['due']])))


def fire(journal,db,p):
    s = journal.s
    row = _get(db, PLAN, p.get('id'))
    if not row or row['state']!='ACTIVE' or _identity(row)!=s.command_identity:
        return {'no_dispatch':True}
    timer = row['wake']
    at = time.time()
    if timer['due']>at or pending(db,_ref(PLAN,row['id'])):
        return {'no_dispatch':True}
    if at-timer['due']>300 or row['instance']!=s.instance or row['credential']!=s.locations.credential_revision:
        raise ValueError('已错过时间或服务、凭据已变化，不补发。')
    room = _room(s,db,row)
    if room['id']!=row['authorized_room'] or room.get('reply_active') or room.get('reply_queue'):
        raise ValueError('原对话已变化或仍有工作，不排队重发。')
    if row['runs']:
        last = row['runs'][-1]
        if last.get('wake') and not db.execute("SELECT 1 FROM attempts WHERE id=? AND state='COMPLETED' AND stop_requested=0",
                                                (last['attempt_id'],)).fetchone():
            raise ValueError('前次工作未正常结束，不重复唤起。')
    chat,channel,side = _scope(row['origin'])
    payload = {'chat_id':chat,'channel':channel,'revision':room['revision'],'side':side,
               'mentions':[row['member']],'text':'按已授权的计划「'+row['title']+'」到时提醒负责伙伴。\n'+row['brief']}
    if s.workspace_chats.locations.kind(db,row['project_id'])!='pure':
        payload['partner_access'] = {row['provider']:{'access':'workspace'}}
        payload['cooperation'] = []
    # No automatic API fallback, invitation, broader permission, retry, or queued delivery.
    if row.get('native_work'):
        receipt=s.workspace_work.follow_up(db,{'id':row['work_id'],'chat_id':chat,'channel':channel,'side':side,
            'text':payload['text'],'targets':[],'references':[]})
        launches=[receipt['launch_attempt']]
        row['work_attempt']=launches[0]
    else:
        receipt = s.workspace_chats.message(db,payload, scheduled_by=row['id'])
        launches = receipt.get('launch_attempts',[])
    if len(launches)!=1 or receipt.get('launch_chat_turns'):
        raise ValueError('原伙伴暂不可用，未以其他连接替代。')
    attempt = launches[0]
    task = db.execute('SELECT task_id FROM attempts WHERE id=?',(attempt,)).fetchone()
    if not task:
        raise ValueError('无法确认本轮身份。')
    revision=uid()
    row['runs'].append({'original_revision':_revision(PLAN,row,[]),'issued_revision':revision,'at':at,'task_id':task[0],'attempt_id':attempt,'snapshot':_snapshot(row, history=True),
                        'wake':True,'href':_href(row['origin'],row.get('work_id'),receipt.get('message_id'))})
    timer['remaining']-=1
    if timer['remaining']:
        timer['due']+=timer['interval']
    else:
        row.update(state='DISPATCHED',trigger='本次唤起已发出')
    row['revision']=revision
    journal.c.put(db, PLAN,row)
    return receipt


def tick(journal):
    s=journal.s
    with s.lock:
        if s.retiring:
            return
        with s.store.read() as db:
            rows=[r for r in _rows(db,PLAN) if r['state']=='ACTIVE' and r.get('wake') and
                  (r.get('instance')!=s.instance or r['wake']['due']<=time.time()) and
                  not pending(db,_ref(PLAN,r['id']))]
        for row in rows:
            try:
                if row.get('instance')!=s.instance:
                    raise ValueError('服务重启，原定时授权失效，不补发。')
                s.command('planning.wake',{'id':row['id']},_identity(row))
            except (ValueError,OSError,LookupError):
                with s.store.write() as db:
                    current=_get(db,PLAN,row['id'])
                    if current.get('revision')==row['revision']:
                        current.update(state='PROPOSED',trigger='未继续唤起，请在原对话核对时间与授权。',revision=uid())
                        journal.c.put(db,PLAN,current)
