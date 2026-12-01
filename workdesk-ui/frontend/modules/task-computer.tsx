import {useEffect,useRef,useState} from 'react';
import {coreClient as core} from '../core/client';
import {ComputerWindowPicker,windowIdentity,type ComputerWindow} from './computer-window-picker';

type Control={control_hwnd:number;control_id:number;class_name:string;actions:string[];name?:string;label?:string};
type ButtonState={name?:string;enabled?:boolean;checked?:number};
type Receipt={action:string;work_surface:boolean;target:{title:string};control?:Control;controls?:Control[];
  inspect_job_id?:string;value?:string;requested?:string;before?:string|ButtonState;after?:string|ButtonState;verified?:boolean;summary?:string};
type Artifact={path:string;sha256:string};
type Job={id:string;attempt_id:string;state:string;action:string;work_surface?:boolean;error?:string;
  command_id:string;authorization_id:string;artifacts:Artifact[]};
type Entry={job:Job;file?:Artifact;receipt?:Receipt};
type Command=(kind:string,payload:Record<string,unknown>,id?:string)=>ReturnType<typeof core.command>;
type Props={project:string;task:string;attempt:string;specHash:string;window?:ComputerWindow;entries:Entry[];editable:boolean;blocked:boolean;
  onRefresh:()=>void;act:(fn:()=>Promise<void>)=>Promise<void>;command:Command};
const active=(job:Job)=>['QUEUED','RUNNING','STOP_REQUESTED'].includes(job.state);
const states:Record<string,string>={QUEUED:'排队中',RUNNING:'执行中',STOP_REQUESTED:'正在停止',COMPLETED:'已完成',
  FAILED:'失败',CANCELLED:'已取消',OUTCOME_UNKNOWN:'操作结果待核对',ORPHANED_UNKNOWN:'重启后待核对',STOP_UNKNOWN:'停止待核对'};
const actions:Record<string,string>={'desktop.inspect':'检查窗口控件','desktop.view':'查看窗口图像','desktop.read':'读取文字','desktop.set':'填写文字','desktop.click':'点击按钮'};

export function useComputerHistory(project:string,task:string,enabled:boolean,refresh:number){
  const [entries,setEntries]=useState<Entry[]>([]),[error,setError]=useState(''),[loaded,setLoaded]=useState('');
  const [revision,bump]=useState(0);
  const cache=useRef(new Map<string,Receipt>());
  const scope=JSON.stringify([project,task,refresh,revision]);
  useEffect(()=>{cache.current.clear();},[project,task]);
  useEffect(()=>{
    if(!enabled)return;
    const ctrl=new AbortController(),options={signal:ctrl.signal};
    let timer:ReturnType<typeof setTimeout>;
    async function load(){
      try{
        const query=new URLSearchParams({project_id:project,task_id:task,tool_version:'computer/1',limit:'100'});
        const jobs:Job[]=[];
        let more:boolean;
        do{
          const page=await core.request<{jobs:Job[];has_more:boolean;cursor:string}>('v2/jobs?'+query,options);
          jobs.push(...page.jobs.filter(job=>job.work_surface));
          more=page.has_more;
          query.set('cursor',page.cursor);
        }while(more&&!ctrl.signal.aborted);
        const rows=await Promise.all([...new Map(jobs.map(job=>[job.id,job])).values()].map(async(job):Promise<Entry>=>{
          const file=job.artifacts?.find(f=>f.path.replaceAll('\\','/').split('/').pop()==='surface-receipt.json');
          if(!file||job.state!=='COMPLETED')return {job};
          const key=job.id+'|'+file.sha256;
          let receipt=cache.current.get(key);
          if(!receipt){
            const data=await core.request<Receipt>('v2/jobs/'+encodeURIComponent(job.id)+'/artifact?'+new URLSearchParams({path:file.path,download:'1'}),options);
            if(data.work_surface!==true||data.action!==job.action||typeof data.target?.title!=='string')throw Error('电脑操作回执与作业不符。');
            receipt=data;
            if(!ctrl.signal.aborted)cache.current.set(key,data);
          }
          return {job,file,receipt};
        }));
        if(ctrl.signal.aborted)return;
        setEntries(rows);setError('');setLoaded(scope);
        if(jobs.some(active))timer=setTimeout(load,700);
      }catch(e){if(!ctrl.signal.aborted){setLoaded('');setError(e instanceof Error?e.message:'电脑操作记录读取失败。');}}
    }
    void load();return()=>{ctrl.abort();clearTimeout(timer);};
  },[enabled,project,task,scope]);
  return {entries,ready:loaded===scope&&!error,error,refresh:()=>bump(n=>n+1)};
}

function controlName(c:Control){return (c.label||c.name||c.class_name)+' · '+c.control_id+' · HWND '+c.control_hwnd;}
function valueLabel(value:string){return value===''?'（空文本）':value;}

export function WindowSelectionRequest({disabled,onConfirm,onReject,triggerRef}:{disabled:boolean;onConfirm:(win:ComputerWindow)=>void;onReject:()=>void;triggerRef?:React.RefObject<HTMLButtonElement|null>}){
  const [choice,setChoice]=useState<ComputerWindow>();
  return <div className="wd-computer-turn" aria-label="回合内选择窗口"><strong>工作端请求选择目标窗口</strong>
    <p>选择本轮要操作的窗口。后续读取、填写或点击会另行请求确认。</p>
    <ComputerWindowPicker value={choice} onChange={setChoice} disabled={disabled} triggerRef={triggerRef}/>
    {choice&&<small>{windowIdentity(choice)}</small>}
    <button type="button" disabled={disabled||!choice} onClick={()=>choice&&onConfirm(choice)}>确认使用此窗口</button>
    <button type="button" disabled={disabled} onClick={onReject}>拒绝</button>
  </div>;
}

export function ComputerProposal({parameters:p,target,entries}:{parameters:Record<string,unknown>;target?:ComputerWindow;entries:Entry[]}){
  const inspection=entries.find(e=>e.job.id===p.inspect_job_id)?.receipt;
  const read=entries.find(e=>e.job.id===p.read_job_id)?.receipt;
  const control=read?.control||inspection?.controls?.find(c=>c.control_hwnd===p.control_hwnd&&c.control_id===p.control_id);
  return <div className="wd-computer-turn"><strong>请求{actions[String(p.action)]||'执行窗口操作'}</strong>
    {target&&<p>{target.title} · {windowIdentity(target)}</p>}
    {control?<p>控件 · {controlName(control)}</p>:typeof p.control_hwnd==='number'&&<p>控件 {String(p.control_id)} · HWND {p.control_hwnd}</p>}
    {p.action==='desktop.click'&&typeof p.expected_name==='string'&&<p>将点击「{p.expected_name}」。</p>}
    {p.action==='desktop.read'&&<p>将把所选控件的文字返回给当前工作端。</p>}
    {p.action==='desktop.view'&&<p>将把此窗口的图像返回给当前工作端。</p>}
    {p.action==='desktop.set'&&typeof p.text==='string'&&<dl>{typeof read?.value==='string'&&<><dt>原值</dt><dd>{valueLabel(read.value)}</dd></>}<dt>新值</dt><dd>{valueLabel(p.text)}</dd></dl>}
    <details><summary>本次操作内容</summary><pre>{JSON.stringify(p,null,2)}</pre></details>
  </div>;
}

export function ComputerTurn(p:Props){
  const [picked,setPicked]=useState<ComputerWindow>(),[choice,setChoice]=useState(''),[value,setValue]=useState('');
  const target=p.window||picked;
  const alive=useRef(true);
  useEffect(()=>{alive.current=true;return()=>{alive.current=false;};},[]);
  const latest=p.entries[0];
  const inspected=latest?.job.action==='desktop.inspect'?latest:p.entries.find(e=>e.job.id===latest?.receipt?.inspect_job_id);
  const controls=inspected?.receipt?.controls?.filter(c=>c.actions.includes('desktop.read')||c.actions.includes('desktop.click'))||[];
  const read=latest?.job.action==='desktop.read'&&latest.job.state==='COMPLETED'?latest:undefined;
  const selected=controls.find(c=>String(c.control_hwnd)===(choice||String(read?.receipt?.control?.control_hwnd||'')));
  const matched=!!selected&&selected.control_hwnd===read?.receipt?.control?.control_hwnd&&typeof read.receipt.value==='string';
  const running=p.entries.some(e=>active(e.job));
  const uncertain=p.entries.find(e=>e.job.state.includes('UNKNOWN'));
  const locked=p.blocked||running||!!uncertain;
  const windowTitle=inspected?.receipt?.target.title;
  function run(action:string,parameters:Record<string,unknown>){
    if(locked||!p.editable)return;
    void p.act(async()=>{
      const grant=await p.command('tool.authorize',{project_id:p.project,task_id:p.task,attempt_id:p.attempt,spec_hash:p.specHash,
        tool_version:'computer/1',confirm:true,input_files:[],parameters:{work_surface:true,action,...parameters}});
      const authorization=(grant.receipt as {authorization_id?:string})?.authorization_id;
      if(!authorization)throw Error('本次授权缺少回执。');
      if(!alive.current)return;
      const job=await p.command('tool.run',{authorization_id:authorization});
      if(!(job.receipt as {invocation_id?:string})?.invocation_id)throw Error('本次执行缺少作业编号，请核对原操作。');
      if(alive.current){setValue('');setChoice('');}
    });
  }
  if(!p.editable&&!p.entries.length)return null;
  return <section className="wd-computer-turn" aria-label="本轮电脑操作">
    {p.entries.slice().reverse().map(({job,receipt})=><article key={job.id} data-computer-job={job.id} data-state={job.state}>
      <strong>{actions[job.action]||job.action} · {states[job.state]||job.state}</strong>
      {receipt&&<span> · {receipt.target.title}</span>}
      {receipt?.action==='desktop.inspect'&&<p>已识别 {receipt.controls?.length||0} 个可操作控件。</p>}
      {receipt?.action==='desktop.view'&&job.artifacts.filter(f=>f.path.replaceAll('\\','/').split('/').pop()==='window.png').map(f=><details key={f.path}><summary>查看本次窗口图像</summary>
        <img loading="lazy" style={{maxWidth:'100%'}} alt={'窗口回执 · '+receipt.target.title} src={'api/v2/jobs/'+encodeURIComponent(job.id)+'/artifact?'+new URLSearchParams({path:f.path,download:'1'})}/></details>)}
      {receipt?.action==='desktop.click'&&<p>{receipt.summary||'已派发点击'}{receipt.control&&' · '+controlName(receipt.control)}</p>}
      {receipt?.action==='desktop.read'&&typeof receipt.value==='string'&&<p>当前值 <samp>{valueLabel(receipt.value)}</samp></p>}
      {receipt?.action==='desktop.set'&&<><p>{receipt.verified===true&&receipt.after===receipt.requested?'已核对填写结果':'填写结果待核对'}{receipt.control&&' · '+controlName(receipt.control)}</p>
        <dl><dt>操作前</dt><dd>{typeof receipt.before==='string'?valueLabel(receipt.before):'缺少记录'}</dd><dt>操作后</dt><dd>{typeof receipt.after==='string'?valueLabel(receipt.after):'缺少回读'}</dd></dl></>}
      {job.error&&<p role="alert">{job.error}</p>}
      <details><summary>执行记录</summary><p>作业 {job.id}</p><p>命令 {job.command_id}</p><p>授权 {job.authorization_id}</p></details>
    </article>)}
    {p.editable&&<>{p.window&&<p>目标窗口 · {p.window.title}</p>}<details><summary>手动操作窗口</summary><fieldset disabled={locked}>
      {!p.window&&<ComputerWindowPicker value={picked} onChange={win=>{setPicked(win);setChoice('');setValue('');}} disabled={locked}/>}
      <button type="button" disabled={!target} onClick={()=>target&&run('desktop.inspect',{window_title:target.title,target})}>检查此窗口</button>
      {inspected?.receipt&&(!picked||inspected.receipt.target.title===picked.title&&('hwnd' in inspected.receipt.target&&inspected.receipt.target.hwnd===picked.hwnd))&&<div>
        <p>已检查窗口 · {windowTitle}</p>
        <button type="button" onClick={()=>run('desktop.view',{inspect_job_id:inspected.job.id,inspect_sha256:inspected.file?.sha256})}>查看窗口图像</button>
        {controls.length?<><label>目标控件<select value={selected?String(selected.control_hwnd):''} onChange={e=>{setChoice(e.target.value);setValue('');}}>
          <option value="" disabled>选择控件</option>{controls.map(c=><option key={c.control_hwnd} value={String(c.control_hwnd)}>{controlName(c)}</option>)}</select></label>
          {selected?.actions.includes('desktop.read')&&<button type="button" onClick={()=>run('desktop.read',{inspect_job_id:inspected.job.id,inspect_sha256:inspected.file?.sha256,
            control_hwnd:selected.control_hwnd,control_id:selected.control_id})}>读取当前值</button>}
          {selected?.actions.includes('desktop.click')&&<button type="button" onClick={()=>run('desktop.click',{inspect_job_id:inspected.job.id,inspect_sha256:inspected.file?.sha256,
            control_hwnd:selected.control_hwnd,control_id:selected.control_id,expected_name:selected.name})}>确认点击「{selected.name}」</button>}</>:<p>此窗口没有支持的文字控件或按钮。</p>}
      {matched&&selected?.actions.includes('desktop.set')&&read?.receipt&&<div><label>新值<textarea value={value} onChange={e=>setValue(e.target.value)}/></label>
        <p>将填写「{windowTitle}」的 {controlName(selected!)}。</p>
        <dl><dt>从</dt><dd>{valueLabel(read.receipt.value!)}</dd><dt>改为</dt><dd>{valueLabel(value)}</dd></dl>
        <button type="button" disabled={value===read.receipt.value} onClick={()=>run('desktop.set',{inspect_job_id:inspected?.job.id,inspect_sha256:inspected?.file?.sha256,
          read_job_id:read.job.id,read_sha256:read.file?.sha256,text:value})}>确认填写并核对</button>
      </div>}</div>}
    </fieldset></details>{uncertain&&<button type="button" onClick={p.onRefresh}>核对原作业</button>}</>}
  </section>;
}
