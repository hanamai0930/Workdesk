"""Schedule whole-room turns with one active reply per addressed partner."""
import json
import time
from uuid import NAMESPACE_URL, uuid5

from .discussion_rooms import KIND
from . import memory_privacy, workspace_chat_api, workspace_actions as actions, workspace_receipt_recovery as recovery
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
        self._recheck_after = {}
        self._work_check = 0
        self._queue_instance = None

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

    @staticmethod
    def unlink_old_join(row, request):
        # Replies saved before action flows can lack their message reference.
        # Never use a neighbouring message as a substitute when settling one.
        ids = request.get('message_ids')
        if request['mode'] == 'action' and ids:
            question = next((m for m in row.get('messages', []) if m['id'] == ids[0]), None)
            if question:
                question.get('flow', {}).pop('join', None)

    def pause_old_queue(self, row):
        paused = False
        for request in list(row.get('reply_queue', ())):
            if request.get('instance') == self.s.instance:
                continue
            self.observation(row, request).update(status='paused', problem='服务已重启，原排队内容未发送。请核对后重新接话。')
            self.unlink_old_join(row, request)
            row['reply_queue'].remove(request)
            paused = True
        return paused

    def advance(self,db,row):
        self.pause_old_queue(row)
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
            if any(item['status'] in ('failed','stopped','paused','skipped') for item in predecessor):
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
                    if request.get('memory_privacy'):
                        # Only the reservation was rolled back. The retained
                        # question and its sidebar title still need protection.
                        question = next(m for m in row['messages'] if m['id'] == request['message_ids'][0])
                        if memory_privacy.protect_question(question, request):
                            self.s.workspace_chats.protect_title(db, row, question)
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
        if isinstance(payload['id'], str) and payload['id'].startswith('workspace-work:'):
            return recovery.settle_work(self.s, db, payload)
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
        if attempt['state'] in UNKNOWN:
            recovered = recovery.reconcile(self.s, db, task, attempt, row, request)
            if recovered:
                task, attempt = recovered
                entry['receipt_recovered'] = True
        blockers = self.rooms.blockers(db,row,task,attempt)
        if attempt['state'] in UNKNOWN or blockers:
            problem = recovery.pending_reason(attempt, blockers)
            if entry.get('status') != 'unknown' or entry.get('problem') != problem:
                entry.update(status='unknown',problem=problem)
                self.rooms.save(db,row)
            return {'no_dispatch':True,'needs_reconciliation':True}
        from .workspace_boundary import observe
        observe(self.s, db, task, attempt, entry)
        entry.pop('problem', None)
        current = request.get('instance') == self.s.instance
        if not current:
            self.unlink_old_join(row, request)
        result = attempt.get('result') or {}
        exact = all(result.get(k)==v for k,v in (('task_id',task['id']),('attempt_id',attempt['id']),('owner',attempt['owner'])))
        answer = result.get('answer')
        problem = None
        if exact and current and attempt['state']=='FAILED_NO_SEND':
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
            ids = request.get('message_ids')
            question = next((m for m in row.get('messages', []) if ids and m['id'] == ids[0]), None)
            if not question:
                entry.update(status='failed',problem='原消息缺失，回复保留在原运行中，未继续派发。',ended_at=time.time())
                active.remove(request)
                self.rooms.save(db,row)
                return {'no_dispatch':True}
            from .memory_runtime import knowledge_source
            source = {'task_id':task['id'],'attempt_id':attempt['id'],'run_id':result.get('partner_run_id'),
                      'session_id':attempt.get('session_id'),'in_reply_to':request['message_ids'][0],
                      **knowledge_source(result, request),
                      'memory_references':request.get('memory_references',[]),'context_sources':request.get('context_sources',[])}
            if result.get('has_subagents') and source.get('run_id'):
                source['has_subagents'] = True
            if request.get('mode')=='discussion':
                source['discussion_round']=request['round']
            if request.get('decision_refs'):
                source['decision_refs'] = request['decision_refs']
            message = {'id':uid(),'revision':1,'role':'assistant','text':answer,'at':result.get('ended_at') or time.time(),
                       'member':request['member'],'source':source,'command_id':self.s.command_identity,
                       'location':question.get('location', row['location'])}
            memory_privacy.inherit_reply(message, request, question)
            if choice:
                message['choice'] = choice
            if entry.get('boundary_warning'):
                message['boundary_warning'] = entry['boundary_warning']
            if entry.get('receipt_recovered'):
                message['receipt_recovered'] = True
            if entry.get('retry_of'):
                message['arrangement_retry'] = 'automatic' if entry.get('automatic_retry') else 'manual'
            from .workspace_control import receive as receive_control
            eligible = current and not choice and not result.get('stop_requested')
            controlled = receive_control(self.s,db,row,question,request,message,eligible=eligible)
            if eligible and not controlled:
                from .plan_protocol import receive
                receive(self.s,db,request,message)
            elif not eligible and request['mode']!='action':
                from .turn_receipts import visible_text
                message['text'] = visible_text(message['text'])
            row['messages'].append(message)
            row['messages'].sort(key=lambda item:item['at'])
            entry.update(status='completed',reply_id=message['id'],ended_at=message['at'])
            if request['mode'] == 'action' and not controlled:
                actions.finish(self, db, row, question, request, task, attempt, message, entry)
            from .workspace_chat_files import capture
            capture(self.s, row, message, task, attempt)
        else:
            from .partner_task import account_preflight_failure, tracking_closed
            problem = account_preflight_failure(db,task,attempt) if exact else None
            closed = exact and tracking_closed(db,task,attempt)
            stopped = closed or attempt.get('stop_requested') or result.get('stop_requested')
            unsent = problem or (exact and attempt['state']=='FAILED_NO_SEND' and not result.get('answer')
                                and result.get('remote_model_state')=='NOT_SENT' and result.get('known_tools_exited') is True
                                and (result.get('owned_job') or {}).get('active_processes') == 0)
            reason = ('本地追踪已结束，远端结果待核实，未重发。' if closed else '本轮已停止，未继续执行。' if stopped else problem or
                      ('工作端未发出本轮请求。' if unsent else '本轮未保存完整回复。可打开原运行核对。'))
            entry.update(status='stopped' if stopped else 'failed', problem=reason, ended_at=time.time())
            if (current and unsent and not stopped and request['mode']=='action' and not request.get('stage')):
                actions.offer_recovery(row, request, entry, 'unsent')
        active.remove(request)
        if (entry.get('recovery') and actions.question(row,request)['flow'].get('retry_arrangement_once')
                and (entry['recovery']=='correct' or not problem)):
            try:
                actions.queue_retry(self,db,row,entry,automatic=True)
            except ValueError:
                # New user input or changed authority always wins over an earlier opt-in.
                entry.pop('recovery',None)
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
        if payload['attempt_id'] is None:
            expired = recovery.expire_actions(row, self.s.instance)
            if self.pause_old_queue(row) or expired:
                self.rooms.save(db, row)
            return {'no_dispatch': True}
        if not any(q.get('wait_work') == payload['attempt_id'] for q in row.get('reply_queue', [])):
            return {'no_dispatch':True}
        return self.advance(db, row)

    def tick(self):
        if self.s.retiring:
            return
        now = time.monotonic()
        if self._queue_instance != self.s.instance:
            self._recheck_after.clear()
            self._work_check = 0
            with self.s.store.read() as db:
                stale = db.execute("""SELECT r.id FROM collaboration r WHERE r.kind='discussion_room'
                    AND (json_array_length(r.data,'$.reply_queue')>0
                         OR instr(r.data,'"action_pending"')>0 OR instr(r.data,'"recovery"')>0) AND (
                    EXISTS (SELECT 1 FROM json_each(r.data,'$.reply_queue') q WHERE q.value->>'$.instance' IS NOT ?)
                    OR EXISTS (SELECT 1 FROM json_each(r.data,'$.replies') e WHERE e.value->>'$.status'='action_pending'
                      OR (e.value->>'$.recovery' IS NOT NULL AND e.value->>'$.recovery_instance' IS NOT ?)))""",
                    (self.s.instance, self.s.instance)).fetchall()
            for identity, in stale:
                command = str(uuid5(NAMESPACE_URL, f'workspace-pause-queue:{identity}:{self.s.instance}'))
                self.s.command(WAKE, {'id':identity,'attempt_id':None}, command)
            self._queue_instance = self.s.instance
        if now >= self._work_check:
            self._work_check = now + 5
            with self.s.store.read() as db:
                receipts = list(recovery.pending_work(self.s, db))
            for identity, attempt_id, fingerprint in receipts:
                command = str(uuid5(NAMESPACE_URL, f'workspace-work-receipt:{attempt_id}:{fingerprint}'))
                self.s.command(SETTLE, {'id':identity,'attempt_id':attempt_id}, command)
        with self.s.store.read() as db:
            rows = db.execute("""SELECT r.id, a.value, t.state FROM collaboration r, json_each(r.data,'$.reply_active') a
                LEFT JOIN attempts t ON t.id=a.value->>'$.attempt_id' WHERE r.kind='discussion_room'
                AND (json_array_length(r.data,'$.reply_active')>0 OR json_array_length(r.data,'$.reply_queue')>0)""").fetchall()
            waiting = db.execute("""SELECT DISTINCT r.id, a.id, a.state, r.data->>'$.revision'
                FROM collaboration r, json_each(r.data,'$.reply_queue') q
                JOIN attempts a ON a.id=q.value->>'$.wait_work'
                WHERE r.kind='discussion_room' AND instr(r.data,'"wait_work"')>0
                AND (json_array_length(r.data,'$.reply_active')>0 OR json_array_length(r.data,'$.reply_queue')>0)""").fetchall()
        for identity, attempt_id, state, revision in waiting:
            if state not in ACTIVE and state not in UNKNOWN and not self.rooms.active(attempt_id):
                command = str(uuid5(NAMESPACE_URL, f'workspace-wake:{identity}:{attempt_id}:{revision}'))
                self.s.command(WAKE, {'id':identity,'attempt_id':attempt_id}, command)
        self._recheck_after = {k:v for k,v in self._recheck_after.items() if v[1] > now}
        for identity,raw,state in rows:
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
            if (state in ACTIVE or self.rooms.active(attempt_id)
                    or attempt_id in self._recheck_after and self._recheck_after[attempt_id][0] == state):
                continue
            with self.s.store.read() as db:
                attempt = self.s.store.attempt(attempt_id,db)
                if attempt['state'] in ACTIVE:
                    continue
                row = self.rooms.row(db,identity)
                task = self.s.store.task(request['task_id'],db)
                blockers = self.rooms.blockers(db,row,task,attempt)
                fingerprint = recovery.proof(self.s, db, task, attempt, row, request) if attempt['state'] in UNKNOWN else None
                if not fingerprint and (attempt['state'] in UNKNOWN or blockers):
                    entry = self.observation(row, request)
                    if entry['status'] == 'unknown' and entry.get('problem') == recovery.pending_reason(attempt, blockers):
                        self._recheck_after[attempt_id] = (attempt['state'], now + 5)
                        continue
            observation = {'state':attempt['state'],'result':attempt.get('result'),'blockers':blockers,
                           'revision':row['revision'], 'late_receipt':fingerprint}
            command = str(uuid5(NAMESPACE_URL,'workspace-room-settle:'+attempt_id+':'+digest(observation)))
            self.s.command(SETTLE,{'id':identity,'attempt_id':attempt_id},command)

        from .workspace_control import apply_ready
        apply_ready(self.s)

    def enrich(self,db,room):
        latest = next((m for m in reversed(room.get('messages',())) if m['role']=='user'),None)
        for past in room.get('replies',()):
            if past.get('recovery') and (not latest or latest['id']!=past['message_id']
                    or latest['at'] <= (room.get('chapters') or [{}])[-1].get('at',0)
                    or past.get('recovery_instance')!=self.s.instance or room.get('reply_active') or room.get('reply_queue')):
                past.pop('recovery',None)
        entries = {item['id']:item for item in room.get('replies',[])}
        for request in room.get('reply_active',[]):
            if request.get('api_turn_id'):
                turn = self.s.collaboration.get(db,'ui_chat_turn',request['api_turn_id'])
                entries[request['id']].update(state=turn['state'],started_at=turn['created'],partial=turn['text'])
                continue
            self.rooms.enrich_run(db,request)
            entries[request['id']].update(source=request['source'],state=request['state'],started_at=request['started_at'],
                                          can_steer=request.get('can_steer',False),approvals=request.get('approvals',[]))
