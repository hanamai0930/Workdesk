"""Direct independent conversations; vendor runtimes own policy and execution.

Task/attempt rows are persistence identities, not an extra project contract.
deadline=0 explicitly means no Workdesk deadline in this path.
"""
from pathlib import Path
import time

from . import workspace
from .contracts import bounded_text
from .paths import atomic_json, implementation_matches
from .store import ACTIVE, UNKNOWN, canonical, digest, uid
from . import partner_task


def is_official(task):
    return task['spec'].get('runtime_mode') == 'official'


def computer_window(value):
    fields={'title','hwnd','pid','process_start','class_name'}
    if not isinstance(value,dict) or set(value)!=fields:
        raise ValueError('请重新选择电脑窗口。')
    if any(type(value[k]) is not int or value[k]<=0 or value[k]>2**53-1 for k in ('hwnd','pid')):
        raise ValueError('窗口或进程身份无效。')
    stamp=value['process_start']
    if not isinstance(stamp,str) or not stamp.isascii() or not stamp.isdigit() or len(stamp)>20:
        raise ValueError('请重新读取目标窗口进程的启动时间。')
    for k in ('title','class_name'):
        if not isinstance(value[k],str) or not value[k].strip() or len(value[k])>512 or chr(0) in value[k]:
            raise ValueError('窗口标题或类型无效。')
    return dict(value)


def work_access(value, binding, spec):
    from .native_permissions import choice
    if value != 'computer_only':
        return choice(value)
    from .partners.native_features import feature
    if (not partner_task.is_binding(binding) or binding.get('provider') != 'codex'
            or spec.get('work_mode') != 'independent'
            or spec.get('plan_only') or spec.get('interaction') == 'chat'
            or 'http' not in feature(binding, 'mcp', value).get('transports', ())):
        raise ValueError('仅操作选定窗口需要独立 Work 与支持 HTTP MCP 的 Codex 连接。')
    if spec.get('materials') or spec.get('attachments') or spec.get('deliverable_files'):
        raise ValueError('仅操作选定窗口无法读取项目材料或交付项目文件。')
    return value


def send(service, db, payload, *, cooperative=None, workspace_relocated=False,workspace_followup=False):
    if not implementation_matches(service.locations, service.implementation):
        raise ValueError('后端程序已更新，请先重载空闲控制服务。')
    # Scheduled/goal operations call this boundary inside their own command.
    # Public callers have already passed resources.before; internal callers
    # must freeze exactly the same connection before reserving an attempt.
    if '_connection_binding' not in payload:payload,_=service.resources.before(db,'independent.send',payload)
    binding=payload['_connection_binding'];partner=partner_task.is_binding(binding)
    allowed={'task_id','attempt_id','owner','project_id','provider','model','effort','tier','goal','work_scene','files','attachments','access','_connection_binding','work_directory_confirmation','plan_only','computer_window','recover_model'}
    delivery={}
    if not cooperative and not payload.get('task_id'):
        criteria=payload.pop('completion_criteria','')
        outputs=payload.pop('deliverable_files',[])
        if not isinstance(criteria,str) or len(criteria)>4000 or not isinstance(outputs,list):
            raise ValueError('请核对完成条件与交付文件清单。')
        outputs=list(dict.fromkeys(workspace.relative(n) for n in outputs))
        if criteria.strip() or outputs:
            delivery={'completion_criteria':criteria.strip(),'deliverable_files':outputs}
    if set(payload)-allowed:raise ValueError('独立Work直接发送不接收任务范围、预算或工具限制。')
    if type(payload.get('plan_only',False)) is not bool:raise ValueError('计划模式设置无效。')
    note=bounded_text(payload.get('goal'),'消息')
    if cooperative is not None and payload.get('task_id'):
        raise ValueError('合作单元使用独立的准确执行记录。')
    prior=None;partner_resume={};handoff={};recovery=None
    projectless = (payload.get('project_id') is None and (cooperative or {}).get('discussion') == 'room'
                   and bool(cooperative.get('room_id')))
    if payload.get('task_id'):
        task=service.store.task(payload['task_id'],db)
        if task['spec'].get('work_mode')=='cooperative':raise ValueError('合作单元须通过合作派发明确安排；不能从独立发送接续绕过累计授权。')
        if not is_official(task):raise ValueError('历史任务仍使用原来的执行流程；请新建独立Work。')
        if partner_task.selected(task)!=partner:
            raise ValueError('任务与原伙伴连接不一致，未续跑。')
        service.work_records.guard(db,'task',task['id'])
        attempts=db.execute('SELECT * FROM attempts WHERE task_id=? ORDER BY started DESC LIMIT 1',(task['id'],)).fetchone()
        prior=service.store.attempt_row(attempts) if attempts else None
        if prior and (prior['id']!=payload.get('attempt_id') or prior['owner']!=payload.get('owner')):
            raise ValueError('运行身份已变化，请刷新后发送。')
        if task['state'] in ACTIVE|UNKNOWN:raise ValueError('当前回合仍在运行或状态待核对。')
        from .execution_constraints import blockers
        if payload.get('recover_model'):
            recovery=partner_task.model_recovery(db,task,prior)
            if not recovery:
                raise ValueError('原回合没有可核实的型号预检失败记录，未创建新尝试。')
        remaining=blockers(service,db,task,prior) if prior else []
        if recovery:
            remaining=[reason for reason in remaining if reason!='REMOTE_UNKNOWN']
        if remaining:raise ValueError('旧执行、远端或原生控制回执未知，或退出证据不足；先核对，不重发。')
        if (task['spec'].get('access') == 'computer_only') != (payload.get('access', task['spec'].get('access')) == 'computer_only'):
            raise ValueError('此对话已冻结窗口权限。请另开工作选择其他权限。')
        if workspace_relocated and (not prior or prior['state'] != 'COMPLETED'):
            raise ValueError('迁移后的工作接续需要一条已完成的原回合。')
        if partner and prior:
            previous=task['spec']['partner_connection']
            if any(previous.get(k)!=binding.get(k) for k in ('id','revision','provider','account_id','secret_version','auth_generation','release_id','route','api_provider')):
                raise ValueError('此对话只能在原工作端、账号和连接内切换型号。')
            if workspace_relocated:
                from .partner_connections import check_frozen
                check_frozen(db, previous, service.locations)
                if previous['model'] != binding['model']:
                    raise ValueError('迁移后的首轮接续请沿用原任务型号。')
            elif not recovery and previous['model'] != binding['model']:
                reference=partner_task.completed_reference(task,prior)
                handoff={'prior_attempt_id':prior['id'],'prior_run_id':reference['resume_run_id'],
                         'prior_session_id':reference['resume_session'],'connection_id':binding['id'],
                         'connection_revision':binding['revision']}
            elif not recovery:
                from .partner_connections import check_frozen
                check_frozen(db, previous,service.locations)
                access = task['spec'].get('access', 'workspace')
                if workspace_followup and not partner_task.native_continuation(previous, access=access):
                    # A separate native session is valid only for an explicit workspace continuation.
                    # Do not catch failures to resume, or retry a possibly dispatched turn.
                    reference = partner_task.completed_reference(task, prior)
                    handoff = {'prior_attempt_id': prior['id'], 'prior_run_id': reference['resume_run_id'],
                               'prior_session_id': reference['resume_session'], 'connection_id': binding['id'],
                               'connection_revision': binding['revision'], 'reason': 'workspace_context'}
                else:
                    partner_resume=partner_task.resume_reference(task,prior,access=payload.get('access'))
        if prior and not partner and not workspace_relocated and not service.independent.describe(task['spec']['provider'])['native_resume']:
            raise ValueError('此工作端的原生会话恢复尚未接通，请新建独立Work；不会悄悄丢弃历史。')
        spec=task['spec'];before=digest(spec)
        if 'plan_only' in payload:
            if payload['plan_only']:spec['plan_only']=True
            else:spec.pop('plan_only',None)
        model_change = bool(handoff and handoff.get('reason') != 'workspace_context')
        if model_change:
            access=work_access(payload.get('access',spec.get('access')),binding,spec)
            if not any(m['id']==access and m['supported'] for m in binding.get('permission_modes',[])):
                raise ValueError('所选模型不支持当前会话的权限设置。')
            spec.update(provider=binding['provider'],partner_connection=dict(binding),independent_service=partner_task.descriptor(binding))
            spec.pop('execution_resource',None)
        changed_partner = partner and (model_change or any(spec.get(k) != binding.get(k) for k in ('model','effort'))
                                       or spec.get('tier','standard') != binding.get('tier','standard'))
        if changed_partner:
            spec['partner_connection'] = dict(binding)
        if not partner or changed_partner:
            spec['execution_connection'] = binding
        for key in ('model','effort','tier'):
            if key in payload:spec[key]=payload[key]
        from .native_permissions import deepseek_preset
        spec['access']=work_access(payload.get('access',spec.get('access')),binding,spec)
        if partner and 'access' in payload:
            from .partners.permissions import resolve
            resolve(binding['provider'],spec['access'])
        if partner and prior and (handoff or 'access' in payload):
            partner_task.checked_scene_mcp(task,prior['workspace'])
        if spec['provider']=='deepseek':deepseek_preset(spec['access'])
        if not partner or changed_partner:
            spec['model_selection']=partner_task.model_selection(binding) if partner else service.profiles.selection_snapshot(spec['provider'],spec['model'],spec['effort'],spec['tier'])
        if digest(spec)!=before:
            db.execute('UPDATE tasks SET spec=?,spec_hash=?,updated=? WHERE id=?',(canonical(spec),digest(spec),time.time(),task['id']))
            service.store.event(task['id'],None,'native_configuration_selected',{'model':spec['model'],'effort':spec['effort'],'tier':spec['tier'],'access':spec.get('access','inherit'),'effect':'NEXT_NATIVE_TURN','source':'HUMAN_UI'},db)
            task=service.store.task(task['id'],db)
    else:
        project_id=payload.get('project_id')
        if projectless:
            # The legacy task column is NOT NULL. An empty ID has no project
            # row and cannot borrow the default user's project or its files.
            project_id = ''
            if (payload.get('files') or payload.get('attachments')
                    or payload.get('access') != cooperative.get('standalone_access','workspace')):
                raise ValueError('无项目聊天不可关联项目文件，权限须与本轮选择一致。')
        elif not project_id:
            from .desktop_preferences import scratch_project
            project_id=scratch_project(service,db,payload.get('work_directory_confirmation'))['project_id']
        if not projectless:
            project=db.execute('SELECT * FROM projects WHERE id=?',(project_id,)).fetchone()
            if not project:raise ValueError('请选择有效工作区。')
            service.work_records.guard_project(db,project_id)
        if not (cooperative or {}).get('room_id'):
            service.workspace_chats.locations.require_work(db,project_id)
        provider=payload.get('provider','codex')
        if partner and (binding.get('partner_id',binding.get('provider'))!=provider or binding.get('provider')!=provider):
            raise ValueError('伙伴与所选准确连接不一致，未启动。')
        interface=None
        if provider=='qwen' and not partner:
            frozen_route=(cooperative or {}).get('runtime_route') or {}
            interface=({'Query':'query','Daemon':'daemon'}[frozen_route['interface']] if frozen_route
                       else 'query' if cooperative is not None else service.independent.qwen_selection(db)['interface'])
            if interface=='daemon' and not service.independent.qwen_daemon_present():
                raise ValueError('Qwen Daemon SDK 不可用，请检查本机安装。')
        if partner:
            runtime=partner_task.descriptor(binding)
            model=binding.get('model','')
            if payload.get('model') and payload['model']!=model:
                raise ValueError('模型与已冻结伙伴连接不一致，请重新选择连接。')
            effort,tier=(payload.get(k) or 'default' for k in ('effort','tier'))
            selection=partner_task.model_selection(binding)
        else:
            runtime=service.independent.describe(provider,interface)
            defaults=service.profiles.defaults(provider)
            model,effort,tier=(payload.get(k) or defaults[k] for k in ('model','effort','tier'))
            selection=service.profiles.selection_snapshot(provider,model,effort,tier)
        from .workbench import scene
        if provider=='deepseek' and not partner:
            from .native_permissions import deepseek_preset
            deepseek_preset(payload.get('access'))
        spec={'schema':1,'runtime_mode':'official','project_id':project_id,'goal':note,
              'provider':provider,'model':model,'effort':effort,'tier':tier,'model_selection':selection,
              'execution':runtime['execution'],'work_mode':'cooperative' if cooperative is not None else 'independent','work_scene':scene(payload.get('work_scene')),
              'independent_service':{**runtime,'configuration':'FROZEN_PARTNER_CONNECTION' if partner else 'VENDOR_DEFAULTS'},
              'role':'executor','acceptance':'','materials':{},'writable':[],'checks':[],'alternatives':[],
              'budget':{},'campaign':None,'native':{'configuration':'FROZEN_PARTNER_CONNECTION' if partner else 'VENDOR_DEFAULTS'},
              'execution_connection':payload['_connection_binding']}
        if delivery:
            spec.update(delivery,acceptance=delivery['completion_criteria'])
            spec['goal']=note+('\n完成条件：'+delivery['completion_criteria'] if delivery['completion_criteria'] else '')+('\n声明交付文件：'+'、'.join(delivery['deliverable_files']) if delivery['deliverable_files'] else '')
        if partner:spec['partner_connection']=dict(binding)
        if interface:spec['qwen_runtime']=interface
        if payload.get('plan_only'):spec['plan_only']=True
        if cooperative is not None:
            spec['cooperative']=cooperative
            spec['independent_service']['scope']='COOPERATIVE_UNIT'
        spec['access']=work_access(payload.get('access'),binding,spec)
        if not partner and (cooperative or {}).get('room_reading'):
            spec['access']='workspace'
        if spec['access']=='computer_only' and (payload.get('files') or payload.get('attachments')):
            raise ValueError('仅操作选定窗口无法读取项目材料。')
        identity=uid()
        # Keep selected originals as delivery evidence. The runtime works in
        # project.root, and this manifest is never an access whitelist.
        from .attachments import normalize, freeze
        items=normalize(payload.get('attachments',[]))
        if any(i['route']!='native' for i in items):raise ValueError('独立Work文件由官方工作端处理。')
        names=payload.get('files',[])
        if not isinstance(names,list):raise ValueError('文件列表格式无效。')
        inputs = service.locations.data/'tasks'/identity/'input'
        if projectless:
            # Native processes require a cwd. Keep it separate from the input
            # snapshot and all project directories, scoped to this reply.
            workspace.create_input_directory(inputs)
            root = inputs.parent/'chat-work'
            root.mkdir()
            manifest = {}
        else:
            manifest,_=workspace.snapshot(project['root'],names+[i['file'] for i in items],inputs,service.locations.data,binary_names={i['file'] for i in items})
            freeze(items,project['root'],manifest)
        for item in items:
            item['delivery']='NATIVE_IMAGE_INPUT' if item['kind']=='image' and provider!='qwen' and not partner else 'NATIVE_FILE_TOOLS'
        spec.update(materials=manifest,attachments=items)
        now=time.time()
        db.execute('INSERT INTO tasks VALUES(?,?,?,?,?,?,?,?,?)',(identity,project_id,note[:100],canonical(spec),digest(spec),'DRAFT',None,now,now))
        task=service.store.task(identity,db)
        service.store.event(identity,None,'cooperative_unit_created' if cooperative is not None else 'independent_conversation_created',{'runtime_mode':'official','configuration':'FROZEN_PARTNER_CONNECTION' if partner else 'VENDOR_DEFAULTS','extra_task_limits':False},db)
    if not projectless:
        project=db.execute('SELECT * FROM projects WHERE id=?',(task['project_id'],)).fetchone()
        root=Path(project['root'])
    if not root.is_dir():raise ValueError('工作区目录不存在。')
    if prior and not workspace_relocated and (partner or task['spec'].get('qwen_runtime')=='daemon') and root.resolve()!=Path(prior['workspace']).resolve():
        raise ValueError('原会话的项目目录已变化；请在原目录继续或新建工作。')
    spec = task['spec']
    baseline = {'runtime_mode':'official'}
    if workspace_relocated:
        baseline['workspace_relocation'] = {'project_id': task['project_id'], 'prior_attempt_id': prior['id']}
    if partner_resume:
        baseline['partner_resume'] = partner_resume
    if handoff:
        baseline['partner_handoff'] = handoff
    if recovery:
        baseline['partner_model_recovery'] = recovery
    if partner and spec.get('work_mode') == 'independent' and spec.get('interaction') != 'chat' and not spec.get('plan_only'):
        prior_baseline = (prior or {}).get('baseline') or {}
        target = payload.get('computer_window', prior_baseline.get('computer_window', spec.get('computer_window')))
        baseline['computer_window'] = computer_window(target) if target is not None else None
        from .partners.native_features import feature
        transport = feature(binding, 'mcp', spec.get('access'))
        baseline['task_http_mcp'] = 'http' in transport.get('transports', ())
        if baseline['task_http_mcp'] and transport.get('project_trust'):
            from .partners.launch import _gemini_mcp_workspace_trusted
            home = Path(service.locations.user) / 'providers' / binding['provider'] / 'accounts' / binding['account_id']
            baseline['task_http_mcp'] = _gemini_mcp_workspace_trusted(home, root)
        baseline['computer_mcp'] = bool(baseline['task_http_mcp'] and (
            target is not None or spec.get('access')=='computer_only' or
            (spec.get('scene_snapshot') or {}).get('scene')=='computer'))
    elif payload.get('computer_window') is not None:
        raise ValueError('当前工作方式不能绑定窗口。')
    cooperation = spec.get('cooperative') or {}
    collaboration = cooperation.get('workspace_collaboration') or {}
    if cooperation.get('room_reading') or cooperation.get('room_delegation') or cooperation.get('standalone_access'):
        from .workspace_boundary import prepare
        root, baseline['room_boundary'] = prepare(service, task, root)
    if cooperation.get('room_delegation'):
        from .workspace_delegation import prepare_directory
        root = prepare_directory(service, db, task, root, cooperation['room_delegation'])
        baseline['room_boundary']['workspace'] = str(root)
    if collaboration.get('parallel_expert'):
        from .workspace_collaboration import expert_workspace
        root = expert_workspace(service, task, collaboration)
        baseline['expert_workspace'] = str(root)
    if not cooperation.get('room_id') and not (collaboration.get('scope') == 'references'
            or collaboration.get('strategy') == 'host_experts'):
        from .memory_runtime import reserve as memory_context
        baseline['memory_context'] = memory_context(db, spec, note or spec['goal'])
    identity,owner=uid(),uid();now=time.time()
    fork=task['spec'].get('native_fork') if not prior else None
    session=prior['session_id'] if prior and not (handoff or recovery or workspace_relocated) else fork['session_id'] if fork else uid()
    resume_mode=('workspace_relocation' if workspace_relocated else 'model_recovery' if recovery
                 else 'handoff' if handoff else 'native' if prior else 'native_fork' if fork else None)
    db.execute('INSERT INTO attempts VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
               (identity,task['id'],uid(),owner,'RESERVED',now,0,str(root),session,None,0,None,None,canonical(baseline),None,service.instance))
    db.execute("UPDATE tasks SET state='RESERVED',updated=? WHERE id=?",(now,task['id']))
    from .work_handoff_reservation import reservation_evidence
    service.store.event(task['id'],identity,'execution_reserved',{'owner':owner,'runtime_mode':'official','human_note':note if prior or fork else '',**({'partner_resume':partner_resume} if partner_resume else {}),
        **reservation_evidence(baseline, cooperation),
        'implementation_revision':service.implementation,'resume_mode':resume_mode,
        'configuration_snapshot':{**{k:task['spec'][k] for k in ('provider','model','effort','tier')},'access':task['spec'].get('access','inherit'),'configuration':'FROZEN_PARTNER_CONNECTION' if partner else 'VENDOR_DEFAULTS',
                                  **({'preparation_access':baseline['room_boundary']['permission']} if cooperation.get('room_reading') else {}),
                                  **({'qwen_runtime':task['spec'].get('qwen_runtime','query')} if task['spec']['provider']=='qwen' else {})},
        'credential_selection_revision':(binding.get('account_revision') if partner else service.resources.context(task['spec']['execution_connection']).credential_revision),
        'execution_connection':task['spec']['execution_connection'],'extra_task_limits':False},db)
    return {'task_id':task['id'],'spec_hash':task['spec_hash'],'launch_attempt':identity,'resume_mode':resume_mode,'note':note if prior or fork else '','state':'RESERVED'}


def recover(service,db,payload):
    """Close an ambiguous local turn explicitly, preserving delivery uncertainty."""
    task,attempt=service._latest(db,payload)
    if not is_official(task) or not attempt or attempt['state'] not in UNKNOWN:raise ValueError('只有官方独立Work的待核对回合可使用此操作。')
    service.work_records.guard(db,'task',task['id'])
    worker=service.workers.get(attempt['id'])
    active=bool(worker and worker['thread'].is_alive())
    from .reconcile import inspect
    report=inspect(service,task,attempt,db,active)
    if not report['known_local_scopes_exited']:raise ValueError('尚未确认本地运行时退出；请先停止或核对。')
    original=attempt['result'] or {}
    result={**original,'state':'STOPPED_RUNTIME','known_tools_exited':True,'owned_job':{'active_processes':0,'source':'READ_ONLY_RECONCILIATION','previous_observation':original.get('owned_job')},
            'remote_model_state':original.get('remote_model_state','UNKNOWN'),
            'manual_close':{'original_state':attempt['state'],'at':time.time(),'remote_delivery_not_reclassified':True,'no_resend':True}}
    db.execute('UPDATE attempts SET result=?,state=?,reconciliation=? WHERE id=?',(canonical(result),'STOPPED_RUNTIME',canonical(report),attempt['id']))
    db.execute('UPDATE tasks SET state=?,updated=? WHERE id=?',('STOPPED_RUNTIME',time.time(),task['id']))
    service.store.event(task['id'],attempt['id'],'independent_unknown_turn_closed',{'original_state':attempt['state'],'frozen_result_preserved':True,'no_resend':True,'known_local_scopes_exited':True},db)
    return {'task_id':task['id'],'state':'STOPPED_RUNTIME','no_resend':True,'remote_model_state':result['remote_model_state']}


class RuntimeControl:
    """Lifecycle only; no Workdesk filesystem/command tool implementation."""
    def __init__(self,service,task,attempt,stop):
        import threading
        self.service,self.task,self.attempt,self.stop=service,task,attempt,stop
        self.lock=threading.RLock()
        self.execution={'implementation_revision':service.implementation}
    def check_cancel(self):
        if self.stop.is_set() or self.service.store.attempt(self.attempt['id'])['stop_requested']:raise ValueError('运行已停止。')
    def execute(self,*args,**kwargs):raise ValueError('独立Work只使用官方原生工具。')


def run(service, identity, stop, resume_mode, note):
    attempt=service.store.attempt(identity);task=service.store.task(attempt['task_id'])
    frozen = (attempt.get('baseline') or {}).get('memory_context')
    if frozen:
        from .memory_runtime import current as current_memory
        with service.store.read() as db:
            task['_memory_context'] = current_memory(db, task['spec'], note or task['spec']['goal'], frozen)
    cooperation = task['spec'].get('cooperative') or {}
    if cooperation.get('knowledge_selection'):
        from .memory_runtime import room_knowledge
        with service.store.read() as db:
            task['_memory_context'] = room_knowledge(db, cooperation['room_id'], cooperation['knowledge_selection'])
    from .memory_runtime import work_review, finish_review
    if not cooperation.get('room_id') and (frozen or cooperation.get('workspace_collaboration')):
        try:
            with service.store.read() as db:
                task['_memory_writing'] = work_review(db, task, task.get('_memory_context'))
        except (ValueError, RuntimeError, OSError):
            pass
    work_review_pending = False
    if not cooperation and hasattr(service, 'workspace_work'):
        with service.store.read() as db:
            _, instruction = service.workspace_work.linked(db, task, attempt)
        if instruction and instruction.get('privacy_review') == 'pending':
            from .memory_privacy import review_notice, turn_notice
            from .memory_runtime import single_review_guidance
            work_review_pending = True
            task['_memory_writing'] = (single_review_guidance(task.get('_memory_writing', '')) +
                                       turn_notice(instruction.get('privacy_floor')) +
                                       review_notice(identity if task['spec']['provider']=='kimi' else None))
    tools=RuntimeControl(service,task,attempt,stop)
    prior=[a for a in service.store.attempts(task['id']) if a['id']!=identity]
    resume=prior[-1] if prior and resume_mode=='native' else task['spec'].get('native_fork') if resume_mode=='native_fork' else None
    entered=False
    try:
        if partner_task.selected(task):
            # The Go owner verifies the frozen connection and exact parent
            # attempt after the reserving transaction has committed.
            result=partner_task.run(service,task,attempt,stop,resume,note)
        else:
            if resume_mode=='workspace_relocation':
                task={**task, 'spec':{**task['spec'], 'goal':note}}
            result=_legacy_run(service,task,attempt,tools,stop,resume,note)
    except Exception as exc:
        result={'state':'SEND_UNKNOWN' if entered else 'FAILED_NO_SEND','answer':'','errors':[{'class':type(exc).__name__,'message':str(exc)[:1200]}],
                'known_tools_exited':not entered,'owned_job':{'active_processes':0} if not entered else None}
    finally:
        stop.set();service.native_controls.ended(identity)
    result.update(attempt_id=identity,task_id=task['id'],owner=attempt['owner'],ended_at=time.time(),runtime_mode='official',
                  configuration='FROZEN_PARTNER_CONNECTION' if partner_task.selected(task) else 'VENDOR_DEFAULTS',extra_task_limits=False,implementation_revision=service.implementation)
    from .attachments import summary
    result['attachments']=summary(service.store,task,attempt) if not resume else []
    if result['state']=='COMPLETED' and (not result.get('known_tools_exited') or (result.get('owned_job') or {}).get('active_processes')!=0):result['state']='SEND_UNKNOWN'
    if '_memory_context' in task:
        from .memory_runtime import knowledge_used
        # Keep the immutable baseline as the reservation. Only a confirmed
        # delivery establishes provenance for reuse of the resulting answer.
        if result['state'] == 'COMPLETED':
            result['knowledge_used'] = knowledge_used(task['_memory_context'])
        elif result['state'] == 'FAILED_NO_SEND':
            result['knowledge_used'] = []
    review = ''
    if result['state']=='COMPLETED' and (task.get('_memory_writing') or cooperation.get('room_id')):
        from .privacy_trigger import separate_receipt
        review = separate_receipt(result, task['spec'])
    if task['spec'].get('work_mode') == 'independent':
        from .workspace_receipt_outcome import separate_delivery
        separate_delivery(result)
    try:atomic_json(service.locations.data/'tasks'/task['id']/'attempts'/identity/'result.json',result)
    except OSError as exc:
        result['state']='SEND_UNKNOWN';result.setdefault('errors',[]).append({'artifact_save_error':str(exc)})
    with service.store.write() as db:
        service.store.update_attempt(identity,result['state'],db=db,result=result)
        if result['state']=='COMPLETED' and review:
            if cooperation.get('room_id'):
                from .privacy_trigger import complete_native
                complete_native(service, db, task, identity, review)
            elif work_review_pending:
                from .workspace_work_privacy import complete
                complete(service, db, task, identity, review)
        db.execute("UPDATE native_requests SET state='CANCELLED',resolved=? WHERE attempt_id=? AND state IN ('PENDING','READY','REPLY_INTENT')",(time.time(),identity))
        service.store.event(task['id'],identity,'attempt_result_saved',result,db)
        if (task['spec'].get('work_mode')=='independent' or
                (task['spec'].get('cooperative') or {}).get('room_id')) and result['state']=='COMPLETED':
            service.results.capture_delivered(db,task,service.store.attempt(identity,db))
        elif task['spec'].get('work_mode')=='cooperative' and result['state']=='COMPLETED':
            from .project_dispatch import capture_member
            capture_member(service,db,task,service.store.attempt(identity,db))
    from .bridge import binding
    if review and result['state']=='COMPLETED' and binding():
        finish_review(review, attempt_id=identity)


def _legacy_run(service,task,attempt,tools,stop,resume,note):
    entered=False
    try:
        locations=service.resources.verify_run(task)
        from .attachments import prepare
        if not resume:
            prepare(service.locations,service.store,task,attempt,stop,tools.execution)
            attached={i['file'] for i in task['spec'].get('attachments',[])}
            attempt['_selected_files']=[str(Path(attempt['workspace'])/name) for name in task['spec']['materials'] if name not in attached]
        if service.engine:
            entered=True;result=service.engine(service,task,attempt,tools,stop,resume,note)
        elif task['spec']['provider']=='codex':
            from .native import run as native_run
            entered=True
            result=native_run(locations,service.store,task,attempt,stop,resume,note,control_lock=service.lock)
        else:
            from .adapters import sdk_run
            secret=locations.credentials().get(task['spec']['provider'])
            if secret is None:raise ValueError('所选工作端的API凭据未配置。')
            from .api_credit import reserve
            with service.store.read() as db:
                reserve(db, task['spec']['provider'], {}, attempt['id'], 'legacy', unmetered=True)
            entered=True
            result=sdk_run(locations,service.store,task,attempt,tools,stop,secret,{},resume,note,control_lock=service.lock)
    except Exception as exc:
        result={'state':'SEND_UNKNOWN' if entered else 'FAILED_NO_SEND','answer':'','errors':[{'class':type(exc).__name__,'message':str(exc)[:1200]}],
                'known_tools_exited':not entered,'owned_job':{'active_processes':0} if not entered else None}
    finally:
        stop.set()
    return result
