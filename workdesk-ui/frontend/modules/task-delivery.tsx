import {useEffect,useRef,useState} from 'react';
import {coreClient as core} from '../core/client';
import {partnerStateLabel,type PartnerRun} from '../core/partner-runtime';
import {WorkGoalButton} from './work-goal';
import {TaskChat,documentProposal} from './task-chat';
import {ComputerProposal} from './task-computer';
import type {Source} from './work-sources';
import {PartnerRunList} from '../core/partner-runtime';
import {ArtifactPreview} from '../core/document-tools';
import type {ComputerWindow} from './computer-window-picker';

export type Version={path:string;relative_path?:string;sha256:string;bytes:number;mime:string;source_sha256?:string;preview_page?:number};
export type Decision={decision:string;relative_path?:string;path:string;sha256:string;command_id:string;note:string};
export type Job={id:string;attempt_id:string;state:string;authorization_id:string;command_id:string;artifacts:Version[];decisions?:Decision[];checks?:{kind:string;state:string;detail:string;sha256?:string}[];error?:string};
export type ToolRequest={id:string;expires_at?:number;state:string;tool_version?:string;computer_window?:ComputerWindow;authorization_id:string;command_id:string;invocation_id?:string;attempt_id:string;run_id:string;spec_hash:string;project_id:string;task_id:string;input_files:unknown[];parameters:Record<string,unknown>;error?:string};
export type Delivery={state:string;completion?:{criteria:string;command_id:string;files?:{path:string;sha256:string}[]};guidance?:{command_id:string;note:string}};
type Task={id:string;state?:string;project_id:string;spec_hash:string;title:string;spec:{goal:string;model?:string;effort?:string;partner_connection?:{id?:string;provider?:string;revision?:string|number;permission_modes?:{id:string;name:string;description:string;supported?:boolean}[]};materials?:Record<string,unknown>;acceptance?:string;access?:string;runtime_mode?:string;plan_only?:boolean;work_mode?:string;work_scene?:string;computer_window?:ComputerWindow;scene_snapshot?:{name?:string}}};
export type Attempt={id:string;state:string;maintenance_request_id?:string;model_recovery?:boolean;stop_requested?:boolean;owner:string;session_id?:string;baseline?:{computer_window?:ComputerWindow|null};model_configuration?:{provider?:string;model?:string;effort?:string};result?:{partner_run_id?:string;partner_id?:string;answer?:string;delivery_report?:{title?:string;summary?:string;limitations?:string};native_result?:{text?:string}}};
type TaskEvent={kind:string;attempt_id:string;payload:{sources?:Source[];turn_files?:{file:string;sha256:string}[];user_message?:string;feedback_command_id?:string;human_note?:string;reason?:string;result_id?:string;chat_source?:{chat_id:string;command_id:string}}};
export type TaskDetail={task:Task;work_items?:{id:string;title:string}[];attempts:Attempt[];events?:TaskEvent[]};
const enc=encodeURIComponent;
const basename=(name:string)=>name.split(/[\\/]/).pop();

export function TaskDelivery({detail,run,speaker,projectName,onRunChange}:{detail:TaskDetail;run:PartnerRun;speaker:string;projectName?:string;onRunChange:()=>Promise<void>}){
  const {task,attempts}=detail,attempt=attempts.at(-1)!;
  const [jobs,setJobs]=useState<Job[]>([]),[requests,setRequests]=useState<ToolRequest[]>([]),[info,setInfo]=useState<Delivery|null>(null);
  const [refresh,setRefresh]=useState(0),[busy,setBusy]=useState(false),[error,setError]=useState(''),[loadError,setLoadError]=useState(''),[pending,setPending]=useState(core.uncertainCommands(task.id));
  const [note,setNote]=useState('');
  const [preview,setPreview]=useState<{job:string;file:Version}|null>(null);
  const [limit,setLimit]=useState(20),[more,setMore]=useState(false);
  const [showDetails,setShowDetails]=useState(false);
  const dialog=useRef<HTMLDialogElement>(null);
  useEffect(()=>{if(showDetails)dialog.current?.showModal();},[showDetails]);
  const command=(kind:string,payload:Record<string,unknown>,id?:string)=>core.command(kind,payload,id,task.id);
  const alive=useRef(true),lock=useRef(false);
  useEffect(()=>{alive.current=true;return()=>{alive.current=false;};},[]);
  const turnEnded=attempt?.state==='COMPLETED'&&run.state==='COMPLETED'&&run.local_exit_confirmed===true;
  useEffect(()=>{
    const ctl=new AbortController();let timer:ReturnType<typeof setTimeout>;
    const query=new URLSearchParams({task_id:task.id,project_id:task.project_id,tool_version:'document/1',limit:String(limit)});
    async function read(){
      try{
        const options={signal:ctl.signal};
        const [history,proposals,delivery]=await Promise.all([
          core.request<{jobs:Job[];has_more:boolean}>('v2/jobs?'+query,options),
          core.request<{requests:ToolRequest[]}>('v2/document-requests?task_id='+enc(task.id),options),
          core.request<Delivery>('v2/work-delivery?task_id='+enc(task.id),options),
        ]);
        if(ctl.signal.aborted)return;
        setJobs(history.jobs);setMore(history.has_more);setRequests(proposals.requests);setInfo(delivery);setLoadError('');
      }catch(e){if(!ctl.signal.aborted)setLoadError(e instanceof Error?e.message:'任务交付记录读取失败');}
      if(!ctl.signal.aborted&&!turnEnded)timer=setTimeout(read,1800);
    }
    void read();return()=>{ctl.abort();clearTimeout(timer);};
  },[task.id,task.project_id,refresh,turnEnded,limit]);
  async function act(fn:()=>Promise<void>,recovery=false){
    if(lock.current||(!recovery&&core.uncertainCommands(task.id).length))return;lock.current=true;setBusy(true);setError('');
    try{await fn();}catch(e){if(alive.current)setError(e instanceof Error?e.message:'操作失败，请核对原命令');}
    finally{lock.current=false;if(alive.current){setPending(core.uncertainCommands(task.id));setBusy(false);setRefresh(x=>x+1);}}
  }
  const blocked=busy||pending.length>0||!!loadError||!info;
  const scope={task_id:task.id,attempt_id:attempt?.id,spec_hash:task.spec_hash,run_id:run.id};
  function continueTurn(goal:string,extras:Record<string,unknown>={}){
    void act(async()=>{await command('independent.send',{task_id:task.id,attempt_id:attempt.id,owner:attempt.owner,goal,...extras});if(alive.current)location.reload();});
  }
  const liveRun=run as PartnerRun&{parent_attempt_id?:string;parent_spec_hash?:string;stop_requested?:boolean};
  const live=!!attempt&&!attempt.stop_requested&&!liveRun.stop_requested&&
    ['SEND_INTENT','RUNNING','WAITING_INPUT','WAITING_APPROVAL'].includes(attempt.state)&&
    ['QUEUED','STARTING','RUNNING','WAITING_INPUT','WAITING_APPROVAL'].includes(run.state)&&
    !['PAUSED','CANCELLED','HANDED_OFF'].includes(task.state||'')&&
    (!attempt.result?.partner_run_id||attempt.result.partner_run_id===run.id)&&
    (!run.parent_task_id||run.parent_task_id===task.id)&&
    (!liveRun.parent_attempt_id||liveRun.parent_attempt_id===attempt.id)&&
    (!liveRun.parent_spec_hash||liveRun.parent_spec_hash===task.spec_hash);
  const canRespond=(r:ToolRequest)=>live&&r.task_id===task.id&&r.project_id===task.project_id&&r.spec_hash===task.spec_hash&&
    r.attempt_id===attempt.id&&r.run_id===run.id&&['PENDING','AUTHORIZED'].includes(r.state)&&
    (!r.expires_at||r.expires_at>Date.now()/1000);
  const pendingOperations=requests.filter(canRespond);
  async function approve(r:ToolRequest){
    if(!canRespond(r))throw Error('此操作已不属于当前运行，请刷新。');
    if(r.state==='PENDING')await command('tool.authorize',{request_id:r.id,project_id:r.project_id,task_id:r.task_id,attempt_id:r.attempt_id,spec_hash:r.spec_hash,input_files:r.input_files??[],parameters:r.parameters,tool_version:r.tool_version||'document/1',confirm:true},r.authorization_id);
    await command('tool.run',{authorization_id:r.authorization_id},r.command_id);
  }
  const stateName=partnerStateLabel(run.state);
  const guidance=info?.guidance;
  const controls = async(kind:string,payload:Record<string,unknown>,_success:string,after?:()=>void)=>{
    await act(async()=>{await command(kind==='partner.stop'?'task.stop':kind,
      kind==='partner.stop'?{task_id:task.id,attempt_id:attempt.id,owner:attempt.owner}:payload);after?.();await onRunChange();});
  };
  const latest=attempt.result;
  const capture=detail.events?.filter(e=>e.attempt_id===attempt.id&&['work_result_capture_pending','work_result_captured'].includes(e.kind)).at(-1);
  const resultText=latest?.delivery_report?.summary||latest?.answer||latest?.native_result?.text||run.output||run.work_label?.summary;
  const filePage='#resources/library?'+new URLSearchParams({project_id:task.project_id,versions:'1'});
  const requestLabel=(r:ToolRequest)=>r.tool_version==='computer/1'?(r.parameters.action==='desktop.select'?'选择目标窗口':'窗口操作'):'文档操作';
  function requestRecord(r:ToolRequest,actionable=false){
    const select=r.tool_version==='computer/1'&&r.parameters.action==='desktop.select';
    const label=actionable?(r.state==='AUTHORIZED'?'已授权，等待执行':'等待确认'):(
      ['PENDING','AUTHORIZED'].includes(r.state)?'已失效':r.state==='SELECTED'?'已选择':partnerStateLabel(r.state));
    return <details key={r.id} open={actionable||undefined}>
      <summary>{requestLabel(r)} · {label}</summary>
      {r.tool_version==='computer/1'?<ComputerProposal parameters={r.parameters}
        target={r.computer_window} entries={[]}/>:documentProposal(r)}
      {r.error&&<p>{r.error}</p>}
      {actionable&&<div className="wd-partners-actions">{select?<button disabled={blocked} onClick={()=>dialog.current?.close()}>返回对话选择窗口</button>:
        <button disabled={blocked} onClick={()=>void act(()=>approve(r))}>{r.state==='PENDING'?'确认本次参数并执行':'执行已授权请求'}</button>}
        {r.state==='PENDING'&&<button disabled={blocked} onClick={()=>void act(async()=>{
          if(!canRespond(r))throw Error('请刷新后查看当前请求。');
          await command('document.reject',{request_id:r.id});await onRunChange();
        })}>拒绝本次请求</button>}</div>}
      <details><summary>诊断信息</summary><p>运行 {r.run_id} · 尝试 {r.attempt_id}</p>
        <p>请求 {r.id} · 授权 {r.authorization_id} · 执行命令 {r.command_id} · 作业 {r.invocation_id||'尚未派发'}</p>
        {r.computer_window&&<p>HWND {r.computer_window.hwnd}</p>}
      </details>
    </details>;
  }
  function jobRecord(j:Job,index:number){
    const title=basename(j.artifacts?.[0]?.path||'')||'文档处理 '+(index+1);
    return <article key={j.id}><details><summary>{title} · {partnerStateLabel(j.state)}</summary>
      <a target="_blank" rel="noreferrer" href={'api/v2/jobs/'+enc(j.id)+'/log'}>查看作业日志</a>
      {j.error&&<p>{j.error}</p>}{j.checks?.map((c,i)=><p key={i}>{c.kind} · {c.state} · {c.detail}</p>)}
      <details><summary>诊断信息</summary><p>作业 {j.id} · 尝试 {j.attempt_id} · 授权 {j.authorization_id} · 执行命令 {j.command_id}</p></details>
      {!!j.decisions?.length&&<details><summary>历史处理记录</summary>{j.decisions.map((record,i)=><p key={i}>
          {basename(record.relative_path||record.path||'文件')} · {record.decision==='accept'?'当时已接受':'当时已退回'}{record.note&&' · '+record.note}
      </p>)}</details>}
      {j.artifacts?.map(f=><div key={f.path}>
        <strong>{basename(f.path)}</strong>
        <a download href={'api/v2/jobs/'+enc(j.id)+'/artifact?'+new URLSearchParams({path:f.path,download:'1'})}>下载文件</a>{' '}
        {/^(text\/|application\/(pdf|json)|image\/(png|jpeg))/.test(f.mime)&&<button onClick={()=>setPreview({job:j.id,file:f})}>预览</button>}
      </div>)}</details></article>;
  }
  const known=new Set(attempts.map(a=>a.id));
  const unmatched=jobs.filter(j=>!known.has(j.attempt_id));
  const orphanRequests=requests.filter(r=>!known.has(r.attempt_id));
  return <TaskChat key={task.id+attempt.id} {...{detail,run,jobs,requests,pendingOperations,info,speaker,projectName,turnEnded,blocked,busy,act,command,approve,pending}}
    refreshKey={refresh} error={error||loadError} onRunChange={onRunChange} onRefresh={()=>setRefresh(x=>x+1)} onDetails={()=>setShowDetails(true)}
    renderDetails={showDetails?(files,openFile)=><dialog ref={dialog} className="wd-task-dialog" aria-label="任务详情" onClose={()=>setShowDetails(false)}>
    <button className="wd-close-detail" onClick={()=>dialog.current?.close()}>返回对话</button>
    <section className="wd-partner-work-history wd-task-delivery" aria-label="单任务交付">
    <h2>本轮交付</h2>
    <p>{[projectName,speaker,'第 '+attempts.length+' 轮',stateName].filter(Boolean).join(' · ')}</p>
    {resultText&&<p style={{whiteSpace:'pre-wrap'}}>{resultText}</p>}
    {latest?.delivery_report?.limitations&&<p>{latest.delivery_report.limitations}</p>}
    {files.map(file=><button key={file.outputKey+'/'+file.path} title={file.path}
      onClick={()=>{dialog.current?.close();openFile(file);}}>{file.name}</button>)}
    {!files.length&&!resultText&&<p>{turnEnded?'本轮没有可显示的交付。':'尚未收到本轮交付。'}</p>}
    {capture?.kind==='work_result_capture_pending'&&<p role="status">交付文件未核实 · {capture.payload.reason||'等待工作端返回'}</p>}
    {error&&<p role="alert">{error}</p>}{loadError&&<p role="alert">{loadError}</p>}
    {pending.map((c,i)=><button key={c.id} disabled={busy} onClick={()=>void act(async()=>{const receipt=await core.receipt(c.id);if(receipt.state!=='RECORDED')throw Error('原回执仍待核对。');},true)}>核对原命令 {i+1}</button>)}
    {pendingOperations.map(r=>requestRecord(r,true))}
    {jobs.filter(j=>['RUNNING','QUEUED'].includes(j.state)).map(j=><button key={j.id} disabled={blocked}
      onClick={()=>void act(async()=>{await command('tool.cancel',{invocation_id:j.id});})}>停止此作业 · {basename(j.artifacts?.[0]?.path||'文档处理')}</button>)}
    <details open={!!run.pending_requests?.length||undefined}><summary>本轮原生运行与请求</summary>
      <PartnerRunList runs={[{...run,output:undefined,work_label:undefined}]} busy={busy} blocked={blocked} perform={controls}/>
    </details>
    <div className="wd-partners-actions">
      <WorkGoalButton taskId={task.id}/><a href={filePage}>项目交付文件</a><a href={'#control/task/'+enc(task.id)}>运行与恢复</a>
      <button onClick={()=>setRefresh(x=>x+1)}>刷新交付记录</button>
    </div>
    <details open={Boolean(guidance?.note||note)}><summary>补充要求</summary>{guidance?.note&&<p>已排队，待下一回合发送 · {guidance.note} <button disabled={blocked} onClick={()=>void act(async()=>{await command('work.guidance',{...scope,previous:guidance.command_id,note:''});})}>撤回</button></p>}
    <textarea aria-label="下一回合补充要求" value={note} onChange={e=>setNote(e.target.value)}/>
    {turnEnded&&<button disabled={blocked||!(note.trim()||guidance?.note)} onClick={()=>continueTurn(note.trim()||'请继续处理补充要求。',guidance?.note?{guidance_command_id:guidance.command_id}:{})}>在原会话发送</button>}
    <button disabled={blocked||!note.trim()} onClick={()=>void act(async()=>{await command('work.guidance',{...scope,previous:guidance?.command_id||'',note});if(alive.current)setNote('');})}>保存为下一回合要求</button></details>
    {detail.work_items?.map(item=><a key={item.id} href={'#work-items/item/'+enc(item.id)+'/from-work/'+enc(task.id)}>
      返回任务 · {item.title}
    </a>)}
    <details><summary>原委托与材料</summary><p style={{whiteSpace:'pre-wrap'}}>{task.spec.goal}</p>
      {detail.events?.filter(e=>e.kind==='file_selection_delivery_verified'&&e.payload.chat_source?.chat_id).map(e=>
        <p key={e.payload.chat_source!.command_id}><a href={'#chat/'+enc(e.payload.chat_source!.chat_id)}>返回交接材料的 Chat</a></p>)}
      <details><summary>诊断信息</summary><p>项目 {task.project_id} · 任务 {task.id} · 规格 {task.spec_hash}</p>
        <pre>{JSON.stringify(task.spec.materials||{},null,2)}</pre>
        {pending.map(c=><p key={c.id}>待核对命令 {c.id}</p>)}
      </details>
    </details>
    <details><summary>历次尝试与工具回执 · {attempts.length} 轮</summary>
      {attempts.map((a,i)=><details key={a.id}><summary>第 {i+1} 轮 · {partnerStateLabel(a.state)}</summary>
        {a.result?.partner_run_id&&<a href={'#work/partners/run/'+enc(a.result.partner_run_id)}>查看原运行</a>}
        {detail.events?.filter(e=>e.attempt_id===a.id&&['work_result_captured','work_result_capture_pending'].includes(e.kind))
          .map((e,index)=><p key={index}>{e.kind==='work_result_captured'?'已保存回复记录':'交付文件未核实 · '+(e.payload.reason||'等待工作端返回')}</p>)}
        {requests.filter(r=>r.attempt_id===a.id&&!pendingOperations.includes(r)).map(r=>requestRecord(r))}
        {jobs.filter(j=>j.attempt_id===a.id).map(jobRecord)}
        <details><summary>诊断信息</summary><p>尝试 {a.id} · 会话 {a.session_id||'等待登记'}</p></details>
      </details>)}
      {!!(unmatched.length||orphanRequests.length)&&<details><summary>未关联轮次的记录</summary>
        {orphanRequests.map(r=>requestRecord(r))}{unmatched.map(jobRecord)}</details>}
      {more&&limit<200&&<button onClick={()=>setLimit(x=>Math.min(x+30,200))}>更多作业</button>}
    </details>
    {preview&&<ArtifactPreview job={preview.job} file={preview.file} onClose={()=>setPreview(null)}/>}
  </section></dialog>:undefined}/>;
}
