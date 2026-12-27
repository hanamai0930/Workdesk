"""Read-only runtime summary and explicit, reversible manual control markers."""
import json
import time
from collections import defaultdict

from .store import ACTIVE,UNKNOWN,uid
from .execution_constraints import blockers,remote_state,runtime_blockers,request_blockers
from .partner_usage import objects as partner_objects,has_partner_tables
from .work_drivers import HELD
from .exit_activity import active_tasks

_PARTNER_TERMINAL={'COMPLETED','SUCCEEDED','FAILED','FAILED_NO_SEND','CANCELLED','STOPPED_RUNTIME','STOPPED','ERROR'}
_REQUEST_STATES={'RUNNING','WAITING_INPUT','WAITING_APPROVAL'}


def actionable(run):
    if (run.get('state') not in _REQUEST_STATES or run.get('stop_requested')
            or run.get('local_exit_confirmed') is True):
        return []
    return [r for r in (run.get('pending_requests') or []) if isinstance(r, dict) and r.get('id')
            and r.get('kind') in ('approval','input') and r.get('state','PENDING') == 'PENDING']


def needs_monitor(row):
    if row.get('pending_approvals') or row.get('pending_inputs'):
        return True
    if (row.get('manual_control') or {}).get('state') == 'MANUAL' or any(i['manual'] for i in row.get('work_items', [])):
        return True
    if row.get('local_worker_alive'):
        return True
    if row.get('state') in ACTIVE | {'QUEUED','RESULT_RECEIVED','ERROR_RECEIVED','STOP_RESULT_RECEIVED'}:
        return not row.get('known_tools_exited')
    return False


def _partner_row(run,accounts):
    account=accounts.get(run.get('account_id'),{})
    connection=run.get('connection_snapshot') or {}
    pending=actionable(run)
    return {'id':run['id'],'kind':'partner_run','href':'#work/partners/run/'+run['id'],
            'title':run.get('project_name') or '伙伴工作','partner_id':run.get('partner_id'),'provider':run.get('partner_id'),
            'account_id':run.get('account_id'),'account_label':account.get('label'),'route':connection.get('route'),
            'api_provider':(connection.get('api_provider') or connection.get('driver_provider') or 'deepseek') if connection.get('route')=='api' else None,
            'model':run.get('resolved_model') or connection.get('model'),'state':run.get('state'),'created':run.get('created'),
            'started':run.get('created'),'stop_requested':run.get('stop_requested') is True,
            'pending_approvals':sum(row.get('kind')=='approval' for row in pending),
            'pending_inputs':sum(row.get('kind')=='input' for row in pending),
            'remote_state':run.get('remote_state','UNKNOWN'),'known_tools_exited':run.get('local_exit_confirmed') is True,
            'local_worker_alive':False if run.get('local_exit_confirmed') is True else None,
            'owned_process':run.get('owned_process'),'error':run.get('error'),'read_only':True}


def _bindings(db):
    """Read association evidence, without decoding the full run for every task."""
    return [dict(row) for row in db.execute("""SELECT id,
        coalesce(json_extract(data,'$.parent_task_id'),NULL) AS parent_task_id,
        coalesce(json_extract(data,'$.parent_attempt_id'),NULL) AS parent_attempt_id,
        coalesce(json_extract(data,'$.parent_spec_hash'),NULL) AS parent_spec_hash,
        coalesce(json_extract(data,'$.state'),NULL) AS state
        FROM core_partner_objects INDEXED BY core_partner_runs_monitor
        WHERE kind='run' AND json_valid(data) AND json_extract(data,'$.mode')='run'""")]


def _partners(db, identities=None):
    if identities==[] or not has_partner_tables(db):
        return []
    fields=('id','partner_id','account_id','parent_task_id','parent_attempt_id','parent_spec_hash',
            'resolved_model','state','created','stop_requested','pending_requests','local_exit_confirmed',
            'owned_process','error')
    # The JSON operator preserves boolean flags. Do not transfer the potentially
    # large prompt, answer, transcripts or connection configuration to the UI.
    pairs=','.join(f"'{key}',data->'$.{key}'" for key in fields)
    where = '' if identities is None else ' AND id IN (SELECT value FROM json_each(?))'
    params = () if identities is None else (json.dumps(identities),)
    return [json.loads(raw) for raw, in db.execute(f"""SELECT json_object({pairs},
        'project_name',(SELECT name FROM projects WHERE id=json_extract(core_partner_objects.data,'$.project_id')),
        'remote_state',CASE WHEN json_type(data,'$.remote_state') IS NULL THEN 'UNKNOWN' ELSE json_extract(data,'$.remote_state') END,
        'connection_snapshot',json_object('route',json_extract(data,'$.connection_snapshot.route'),
            'model',json_extract(data,'$.connection_snapshot.model'),'api_provider',json_extract(data,'$.connection_snapshot.api_provider'),
            'driver_provider',json_extract(data,'$.connection_snapshot.driver_provider')))
        FROM core_partner_objects WHERE kind='run' AND json_extract(data,'$.mode')='run'{where}""", params)]


def _linked_items(db):
    items=defaultdict(list)
    for task,identity,title,control,driver in db.execute("""SELECT r.record_id,w.id,w.title,
            m.data->>'$.state',d.data->>'$.state' FROM work_items w JOIN work_item_records r ON w.id=r.item_id
            LEFT JOIN collaboration m ON m.kind='work_item_control' AND m.id='work-item-control:'||w.id
            LEFT JOIN collaboration d ON d.kind='work_driver' AND d.id='work-driver:'||w.id WHERE r.kind='task'"""):
        items[task].append({'id':identity,'title':title,'manual':control=='MANUAL','driver_held':driver in HELD})
    return items


def _latest(db, indexed=False):
    # Project just the evidence needed by exit_proved and remote_state.
    source='tasks t INDEXED BY task_usage_fields' if indexed else 'tasks t'
    return db.execute(f"""SELECT coalesce(d.data->>'$.title', CASE WHEN t.spec->>'$.cooperative.room_id' IS NOT NULL THEN NULL
        WHEN t.title NOT LIKE 'WORKDESK_%' AND instr(coalesce(t.spec->>'$.goal',''),t.title)<>1 THEN t.title END,
        a.result->>'$.delivery_report.title', (SELECT name FROM projects WHERE id=t.project_id),'工作任务') AS title,
        (SELECT name FROM projects WHERE id=t.project_id) AS project_name,t.state AS task_state,t.spec_hash,
        coalesce(json_extract(t.spec,'$.provider'),NULL) AS provider,
        coalesce(json_extract(t.spec,'$.runtime_mode'),NULL) AS runtime_mode,
        coalesce(json_extract(t.spec,'$.qwen_runtime'),NULL) AS qwen_runtime,
        CASE WHEN a.reconciliation IS NOT NULL THEN t.spec->'$.execution_connection' END AS connection,
        a.id,a.task_id,a.started,a.owner,a.state,a.session_id,a.turn_id,a.stop_requested,a.reconciliation,
        json_object('known_tools_exited',a.result->'$.known_tools_exited','remote_model_state',
            CASE WHEN json_type(a.result,'$.remote_model_state') IS NULL THEN 'UNREPORTED'
                 ELSE json_extract(a.result,'$.remote_model_state') END,
            'owned_job',json_object('active_processes',a.result->'$.owned_job.active_processes')) AS result
        FROM {source} JOIN attempts a ON a.id=(SELECT id FROM attempts WHERE task_id=t.id ORDER BY started DESC LIMIT 1)
        LEFT JOIN collaboration d ON d.kind='display' AND d.id='display:task:'||t.id
        WHERE coalesce(d.data->>'$.deleted',0)=0 AND coalesce(json_extract(t.spec,'$.interaction'),'')!='chat' ORDER BY a.started DESC""")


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
        notices=scope=='notices'
        if notices:
            scope='all'  # Failures remain visible even when nothing needs intervention.
        if scope not in {'attention','all'}:raise ValueError('监控筛选无效。')
        rows=[]
        with self.s.store.read() as db:
            indexes={r[0] for r in db.execute("""SELECT name FROM sqlite_master WHERE type='index'
                AND name IN ('core_partner_runs_monitor','task_usage_fields')""")}
            deferred=(notices or scope=='attention') and 'core_partner_runs_monitor' in indexes
            partners=_bindings(db) if deferred else _partners(db)
            selected=[]
            by_attempt=defaultdict(list)
            for run in partners:
                by_attempt[run.get('parent_task_id'),run.get('parent_attempt_id')].append(run)
            accounts={row['id']:row for row in partner_objects(db,'account')}
            pending_counts=defaultdict(int,db.execute("""SELECT attempt_id,count(*) FROM (
                SELECT attempt_id FROM native_requests WHERE state='PENDING'
                UNION ALL SELECT attempt_id FROM approvals WHERE state='PENDING') GROUP BY attempt_id"""))
            if not notices:
                manual={r['task_id']:r for r in self.c.all(db,'manual_control')}
                linked_items=_linked_items(db)
                protected=_protected_tasks(db)
                reserved={row[0] for row in db.execute("SELECT id FROM collaboration WHERE kind='work_unit_run'")}
                unknown=defaultdict(int,db.execute("SELECT task_id,count(*) FROM requests WHERE state='UNKNOWN' GROUP BY task_id"))
                for task_id,raw in db.execute("SELECT id,data FROM usage_offsets WHERE scope='task'"):
                    unknown[task_id]+=json.loads(raw).get('unknown_requests',0)
                replying={r[0] for r in db.execute("SELECT task_id FROM native_requests WHERE state IN ('READY','REPLY_INTENT')")}
                operations=defaultdict(list)
                for op in sorted(self.c.all(db,'native_control'),key=lambda op:op['created'],reverse=True):
                    operations[op['task_id']].append(op)
            chats = {r['id']:r['title'] for r in active_tasks(db) if r['chat'] and r['title']}
            for r in _latest(db,'task_usage_fields' in indexes):
                title = chats.get(r['id'],r['title'])
                task_id=r['task_id']
                candidates=by_attempt[task_id,r['id']]
                linked=[run for run in candidates if not run.get('parent_spec_hash') or run['parent_spec_hash']==r['spec_hash']]
                partner=linked[0] if len(linked)==1 else None
                association_unknown=bool(candidates) and partner is None
                pending = pending_counts[r['id']] if r['state'] in _REQUEST_STATES and not r['stop_requested'] else 0
                if notices:
                    # Same ordering, frozen association and approval source as
                    # the full monitor. Terminal partners never await input.
                    row=dict(title=title,task_id=task_id,started=r['started'],state=r['state'],
                             pending_approvals=pending)
                    if partner:
                        row.update(partner_run_id=partner['id'],state=partner.get('state'),
                                   partner_href='#work/partners/run/'+partner['id'],pending_approvals=0,pending_inputs=0)
                        if partner.get('state') not in _PARTNER_TERMINAL:
                            selected.append((row,partner['id']))
                    elif association_unknown:
                        row['state']='ORPHANED_UNKNOWN'
                    rows.append(row)
                    continue
                a=dict(r);control=manual.get(task_id)
                a['result']=json.loads(a['result'])
                a['reconciliation']=json.loads(a['reconciliation']) if a['reconciliation'] else None
                task={'id':task_id,'state':r['task_state'],'spec_hash':r['spec_hash'],
                      'spec':{'execution_connection':json.loads(r['connection'] or 'null'),'qwen_runtime':r['qwen_runtime']}}
                reasons=runtime_blockers(self.s,db,task,a)
                reasons.extend(request_blockers(unknown[task_id],operations[task_id][:60],task_id in replying))
                items=linked_items[task_id]
                if scope=='attention' and not reasons and a['state'] not in ACTIVE|UNKNOWN and not (control and control['state']=='MANUAL') and not any(i['manual'] for i in items) and not (partner and partner.get('state') not in _PARTNER_TERMINAL) and not association_unknown:continue
                worker=self.s.workers.get(a['id'])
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
                rows.append({'task_id':task_id,'title':title,'project_name':r['project_name'],'provider':r['provider'],'runtime_mode':r['runtime_mode'],'state':a['state'],
                             'can_steer':r['runtime_mode']=='official' and task['spec'].get('qwen_runtime')!='daemon',
                             'cooperative':cooperative,'driver_protected':task_id in protected,
                             'attempt_id':a['id'],'owner':a['owner'],'session_id':a['session_id'],'turn_id':a['turn_id'],
                             'started':a['started'],'stop_requested':bool(a['stop_requested']),
                             'local_worker_alive':bool(worker and worker['thread'].is_alive()),'known_tools_exited':self.s.operations.exit_proved(a),
                              'remote_state':remote_state(task,a),'block_reasons':reasons,'pending_approvals':pending,
                             'manual_control':control,'work_items':items,'reconciliation':a.get('reconciliation'),'native_operations':[{k:o.get(k) for k in ('id','attempt_id','operation','state','error','created')} for o in operations[task_id][:3]]})
                if partner:
                    selected.append((rows[-1], partner['id']))
                elif association_unknown:
                    rows[-1].update(state='ORPHANED_UNKNOWN',can_steer=False,partner_run_ids=[run['id'] for run in candidates],
                                    partner_binding_problem='子运行数量或冻结任务身份不符；保留未知，不推断完成')
            if deferred:
                # Standalone runs must still be checked for pending approvals.
                ids=[p['id'] for p in partners if not p.get('parent_task_id')]
                partners=_partners(db, ids+[identity for _,identity in selected])
            details={item['id']:item for item in partners}
            for row,identity in selected:
                partner=details[identity]
                core_row=_partner_row(partner,accounts)
                if notices:
                    row.update(pending_approvals=core_row['pending_approvals'],pending_inputs=core_row['pending_inputs'])
                    continue
                row.update(partner_run_id=identity,partner_run_state=partner.get('state'),partner_href='#work/partners/run/'+identity,
                           state=partner.get('state'),can_steer=False,partner_run=core_row,
                           pending_approvals=core_row['pending_approvals'],pending_inputs=core_row['pending_inputs'])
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
        if notices:
            def summary(items,keys):
                return [{k:item[k] for k in keys if k in item} for item in items[:200]]
            return dict(scope='notices',no_dispatch=True,runs=rows[:200],
                        partner_runs=summary(partner_runs,('kind','id','title','href','started','state','pending_approvals','pending_inputs')),
                        api_chats=summary(api_chats,('title','chat_id','created','state')))
        if scope == 'attention':
            rows = [r for r in rows if needs_monitor(r)]
            partner_runs = [r for r in partner_runs if needs_monitor(r)]
            api_chats = [r for r in api_chats if needs_monitor(r)]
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
