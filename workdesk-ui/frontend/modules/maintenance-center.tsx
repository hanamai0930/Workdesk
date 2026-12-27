import {useCallback, useEffect, useRef, useState} from 'react';
import './maintenance-center.css';
import {Wrench, ChevronRight} from 'lucide-react';
import {SafeMarkdown} from '../components/safe-markdown';
import {coreClient as core} from '../core/client';
import {partnerIds,partnerName,modelName} from '../lib/partner-labels';
import {PartnerRequests,type PartnerPerform,type PartnerRun} from '../core/partner-runtime';
import {OfficialUpdates} from './official-updates';
import {readMaintenanceHandoff} from './maintenance-handoff';
import {TurnActivity} from './turn-activity';

type RecordRow = {run_access?:string;pending_run?:PartnerRun;request_type?:string; acceptance?:string; context?:Record<string,unknown>; id:string; request:string; source_label?:string; source_route?:string; state:string; resolution:string; updated:number;
  turn?:number; task_id?:string; attempt_id?:string; task_state?:string; answer?:string; model?:string; digest?:string; files?:string; patch?:string};
type Update = {state:string; message?:string; digest?:string; build_id?:string; operation_id?:string};
type Readiness = {ready:boolean; rebuild:boolean; message:string; database_bytes?:number};
type Issue = {state:string; title:string; body:string; url?:string; web_url?:string; message?:string};
type Connection = {id:string;revision:number|string;provider:string;model:string;name:string;available:boolean;turn_models?:{id:string;name?:string}[]};
type Choice = {id:string; provider:string; model:string; connection_id:string; connection_revision:string; connectionLabel:string; label:string; preferred:boolean};
const labels:Record<string,string>={open:'处理中',resolved:'已解决',unresolved:'未解决',REPORTED:'已登记',DRAFT:'编辑副本已就绪',REVIEWED:'差异已核对',
  REVERTED:'候选改动已撤回',APPLIED:'改动已写入候选',BUILDING:'正在构建和验证',READY:'候选已构建',INSTALLING:'正在安装',INSTALLED:'已安装',
  ROLLING_BACK:'正在恢复',ROLLED_BACK:'已恢复上一版',FAILED:'失败',FAILED_NO_SEND:'启动失败',COMPLETED:'已完成',INTERRUPTED:'已中断',
  CANCELLED:'已取消',WAITING_APPROVAL:'等待审批',WAITING_INPUT:'等待输入',RUNNING:'正在工作',RESERVED:'已排队',STOPPED_RUNTIME:'已停止',SEND_INTENT:'正在派发',SEND_UNKNOWN:'派发结果待核对',STOP_UNKNOWN:'停止结果待核对',ORPHANED_UNKNOWN:'运行结果待核对',STOP_REQUESTED:'正在停止'};
const finished=(state?:string)=>!!state&&['COMPLETED','FAILED','FAILED_NO_SEND','INTERRUPTED','STOPPED_RUNTIME','CANCELLED','STOPPED'].includes(state);
const label=(state:string)=>labels[state]||state;
const accessLabels:Record<string,string>={full:'完全访问',workspace:'请求批准',auto:'自动审核',read_only:'只读',computer_only:'仅操作选定窗口'};
const messages=new Map<string,string>();
// Draft text never leaves this window and belongs to the exact ticket turn.
const notes=new Map<string,string>();
function noteKey(row:RecordRow){
  const identity=core.identity();
  return JSON.stringify([identity?.instance_id,identity?.process_instance,identity?.data_root,row.id,row.task_id,row.turn,row.attempt_id]);
}
const detailUrl=(name:string,id:string)=>'v2/maintenance-'+name+'?id='+encodeURIComponent(id);
const errorText=(error:unknown)=>error instanceof Error?error.message:String(error);

type ActionArea='file'|'partner'|'start'|'update'|'resolve';
type Notice={area:ActionArea;text:string;error?:boolean};
function Feedback({notice}:{notice:Notice}){
  const message=useRef<HTMLParagraphElement>(null);
  useEffect(()=>{message.current?.scrollIntoView({block:'nearest'});},[notice]);
  return <p ref={message} role={notice.error?'alert':'status'} className={'mc-feedback'+(notice.error?' mc-error':'')}>{notice.text}</p>;
}

type CandidateProps={
  query:string;install:boolean;upgrade:boolean;
  refresh:()=>void;rebuild:()=>void;confirm:()=>void;
};
// The parent mounts this only for the exact reviewed build. A check never
// issues a switch command, even when the user has asked to see confirmation.
function CandidateCheck({query,install,upgrade,refresh,rebuild,confirm}:CandidateProps){
  const [result,setResult]=useState<Readiness>();
  const [confirming,setConfirming]=useState(false);
  const [check,setCheck]=useState(0);
  const verb=install?'安装':'恢复';
  useEffect(()=>{
    const controller=new AbortController(),{signal}=controller;
    void core.request<Readiness>('v1/maintenance-readiness?'+query,{signal}).then(value=>{
      if(signal.aborted)return;
      if(typeof value?.ready!=='boolean'||typeof value.rebuild!=='boolean'||typeof value.message!=='string'||value.ready&&value.rebuild)
        throw Error('检查结果不完整，请重新检查。');
      setResult(value);
    }).catch(e=>{if(!signal.aborted)setResult({ready:false,rebuild:false,message:errorText(e)});});
    return()=>controller.abort();
  },[query,check]);
  if(!result)return <p role="status">正在检查{verb}条件…</p>;
  if(!result.ready)return <div className="mc-readiness">
    <p role="alert" className="mc-error">{result.message||'暂时无法'+verb+'，请重新检查。'}</p>
    <div className="mc-actions">
      {install&&result.rebuild&&<button type="button" onClick={rebuild}>{upgrade?'重新验证升级':'重新验证修复'}</button>}
      <button type="button" onClick={refresh}>重新检查</button>
    </div>
  </div>;
  return <div className="mc-readiness">
    <p role="status">可{verb}{result.message&&' · '+result.message}</p>
    {confirming?<><p>{install?'安装后将重启当前 Workdesk 实例。':'将恢复安装此修复前的程序并重启。'}</p>
      <div className="mc-actions"><button type="button" onClick={confirm}>确认并重启</button>
        <button type="button" onClick={()=>setConfirming(false)}>取消</button></div></>:
      <button type="button" onClick={()=>{
        // Long-lived pages may outlast the baseline or acquire a busy worker.
        setResult(undefined);setConfirming(true);setCheck(n=>n+1);
      }}>{install?(upgrade?'安装已验证的升级':'安装已验证的修复'):'恢复上一版'}</button>}
  </div>;
}

type TaskPage={
  task:{id:string;partner_run_id?:string};
  attempts:{id:string;task_id?:string;state:string;result?:{partner_run_id?:string;answer?:string;native_result?:{text?:string}}}[];
  events?:{kind:string;attempt_id:string;payload:{human_note?:string;user_message?:string;resume_mode?:string}}[];
  cursor:number;has_more_events?:boolean;
};
type Turn={id:string;state:string;note?:string;answer?:string;run?:string;handoff?:boolean};
async function readTurns(task:string,attempt:string|undefined,signal:AbortSignal):Promise<Turn[]>{
  let after=0;
  const notesByTurn=new Map<string,string>(),handoffs=new Set<string>();
  for(;;){
    const page=await core.request<TaskPage>('v1/task?id='+encodeURIComponent(task)+'&after='+after,{signal});
    const last=page.attempts?.at(-1);
    if(page.task?.id!==task||!last||(attempt&&last.id!==attempt)||page.attempts.some(a=>a.task_id&&a.task_id!==task))
      throw Error('工作记录与当前维护轮次不符，请重新打开维护记录。');
    for(const {kind,attempt_id:id,payload} of page.events||[]){
      if(kind==='single_task_continued'&&payload.user_message)notesByTurn.set(id,payload.user_message);
      if(kind==='execution_reserved'){
        if(payload.human_note&&!notesByTurn.has(id))notesByTurn.set(id,payload.human_note);
        if(payload.resume_mode==='handoff')handoffs.add(id);
      }
    }
    if(!page.has_more_events)return page.attempts.map((a,index)=>({
      id:a.id,state:a.state,note:index?notesByTurn.get(a.id):undefined,handoff:handoffs.has(a.id),
      run:a.result?.partner_run_id||(a===last?page.task.partner_run_id:undefined),
      answer:a.result?.answer||a.result?.native_result?.text,
    }));
    if(!Number.isSafeInteger(page.cursor)||page.cursor<=after)throw Error('工作记录读取中断，请重新读取。');
    after=page.cursor;
  }
}

function WorkHistory({row}:{row:RecordRow}){
  const [turns,setTurns]=useState<Turn[]>(),[error,setError]=useState(''),[retry,setRetry]=useState(0);
  const task=row.task_id!,attempt=row.attempt_id,active=!finished(row.task_state);
  useEffect(()=>{
    const ctl=new AbortController();
    let timer:ReturnType<typeof setTimeout>;
    async function load(){
      try{
        const data=await readTurns(task,attempt,ctl.signal);
        if(ctl.signal.aborted)return;
        setTurns(data);setError('');
        // Once the run is attached, TurnActivity follows its own event cursor.
        if(active&&!data.at(-1)?.run)timer=setTimeout(load,2500);
      }catch(e){if(!ctl.signal.aborted)setError(errorText(e));}
    }
    void load();return()=>{ctl.abort();clearTimeout(timer);};
  },[task,attempt,active,retry]);
  return <section id="mc-history" className="mc-turns" aria-label="维护工作过程">
    {error?<p role="alert" className="mc-error">{error} <button type="button" onClick={()=>{setError('');setRetry(v=>v+1);}}>重新读取</button></p>
      :!turns?<p role="status">正在读取工作过程…</p>:turns.map((turn,i)=>{
        const latest=i===turns.length-1;
        const title='第 '+(i+1)+' 轮 · '+label(latest&&row.task_state||turn.state)+(turn.handoff?' · 新会话接续':'');
        const body=<>
          {turn.note&&<p className="mc-answer mc-turn-note">{turn.note}</p>}
          {turn.run?<TurnActivity runId={turn.run} active={latest&&active} deferred={!latest}/>
            :<small>{latest&&active?'等待工作端报告进度':'这一轮没有执行记录'}</small>}
          {turn.answer&&(!latest||!row.answer)&&<SafeMarkdown text={turn.answer}/>}
        </>;
        return latest?<div key={turn.id} className="mc-turn"><h4>{title}</h4>{body}</div>
          :<details key={turn.id} className="mc-turn"><summary>{title}</summary>{body}</details>;
      })}
  </section>;
}

function IssueFeedback({id}:{id:string}){
  const [issue,setIssue]=useState<Issue>(),[title,setTitle]=useState(''),[body,setBody]=useState(''),[error,setError]=useState(''),[sending,setSending]=useState(false);
  useEffect(()=>{
    const abort=new AbortController();
    async function read(){
      try{const v=await core.request<Issue>(detailUrl('issue',id),{signal:abort.signal});if(abort.signal.aborted)return;
        setIssue(v);setTitle(v.title);setBody(v.body);
      }catch(e){if(!abort.signal.aborted)setError(errorText(e));}
    }
    void read();return()=>abort.abort();
  },[id]);
  useEffect(()=>{
    if(issue?.state!=='SENDING')return;
    const abort=new AbortController();let timer:ReturnType<typeof setTimeout>;
    const poll=async()=>{try{
        const v=await core.request<Issue>(detailUrl('issue',id),{signal:abort.signal});
        if(!abort.signal.aborted){setIssue(v);if(v.state==='SENDING')timer=setTimeout(poll,1500);}
      }catch(e){if(!abort.signal.aborted){setError(errorText(e));timer=setTimeout(poll,3000);}}};
    timer=setTimeout(poll,1500);return()=>{abort.abort();clearTimeout(timer);};
  },[id,issue?.state]);
  async function submit(check=false){
    setSending(true);setError('');
    try{setIssue(await core.request<Issue>('v2/maintenance-issue',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify(check?{request_id:id,check_receipt:true}:{request_id:id,title,body,confirm_public:true})}));}catch(e){setError(errorText(e));}finally{setSending(false);}
  }
  return <section className="mc-card"><h2>反馈至 GitHub</h2><p>以下内容将公开到 hanamai0930/Workdesk。</p>
    {issue&&<>{['READY','WEB'].includes(issue.state)&&<><label>标题<input value={title} readOnly={issue.state!=='READY'} onChange={e=>setTitle(e.target.value)}/></label>
      <label>公开内容<textarea rows={5} value={body} readOnly={issue.state!=='READY'} onChange={e=>setBody(e.target.value)}/></label></>}
      {issue.message&&<p role="status">{issue.message}</p>}
      {issue.state==='READY'&&<button disabled={sending||!title.trim()||!body.trim()} onClick={()=>submit()}>确认公开并提交 Issue</button>}
      {issue.state==='SENDING'&&<p>正在提交…</p>}
      {issue.url&&<a target="_blank" rel="noreferrer" href={issue.url}>查看 GitHub Issue</a>}
      {issue.web_url&&<a target="_blank" rel="noreferrer" href={issue.web_url}>打开 GitHub 完成提交</a>}
      {['UNKNOWN','WEB'].includes(issue.state)&&<button disabled={sending} onClick={()=>submit(true)}>核对 GitHub 回执</button>}</>}
    {error&&<p role="alert">{error}</p>}</section>;
}

type Section = 'repair'|'upgrades'|'updates';
function CenterHeader({section}:{section:Section}){
  const links=[['repair','维护','#maintenance'],['updates','更新','#maintenance/updates'],['upgrades','升级','#maintenance/upgrades']] as const;
  return <><header className="mc-heading"><span className="mc-symbol"><Wrench size={22}/></span><h1>维护中心</h1></header>
    <nav aria-label="维护中心分区" className="mc-nav">{links.map(([key,text,href])=>
      <a key={key} href={href} aria-current={key===section?'page':undefined}>{text}</a>)}</nav></>;
}

type CenterProps={section:Section;recordId?:string;handoffId?:string};
const ticketDate=new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
function ticketTitle(text:string){
  const line=text.trim().split(/[\r\n]/,1)[0].replace(/\s+/g,' ');
  const chars=Array.from(line);
  return chars.length>38?chars.slice(0,37).join('')+'…':line||'未命名请求';
}
function ticketStatus(row:RecordRow){
  if(row.resolution==='open')return label(row.state)||'处理中';
  return row.request_type==='upgrade'?(row.resolution==='resolved'?'升级已确认':'暂未达成'):label(row.resolution);
}
function RequestHistory({records,query,search,upgrade,failed}:{records?:RecordRow[];query:string;search:(q:string)=>void;upgrade:boolean;failed:boolean}){
  const term=query.trim().toLocaleLowerCase();
  const matches=records?.map(row=>({row,status:ticketStatus(row),time:row.updated>0?
    ticketDate.format(row.updated<1e11?row.updated*1000:row.updated):'时间未记录'}))
    .filter(({row,status,time})=>!term||[row.request,status,time].join(' ').toLocaleLowerCase().includes(term));
  return <section className="mc-history">
    <div className="mc-title"><h2>{upgrade?'升级记录':'维护记录'}</h2>
      <a href="#settings/storage/maintenance">历史维护副本</a></div>
    <input type="search" aria-label="搜索请求记录" placeholder="搜索请求摘要、时间或状态" value={query} onChange={e=>search(e.target.value)}/>
    {!matches?!failed&&<p role="status">正在读取记录…</p>:!matches.length?
      <p role="status">{term?'没有匹配的记录。':upgrade?'暂无升级记录。':'暂无维护记录。'}</p>:
      matches.map(({row,status,time})=><a className="mc-ticket" key={row.id} href={'#maintenance/'+encodeURIComponent(row.id)}>
        <span>{ticketTitle(row.request)}</span><time>{time}</time><small>{status}</small><ChevronRight aria-hidden="true" size={15}/></a>)}
  </section>;
}
export function MaintenanceCenter(props:CenterProps){
  if(props.section==='updates')return <main className="mc-page"><CenterHeader section="updates"/><OfficialUpdates/></main>;
  return <RequestPage key={props.recordId?'record:'+props.recordId:'new:'+props.section+':'+(props.handoffId||'')} {...props}/>;
}
function RequestPage({section,recordId,handoffId}:CenterProps){
  const [handoff,setHandoff]=useState<ReturnType<typeof readMaintenanceHandoff>>(null);
  const [request,setRequest]=useState(''),[acceptance,setAcceptance]=useState('');
  const edited=useRef(false);
  const [records,setRecords]=useState<RecordRow[]>(),[row,setRow]=useState<RecordRow>(),[update,setUpdate]=useState<Update>();
  const [catalogReady,setCatalogReady]=useState(false),[choices,setChoices]=useState<Choice[]>([]),[choice,setChoice]=useState(''),[projects,setProjects]=useState<{id:string;name:string}[]>([]),[source,setSource]=useState('');
  const [busy,setBusy]=useState(false),[error,setError]=useState(''),[note,setNote]=useState('');
  const alive=useRef(false), stableId=useRef(handoffId||crypto.randomUUID()), acting=useRef(false);
  const [notice,setNotice]=useState<Notice>(),[needsRefresh,setNeedsRefresh]=useState(false);
  const [showHistory,setShowHistory]=useState(false);
  const [listing,setListing]=useState(false),[query,setQuery]=useState('');
  const reads=useRef(core.createReadScope());
  const selected=choices.find(c=>c.id===choice);
  const upgrade=section==='upgrades'||row?.request_type==='upgrade';
  const history=records?.filter(r=>upgrade?r.request_type==='upgrade':r.request_type!=='upgrade');
  const read=useCallback(async()=>{
    if(!recordId||!alive.current)return;
    const current=reads.current.begin();
    try{
      const [r,u]=await Promise.all([core.request<RecordRow>(detailUrl('request',recordId),{signal:current.signal}),core.request<Update>(detailUrl('update',recordId),{signal:current.signal})]);
      if(r.id!==recordId)throw Error('读取到的维护记录编号不符，请重新打开。');
      if(current.isCurrent()){
        setRow(r);setUpdate(u);setNeedsRefresh(false);
        setNote(notes.get(noteKey(r))||'');
      }
    }catch(e){if(current.isCurrent())throw e;}
  },[recordId]);
  useEffect(()=>{
    alive.current=true;
    const controller=new AbortController(),{signal}=controller;
    async function load(){
      await core.loadIdentity(signal);if(signal.aborted)return;
      if(handoffId){
        const source=readMaintenanceHandoff(handoffId);
        setHandoff(source);
        if(source&&!edited.current)setRequest(source.request);
      }
      if(!recordId){
        const {requests}=await core.request<{requests:RecordRow[]}>('v2/maintenance-requests',{signal});if(signal.aborted)return;
        if(handoffId&&requests?.some(r=>r.id===handoffId)){location.hash='#maintenance/'+handoffId;return;}
        setRecords(requests||[]);
      }else{
        await read();if(!alive.current)return;
        const pending=messages.get(recordId);if(pending){setNotice({area:'start',text:pending,error:true});messages.delete(recordId);}
      }
    }
    void load().catch(e=>{if(!signal.aborted)setError(errorText(e));});
    return()=>{alive.current=false;controller.abort();reads.current.cancel();};
  },[recordId,handoffId,read]);
  const running=!!row?.task_id&&!finished(row?.task_state);
  const updating=['BUILDING','INSTALLING','ROLLING_BACK'].includes(update?.state||'');
  const editable=row?.resolution==='open'&&!running&&!updating&&['REPORTED','DRAFT','REVIEWED','REVERTED'].includes(row.state);
  const canStart=editable&&(!row.task_id||row.task_state==='COMPLETED');
  const needProjects=canStart&&row.state==='REPORTED'&&core.identity()?.channel==='release';
  const needPartner=!recordId||(canStart&&!row.task_id);
  useEffect(()=>{
    if(!needProjects)return;
    const controller=new AbortController(),{signal}=controller;
    async function load(){
      let cursor='';const registered:{id:string;name:string}[]=[];
      do{const v=await core.request<{projects:typeof registered;has_more:boolean;cursor:string}>('v2/projects?limit=200&cursor='+encodeURIComponent(cursor),{signal});
        registered.push(...v.projects);cursor=v.has_more?v.cursor:'';}while(!signal.aborted&&cursor);
      if(!signal.aborted)setProjects(registered);
    }
    void load().catch(e=>{if(!signal.aborted)setError(errorText(e));});
    return()=>controller.abort();
  },[needProjects]);
  useEffect(()=>{
    if(!needPartner)return;
    const controller=new AbortController(),{signal}=controller;
    setCatalogReady(false);
    void core.request<{connections:Connection[]}>('v1/execution-resources',{signal}).then(v=>{
      if(signal.aborted)return;
      const options=(v.connections||[]).filter(c=>c.available&&c.turn_models?.length).flatMap(c=>c.turn_models!.map(m=>({
        id:JSON.stringify([c.id,m.id]),provider:c.provider,model:m.id,connection_id:c.id,connection_revision:String(c.revision),
        label:modelName(m.id,m.name),connectionLabel:c.name,preferred:c.model===m.id})));
      setChoices(options);const preferred=v.connections?.find(c=>c.available&&c.turn_models?.length&&c.provider==='codex')||v.connections?.find(c=>c.available&&c.turn_models?.length);
      setChoice((options.find(o=>o.connection_id===preferred?.id&&o.model===preferred?.model)||options.find(o=>o.connection_id===preferred?.id)||options[0])?.id||'');
    }).catch(e=>{if(!signal.aborted)setError(errorText(e));}).finally(()=>{if(!signal.aborted)setCatalogReady(true);});
    return()=>controller.abort();
  },[needPartner]);
  useEffect(()=>{
    if(busy||!running&&!updating)return;
    let stopped=false,timer:ReturnType<typeof setTimeout>;
    const poll=async()=>{try{await read();if(!stopped)setError('');}catch(e){if(!stopped)setError(errorText(e));}if(!stopped)timer=setTimeout(poll,2500);};
    timer=setTimeout(poll,1800);return()=>{stopped=true;clearTimeout(timer);};
  },[read,running,updating,busy]);
  async function act(area:ActionArea,fn:()=>Promise<unknown>,pending='',done=''){
    if(acting.current)return;acting.current=true;setError('');setBusy(true);
    setNotice(pending?{area,text:pending}:undefined);
    let result:Notice|undefined;
    try{
      const response=await fn();
      const text=typeof response==='string'?response:done;
      if(text)result={area,text};
    }catch(e){
      result={area,error:true,text:errorText(e)};
      if(alive.current)setNotice(result);
    }
    if(recordId&&alive.current){
      // A failed read does not invalidate a command receipt or allow a repeat.
      try{await read();}
      catch(e){
        if(alive.current)setNeedsRefresh(true);
        result={area,error:true,text:[result?.text,'状态更新失败。',errorText(e)].filter(Boolean).join(' ')};
      }
    }
    acting.current=false;
    if(alive.current){setBusy(false);setNotice(result);}
  }
  const command=(kind:string,payload:object)=>core.command('maintenance.'+kind,{request_id:recordId,...payload},undefined,recordId);
  async function start(id:string,current?:RecordRow){
    if(!current||current.state==='REPORTED')await core.command('maintenance.prepare',{request_id:id,source_project_id:source},undefined,id);
    if(!selected&&!current?.task_id)throw Error('已保存维护记录。请在「伙伴连接」接通维护伙伴，再开始诊断。');
    const key=current?.task_id?noteKey(current):undefined;
    const model=selected?{provider:selected.provider,model:selected.model,connection_id:selected.connection_id,connection_revision:selected.connection_revision}:{};
    await core.command('repair-center.start',{request_id:id,expected_turn:current?.turn||0,...model,note:current?.task_id?note:''},undefined,id);
    if(key&&notes.get(key)===note)notes.delete(key);
    if(alive.current)setNote('');
  }
  async function file(){
    const id=stableId.current;
    const payload={request:request.trim(),source_label:handoff?.source_label||'',source_route:handoff?.source_route||''};
    if(upgrade)await core.command('maintenance.propose',{...payload,acceptance:acceptance.trim()},id,id);
    else await core.command('maintenance.report',payload,id,id);
    if(selected){try{await start(id);}catch(e){messages.set(id,errorText(e));}}
    if(alive.current)location.hash='#maintenance/'+id;
  }
  async function verify(){
    if(!row)return;
    let digest=row.digest;
    if(row.state==='DRAFT'||row.state==='REVERTED'){
      const op=await command('review',{});digest=op.receipt.digest;
    }
    if(row.state!=='APPLIED')await command('apply',{digest});
    await command('build',{digest});
  }
  const owner=recordId||stableId.current;
  const uncertain=core.uncertainCommands().filter(c=>c.owner===owner||
    (row?.task_id&&c.owner===row.task_id&&['partner.approve','partner.input'].includes(c.kind)));
  const blocked=busy||needsRefresh||!!uncertain.length;
  function feedback(area:ActionArea){
    return <>
      {notice?.area===area&&<Feedback notice={notice}/>}
      {needsRefresh&&notice?.area===area&&<button disabled={busy} onClick={()=>act(area,async()=>{},'正在读取…')}>重新读取记录</button>}
      {!busy&&uncertain.map(c=>{
        const place=!recordId?'file':c.owner===row?.task_id?'partner':c.kind==='repair-center.start'||c.kind==='maintenance.prepare'?'start':c.kind==='maintenance.resolve'?'resolve':'update';
        return place===area&&<button type="button" key={c.id} onClick={()=>act(area,async()=>{
          const receipt=await core.receipt(c.id);
          if(receipt.state!=='RECORDED')return '尚未查到原操作回执，请稍后核对。';
          if(!recordId)location.hash='#maintenance/'+owner;
          return '已核对原操作回执。';
        })}>核对原操作回执</button>;
      })}
    </>;
  }
  const respond:PartnerPerform=(kind,payload,success,after)=>act('partner',async()=>{
    if(!row?.task_id||blocked)return;
    await core.command(kind,payload,undefined,row.task_id);
    if(alive.current)after?.();
    return success;
  });
  const familyChoices=choices.filter(c=>c.provider===selected?.provider);
  const models=new Map(familyChoices.map(c=>[c.model,c.label]));
  const connections=familyChoices.filter(c=>c.model===selected?.model);
  const partnerLabel=upgrade?'升级伙伴':'维护伙伴';
  // Returning to the editable copy keeps the previous build receipt, not its
  // authority to install or describe the current draft.
  const previousUpdate=!!update&&['FAILED','READY'].includes(update.state)&&
    (row?.state!=='APPLIED'||!!update.digest&&update.digest!==row.digest);
  const currentUpdate=update&&!previousUpdate&&update.state!=='NONE'?update:undefined;
  const switchAction=blocked||running||row?.state!=='APPLIED'?'':
    currentUpdate?.state==='INSTALLED'?'rollback':currentUpdate?.state==='READY'&&row.resolution==='open'?'install':'';
  const checkQuery=switchAction&&row?.digest&&currentUpdate?.digest===row.digest&&currentUpdate.build_id?
    new URLSearchParams({id:row.id,build_id:currentUpdate.build_id,digest:row.digest,action:switchAction}).toString():'';
  const refreshUpdate=()=>act('update',async()=>{},'正在核对当前记录…');
  // A rejected install reuses READY, with the install operation's old error.
  // Only a fresh readiness result may describe whether we can switch now.
  const pastInstall=update?.state==='READY'&&update.message&&update.operation_id!==update.build_id&&
    !update.message.startsWith('候选已构建');
  function choosePartner(provider:string){
    const family=choices.filter(c=>c.provider===provider);
    setChoice((family.find(c=>c.preferred)||family[0])?.id||'');
  }
  const partner=<div className="mc-partner-fields">
    <label>{partnerLabel}<select aria-label={partnerLabel} value={selected?.provider||''} disabled={busy||!choices.length}
      onChange={e=>choosePartner(e.target.value)}>
      {partnerIds.map(id=><option key={id} value={id} disabled={!choices.some(c=>c.provider===id)}>{partnerName(id)}</option>)}</select></label>
    {selected?<label>模型型号<select aria-label="模型型号" value={selected.model} disabled={busy} onChange={e=>{
      const matching=familyChoices.filter(c=>c.model===e.target.value);
      setChoice((matching.find(c=>c.connection_id===selected.connection_id)||matching[0]).id);
    }}>{Array.from(models,([id,name])=><option key={id} value={id}>{name}</option>)}</select></label>:
      <small role="status">{catalogReady?'暂无可用伙伴':'正在读取伙伴…'}</small>}
    {connections.length>1&&<label>使用连接<select aria-label="使用连接" value={choice} disabled={busy} onChange={e=>setChoice(e.target.value)}>
      {connections.map(c=><option key={c.id} value={c.id}>{c.connectionLabel}</option>)}</select></label>}
  </div>;
  return <main className="mc-page">
    <CenterHeader section={upgrade?'upgrades':'repair'}/>
    {error&&<p role="alert" className="mc-error">{error}</p>}
    {!recordId?<><div className="mc-request-mode" role="group" aria-label={upgrade?'升级申请与记录':'维护申请与记录'}>
      <button type="button" aria-pressed={!listing} disabled={busy} onClick={()=>setListing(false)}>{upgrade?'新建升级需求':'新建维护请求'}</button>
      <button type="button" aria-pressed={listing} disabled={busy} onClick={()=>setListing(true)}>{upgrade?'升级记录':'维护记录'}</button>
    </div>
    {listing?<RequestHistory records={history} query={query} search={setQuery} upgrade={upgrade} failed={!!error}/>:
    <form className="mc-card" onSubmit={e=>{e.preventDefault();if(!blocked)void act('file',file);}}>
      <h2>{upgrade?'提出升级需求':'报告问题'}</h2>{handoff&&<a href={handoff.source_route}>来自{handoff.source_label}</a>}
      <label htmlFor="wd-maint-request">{upgrade?'希望 Workdesk 增加或改变什么？':'遇到了什么问题？'}</label>
      <textarea id="wd-maint-request" rows={4} maxLength={4000} value={request} placeholder={upgrade?'例如，希望在任务结果里直接预览仪器导出的数据，并显示单位。':'描述出现问题的位置、当时的操作和看到的结果…'} onChange={e=>{edited.current=true;setRequest(e.target.value);}}/>
      {upgrade&&<details><summary>补充升级验证要求</summary><label>如何验证程序升级？<textarea rows={2} maxLength={2000} value={acceptance} onChange={e=>setAcceptance(e.target.value)}/></label></details>}
      <div className="mc-compose">{partner}<button className="mc-primary" disabled={blocked||!catalogReady||!request.trim()}>{busy?'正在登记…':selected?(upgrade?'提交并开始升级':'提交并诊断'):(upgrade?'登记升级需求':'登记问题')}</button></div>
      {feedback('file')}
    </form>}</>:row?<><section className="mc-card">
      <div className="mc-title"><h2>{upgrade?'升级需求':'问题记录'}</h2><small>{label(row.resolution)}</small></div><p className="mc-answer">{row.request}</p>
      {row.acceptance&&<div><h3>程序升级验证要求</h3><p className="mc-answer">{row.acceptance}</p></div>}
      {row.context&&<details><summary>查看参考资料</summary><pre>{JSON.stringify(row.context,null,2)}</pre></details>}
      {row.source_route&&<a href={row.source_route}>返回{row.source_label||'来源'}</a>}
      {row.task_id&&<><div className="mc-title mc-partner-title">
        <div><h3>{row.model||'维护伙伴'}</h3>
          <small role="status">{label(row.task_state||'RESERVED')}{row.run_access&&' · '+(accessLabels[row.run_access]||row.run_access)}</small></div>
        <button type="button" className="mc-history-toggle" aria-expanded={showHistory} aria-controls={showHistory?'mc-history':undefined} onClick={()=>setShowHistory(!showHistory)}>
          <ChevronRight size={15} aria-hidden="true"/>{showHistory?'收起工作过程':'查看工作过程'}
        </button></div>
        {showHistory&&<WorkHistory key={row.attempt_id||row.turn} row={row}/>}
        {row.answer&&<div className="mc-reply"><SafeMarkdown text={row.answer}/></div>}</>}
      {row.pending_run&&<section className="mc-input" aria-label="待处理请求">
        <h3>{row.pending_run.pending_requests?.some(r=>r.kind==='approval')?'待审批操作':'待补充输入'}</h3>
        <PartnerRequests key={row.pending_run.id} run={row.pending_run} blocked={blocked} perform={respond}/>
      </section>}
      {feedback('partner')}
      {editable&&!canStart&&<p role="status">上轮没有正常完成。请先查看工作过程，核对运行状态后再接续。 <a href="#settings/operations">运行与恢复</a></p>}
      {canStart&&<div className="mc-input">
        {!row.task_id?partner:<><label>补充说明<textarea rows={2} maxLength={4000} value={note} readOnly={blocked} aria-describedby="mc-note-help"
          onChange={e=>{
            const value=e.target.value,key=noteKey(row);
            if(value)notes.set(key,value);else notes.delete(key);
            setNote(value);
            if(notice?.area==='start')setNotice(undefined);
          }} placeholder="还需要伙伴检查什么？"/></label>
          <small id="mc-note-help">沿用原任务和编辑副本。若无法恢复原会话，核对上轮已完成后可另开会话接续。</small></>}
        {row.state==='REPORTED'&&projects.length>0&&<details><summary>选择对应版本的源码项目</summary><select aria-label="源码项目" value={source} onChange={e=>setSource(e.target.value)}><option value="">使用随程序提供的源码</option>
          {projects.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></details>}
        {!row.task_id&&catalogReady&&!selected&&<a href="#settings/accounts">接通维护伙伴</a>}
        <button disabled={blocked||(row.task_id?!note.trim():!catalogReady||!selected)} onClick={()=>act('start',()=>start(row.id,row),
          row.task_id?'正在提交补充说明…':'正在准备工作…',row.task_id?'补充说明已提交。':'已提交给'+partnerLabel+'。')}>{row.task_id?'发送补充说明':upgrade?'开始升级':'开始诊断'}</button></div>}
      {feedback('start')}
      {((row.task_id&&!running)||row.state==='APPLIED'||row.state==='REVIEWED'||!!row.patch)&&<div className="mc-update">
        <h3>Workdesk 程序验证与安装</h3>
        {previousUpdate&&update?.state==='FAILED'&&<details><summary>上次验证失败</summary><p>{update.message||'已保留上次验证记录。'}</p></details>}
        {pastInstall&&<details><summary>上次安装未完成</summary><p>{update.message}</p></details>}
        {currentUpdate?.state==='INSTALLED'&&currentUpdate.message&&<details><summary>查看上次操作回执</summary><p>{currentUpdate.message}</p></details>}
        {row.files&&<details><summary>{row.state==='REVERTED'?'查看上次改动':'查看改动'}</summary><pre>{row.files}</pre><pre>{row.patch}</pre></details>}
        <p role={currentUpdate?.state==='FAILED'?'alert':'status'} className={currentUpdate?.state==='FAILED'?'mc-error':undefined}>
          {currentUpdate?label(currentUpdate.state):row.state==='REVERTED'?'已返回编辑副本，保留伙伴的改动。':label(row.state)}
          {currentUpdate?.message&&!['READY','INSTALLED'].includes(currentUpdate.state)&&' · '+currentUpdate.message}</p>
        {row.resolution==='open'&&!updating&&['NONE','FAILED','ROLLED_BACK'].includes(currentUpdate?.state||'NONE')&&<>
          <small>可更新界面、核心和业务代码。{row.files?.split('\n').some(line=>line.endsWith('\ttools/check_workspace_chat.cjs'))
            ?'聊天检查脚本 check_workspace_chat.cjs 只用于核对，不随修复安装。'
            :'测试和文档只用于核对。'}其他工具、启动器和安装组件需完整发行包。</small>
          <div className="mc-actions">
            <button disabled={blocked} onClick={()=>act('update',verify,'正在核对改动并提交验证…')}>{upgrade?'验证升级':'验证修复'}</button>
            {currentUpdate?.state==='FAILED'&&row.state==='APPLIED'&&<button disabled={blocked} onClick={()=>act('update',()=>command('undo',{digest:row.digest}),'正在返回编辑副本…')}>返回编辑副本继续修复</button>}
          </div></>}
        {switchAction&&(checkQuery?<CandidateCheck key={checkQuery} query={checkQuery} install={switchAction==='install'} upgrade={upgrade}
          refresh={refreshUpdate} rebuild={()=>act('update',verify,'正在重新验证现有改动…')}
          confirm={()=>act('update',()=>command(switchAction,{digest:row.digest,build_id:currentUpdate?.build_id,confirmed:true}),'正在提交确认…')}/>:
          <><p role="alert" className="mc-error">无法核对当前候选版本，请重新检查。</p>
            <button type="button" onClick={refreshUpdate}>重新检查</button></>)}
      </div>}
      {feedback('update')}
      {!running&&!updating&&<div className="mc-actions">{(row.resolution==='open'?[['resolved',upgrade?'确认升级完成':'标记已解决'],['unresolved',upgrade?'暂未达成':'标记未解决']]:[['open','重新打开']]).map(([value,title])=>
        <button key={value} disabled={blocked} onClick={()=>act('resolve',()=>command('resolve',{resolution:value}),'正在更新记录…',value==='open'?'已重新打开。':'已'+title+'。')}>{title}</button>)}</div>}
      {feedback('resolve')}
    </section>{!upgrade&&row.resolution==='unresolved'&&<IssueFeedback id={row.id}/>}</>:!error&&<p role="status">正在读取维护记录…</p>}
  </main>;
}
