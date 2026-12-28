import {installedPartnerIds} from './installed-partners';
import { CreditIssueLinks } from '../core/api-credit-issue';
import { useCallback, useEffect, useRef, useState } from 'react';
import {partnerDisplayName} from '../lib/partner-labels';
import {transferUserRequest} from './maintenance-handoff';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { NativeSelect } from '../components/ui/native-select';
import { Textarea } from '../components/ui/textarea';
import { coreClient } from '../core/client';
import { PartnerRunList, partnerRunning, partnerStateLabel, type PartnerRun } from '../core/partner-runtime';
import type { PartnersSnapshot } from './partners';
import {TaskDelivery,type TaskDetail} from './task-delivery';
import './partner-work.css';

type DispatchConnection={id:string;revision:string;partner_id:string;choice_label:string;available:boolean;route:string};
type Project = {id:string;name:string;root:string};
type Receipt = {run_id?:string;task_id?:string};
const errorText=(value:unknown)=>value instanceof Error?value.message:'操作未完成，请核对当前状态。';
// Remember only an in-app route in this window. A direct link has no
// inferred task or chat, and the read-only records route always stays explicit.
let previousRun:{id:string;href:string;label:string}|undefined;
window.addEventListener('hashchange',event=>{
  const route=new URL(event.newURL).hash;
  const match=/^#work\/partners\/run\/([^/]+)/.exec(route);
  const href=new URL(event.oldURL).hash;
  if(!match){previousRun=undefined;return;}
  const id=match[1];
  if(href.startsWith('#work/partners/run/'+id+'/from-records')){
    previousRun={id,href:'#records',label:'返回对话记录'};return;
  }
  const label=href.startsWith('#workspace/')?'返回工作区':
    href.startsWith('#settings/operations')?'返回运行与恢复':href.startsWith('#settings/')?'返回设置':
    href.startsWith('#work-items/')?'返回工作记录':href.startsWith('#work/task/')?'返回工作对话':
    href==='#work/partners'?'返回伙伴工作':'';
  previousRun=label?{id,href,label}:undefined;
});
export function PartnerWork({runId,detail}: {runId?:string;detail?:TaskDetail}) {
  const task=detail?.task;
  const fromRecords=!!runId&&location.hash.endsWith('/from-records');
  const origin=fromRecords?{href:'#records',label:'返回对话记录'}:
    runId&&previousRun?.id===encodeURIComponent(runId)?previousRun:undefined;
  const owner=task?.id||(runId?'partner-run:'+runId:undefined);
  const [data,setData]=useState<PartnersSnapshot|null>(null),[projects,setProjects]=useState<Project[]>([]),[run,setRun]=useState<PartnerRun|null>(null);
  const [choices,setChoices]=useState<DispatchConnection[]>([]);
  const [connection,setConnection]=useState(''),[project,setProject]=useState(''),[prompt,setPrompt]=useState(''),[lookup,setLookup]=useState('');
  const [busy,setBusy]=useState(false),[loading,setLoading]=useState(true),[notice,setNotice]=useState(''),[error,setError]=useState('');
  const [pending,setPending]=useState(()=>coreClient.uncertainCommands(owner));
  const alive=useRef(false),lock=useRef(false),reads=useRef(coreClient.createReadScope());
  const refresh=useCallback(async()=>{
    const read=reads.current.begin();
    try {
      if(runId){
        const record=await coreClient.request<{run:PartnerRun}>('v2/partner-runs/'+encodeURIComponent(runId),{signal:read.signal});
        if(!alive.current||!read.isCurrent())return;
        if(record?.run?.id!==runId)throw Error('未找到对应的原生运行记录。');
        setRun(record.run);
      }else{
        const [snapshot,workspace]=await Promise.all([coreClient.request<PartnersSnapshot>('v2/partners',{signal:read.signal}),
          coreClient.request<{partner_connections?:{connections:DispatchConnection[]}}>('v1/workspace?view=connections',{signal:read.signal})]);
        if(!alive.current||!read.isCurrent())return;
        const installed=new Set(installedPartnerIds(snapshot));
        setChoices((workspace?.partner_connections?.connections||[]).filter(row=>row.available&&installed.has(row.partner_id)));
        setData(snapshot);
      }
      setError('');
    } catch(e){if(alive.current&&read.isCurrent())setError(errorText(e));}
    finally{if(alive.current&&read.isCurrent())setLoading(false);}
  },[runId]);
  useEffect(()=>{
    let active=true;alive.current=true;
    void(async()=>{try{await coreClient.loadIdentity();if(!active)return;setPending(coreClient.uncertainCommands(owner));if(!runId){const value=await coreClient.request<{projects:Project[]}>('v2/projects?limit=200');if(!active)return;setProjects(value.projects);}await refresh();}catch(e){if(active){setError(errorText(e));setLoading(false);}}})();
    return()=>{active=false;alive.current=false;reads.current.cancel();};
  },[refresh]);
  const recent=(data?.runs||[]).filter(item=>!item.mode||item.mode==='run');
  const projectOf=(item:PartnerRun)=>item.work_label?.project||projects.find(p=>p.id===item.project_id)?.name;
  const when=(item:PartnerRun)=>item.created?new Date(item.created*1000).toLocaleString('zh-CN',{hour12:false}):'';
  const running=run?partnerRunning(run.state):recent.some(item=>partnerRunning(item.state));
  useEffect(()=>{
    let timer:ReturnType<typeof setTimeout>|undefined;
    if(running&&!document.hidden)timer=setTimeout(()=>void refresh(),2500);
    const visible=()=>{if(document.hidden){if(timer)clearTimeout(timer);reads.current.cancel();}else void refresh();};
    document.addEventListener('visibilitychange',visible);
    return()=>{if(timer)clearTimeout(timer);document.removeEventListener('visibilitychange',visible);};
  },[data,run,running,refresh]);
  const ready=runId?!!run:!!data;
  const blocked=busy||!ready||pending.length>0;
  async function perform(kind:string,payload:Record<string,unknown>,success:string,after?:()=>void) {
    if(lock.current||busy||!ready||fromRecords||(pending.length&&!kind.endsWith('.reconcile')))return;
    if(kind==='independent.send'&&transferUserRequest(String(payload.goal||''),'独立工作'))return;
    lock.current=true;setBusy(true);setNotice('');setError('');
    try {
      const value=await coreClient.command<Receipt>(kind,payload,undefined,owner);
      if(!alive.current)return;
      setNotice(success);after?.();
      if(kind==='independent.send'&&value.receipt.task_id){location.hash='#work/task/'+encodeURIComponent(value.receipt.task_id);return;}
      await refresh();
    }catch(e){if(alive.current)setError(errorText(e));}
    finally{lock.current=false;if(alive.current){setBusy(false);setPending(coreClient.uncertainCommands(owner));}}
  }
  async function receipt(id:string){
    if(lock.current)return;lock.current=true;setBusy(true);
    try{const v=await coreClient.receipt(id);if(alive.current){setNotice(v.state==='RECORDED'?'原操作回执已找到。':'原操作仍待核对，不会自动重发。');setPending(coreClient.uncertainCommands(owner));await refresh();}}
    catch(e){if(alive.current)setError(errorText(e));}finally{lock.current=false;if(alive.current)setBusy(false);}
  }
  const selected=choices.find(row=>JSON.stringify([row.id,row.revision])===connection);
  const selectedProject=projects.find(item=>item.id===project);
  if(detail && runId && detail.task.spec.work_mode==='independent' && detail.attempts.length){
    if(!run)return <section aria-label="工作对话" role="status">{error||'正在打开对话…'} {error&&<button onClick={()=>void refresh()}>重试</button>}</section>;
    return <TaskDelivery key={detail.task.id} detail={detail} run={run} projectName={projectOf(run)}
      speaker={run.partner_id?partnerDisplayName(run.partner_id):'助手'}
      onRunChange={refresh}/>;
  }
  return <section className="wd-partners wd-partner-work" data-partner-work>
    <header className="wd-partner-work-header">
      <div><h1>{task?.title||(runId?'伙伴工作详情':'独立 Work · 伙伴连接')}</h1>
        <p className="wd-partners-note">{runId?fromRecords?'本次工作的结果、用量与工具记录。':'本次工作的原生运行与工具请求。':'选择已保存的官方工作端组合，在指定项目中工作。'}</p></div>
      <div className="wd-partners-actions">
        {runId?<Button asChild variant="outline"><a href={origin?.href||'#records'}>{origin?.label||'返回对话记录'}</a></Button>:
          <><Button asChild variant="outline"><a href="#work">返回独立 Work</a></Button><Button asChild variant="outline"><a href="#settings/accounts">账号与模型</a></Button></>}
        <Button variant="outline" disabled={busy||loading} onClick={()=>void refresh()}>刷新状态</Button>
      </div>
    </header>
    {error&&<p role="alert" className="wd-partners-error">{error}<CreditIssueLinks message={error}/></p>}{notice&&<p role="status" className="wd-partners-note">{notice}</p>}
    {!fromRecords&&pending.length>0&&<div className="wd-partners-request" role="alert"><p>有操作回执待核对。新工作暂不发送；核对不会重复执行。</p>{pending.map(item=><Button key={item.id} variant="outline" disabled={busy} onClick={()=>void receipt(item.id)}>核对原操作 · {item.id.slice(0,8)}</Button>)}</div>}
    {loading&&<p role="status">{runId?'正在读取运行…':'正在读取伙伴连接与项目…'}</p>}
    {!runId&&data&&!choices.length&&<p>暂无可用连接。 <a href="#settings/accounts">配置账号与模型</a></p>}
    {!runId&&data&&choices.length>0&&<form className="wd-partner-work-composer" onSubmit={event=>{event.preventDefault();if(selected&&selectedProject&&prompt.trim())void perform('independent.send',{provider:selected.partner_id,connection_id:selected.id,connection_revision:selected.revision,project_id:project,goal:prompt.trim()},'工作已发送至所选官方端。');}}>
      <div className="wd-partner-work-fields"><label>使用伙伴连接<NativeSelect aria-label="使用伙伴连接" value={connection} disabled={blocked} onChange={event=>setConnection(event.currentTarget.value)}><option value="">请选择已保存的连接</option>{choices.map(item=><option key={item.id} value={JSON.stringify([item.id,item.revision])}>{item.choice_label}</option>)}</NativeSelect></label>
      <label>项目<NativeSelect aria-label="伙伴工作项目" value={project} disabled={blocked} onChange={event=>setProject(event.currentTarget.value)}><option value="">请选择已登记项目</option>{projects.map(item=><option key={item.id} value={item.id}>{item.name||"未命名项目"}</option>)}</NativeSelect></label></div>
      {selectedProject&&<details className="wd-partners-note"><summary>项目文件夹位置</summary>{selectedProject.root}</details>}
      <label>工作要求<Textarea aria-label="伙伴工作要求" value={prompt} disabled={blocked} onChange={event=>setPrompt(event.currentTarget.value)} placeholder="描述本次要完成的工作…"/></label>
      {selected?.route==='api'&&<p className="wd-partners-note">使用所选 API 凭据，会产生实际费用。</p>}
      <div className="wd-partners-actions"><Button type="submit" disabled={blocked||!selected||!selectedProject||!prompt.trim()}>开始伙伴工作</Button></div>
    </form>}
    {runId&&run&&<><div className="wd-partners-actions">{fromRecords&&<>{run.parent_task_id&&<Button asChild variant="outline"><a href={'#work/task/'+encodeURIComponent(run.parent_task_id)}>打开所属工作对话</a></Button>}{!run.parent_task_id&&partnerRunning(run.state)&&<Button asChild variant="outline"><a href={'#work/partners/run/'+encodeURIComponent(run.id)}>打开原运行处理请求</a></Button>}</>}<span className="wd-partners-note">{[run.work_label?.title,projectOf(run),when(run)].filter(Boolean).join(' · ')||'运行记录'}</span></div><PartnerRunList readOnly={fromRecords} runs={[{...run,work_label:{...run.work_label,project:projectOf(run)}}]} busy={busy} blocked={blocked} perform={(kind,payload,success,after)=>{const a=detail?.attempts.at(-1);return kind==='partner.stop'&&a&&detail?.task.spec.work_mode==='independent'?perform('task.stop',{task_id:detail.task.id,attempt_id:a.id,owner:a.owner},success,after):perform(kind,payload,success,after);}} apiProviders={data?.api_providers}/></>}
    {!task&&!runId&&<section className="wd-partner-work-history"><h2>伙伴工作记录</h2>{!recent.length&&<p className="wd-partners-note">尚无伙伴工作记录。登录和本地检查不会作为工作列入。</p>}<ul>{recent.map(item=>{
      const speaker=data?.partners.find(p=>p.id===item.partner_id)?.name||item.partner_id||'伙伴';
      const heading=item.work_label?.title||projectOf(item)||'独立工作';
      const meta=[item.work_label?.title?projectOf(item):null,speaker,item.resolved_model||item.model,when(item)].filter(Boolean).join(' · ');
      return <li key={item.id}><div><a href={'#work/partners/run/'+encodeURIComponent(item.id)}>{heading}</a>
        <div className="wd-partners-note">{meta}</div>
        {item.work_label?.summary&&<div>{item.work_label.summary}</div>}
        {item.work_label?.limitations&&<div className="wd-partners-error">{item.work_label.limitations}</div>}
      </div><span>{partnerStateLabel(item.state)}</span></li>;
    })}</ul>
      <details><summary>查找指定运行</summary><form onSubmit={event=>{event.preventDefault();if(lookup.trim())location.hash='#work/partners/run/'+encodeURIComponent(lookup.trim());}}><label>按准确运行标识打开<Input aria-label="伙伴运行标识" value={lookup} onChange={event=>setLookup(event.currentTarget.value)}/></label><Button type="submit" variant="outline" disabled={!lookup.trim()}>打开原运行</Button></form></details>
    </section>}
  </section>;
}
