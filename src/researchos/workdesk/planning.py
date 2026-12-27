"""Opt-in scheduled continuation and durable automatic goals; never replay unknown sends."""
from datetime import datetime,timedelta
import json
import re
from pathlib import Path
import time
import uuid
from zoneinfo import ZoneInfo

from . import partner_task, workspace
from .contracts import bounded_text,integer
from .store import ACTIVE,UNKNOWN,digest,uid

MARKER='WORKDESK_GOAL_COMPLETE'
PARTNER_CONTINUATION_REASON='此伙伴连接的原会话自动接续尚未接通；请使用普通工作或合作重复计划，不以新会话代替原上下文。'


def zone(locations,name):
    # Use the shipped IANA data on Windows; no user-site dependency.
    if not isinstance(name,str) or len(name)>100 or any(x in name for x in ('..','\\',':')) or name.startswith('/'):raise ValueError('时区无效。')
    roots = (locations.runtime/'python-site/tzdata/zoneinfo',
             locations.base/'.venv/Lib/site-packages/tzdata/zoneinfo')
    for root in roots:
        path = root/name
        if path.is_file():
            with path.open('rb') as f:
                return ZoneInfo.from_file(f, key=name)
    raise ValueError('此时区未打包。')


def next_due(locations,row,after):
    tz=zone(locations,row['timezone']);value=datetime.fromtimestamp(row['due'],tz)
    delta=timedelta(days=1 if row['frequency']=='daily' else 7)
    hour,minute,second=map(int,row.get('wall_time',value.strftime('%H:%M:%S')).split(':'))
    value=(value+delta).replace(hour=hour,minute=minute,second=second)
    while value.timestamp()<=after:value=(value+delta).replace(hour=hour,minute=minute,second=second)
    # Nonexistent wall times normalize forward; repeated times run only once.
    return value.timestamp()


def goal_direction(answer,token):
    """No action, malformed output or a quoted instruction never schedules work."""
    lines=answer.rstrip().splitlines() if isinstance(answer,str) else []
    if not lines:return None,''
    if lines[-1]==MARKER:return 'complete',''  # legacy stop-only signal
    if not token:return None,''
    prefix='WD-GOAL/'+token+' '
    if not lines[-1].startswith(prefix) or sum(prefix in line for line in lines)!=1:
        return None,''
    if any(line.strip()==MARKER for line in lines[:-1]):
        return None,''
    if sum(bool(re.match(r'^\s*(?:```|~~~)',line)) for line in lines[:-1])%2:
        return None,''
    command=lines[-1][len(prefix):]
    if command=='complete':return 'complete',''
    verb,_,step=command.partition(' ')
    step=step.strip()
    if verb in ('continue','pause') and 0<len(step)<=800:
        return verb,step
    return None,''


class Planning:
    def __init__(self,service):
        self.s=service;self.c=service.collaboration
        from .planning_cooperation import CooperativePlanning
        self.cooperative=CooperativePlanning(self)
        from .plan_journal import PlanJournal
        self.journal=PlanJournal(self)
        with service.store.write() as db:
            for kind in ('scheduled_job','goal_job'):
                for row in self.c.all(db,kind):
                    if row['state']=='RUNNING':
                        row.update(state='PAUSED',revision=uid(),reason='服务重启，核对后手动继续；不补发旧回合。');self.c.put(db,kind,row)
                        if kind=='goal_job':self.notice(db,row,'review',row.get('last_state_command_id'))

    def handlers(self):return {**self.journal.handlers(),'planning.schedule-save':self.schedule_save,'planning.goal-save':self.goal_save,'planning.goal-blocker':self.goal_blocker,'planning.state':self.state,'planning.advance':self.advance,**self.cooperative.handlers()}

    @staticmethod
    def task_title(db, task):
        # Workspace assignments keep their user-facing title beside the original instruction.
        row=db.execute("SELECT json_extract(data,'$.title') FROM collaboration WHERE kind='workspace_work' AND id=?",
                       ('workspace-work:'+task['id'],)).fetchone()
        return row[0] if row and row[0] else task['title']

    def _catalog_tasks(self, db):
        # Project only candidate identities and the fields needed to reject a
        # missing round or unsupported version. A positive answer must always
        # pass eligible(), which rechecks controls, exit proofs and bindings.
        # Keep the task visibility exclusions of record_catalog without its
        # union of chat bodies, instructions and unrelated directory records.
        rows = db.execute("""WITH owned AS (
            SELECT json_extract(m.value,'$.task_id') AS id FROM collaboration c,json_each(c.data,'$.messages') m
            WHERE c.kind='dialogue' AND json_extract(m.value,'$.task_id') IS NOT NULL
            UNION SELECT json_extract(data,'$.pending') FROM collaboration WHERE kind='dialogue'
        ) SELECT t.id,t.title,t.state,json_extract(w.data,'$.title') AS work_title,
            json_extract(t.spec,'$.execution') AS execution, json_extract(t.spec,'$.access') AS access,
            json_extract(t.spec,'$.partner_connection') AS binding,
            EXISTS(SELECT 1 FROM attempts a WHERE a.task_id=t.id) AS has_round,
            (t.id IN (SELECT record_id FROM work_item_records WHERE kind='task')
             OR EXISTS(SELECT 1 FROM chain_members WHERE task_id=t.id)
             OR EXISTS(SELECT 1 FROM collaboration WHERE id=t.id AND kind='link')
             OR EXISTS(SELECT 1 FROM collaboration WHERE id='manual:'||t.id AND kind='manual_control')) AS guarded
            FROM tasks t
            LEFT JOIN collaboration d ON d.id='display:task:'||t.id AND d.kind='display'
            LEFT JOIN collaboration w ON w.id='workspace-work:'||t.id AND w.kind='workspace_work'
            WHERE t.state='COMPLETED'
            AND coalesce(json_extract(t.spec,'$.interaction'),'')!='chat'
            AND coalesce(json_extract(d.data,'$.deleted'),0)=0
            AND NOT EXISTS(SELECT 1 FROM owned WHERE owned.id=t.id)
            AND json_extract(t.spec,'$.runtime_mode')='official'
            AND coalesce(json_extract(t.spec,'$.work_mode'),'')!='cooperative'
            ORDER BY coalesce(json_extract(d.data,'$.pinned'),0) DESC,t.created DESC,t.id""")
        tasks = []
        for row in rows:
            reason = ''
            if not row['guarded'] and row['execution'] == 'partner_native' and not partner_task.native_continuation(
                    json.loads(row['binding'] or '{}'), automatic=True, access=row['access'] or 'workspace'):
                reason = PARTNER_CONTINUATION_REASON
            elif not row['guarded'] and not row['has_round']:
                reason = '请先完成并核对工作回合。'
            else:
                try:
                    self.eligible(db, row['id'])
                except (ValueError, LookupError, OSError) as exc:
                    reason = str(exc)
            tasks.append({'id':row['id'], 'title':row['work_title'] or row['title'], 'state':row['state'],
                          'can_schedule':not reason, 'reason':reason})
        return tasks

    def catalog(self):
        from .partner_connections import dispatch_snapshot, projection
        # Binding checks for every task share this read transaction only.
        with self.s.store.read() as db, dispatch_snapshot(db,self.s.locations):
            partners=projection(db,self.s.locations)
            tasks=self._catalog_tasks(db)
            return {**self.cooperative.catalog(db),'schedules':self.c.all(db,'scheduled_job'),'goals':self.c.all(db,'goal_job'),'legacy':self.c.all(db,'ui_schedule'),
                    'fixed_schedules':self.s.work_flows.schedule_catalog(db),
                    'projects':self.s.work_records.projects(db),'tasks':tasks,
                    'providers':[{**p,
                                  'auto_goal_supported':any(c['provider']==p['id'] and c['available'] and partner_task.native_continuation(c,automatic=True) for c in partners['connections'])} for p in partners['partners']],
                    'partner_connections':[{**c,'auto_continue_supported':c['available'] and partner_task.native_continuation(c,automatic=True),
                                            'auto_goal_supported':c['available'] and partner_task.native_continuation(c,automatic=True),
                                            'continuation_reason':'' if partner_task.native_continuation(c,automatic=True) else PARTNER_CONTINUATION_REASON}
                                           for c in partners['connections']],
                    'service_required':True,'wake_when_closed':False,'missed_policy':'SKIP_NO_CATCHUP','no_dispatch':True}

    def checked(self,db,p):
        kind=p.get('kind')
        if kind not in {'scheduled_job','goal_job'}:raise ValueError('计划类型无效。')
        row=self.c.get(db,kind,p.get('id'))
        if row['revision']!=p.get('revision'):raise ValueError('计划版本已改变，请刷新。')
        return kind,row

    def eligible(self,db,identity):
        t=self.s.store.task(identity,db);self.s.work_records.guard(db,'task',identity);self.s.monitor.guard(db,{'task_id':identity})
        if t['spec'].get('runtime_mode')!='official':raise ValueError('本页自动接续只用于官方独立工作；有限任务沿用原计划机制。')
        if t['spec'].get('work_mode')=='cooperative':raise ValueError('合作工作使用独立的合作重复计划。')
        partner=partner_task.selected(t)
        if partner and not partner_task.native_continuation(t['spec'].get('partner_connection') or {},automatic=True,access=t['spec'].get('access','workspace')):raise ValueError(PARTNER_CONTINUATION_REASON)
        if not partner and not self.s.independent.describe(t['spec']['provider'])['native_resume']:raise ValueError('此工作端不支持当前原生接续。')
        a=db.execute('SELECT * FROM attempts WHERE task_id=? ORDER BY started DESC LIMIT 1',(identity,)).fetchone()
        a=self.s.store.attempt_row(a) if a else None
        if not a or a['state']!='COMPLETED' or not self.s.operations.exit_proved(a):raise ValueError('请先完成并核对工作回合。')
        if partner:
            self.s.resources.task_context(t,db)
            partner_task.resume_reference(t,a)
        return t,a

    def job_credential(self,db,row):
        binding=row.get('partner_connection')
        if not binding:return self.s.locations.credential_revision
        from .partner_connections import check_frozen
        current=check_frozen(db,binding,self.s.locations)
        access=row.get('access','workspace')
        if row.get('task_id'):
            task=self.s.store.task(row['task_id'],db)
            access=task['spec'].get('access','workspace')
            attached=task['spec'].get('partner_connection') or {}
            if any(attached.get(k)!=binding.get(k) for k in ('id','revision','account_id','auth_generation','secret_version','release_id','route','api_provider','model')):
                raise ValueError('原任务的伙伴绑定已变化，计划未自动改用。')
        if not partner_task.native_continuation(current,automatic=True,access=access):raise ValueError(PARTNER_CONTINUATION_REASON)
        return self.s.resources.context(current).credential_revision

    def schedule_save(self,db,p):
        if p.get('confirm') is not True:raise ValueError('请确认计划将自动发送工作消息。')
        t,a=self.eligible(db,p.get('task_id'));frequency=p.get('frequency')
        if frequency not in {'once','daily','weekly'}:raise ValueError('请选择一次、每天或每周。')
        timezone=p.get('timezone','Asia/Shanghai');zone(self.s.locations,timezone)
        due=p.get('due');now=time.time()
        if p.get('local_time'):
            local=datetime.fromisoformat(p['local_time'])
            if local.tzinfo is not None:raise ValueError('请用所选时区的本地时间，不附加其它偏移。')
            aware=local.replace(tzinfo=zone(self.s.locations,timezone));due=aware.timestamp()
            if datetime.fromtimestamp(due,aware.tzinfo).replace(tzinfo=None)!=local:raise ValueError('该时间落在夏令时跳过区间，请选择其它时间。')
        if type(due) not in (int,float) or not now+2<=due<=now+366*86400:raise ValueError('首次执行须在未来一年内。')
        row={'id':uid(),'revision':uid(),'task_id':t['id'],'title':self.task_title(db,t),'binding':t['spec_hash'],'attempt_id':a['id'],
             'frequency':frequency,'timezone':timezone,'wall_time':datetime.fromtimestamp(due,zone(self.s.locations,timezone)).strftime('%H:%M:%S'),'due':due,'max_runs':integer(p.get('max_runs',30),1,1000,'最多执行次数'),
             'content':bounded_text(p.get('content'),'计划消息',4000),'state':'RUNNING','reason':'','runs':[],'created':now}
        if partner_task.selected(t):row['partner_connection']=t['spec']['partner_connection']
        row['credential_revision']=self.job_credential(db,row)
        self.c.put(db,'scheduled_job',row);return {'job':row,'no_dispatch':True,'service_must_be_running':True}

    def goal_save(self,db,p):
        if p.get('confirm') is not True:raise ValueError('请确认目标会连续调用所选官方工作端。')
        if any(k in p for k in ('partner_connection','resource_selection','parser_reference')) or bool(p.get('connection_id'))!=bool(p.get('connection_revision')):
            raise ValueError(PARTNER_CONTINUATION_REASON)
        project=p.get('project_id');self.s.file_inspector.project(db,project)
        if not p.get('connection_id') or not p.get('connection_revision'):
            raise ValueError('请在账号与模型中配置支持自动接续的连接。')
        from .partner_connections import selected
        binding=selected(db,p['connection_id'],p['connection_revision'],self.s.locations)
        provider=binding['provider']
        if p.get('provider',provider)!=provider or not partner_task.native_continuation(binding,automatic=True,access=p.get('access','workspace')):
            raise ValueError(PARTNER_CONTINUATION_REASON)
        defaults={'model':binding['model'],'effort':binding.get('effort','default'),'tier':'standard'}
        from .native_permissions import choice
        access=choice(p.get('access'));checks=p.get('checks',[])
        if not isinstance(checks,list):raise ValueError('完成文件检查须逐项列出。')
        for check in checks:
            if not isinstance(check,dict) or set(check)-{'file','contains'}:raise ValueError('完成条件仅接受文件路径及应包含的文字。')
            workspace.relative(check.get('file',''))
            if not isinstance(check.get('contains',''),str) or len(check.get('contains',''))>4000:raise ValueError('检查文字过长。')
        row={'id':uid(),'revision':uid(),'title':bounded_text(p.get('title'),'目标名称',160),'goal':bounded_text(p.get('goal'),'目标',12000),
             'criteria':bounded_text(p.get('criteria'),'完成标准',8000),'project_id':project,'provider':provider,'config':defaults,'access':access,
             'max_rounds':integer(p.get('max_rounds',0),0,1000,'最多自动回合'),'checks':checks,'state':'PAUSED','reason':'尚未启动',
             'rounds':[],'task_id':None,'created':time.time()}
        deadline=p.get('dispatch_before')
        if deadline is not None and (type(deadline) not in (float,int) or not time.time()<deadline<253402300799):
            raise ValueError('目标派发截止须为未来的有效时间。')
        reference=p.get('source_handoff_id')
        if reference:
            source=self.c.get(db,'project_handoff',reference)
            if source.get('project_id')!=project:raise ValueError('接续材料不属于此目标的项目。')
        row.update(origin_command_id=self.s.command_identity,dispatch_before=deadline,source_handoff_id=reference,
                   blocker='',human_paused=True)
        origin=p.get('source_task')
        draft_id=p.get('source_draft_id')
        if draft_id:
            draft=self.c.get(db,'ui_draft',draft_id)['value']
            if origin or (draft.get('project') and draft['project']!=project):
                raise ValueError('工作草稿所属项目已变化，请重新打开原对话。')
            row['source_draft_id']=draft_id
        if origin:
            if not isinstance(origin,dict):raise ValueError('原任务标识无效。')
            task,attempt=self.eligible(db,origin.get('task_id'))
            spec=task['spec']
            if (origin.get('attempt_id'),origin.get('spec_hash'),project,provider,access)!=(attempt['id'],task['spec_hash'],task['project_id'],spec['provider'],spec.get('access','workspace')):
                raise ValueError('原工作、尝试、权限或项目已变化。')
            if (binding or {}).get('id')!=(spec.get('partner_connection') or {}).get('id'):
                raise ValueError('原任务工作连接已变化。')
            row.update(task_id=task['id'],attempt_id=attempt['id'],binding=task['spec_hash'],
                       source_task=origin,reviewed_attempt_id=attempt['id'],task_usage=self.s.store.usage(task=task['id'],db=db))
        if p.get('files') or p.get('selection_ref'):
            if origin:raise ValueError('已有任务沿用原材料。')
            if p.get('selection_ref'):
                selection,_=self.s.file_inspector.delivery_selection(db,p['selection_ref'],project,p.get('files'))
            else:selection=self.s.file_inspector.save(db,{'project_id':project,'files':p['files']})['selection']
            row['file_selection']={k:selection[k] for k in ('id','revision')}
        if binding:row['partner_connection']=binding
        row['credential_revision']=self.job_credential(db,row)
        self.c.put(db,'goal_job',row);return {'job':row,'no_dispatch':True}

    def state(self,db,p):
        kind,row=self.checked(db,p);state=p.get('state')
        if state not in {'RUNNING','PAUSED','CANCELLED'} or row['state'] in {'COMPLETE','MODEL_COMPLETE_REVIEW','CANCELLED','ACCEPTED'}:raise ValueError('此状态不能继续操作。')
        if kind=='goal_job' and state=='RUNNING':
            if row.get('blocker'):raise ValueError('请先处理并清除目标阻碍。')
            if row.get('dispatch_before') and row['dispatch_before']<=time.time():raise ValueError('目标派发截止已过。')
        if state=='RUNNING':
            if p.get('confirm') is not True:raise ValueError('请明确确认自动运行。')
            if row.get('task_id'):
                self.s.monitor.guard(db,{'task_id':row['task_id']});self.s.work_records.guard(db,'task',row['task_id'])
            if kind=='scheduled_job' and row['due']<=time.time():
                if row['frequency']=='once':raise ValueError('一次计划已错过，请新建执行时间，不补发。')
                row['due']=next_due(self.s.locations,row,time.time())
        if state=='RUNNING':row['credential_revision']=self.job_credential(db,row)
        row.update(state=state,revision=uid(),reason='' if state=='RUNNING' else '仅暂停后续派发；已运行回合请在运行与恢复中停止。')
        if kind=='goal_job':
            row.update(human_paused=state=='PAUSED',last_state_command_id=self.s.command_identity)
            if state=='RUNNING' and row.pop('awaiting_direction',False):
                row['reviewed_attempt_id']=row['attempt_id']
        self.c.put(db,kind,row);return {'job':row,'no_dispatch':True}

    def notice(self,db,row,category,command=None):
        self.c.put(db,'inbox_notice_v1',{
            'id':'notice:goal:'+row['id']+':'+row['revision'],'category':category,
            'title':row['title'],'reason':row['reason'],'project_id':row['project_id'],
            'source_kind':'goal','source_state':row['state'],'goal_id':row['id'],
            'source_command_id':command or row.get('origin_command_id'),
            'task_id':row.get('task_id'),'attempt_id':row.get('attempt_id'),
            'href':'#planning/goal/'+row['id'],'at':time.time()})

    def goal_blocker(self,db,p):
        _,row=self.checked(db,{**p,'kind':'goal_job'})
        if row['state'] in {'ACCEPTED','CANCELLED','COMPLETE','MODEL_COMPLETE_REVIEW'}:
            raise ValueError('该目标已结束。')
        blocker=p.get('blocker','')
        if not isinstance(blocker,str) or len(blocker)>1000:raise ValueError('阻碍说明最多1000字。')
        row.update(blocker=blocker.strip(),state='PAUSED',human_paused=True,revision=uid(),last_state_command_id=self.s.command_identity,
                   reason='当前阻碍：'+blocker.strip() if blocker.strip() else '阻碍已清除，等待手动继续。')
        self.c.put(db,'goal_job',row);self.notice(db,row,'todo',self.s.command_identity)
        return {'job':row,'no_dispatch':True}

    def prompt(self,row):
        # Only a fresh request from the active turn can spend another round.
        row['goal_token']=uid()
        previous=row.get('next_step')
        return (row['goal']+'\n\n完成标准：'+row['criteria']+
                ('\n上轮建议的下一步：'+previous if previous else '')+
                '\n在本轮内自主完成工作并检查。只在确需 Workdesk 接续时申请另一轮。'
                '末行单独写 WD-GOAL/'+row['goal_token']+
                ' 加一个空格，再写 complete（目标已完成）、continue 加空格和下一步具体内容、'
                '或 pause 加空格和阻碍。不要复述本说明。没有明确下一步将暂停。')

    def goal_progress(self,db,row,a):
        if row.get('reviewed_attempt_id')==a['id']:
            return
        answer=(a.get('result') or {}).get('answer') or ''
        action,step=goal_direction(answer,row.get('goal_token'))
        checks=[]
        for item in row['checks']:
            try:
                data=workspace.read_blob(a['workspace'],item['file'])
                passed=not item.get('contains') or item['contains'] in data['raw'].decode('utf8')
                checks.append({'file':item['file'],'passed':passed,'sha256':data['sha256']})
            except (ValueError,OSError,UnicodeError):
                checks.append({'file':item['file'],'passed':False})
        row['last_check']=checks
        failed=[c['file'] for c in checks if not c['passed']]
        if action=='complete' and not failed:
            row.update(state='COMPLETE',reason='伙伴已完成工作。'+('指定的文件检查已通过。' if checks else ''),
                       completed_attempt_id=a['id'],revision=uid())
            category='completion'
        elif action=='continue' and not ((row.get('next_step') or '').casefold()==step.casefold()
                                         and row.get('progress_check')==checks):
            row.update(next_step=step,progress_check=checks)
            return
        else:
            if action=='complete':
                reason='伙伴报告已完成，但文件检查未通过：'+'、'.join(failed)
            elif action=='continue':
                reason='伙伴重复请求同一步骤，检查结果没有变化。已暂停。'
            elif action=='pause':
                reason=step
            else:
                reason='本轮已结束，伙伴没有明确安排下一步。已暂停自动派发。'
            row.update(state='PAUSED',awaiting_direction=True,reason=reason,revision=uid())
            category='review'
        row.pop('next_step',None)
        row.pop('progress_check',None)
        self.notice(db,row,category,self.s.command_identity)
        self.c.put(db,'goal_job',row)
        return {'job':row,'no_dispatch':True}

    def advance(self,db,p):
        kind,row=self.checked(db,p)
        if row['state']!='RUNNING':return {'no_dispatch':True}
        if row.get('credential_revision')!=self.job_credential(db,row):raise ValueError('账号引用已变化，请核对后重新确认自动计划。')
        if kind=='scheduled_job' and row['due']>time.time():return {'no_dispatch':True}
        from .plan_journal import unreviewed, _snapshot
        if unreviewed(db,kind,row['id']):
            return {'no_dispatch':True}
        if kind=='scheduled_job' and time.time()-row['due']>300:
            row.setdefault('skipped',[]).append(row['due'])
            row.update(state='PAUSED' if row['frequency']=='once' else 'RUNNING',reason='错过执行窗口，已跳过，未补发。',revision=uid())
            if row['frequency']!='once':row['due']=next_due(self.s.locations,row,time.time())
            self.c.put(db,kind,row);return {'job':row,'no_dispatch':True}
        scope=None
        if row.get('task_id'):
            task=self.s.store.task(row['task_id'],db);self.s.monitor.guard(db,{'task_id':task['id']});self.s.work_records.guard(db,'task',task['id'])
            a=db.execute('SELECT * FROM attempts WHERE task_id=? ORDER BY started DESC LIMIT 1',(task['id'],)).fetchone();a=self.s.store.attempt_row(a)
            worker=self.s.workers.get(a['id'])
            if a['state'] in ACTIVE or worker and worker['thread'].is_alive():return {'no_dispatch':True}
            if a['id']!=row['attempt_id'] or task['spec_hash']!=row['binding']:raise ValueError('工作已由其它操作接续或更改，计划未自动跟随。')
            usage=self.s.store.usage(task=task['id'],db=db)
            if kind=='goal_job':row['task_usage']=usage
            if a['state']!='COMPLETED' or not self.s.operations.exit_proved(a) or usage['unknown_requests']:raise ValueError('旧回合失败、中断或状态未知，请核对后重新安排。')
            project=db.execute('SELECT root FROM projects WHERE id=?',(task['project_id'],)).fetchone()
            if Path(project['root']).resolve()!=Path(a['workspace']).resolve():raise ValueError('项目目录已重新定位，请在新目录新建工作再安排自动任务。')
            scope={'task_id':task['id'],'attempt_id':a['id'],'owner':a['owner']}
            if kind=='goal_job':
                outcome=self.goal_progress(db,row,a)
                if outcome:return outcome
        if kind=='goal_job' and row.get('dispatch_before') and time.time()>=row['dispatch_before']:
            raise ValueError('已到目标的派发截止，未再启动回合。')
        if kind=='goal_job' and row['max_rounds'] and len(row['rounds'])>=row['max_rounds']:raise ValueError('已达到目标任务的自动回合上限，未继续派发。')
        if kind=='scheduled_job':payload={**scope,'goal':row['content']}
        elif scope:payload={**scope,'goal':self.prompt(row)}
        else:
            payload={'project_id':row['project_id'],'provider':row['provider'],**row['config'],'access':row['access'],'goal':self.prompt(row)}
            if row.get('file_selection'):
                selection,_=self.s.file_inspector.checked(db,row['file_selection'])
                payload.update(files=selection['files'],attachments=selection['attachments'],file_selection=row['file_selection'])
            if row.get('partner_connection'):
                binding=row['partner_connection'];payload.update(connection_id=binding['id'],connection_revision=binding['revision'])
        launch=self.s.file_inspector.send(db,payload)
        if kind=='goal_job' and not scope:db.execute('UPDATE tasks SET title=? WHERE id=?',(row['title'],launch['task_id']))
        row.update(task_id=launch['task_id'],attempt_id=launch['launch_attempt'],binding=launch['spec_hash'],revision=uid(),reason='')
        row['runs' if kind=='scheduled_job' else 'rounds'].append({'snapshot':_snapshot(row),'attempt_id':launch['launch_attempt'],'task_id':launch['task_id'],'command_id':self.s.command_identity,'at':time.time()})
        if kind=='scheduled_job':
            if row['frequency']=='once' or len(row['runs'])>=row['max_runs']:row['state']='COMPLETE'
            else:row['due']=next_due(self.s.locations,row,time.time())
        self.c.put(db,kind,row);self.s.store.event(row['task_id'],row['attempt_id'],'automatic_job_dispatched',{'job_id':row['id'],'kind':kind},db)
        return {**launch,'job':row}

    def tick(self):
        self.journal.tick()
        self.cooperative.tick()
        with self.s.lock:
            if self.s.retiring:return
            with self.s.store.read() as db:rows=[(k,r) for k in ('scheduled_job','goal_job') for r in self.c.all(db,k) if r['state']=='RUNNING']
            for kind,row in rows:
                if any(w['thread'].is_alive() for w in self.s.workers.values()):return
                if kind=='scheduled_job' and row['due']>time.time():continue
                with self.s.store.read() as db:
                    from .plan_journal import unreviewed
                    if unreviewed(db,kind,row['id']):continue
                    a=db.execute('SELECT id,state FROM attempts WHERE task_id=? ORDER BY started DESC LIMIT 1',(row.get('task_id'),)).fetchone()
                    worker=self.s.workers.get(a['id']) if a else None
                    frontier=[a['id'],a['state'],bool(worker and worker['thread'].is_alive())] if a else None
                identity=str(uuid.uuid5(uuid.NAMESPACE_URL,digest([kind,row['id'],row['revision'],frontier])))
                try:self.s.command('planning.advance',{'kind':kind,'id':row['id'],'revision':row['revision']},identity)
                except (ValueError,OSError,LookupError) as exc:
                    with self.s.store.write() as db:
                        current=self.c.get(db,kind,row['id'])
                        if current['state']!='RUNNING' or current['revision']!=row['revision']:continue
                        if kind=='goal_job' and current.get('task_id'):current['task_usage']=self.s.store.usage(task=current['task_id'],db=db)
                        current.update(state='PAUSED',revision=uid(),reason=str(exc)[:1000]);self.c.put(db,kind,current)
                        if kind=='goal_job':self.notice(db,current,'failure',current.get('last_state_command_id'))
