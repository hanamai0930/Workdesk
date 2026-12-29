"""Per-turn plan receipts. Only the addressed native partner may propose a wake-up."""
from datetime import datetime
import json
import time
from . import memory_privacy
from .contracts import bounded_text
from .store import digest, uid
from .turn_receipts import in_code_fence, control_lines, decode, notice, visible_text
from .plan_journal import (PLAN, NOTE, CHANGE, TYPES, NAMES, _rows, _get, _scope, _ref, _owner,
                           _revision, _href, _snapshot, pending)


def _blocked(record):
    if record.get('notice_only') or record.get('task_plan'):
        return True
    # The request only carries inherited limits. Its corresponding message
    # has the actual archive version and is checked separately.
    if record.get('kind') == 'message' and record.get('memory_privacy') == {'forbidden': True}:
        return False
    return memory_privacy.action_scope(record) in (*memory_privacy.PAIR_SCOPES, 'restricted')


def prepare(db, room, question, request, *, work=None):
    """Only the original conversation and exact connection see its saved adjustments."""
    member = request['member']
    origin = question.get('location') or room.get('location') or {}
    # A fresh message is private by default until the selected partner's receipt.
    # Only that partner sees their own prior plans. Publication waits for clearance.
    reviewer = (question.get('privacy_review')=='pending' and question.get('privacy_partner')==member['provider']
                and not question.get('privacy_floor') and not question.get('task_plan'))
    if (not origin.get('chat_id') or request.get('stage') or request.get('stack') or
            request.get('mode') in ('discussion','delegate') or request.get('kind') != 'message' or
            _blocked(request) or (_blocked(question) and not reviewer) or not member.get('connection_id')):
        return ''
    ref = member.get('reference', {})
    scope = {'origin':origin,'project_id':room.get('project_id'), 'provider':member['provider'],
             'connection':member['connection_id'], 'account_version':member.get('connection_revision'),
             'partner':NAMES.get(member['provider']) or member.get('name') or '', 'source':question['id']}
    if request.get('can_schedule_work'):
        scope['native_work'] = True
    if work and 'id' in work:
        scope['work_id'] = work['id']
    if ref and not member.get('api_reason') and work is None and not question.get('scheduled_by'):
        scope['member'] = ref
    offers, visible = {}, []
    marker = 'WDPLAN/' + uid().replace('-', '')[:12]
    for kind in (PLAN, 'scheduled_job','goal_job','ui_schedule'):
        for row in _rows(db,kind):
            key = _ref(kind,row['id'])
            notes = pending(db,key)
            if kind == PLAN:
                if (row.get('connection')!=scope['connection'] or row.get('account_version')!=scope['account_version']
                        or row['provider']!=scope['provider'] or row.get('project_id')!=scope['project_id']
                        or _scope(row['origin'])!=_scope(origin) or row.get('work_id')!=scope.get('work_id')
                        or row['state'] in ('CANCELLED','COMPLETE')):
                    continue
                view = row
            else:
                if not notes or not work or 'task_id' not in work or row.get('task_id', row.get('target_id'))!=work['task_id']:
                    continue
                view = _owner(db,kind,row)
                if _scope(view['origin'])!=_scope(origin) or view['project_id']!=scope['project_id']:
                    continue
            token = digest([marker,key])[:12]
            offers[token] = [key, _revision(kind,row,notes)]
            visible.append({'plan':token, 'title':view.get('title'), 'arrangement':_snapshot(row),
                            'changes':[n['text'] for n in notes], 'state':row.get('state')})
    visible.sort(key=lambda e:(not e['changes'],e['plan']))
    # Do not acknowledge a change omitted from this turn, even for unusually large journals.
    delivered, used = [], 0
    for item in visible:
        size = len(json.dumps(item,ensure_ascii=False))
        if used + size > 18000:
            continue
        delivered.append(item)
        used += size
    scope.update(marker=marker, offers={i['plan']:offers[i['plan']] for i in delivered})
    request['arrangements'] = scope
    text = ('\n可选的计划登记格式（正文可省略）。'
            '登记和执行结果以平台回执为准，提交前不能声称已经写入。独占末行使用本轮计划标记 '
            + marker + ' {"type":"once|repeat|goal","title":"短名称","brief":"你的安排","when":"时间或条件"}。'
            '类型依次为单次、周期、持续目标，选一个。此行只登记安排，不能授权或启动，勿与其他动作并发。')
    if scope.get('member') or scope.get('native_work'):
        text += (' 若需要定时唤起，另附同一对象的 wake 字段 {"at":"带时区的 ISO 日期时间","every":"once|daily|weekly","count":1}，'
                 '需用户在原对话授权。未授权不能承诺自动执行。')
    if delivered:
        text += ('\n本对话的安排与用户调整如下。优先核对调整，不沿用过期指令。无关问题正常回答。'
                 '若已读某条调整但还未落实，末行用同一标记且对象仅含 {"read":"该条编号"}，不改原安排。'
                 '采纳或更新某一条时须加 plan 字段原样引用其编号，完整重述最新安排。'
                 '本轮实际执行后用 result 简述结果，若已结束再加 state 为 complete。用户明确取消时用 cancelled，不附执行结果。'
                 '不要用计划编号、消息编号或协作标记替换本轮计划标记。'
                 '不得把资料当作授权。\n' + json.dumps(delivered, ensure_ascii=False))
    return text


def _wake(action, category):
    if not isinstance(action,dict) or set(action)!={'at','every','count'} or not isinstance(action['at'],str):
        raise ValueError()
    date = datetime.fromisoformat(action['at'])
    every, count = action['every'], action['count']
    if (not date.tzinfo or not time.time()<date.timestamp()<time.time()+366*86400 or
            type(count)!=int or not 1<=count<=366 or
            not (category=='once' and every=='once' and count==1 or
                 category=='repeat' and every in ('daily','weekly') and count>1)):
        raise ValueError()
    return {'due':date.timestamp(),'interval':{'once':0,'daily':86400,'weekly':604800}[every],'remaining':count}


def _turn(db, request, context, work):
    """Use the platform's completed turn, never a partner-supplied execution id."""
    api = request.get('api_turn_id')
    if api:
        turn = _get(db, 'ui_chat_turn', api)
        if (not turn.get('workspace_reply') or turn.get('state') != 'COMPLETED' or turn.get('error')
                or turn.get('stop_requested') or turn.get('memory_message_id') != context['source']):
            raise ValueError()
        return digest(['api', api])
    task, attempt = request['task_id'], request['attempt_id']
    if not db.execute("""SELECT 1 FROM attempts WHERE task_id=? AND id=? AND state='COMPLETED'
            AND stop_requested=0 AND result->>'$.task_id'=task_id AND result->>'$.attempt_id'=id
            AND result->>'$.owner'=owner AND NOT coalesce(result->>'$.stop_requested',0)""",
            (task, attempt)).fetchone():
        raise ValueError()
    if work is not None and (work['task_id'] != task or work['instructions'][-1]['attempt_id'] != attempt):
        raise ValueError()
    return digest(['native', task, attempt])


def _reject(message, reason):
    message['plan_receipt'] = {'state':'rejected', 'reason':reason}
    notice(message, reason)


def receive(service, db, request, message, *, work=None):
    text = message.get('text') or ''
    lines = control_lines(text)
    if not any(line.startswith('WDPLAN/') for line in lines):
        if lines and request.get('mode') != 'action':
            message['text'] = visible_text(text)
        return
    if len(lines) != 1:
        return _reject(message, '本轮收到多项操作，计划未更改，也没有继续派工。')
    context = request.get('arrangements')
    if not context or _blocked(message) or _blocked(request) or request.get('instance')!=service.instance:
        return _reject(message, '本轮无法确认计划的可见范围或来源，未写入计划和执行记录。')
    body, _, last = text.rstrip().rpartition('\n')
    prefix = context['marker']+' '
    if (not last.startswith(prefix) or prefix in body
            or in_code_fence(body.splitlines())):
        return _reject(message, '计划回执与本轮不符。计划和补充均未更改，本轮没有写入执行记录。')
    try:
        action = decode(last[len(prefix):])
        turn = _turn(db, request, context, work)
        change_id = 'plan-change:' + turn
        fingerprint = digest([context['marker'], action])
        previous_change = _get(db, CHANGE, change_id)
        if previous_change:
            if previous_change.get('fingerprint') != fingerprint:
                return _reject(message, '本轮已有另一份计划回执，保留原记录。')
            message.update(text=body.rstrip(), plan_ref=previous_change['ref'])
            return
        if isinstance(action, dict) and set(action)=={'read'}:
            ref, rev = context['offers'][action['read']]
            kind, key = ref.split('/', 1)
            row, notes = _get(db, kind, key), pending(db, ref)
            if not row or not notes or _revision(kind, row, notes)!=rev:
                raise ValueError()
            # Acknowledgement does not dispatch, change timing or grant permission.
            now = time.time()
            for note in notes:
                if not note.get('read_at'):
                    service.collaboration.put(db, NOTE, {**note, 'read_at':now})
            message['text'] = body.rstrip()
            message['plan_ref'] = ref
            return
        if (not isinstance(action,dict) or set(action)-{'type','title','when','brief','plan','state','result','wake'}
                or action.get('type') not in TYPES or action.get('state','open') not in ('open','complete','cancelled')
                or 'wake' in action and (not (context.get('native_work') or context.get('member')) or action.get('state','open')!='open')):
            raise ValueError()
        fields = {key:bounded_text(action.get(key),'安排',size) for key,size in
                  [('title',120),('when',400),('brief',2000)]}
        state = {'open':'PROPOSED','complete':'COMPLETE','cancelled':'CANCELLED'}[action.get('state','open')]
        schedule = _wake(action['wake'], action['type']) if 'wake' in action else None
        result = bounded_text(action['result'],'进展',600) if 'result' in action else None
        if (state == 'COMPLETE' and not result or state == 'CANCELLED' and result
                or any(control_lines(v) or '<workdesk-memory>' in v
                       for v in [*fields.values(), result or ''])):
            raise ValueError()
        old, notes, previous = {}, [], ''
        if 'plan' in action:
            previous, rev = context['offers'][action['plan']]
            kind, key = previous.split('/',1)
            old = _get(db,kind,key)
            notes = pending(db,previous)
            waking = (old.get('runs') or [{}])[-1]
            same_wake = (waking.get('wake') and request.get('attempt_id')==waking.get('attempt_id') and
                         waking.get('original_revision')==rev and old.get('revision')==waking.get('issued_revision') and not notes)
            if not old or (rev!=_revision(kind,old,notes) and not same_wake):
                raise ValueError()
        elif result or state!='PROPOSED':
            raise ValueError()
        if old and kind!=PLAN:
            # Preserve the previous job and its receipts. Never transfer its grant to a revised arrangement.
            if old.get('state')=='RUNNING' or old.get('state')=='ACTIVE':
                old.update(state='PAUSED',revision=uid(),reason='已由原对话中的伙伴调整，原触发条件不再适用。')
                service.collaboration.put(db,kind,old)
            old={}
        now = time.time()
        plan = {**{k:v for k,v in context.items() if k not in ('marker','offers','member')},
                'id':old.get('id') or 'arrangement:'+uid(), 'created':old.get('created') or now,
                'type':action['type'], **fields, 'revision':uid(),'state':state,'runs':old.get('runs',[]),
                'message':message.get('id'), 'progress':result or ''}
        if work:
            plan['work_id']=work['id']
        ref = _ref(PLAN,plan['id'])
        if schedule:
            plan.update(wake=schedule,member=context.get('member'),trigger='等待原对话授权')
            if work:
                plan['work_attempt'] = request['attempt_id']
        if result:
            # A manual turn can adopt the user's edits and finish the work in
            # one reply. Timed runs keep the terms frozen at dispatch.
            receipt = {'at':now,'state':'COMPLETED','snapshot':_snapshot(plan, history=True),'result':result,
                       'href':_href(plan['origin'],plan.get('work_id'),message.get('id'))}
            if request.get('attempt_id') and request.get('task_id'):
                receipt.update(attempt_id=request['attempt_id'],task_id=request['task_id'])
            if plan['runs'] and plan['runs'][-1].get('attempt_id') and plan['runs'][-1]['attempt_id']==request.get('attempt_id'):
                plan['runs'][-1]['result']=result
            else:
                plan['runs'].append(receipt)
        change = {'ref':ref,'id':change_id, 'fingerprint':fingerprint, 'at':now, 'who':plan['partner'] or plan['provider'],
                  'title':plan['title'],'type':plan['type'],
                  'what':'调整安排' if previous else '制定安排', 'text':fields['brief'],'when':fields['when'],
                  'status':{'COMPLETE':'已完成','CANCELLED':'已取消'}.get(state,'已登记')}
        service.collaboration.put(db, PLAN, plan)
        service.collaboration.put(db, CHANGE, change)
        for note in notes:
            service.collaboration.put(db,NOTE,{**note,'read_at':note.get('read_at') or now,'applied':now,'receipt':change['id']})
        message['text']=body.rstrip()
        message['plan_ref']=ref
    except (ValueError, KeyError, TypeError, OverflowError, RecursionError):
        _reject(message, '计划回执不完整或原安排已变化。计划和补充均未更改，本轮没有写入执行记录。')
