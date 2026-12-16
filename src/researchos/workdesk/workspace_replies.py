"""Schedule whole-room turns with one active reply per addressed partner."""
import json
import time
from uuid import NAMESPACE_URL, uuid5

from .discussion_rooms import KIND
from . import workspace_chat_api, workspace_actions as actions
from .store import ACTIVE, UNKNOWN, digest, uid
from .workspace import task_snapshot_transaction


SETTLE = 'workspace-chat.settle'
STOP = 'workspace-chat.stop'
WAKE = 'workspace-chat.wake'


def busy_work(db, location):
    rows = db.execute("""SELECT c.data->>'$.partner_id',a.id,a.state FROM collaboration c JOIN attempts a
        ON a.id=c.data->>'$.instructions[#-1].attempt_id' WHERE c.kind='workspace_work'
        AND c.data->>'$.origin.chat_id'=? AND c.data->>'$.origin.channel'=?""",
        (location['chat_id'], location['channel']))
    return {name:identity for name, identity, state in rows if state in ACTIVE or state in UNKNOWN}



def provider(request):
    return request['member']['provider']


def supports_current_supplement(run):
    return (run.get('partner_id') in ('codex','deepseek') and run.get('state')=='RUNNING'
            and bool(run.get('native_turn_id')) and bool(run.get('session_id'))
            and (run.get('connection_snapshot') or {}).get('route')=='account'
            and run.get('workspace_steer_state') not in ('queued','accepted','unknown') and not run.get('stop_requested'))


class WorkspaceReplies:
    def __init__(self,service):
        self.s = service
        self.rooms = service.discussion_rooms

    def queue(self,row,message,members,mode,rounds=1):
        turns = row.setdefault('reply_queue',[])
        history = row.setdefault('replies',[])
        # A new Human message takes precedence over the remainder of an open discussion.
        suspended = {request['id'] for request in turns if request['mode']=='discussion'}
        if suspended:
            turns[:] = [request for request in turns if request['id'] not in suspended]
            for entry in history:
                if entry['id'] in suspended:
                    entry.update(status='paused',problem='用户已接话，后续讨论轮次已暂停。')
        previous = None
        for index, member in enumerate(members * rounds):
            cycle = index//len(members)+1
            request = {'id':uid(), 'kind':'message', 'member':member, 'message_ids':[message['id']],
                       'at':message['at'], 'mode':mode, 'order':index, 'instance':self.s.instance, 'status':'queued',
                       'round':cycle,'rounds':rounds,'after':previous if mode!='parallel' else None}
            # A queued human follow-up waits through a peer's turn and the leader's callback.
            pending_ids = {q['message_ids'][0] for q in [*row.get('reply_active', []), *turns]}
            waiting_for = [m['id'] for m in row['messages'] if m['id'] in pending_ids and m['id'] != message['id']
                           and m.get('flow', {}).get('lead') == member['provider']]
            if waiting_for and message.get('flow'):
                request['waiting_for'] = waiting_for
            # The queue can outlive a change to either the partner or the connection default.
            if member['provider'] in message.get('partner_access', {}):
                request['access'] = message['partner_access'][member['provider']]
            if message.get('flow'):
                request['mode'] = 'action'
            turns.append(request)
            history.append({'id':request['id'], 'member':member, 'message_id':message['id'], 'at':message['at'], 'status':'queued',
                            'round':cycle,'rounds':rounds,'mode':request['mode']})
            previous=request['id']

    def observation(self,row,request):
        return next(item for item in row['replies'] if item['id']==request['id'])

    def advance(self,db,row):
        launches = []
        api_turns = []
        active = row.setdefault('reply_active',[])
        reserved = {provider(request) for request in active}
        running_work = busy_work(db, row['location']) if row.get('reply_queue') else {}
        if row.get('pending'):
            reserved.add(provider(row['pending']))
        observed={entry['id']:entry for entry in row.get('replies',[])}
        for request in list(row.setdefault('reply_queue',[])):
            entry = observed[request['id']]
            if request['mode'] == 'delegate':
                entry.update(status='paused', problem='旧分工已归档，未重新派发。')
                row['reply_queue'].remove(request)
                continue
            request.pop('wait_work', None)
            if request.get('waiting_for') and any(q['message_ids'][0] in request['waiting_for']
                    for q in [*active, *row['reply_queue']] if q is not request):
                continue
            if 'after' in request:
                predecessor = [observed[request['after']]] if request['after'] else []
            else:
                predecessor = [item for item in row['replies'] if item['message_id']==entry['message_id']][:request['order']] if request['mode']=='relay' else []
            if request['instance']!=self.s.instance:
                entry.update(status='paused',problem='原排队请求保留。服务重启后，请重新明确接话伙伴。')
            elif any(item['status'] in ('failed','stopped','paused','skipped') for item in predecessor):
                if request.get('stage'):
                    entry.update(status='skipped', problem='前序交接未完成。')
                else:
                    entry.update(status='paused',problem='上一位尚未完成交接。')
            elif provider(request) in running_work:
                request['wait_work'] = running_work[provider(request)]
                entry.update(problem='等待同频道的 Work 回合结束。')
                continue
            elif provider(request) in reserved or any(item['status']!='completed' for item in predecessor):
                continue
            else:
                db.execute('SAVEPOINT workspace_reply')
                try:
                    with task_snapshot_transaction(self.s.locations.data/'tasks'):
                        from .workspace_quota_guard import require_available
                        member=request['member'].get('reference') or request['member']
                        if request['member'].get('api_reason'):
                            pending = workspace_chat_api.reserve(self.s,db,row,request)
                        else:
                            if member.get('connection_id'):
                                require_available(self.s,db,member['connection_id'],member.get('connection_revision'))
                            pending,result = self.rooms.reserve(db,row,request)
                except (ValueError,OSError) as error:
                    db.execute('ROLLBACK TO workspace_reply')
                    entry.update(status='failed',problem=str(error))
                else:
                    active.append(pending)
                    reserved.add(provider(request))
                    entry.pop('problem', None)
                    entry.update(status='running',context_sources=pending.get('context_sources',[]))
                    if pending.get('api_turn_id'):
                        api_turns.append(pending['api_turn_id'])
                        entry['api_turn_id'] = pending['api_turn_id']
                    else:
                        launches.append(result['launch_attempt'])
                        entry['attempt_id'] = pending['attempt_id']
                    if pending.get('decision_refs'):
                        entry['decision_refs'] = pending['decision_refs']
                finally:
                    db.execute('RELEASE workspace_reply')
            row['reply_queue'].remove(request)
        if actions.collect(self, db, row) or any(q.get('waiting_for') and provider(q) not in running_work and provider(q) not in reserved and
                not any(r['message_ids'][0] in q['waiting_for'] for r in [*active,*row['reply_queue']])
                for q in row['reply_queue']):
            more = self.advance(db, row)
            launches.extend(more.get('launch_attempts', []))
            api_turns.extend(more.get('launch_chat_turns', []))
        self.rooms.save(db,row)
        return {'id':row['id'],'room_revision':row['revision'],'discussion_only':True,
                **({'launch_attempts':launches,'launch_attempt':launches[0]} if launches else {}),
                **({'launch_chat_turns':api_turns, 'api_billing':True} if api_turns else {}),
                **({} if launches or api_turns else {'no_dispatch':True})}

    def settle(self,db,payload):
        if set(payload)!={'id','attempt_id'}:
            raise ValueError('回复回执身份无效。')
        row = self.rooms.row(db,payload['id'])
        active = row.get('reply_active',[])
        request = next((item for item in active if (item.get('api_turn_id') or item.get('attempt_id'))==payload['attempt_id']),None)
        if request is None:
            return {'no_dispatch':True}
        if request.get('api_turn_id'):
            return workspace_chat_api.settle(self,db,row,request)
        task = self.s.store.task(request['task_id'],db)
        attempt = self.s.store.attempt(request['attempt_id'],db)
        if attempt['state'] in ACTIVE or self.rooms.active(attempt['id']):
            return {'no_dispatch':True}
        entry = self.observation(row,request)
        if attempt['state'] in UNKNOWN or self.rooms.blockers(db,row,task,attempt):
            entry.update(status='unknown',problem='原执行或退出回执待核对。')
            self.rooms.save(db,row)
            return {'no_dispatch':True,'needs_reconciliation':True}
        result = attempt.get('result') or {}
        exact = all(result.get(k)==v for k,v in (('task_id',task['id']),('attempt_id',attempt['id']),('owner',attempt['owner'])))
        answer = result.get('answer')
        if exact and attempt['state']=='FAILED_NO_SEND':
            try:
                pending = None if request['mode'] in ('action', 'delegate') else workspace_chat_api.after_no_send(self.s,db,row,request,attempt,result)
            except (ValueError,OSError) as error:
                entry.update(status='failed',problem=str(error),ended_at=time.time())
                active.remove(request)
                return self.advance(db,row)
            if pending:
                active[active.index(request)] = pending
                entry.update(member=pending['member'],api_turn_id=pending['api_turn_id'],status='running',
                             context_sources=pending.get('context_sources',[]),problem=None)
                self.rooms.save(db,row)
                return {'id':row['id'],'room_revision':row['revision'],'discussion_only':True,
                        'launch_chat_turns':[pending['api_turn_id']],'api_billing':True}
        if exact and attempt['state']=='COMPLETED' and not attempt.get('stop_requested') and isinstance(answer,str) and answer.strip():
            from .workspace_turn_choices import split_answer
            answer, choice = split_answer(answer) if request.get('mode') != 'discussion' else (answer, None)
            question = next(item for item in row['messages'] if item['id'] == request['message_ids'][0])
            from .memory_runtime import knowledge_source
            source = {'task_id':task['id'],'attempt_id':attempt['id'],'run_id':result.get('partner_run_id'),
                      'session_id':attempt.get('session_id'),'in_reply_to':request['message_ids'][0],
                      **knowledge_source(result, request),
                      'memory_references':request.get('memory_references',[]),'context_sources':request.get('context_sources',[])}
            if request.get('mode')=='discussion':
                source['discussion_round']=request['round']
            if request.get('decision_refs'):
                source['decision_refs'] = request['decision_refs']
            message = {'id':uid(),'revision':1,'role':'assistant','text':answer,'at':result.get('ended_at') or time.time(),
                       'member':request['member'],'source':source,'command_id':self.s.command_identity,
                       'location':question.get('location', row['location'])}
            if choice:
                message['choice'] = choice
            row['messages'].append(message)
            row['messages'].sort(key=lambda item:item['at'])
            entry.update(status='completed',reply_id=message['id'],ended_at=message['at'])
            if request['mode'] == 'action':
                actions.finish(self, db, row, question, request, task, attempt, message, entry)
        else:
            from .partner_task import account_preflight_failure
            problem = account_preflight_failure(db,task,attempt) if exact else None
            entry.update(status='stopped' if attempt.get('stop_requested') else 'failed',
                         problem=problem or '本轮未保存完整回复。可打开原运行核对。',ended_at=time.time())
        active.remove(request)
        return self.advance(db,row)

    def stop(self,db,payload):
        row = self.rooms.checked(db,payload,('request_id',),allow_workspace=True)
        request = next((item for item in row.get('reply_active',[]) if item['id']==payload['request_id']),None)
        if request and request['mode'] == 'action':
            actions.cancel(row, request['message_ids'][0])
            self.rooms.save(db, row)
        if request:
            if request.get('api_turn_id'):
                return self.s.ui_features.chats.api.stop(db, {'id':row['id'],'turn_id':request['api_turn_id']})
            attempt = self.s.store.attempt(request['attempt_id'],db)
            return self.s._stop(db,{'task_id':request['task_id'],'attempt_id':attempt['id'],'owner':attempt['owner']})
        request = next((item for item in row.get('reply_queue',[]) if item['id']==payload['request_id']),None)
        if not request:
            raise ValueError('回复已变化，请刷新后核对。')
        if request['mode'] == 'action':
            actions.cancel(row, request['message_ids'][0])
            return self.advance(db, row)
        self.observation(row,request).update(status='stopped')
        row['reply_queue'].remove(request)
        return self.advance(db,row)

    def wake(self, db, payload):
        row = self.rooms.row(db, payload['id'])
        if not any(q.get('wait_work') == payload['attempt_id'] for q in row.get('reply_queue', [])):
            return {'no_dispatch':True}
        return self.advance(db, row)

    def tick(self):
        if self.s.retiring:
            return
        with self.s.store.read() as db:
            rows = db.execute("""SELECT r.id, a.value FROM collaboration r, json_each(r.data,'$.reply_active') a
                WHERE r.kind=?""",(KIND,)).fetchall()
            waiting = db.execute("""SELECT DISTINCT r.id, a.id, a.state, r.data->>'$.revision'
                FROM collaboration r, json_each(r.data,'$.reply_queue') q
                JOIN attempts a ON a.id=q.value->>'$.wait_work'
                WHERE r.kind=? AND instr(r.data,'"wait_work"')>0""",(KIND,)).fetchall()
        for identity, attempt_id, state, revision in waiting:
            if state not in ACTIVE and state not in UNKNOWN and not self.rooms.active(attempt_id):
                command = str(uuid5(NAMESPACE_URL, f'workspace-wake:{identity}:{attempt_id}:{revision}'))
                self.s.command(WAKE, {'id':identity,'attempt_id':attempt_id}, command)
        for identity,raw in rows:
            request = json.loads(raw)
            if request.get('api_turn_id'):
                turn_id = request['api_turn_id']
                with self.s.store.read() as db:
                    turn = self.s.collaboration.get(db,'ui_chat_turn',turn_id)
                if turn['state'] not in ACTIVE:
                    command = str(uuid5(NAMESPACE_URL,'workspace-api-settle:'+turn_id))
                    self.s.command(SETTLE,{'id':identity,'attempt_id':turn_id},command)
                continue
            attempt_id = request['attempt_id']
            if self.rooms.active(attempt_id):
                continue
            with self.s.store.read() as db:
                attempt = self.s.store.attempt(attempt_id,db)
                if attempt['state'] in ACTIVE:
                    continue
                row = self.rooms.row(db,identity)
                blockers = self.rooms.blockers(db,row,self.s.store.task(request['task_id'],db),attempt)
            observation = {'state':attempt['state'],'result':attempt.get('result'),'blockers':blockers}
            command = str(uuid5(NAMESPACE_URL,'workspace-room-settle:'+attempt_id+':'+digest(observation)))
            self.s.command(SETTLE,{'id':identity,'attempt_id':attempt_id},command)

    def enrich(self,db,room):
        entries = {item['id']:item for item in room.get('replies',[])}
        for request in room.get('reply_active',[]):
            if request.get('api_turn_id'):
                turn = self.s.collaboration.get(db,'ui_chat_turn',request['api_turn_id'])
                entries[request['id']].update(state=turn['state'],started_at=turn['created'],partial=turn['text'])
                continue
            self.rooms.enrich_run(db,request)
            entries[request['id']].update(source=request['source'],state=request['state'],started_at=request['started_at'],
                                          can_steer=request.get('can_steer',False),approvals=request.get('approvals',[]))
