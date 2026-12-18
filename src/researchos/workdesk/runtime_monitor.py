"""Read-only runtime summary and explicit, reversible manual control markers."""
import json
import time
from collections import defaultdict

from .store import ACTIVE,UNKNOWN,uid
from .execution_constraints import blockers,remote_state,runtime_blockers,request_blockers
from .partner_usage import objects as partner_objects,has_partner_tables
from .work_drivers import HELD

_PARTNER_TERMINAL={'COMPLETED','FAILED','FAILED_NO_SEND','CANCELLED','STOPPED_RUNTIME'}


def _partner_row(run,accounts):
    account=accounts.get(run.get('account_id'),{})
    connection=run.get('connection_snapshot') or {}
    pending=[] if run.get('state') in _PARTNER_TERMINAL else run.get('pending_requests') or []
    return {'id':run['id'],'kind':'partner_run','href':'#work/partners/run/'+run['id'],
            'title':str(run.get('prompt') or '伙伴工作')[:160],'partner_id':run.get('partner_id'),'provider':run.get('partner_id'),
            'account_id':run.get('account_id'),'account_label':account.get('label'),'route':connection.get('route'),
            'api_provider':(connection.get('api_provider') or connection.get('driver_provider') or 'deepseek') if connection.get('route')=='api' else None,
            'model':run.get('resolved_model') or connection.get('model'),'state':run.get('state'),'created':run.get('created'),
            'started':run.get('created'),'stop_requested':run.get('stop_requested') is True,
            'pending_approvals':sum(row.get('kind')=='approval' for row in pending),
            'pending_inputs':sum(row.get('kind')=='input' for row in pending),
            'remote_state':run.get('remote_state','UNKNOWN'),'known_tools_exited':run.get('local_exit_confirmed') is True,
            'local_worker_alive':False if run.get('local_exit_confirmed') is True else None,
            'owned_process':run.get('owned_process'),'error':run.get('error'),'read_only':True}


def _partners(db):
    if not has_partner_tables(db):
        return []
    fields=('id','partner_id','account_id','parent_task_id','parent_attempt_id','parent_spec_hash',
            'resolved_model','state','created','stop_requested','pending_requests','local_exit_confirmed',
            'owned_process','error')
    # The JSON operator preserves boolean flags. Do not transfer the potentially
    # large prompt, answer, transcripts or connection configuration to the UI.
    pairs=','.join(f"'{key}',data->'$.{key}'" for key in fields)
    return [json.loads(raw) for raw, in db.execute(f"""SELECT json_object({pairs},
        'prompt',substr(json_extract(data,'$.prompt'),1,160),
        'remote_state',CASE WHEN json_type(data,'$.remote_state') IS NULL THEN 'UNKNOWN' ELSE json_extract(data,'$.remote_state') END,
        'connection_snapshot',json_object('route',json_extract(data,'$.connection_snapshot.route'),
            'model',json_extract(data,'$.connection_snapshot.model'),'api_provider',json_extract(data,'$.connection_snapshot.api_provider'),
            'driver_provider',json_extract(data,'$.connection_snapshot.driver_provider')))
        FROM core_partner_objects WHERE kind='run' AND json_extract(data,'$.mode')='run'""")]


def _linked_items(db):
    items=defaultdict(list)
    for task,identity,title,control,driver in db.execute("""SELECT r.record_id,w.id,w.title,
            m.data->>'$.state',d.data->>'$.state' FROM work_items w JOIN work_item_records r ON w.id=r.item_id
            LEFT JOIN collaboration m ON m.kind='work_item_control' AND m.id='work-item-control:'||w.id
            LEFT JOIN collaboration d ON d.kind='work_driver' AND d.id='work-driver:'||w.id WHERE r.kind='task'"""):
        items[task].append({'id':identity,'title':title,'manual':control=='MANUAL','driver_held':driver in HELD})
    return items


def _latest(db):
    # Project just the evidence needed by exit_proved and remote_state.
    return db.execute("""SELECT coalesce(d.data->>'$.title',t.title) AS title,t.state AS task_state,t.spec_hash,
        t.spec->>'$.provider' AS provider,t.spec->>'$.runtime_mode' AS runtime_mode,t.spec->>'$.qwen_runtime' AS qwen_runtime,
        CASE WHEN a.reconciliation IS NOT NULL THEN t.spec->'$.execution_connection' END AS connection,
        a.id,a.task_id,a.started,a.owner,a.state,a.session_id,a.turn_id,a.stop_requested,a.reconciliation,
        json_object('known_tools_exited',a.result->'$.known_tools_exited','remote_model_state',
            CASE WHEN json_type(a.result,'$.remote_model_state') IS NULL THEN 'UNREPORTED'
                 ELSE json_extract(a.result,'$.remote_model_state') END,
            'owned_job',json_object('active_processes',a.result->'$.owned_job.active_processes')) AS result
        FROM tasks t JOIN attempts a ON a.id=(SELECT id FROM attempts WHERE task_id=t.id ORDER BY started DESC LIMIT 1)
        LEFT JOIN collaboration d ON d.kind='display' AND d.id='display:task:'||t.id
        WHERE coalesce(d.data->>'$.deleted',0)=0 AND coalesce(t.spec->>'$.interaction','')!='chat' ORDER BY a.started DESC""")


def _protected_tasks(db):
    # Same direct, dialogue and chain relationships as WorkDrivers.item_ids.
    # The command handlers still recheck ownership against the live records.
    return {identity for identity, in db.execute("""WITH held AS (
        SELECT r.kind,r.record_id FROM work_item_records r JOIN collaboration d ON d.kind='work_driver'
        AND d.id='work-driver:'||r.item_id AND d.data->>'$.state' IN (SELECT value FROM json_each(?))
    ), direct AS (
        SELECT record_id AS task_id FROM held WHERE kind='task'
        UNION SELECT link.id FROM held JOIN collaboration link ON link.kind='link'
            AND link.data->>'$.kind'='dialogue' AND link.data->>'$.dialogue_id'=held.record_id WHERE held.kind='dialogue'
    )
    SELECT task_id FROM direct UNION SELECT task_id FROM chain_members WHERE chain_id IN (
        SELECT chain_id FROM chain_members JOIN direct USING(task_id))""",(json.dumps(sorted(HELD)),))}


class RuntimeMonitor:
    def __init__(self,service):self.s=service;self.c=service.collaboration
    def handlers(self):return {'monitor.takeover':self.takeover,'monitor.release':self.release}

    def catalog(self,scope='attention'):
        if scope not in {'attention','all'}:raise ValueError('监控筛选无效。')
        rows=[]
        with self.s.store.read() as db:
            partners=_partners(db)
            by_attempt=defaultdict(list)
            for run in partners:
                by_attempt[run.get('parent_task_id'),run.get('parent_attempt_id')].append(run)
            accounts={row['id']:row for row in partner_objects(db,'account')}
            manual={r['task_id']:r for r in self.c.all(db,'manual_control')}
            linked_items=_linked_items(db)
            protected=_protected_tasks(db)
            pending_counts=defaultdict(int,db.execute("""SELECT attempt_id,count(*) FROM (
                SELECT attempt_id FROM native_requests WHERE state='PENDING'
                UNION ALL SELECT attempt_id FROM approvals WHERE state='PENDING') GROUP BY attempt_id"""))
            reserved={row[0] for row in db.execute("SELECT id FROM collaboration WHERE kind='work_unit_run'")}
            unknown=defaultdict(int,db.execute("SELECT task_id,count(*) FROM requests WHERE state='UNKNOWN' GROUP BY task_id"))
            for task_id,raw in db.execute("SELECT id,data FROM usage_offsets WHERE scope='task'"):
                unknown[task_id]+=json.loads(raw).get('unknown_requests',0)
            replying={r[0] for r in db.execute("SELECT task_id FROM native_requests WHERE state IN ('READY','REPLY_INTENT')")}
            operations=defaultdict(list)
            for op in sorted(self.c.all(db,'native_control'),key=lambda op:op['created'],reverse=True):
                operations[op['task_id']].append(op)
            for r in _latest(db):
                a=dict(r);task_id=a['task_id'];control=manual.get(task_id)
                a['result']=json.loads(a['result'])
                a['reconciliation']=json.loads(a['reconciliation']) if a['reconciliation'] else None
                task={'id':task_id,'state':r['task_state'],'spec_hash':r['spec_hash'],
                      'spec':{'execution_connection':json.loads(r['connection'] or 'null'),'qwen_runtime':r['qwen_runtime']}}
                reasons=runtime_blockers(self.s,db,task,a)
                reasons.extend(request_blockers(unknown[task_id],operations[task_id][:60],task_id in replying))
                candidates=by_attempt[task_id,a['id']]
                linked=[run for run in candidates if not run.get('parent_spec_hash') or run['parent_spec_hash']==task.get('spec_hash')]
                partner=linked[0] if len(linked)==1 else None
                association_unknown=bool(candidates) and partner is None
                items=linked_items[task_id]
                if scope=='attention' and not reasons and a['state'] not in ACTIVE|UNKNOWN and not (control and control['state']=='MANUAL') and not any(i['manual'] for i in items) and not (partner and partner.get('state') not in _PARTNER_TERMINAL) and not association_unknown:continue
                worker=self.s.workers.get(a['id'])
                pending=pending_counts[a['id']]
                unit=self.s.work_units.reservation(db,a['id']) if 'unit-run:'+a['id'] in reserved else None
                cooperative=None
                if unit:
                    plan=self.c.get(db,'teamwork_plan',unit['plan_id'])
                    definition=next(u for u in plan['units'] if u['key']==unit['unit_key'])
                    flow=self.s.work_flows.current(db,unit['item_id'])
                    cooperative={'item_id':unit['item_id'],'plan_id':unit['plan_id'],'plan_version':unit['plan_version'],
                                 'unit_key':unit['unit_key'],'unit_title':definition['title'],'run_id':unit['id'],
                                 'driver_generation':unit['generation'],'flow':unit.get('flow'),
                                 'flow_state':flow['state'] if flow and unit.get('flow') and flow['generation']==unit['flow']['generation'] else None,
                                 'member_name':definition['member']['name'], 'connection_fingerprint':unit['connection_fingerprint'],
                                 'exact_identity':self.s.work_units.evidence(db,unit)['exact_identity']}
                rows.append({'task_id':task_id,'title':r['title'],'provider':r['provider'],'runtime_mode':r['runtime_mode'],'state':a['state'],
                             'can_steer':r['runtime_mode']=='official' and task['spec'].get('qwen_runtime')!='daemon',
                             'cooperative':cooperative,'driver_protected':task_id in protected,
                             'attempt_id':a['id'],'owner':a['owner'],'session_id':a['session_id'],'turn_id':a['turn_id'],
                             'started':a['started'],'stop_requested':bool(a['stop_requested']),
                             'local_worker_alive':bool(worker and worker['thread'].is_alive()),'known_tools_exited':self.s.operations.exit_proved(a),
                              'remote_state':remote_state(task,a),'block_reasons':reasons,'pending_approvals':pending,
                             'manual_control':control,'work_items':items,'reconciliation':a.get('reconciliation'),'native_operations':[{k:o.get(k) for k in ('id','attempt_id','operation','state','error','created')} for o in operations[task_id][:3]]})
                if partner:
                    core_row=_partner_row(partner,accounts)
                    rows[-1].update(partner_run_id=partner['id'],partner_run_state=partner.get('state'),partner_href='#work/partners/run/'+partner['id'],
                                    state=partner.get('state'),can_steer=False,partner_run=core_row,
                                    pending_approvals=core_row['pending_approvals'],pending_inputs=core_row['pending_inputs'])
                elif association_unknown:
                    rows[-1].update(state='ORPHANED_UNKNOWN',can_steer=False,partner_run_ids=[run['id'] for run in candidates],
                                    partner_binding_problem='子运行数量或冻结任务身份不符；保留未知，不推断完成')
            partner_runs=[_partner_row(run,accounts) for run in partners if not run.get('parent_task_id')
                          and (scope=='all' or run.get('state') not in _PARTNER_TERMINAL or run.get('pending_requests'))]
            partner_runs.sort(key=lambda row:(-(row['started'] or 0),row['id']))
            api_chats=[];seen=set()
            for turn in sorted(self.c.all(db,'ui_chat_turn'),key=lambda t:t['created'],reverse=True):
                if turn.get('workspace_reply'):
                    if turn['state'] not in ACTIVE:continue
                    room=self.c.get(db,'discussion_room',turn['chat_id'])
                    chat={'id':room['id'],'title':room['title'],'pending':turn['id']}
                else:
                    if turn['chat_id'] in seen:continue
                    chat=self.c.get(db,'ui_chat',turn['chat_id'])
                seen.add(turn['chat_id'])
                if scope=='attention' and turn['state'] not in ACTIVE|UNKNOWN:continue
                worker=self.s.ui_features.chats.api.workers.get(turn['id'])
                api_chats.append({'chat_id':chat['id'],'turn_id':turn['id'],'title':chat['title'],'state':turn['state'],'created':turn['created'],
                                  'local_worker_alive':bool(worker and worker['thread'].is_alive()),'stop_requested':turn.get('stop_requested',False),
                                  'error':turn.get('error'),'usage':turn.get('usage'),'model':turn['config']['model'],
                                  'can_stop':chat.get('pending')==turn['id'] and turn['state'] in ACTIVE,'remote_state':'UNKNOWN','agent_dispatch':False})
        return {'runs':rows[:200],'partner_runs':partner_runs[:200],'api_chats':api_chats[:200],'limited':len(rows)>200 or len(api_chats)>200 or len(partner_runs)>200,'scope':scope,'checked_at':time.time(),'no_dispatch':True,'health':self.s.health()}

    def takeover(self,db,p):
        task,a=self.s._latest(db,p);self.s.work_records.guard(db,'task',task['id'])
        for item_id in self.s.work_drivers.item_ids(db,task['id']):self.s.work_drivers.guard(db,item_id)
        if not a or a['state'] in ACTIVE|UNKNOWN or not self.s.operations.exit_proved(a):raise ValueError('先停止并核对旧回合，本地退出和已知终态齐备后才能转人工。')
        worker=self.s.workers.get(a['id'])
        if worker and worker['thread'].is_alive():raise ValueError('运行时仍在收尾。')
        if blockers(self.s,db,task,a):raise ValueError('远端或原生控制状态仍未知，先核对回执。')
        if self.s.store.usage(task=task['id'],db=db)['unknown_requests']:raise ValueError('仍有未知请求，先核对。')
        old=db.execute("SELECT data FROM collaboration WHERE kind='manual_control' AND id=?",('manual:'+task['id'],)).fetchone()
        if old and json.loads(old[0])['state']=='MANUAL':raise ValueError('当前已经由人工处理。')
        note=p.get('note','')
        if not isinstance(note,str) or len(note)>4000:raise ValueError('人工处理说明最多4000字。')
        row={'id':'manual:'+task['id'],'revision':uid(),'task_id':task['id'],'attempt_id':a['id'],'state':'MANUAL','note':note,'at':time.time(),
             'scope':'WORKDESK_DISPATCH_GUARD; NOT_AN_OS_LOCK','no_auto_resume':True}
        self.c.put(db,'manual_control',row);self.s.store.event(task['id'],a['id'],'manual_control_started',row,db)
        return {'manual_control':row,'no_dispatch':True}

    def release(self,db,p):
        row=self.c.get(db,'manual_control',p.get('id'))
        if row['revision']!=p.get('revision') or row['state']!='MANUAL':raise ValueError('人工处理版本已变化。')
        row.update(state='RELEASED',revision=uid(),released=time.time());self.c.put(db,'manual_control',row)
        self.s.store.event(row['task_id'],None,'manual_control_released',row,db)
        return {'manual_control':row,'no_dispatch':True,'automatically_resumed':False}

    def guard(self,db,p,allow_driver=False):
        if not p.get('task_id'):return
        self.s.work_runtime.guard_task(db,p['task_id'],allow_driver=allow_driver)
        row=db.execute("SELECT data FROM collaboration WHERE kind='manual_control' AND id=?",('manual:'+p['task_id'],)).fetchone()
        if row and json.loads(row[0])['state']=='MANUAL':raise ValueError('该工作正在人工处理，请先结束人工接管；不会自动派发。')
