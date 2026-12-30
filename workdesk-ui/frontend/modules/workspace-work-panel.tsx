import {verificationLabels} from './workspace-delivery-receipt';
import {ProgressLine,WorkActivity} from './workspace-progress';
import {useEffect, useRef, useState} from 'react';
import {ArrowLeft, ClipboardList, FileText, PanelRight, Quote, X} from 'lucide-react';
import {Button} from '../components/ui/button';
import {SafeMarkdown} from '../components/safe-markdown';
import {OutputImages} from '../components/output-images';
import {coreClient} from '../core/client';
import {WorkspaceControls} from './workspace-controls';
import {modelName,partnerDisplayName as partnerName} from '../lib/partner-labels';
import {WorkspaceRunSupplement,SupplementQueue} from './workspace-run-supplement';
import {WorkspaceApprovals} from './workspace-collaboration';
import {WorkspaceAvatar} from './workspace-avatar';
import {ReplyAttachments,WorkspaceFullRecord} from './workspace-full-record';
import {WorkGoalButton} from './work-goal';
import {deliveryLines,DeliveryFiles,UnarchivedFiles} from './workspace-delivery-preview';
import {FileButton,FileSurface,FileTools} from '../components/file-actions';
import {fileSize} from '../components/file-transfer';
import {FilePreview} from './workspace-preview';
import {previewActions,WorkspaceObjectSource,type WorkspaceFilePreview,type WorkspaceObjectReference} from './workspace-file-sidebar';
import {reviewPending, restrictedMessage, type MessagePrivacy, effortLabel, quoteHref, quoteKey, roomName, stamp, workspaceHref, workState, type CapturedQuote, type Version, type View, type Work, type WorkDetail} from './workspace-chat-data';

type FileEntry = {name:string; file:string; directory:boolean;bytes?:number|null};
const clock = new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false});
const permissionSummary:Record<string,string>={workspace:'请求批准',auto:'官方自动审核',full:'完全访问权限'};
export type FileTarget = {file:string;sha256:string};
type TargetVersion = FileTarget & {bytes:number};

export function WorkspaceWorkTargets({projectId,targets,fixed,quiet,picking,onPicked,onTargets,onVersions,locating}:{
  projectId:string;targets:string[];fixed:boolean;locating?:boolean;quiet?:boolean;picking?:boolean;onPicked?:()=>void;onTargets:(files:string[])=>void;onVersions:(versions:FileTarget[])=>void;
}) {
  const [folder,setFolder]=useState('');
  const [entries,setEntries]=useState<FileEntry[]>([]);
  const [fileError,setFileError]=useState('');
  const [versions,setVersions]=useState<TargetVersion[]>([]);
  const [versionError,setVersionError]=useState('');
  const [retry,setRetry]=useState(0);
  const [reading,setReading]=useState(false);
  const [browse,setBrowse]=useState(false);
  const [slot,setSlot]=useState(0);
  const picker=useRef<HTMLDetailsElement>(null);
  const versionCallback=useRef(onVersions);
  versionCallback.current=onVersions;
  const files=targets.length||fixed?targets:[''];
  const signature=JSON.stringify(targets);
  useEffect(()=>{
    if(!browse&&!picking)return;
    setReading(true);
    const ctl=new AbortController();
    setEntries([]);setFileError('');
    coreClient.request<{files:FileEntry[]}>('v1/work-files?'+new URLSearchParams({project:projectId,folder}),{signal:ctl.signal})
      .then(result=>{if(!ctl.signal.aborted)setEntries(result.files);})
      .catch(error=>{if(!ctl.signal.aborted)setFileError(error.message);}).finally(()=>{if(!ctl.signal.aborted)setReading(false);});
    return ()=>ctl.abort();
  },[projectId,folder,browse,picking]);
  useEffect(()=>{
    const names=JSON.parse(signature) as string[];
    setVersions([]);setVersionError('');versionCallback.current([]);
    if(!names.length||names.some(name=>!name.trim()))return;
    const ctl=new AbortController();
    const timer=window.setTimeout(()=>{
      const params=new URLSearchParams({project:projectId});
      for(const name of names)params.append('file',name);
      coreClient.request<{targets:TargetVersion[]}>('v1/workspace-work-targets?'+params,{signal:ctl.signal})
        .then(result=>{
          if(ctl.signal.aborted)return;
          setVersions(result.targets);
          versionCallback.current(result.targets.map(({file,sha256})=>({file,sha256})));
        })
        .catch(error=>{if(!ctl.signal.aborted)setVersionError(error.message);});
    },250);
    return ()=>{clearTimeout(timer);ctl.abort();};
  },[signature,projectId,retry]);

  function change(next:string[]) {
    setVersions([]);versionCallback.current([]);onTargets(next);
  }
  if(picking)return <div className="wd-chat-target">
    <strong>选择要修改的文件</strong>
    {folder&&<button type="button" className="chip" onClick={()=>setFolder(folder.split('/').slice(0,-1).join('/'))}>上一级 · {folder}</button>}
    <div className="wd-chat-file-picker" aria-label="工作区文件">
      {reading?'正在读取…':fileError?<p role="alert">{fileError}</p>:!entries.length?'此目录没有文件':entries.map(entry=>
        <button type="button" className="chip" key={entry.file} disabled={!entry.directory&&!files.includes(entry.file)&&files.length>=8&&files.every(Boolean)}
          onClick={()=>{
            if(entry.directory){setFolder(entry.file);return;}
            const selected=files.filter(Boolean);
            if(!selected.includes(entry.file))change([...selected,entry.file]);
            onPicked?.();
          }}>{entry.name}{entry.directory?' /':entry.bytes!=null?' · '+fileSize(entry.bytes):''}</button>)}
    </div>
  </div>;
  if(fixed&&quiet)return versionError?<p role="alert">{versionError} <button type="button" className="chip" onClick={()=>setRetry(value=>value+1)}>重新核对目标文件</button></p>:null;
  return <div className="wd-chat-target">
    {targets.length>0&&files.map((file,index)=><div className="tabline" key={index}>
      <label>{locating?'移动后的项目文件':files.length===1?'交付文件路径':`交付文件 ${index+1}`}
        <input value={file} readOnly={fixed} onFocus={()=>setSlot(index)}
          onChange={event=>change(files.map((value,i)=>i===index?event.target.value:value))}
           placeholder={files.length===1?'可留空。文件使用工作区相对路径':'工作区内的相对路径'}/>
      </label>
      {!fixed&&!locating&&targets.length>0&&<button type="button" className="chip" aria-label={`移除交付文件 ${index+1}`}
        onClick={()=>{change(files.filter((_,i)=>i!==index));setSlot(0);}}>移除</button>}
    </div>)}

    {!fixed&&!locating&&targets.some(Boolean)&&files.length<8&&<button type="button" className="chip" onClick={()=>{change([...files,'']);setSlot(files.length);}}>添加交付文件</button>}
    {!fixed&&targets.length>0&&<details ref={picker} onToggle={event=>setBrowse(event.currentTarget.open)}>
      <summary>浏览工作区文件</summary>
      {folder&&<Button type="button" size="xs" variant="outline" onClick={()=>setFolder(folder.split('/').slice(0,-1).join('/'))}><ArrowLeft size={14}/>上一级</Button>}
      <div className="wd-chat-file-picker" aria-label="工作区文件">
        {entries.map(entry=><Button type="button" key={entry.file} variant="ghost" size="sm" onClick={()=>{
          if(entry.directory)setFolder(entry.file);
          else {
            change(files.map((name,i)=>i===slot?entry.file:name));
            if(picker.current)picker.current.open=false;
          }
        }}>{entry.name}{entry.directory?' /':entry.bytes!=null?' · '+fileSize(entry.bytes):''}</Button>)}
        {fileError&&<p role="alert">{fileError}</p>}
      </div>
    </details>}
    {versionError&&<p role="alert">{versionError}</p>}
    {!versionError&&targets.length>0&&targets.every(Boolean)&&!versions.length&&<p role="status">正在核对交付文件…</p>}
    {!locating&&!!versions.length&&<ul>{versions.map(({file,sha256,bytes})=><li key={file}>
      {file} · {sha256?bytes.toLocaleString()+' 字节':'本轮新建'}
    </li>)}</ul>}
    {targets.length>0&&targets.every(Boolean)&&<Button type="button" size="xs" variant="ghost"
      onClick={()=>{setVersions([]);versionCallback.current([]);setRetry(value=>value+1);}}>重新核对目标文件</Button>}
  </div>;
}

function ChecksumValue({sha256}:{sha256:string}){
  const [notice,setNotice]=useState('');
  async function copy(){
    try{
      await navigator.clipboard.writeText(sha256);
      setNotice('已复制校验值');
    }catch{
      setNotice('无法自动复制，请选中校验值手动复制。');
    }
  }
  return <div className="wd-version-hash">
    <code>{sha256}</code>
    <button type="button" className="chip" onClick={()=>void copy()}>复制校验值</button>
    {notice&&<span role="status">{notice}</span>}
  </div>;
}

function VersionChecksum({sha256,current}:{sha256:string;current?:boolean}){
  return <details className="wd-version-checksum" key={sha256}>
    <summary>{current?'当前文件':'文件'}校验值</summary>
    SHA-256 <ChecksumValue sha256={sha256}/>
  </details>;
}

function VersionFile({id,attempt,tab,version,onReference}:{id:string;attempt:string;tab:'before'|'after'|'current';
  version:Version;onReference?:(reference:WorkspaceObjectReference)=>void}) {
  const actions=versionActions(id,attempt,tab,version.file,version);
  return <FileSurface className="wd-chat-file-preview" file={actions}>
    <div className="wd-version-tools">
      <small>{tab==='current'?'项目当前版':tab==='before'?'修改前':'交付版'}{version.bytes!=null&&' · '+fileSize(version.bytes)}</small>
      <FileTools file={actions}/>
      <VersionChecksum sha256={version.sha256}/>
    </div>
    <FilePreview fileRef={actions.ref} onReference={onReference?locator=>onReference({...locator,
      file:version.file,sha256:version.sha256,...(tab==='current'?{}:{version:{id,attempt_id:attempt,tab}})}):undefined}/>
  </FileSurface>;
}

function versionActions(work:string,attempt:string,tab:string,file:string,data?:WorkspaceFilePreview,sha256=''){
  return previewActions({source:'work',work,attempt,tab,file,sha256:data?.sha256||sha256},
    'v1/workspace-work-version?'+new URLSearchParams({id:work,attempt_id:attempt,file,tab}),data);
}

type DeliveryPreview = {project_id?:string;missing?:string;location?:string;file:string;files:string[];after?:Version|null;current?:Version|null;changed?:boolean};
function LocateFile({id,attempt,file,project,sha256,onLocated}:{
  id:string;attempt:string;file:string;project:string;sha256:string;onLocated:()=>void;
}){
  const [paths,setPaths]=useState(['']);
  const [checked,setChecked]=useState<FileTarget[]>([]);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const selected=checked[0];
  async function locate(){
    if(busy||!selected||selected.sha256!==sha256)return;
    setBusy(true);setError('');
    try{
      await coreClient.command('workspace-work.locate',{id,attempt_id:attempt,file,location:selected.file,sha256});
      onLocated();
    }catch(cause){setError(cause instanceof Error?cause.message:'无法更新文件位置。');}
    finally{setBusy(false);}
  }
  return <details>
    <summary>重新定位文件</summary>
    <p>选择同一项目中移动后的原文件。核对内容一致后会更新文件位置，后续修改沿用新位置。</p>
    <WorkspaceWorkTargets projectId={project} fixed={false} targets={paths} locating onTargets={setPaths} onVersions={setChecked}/>
    {selected&&selected.sha256!==sha256&&<p role="status">所选文件与交付时的内容不一致。</p>}
    <button type="button" className="chip" disabled={busy||selected?.sha256!==sha256} onClick={()=>void locate()}>更新文件位置</button>
    {error&&<p role="alert">{error}</p>}
  </details>;
}

function DeliveryFile({id,attempt,initialFile,onReference,onContinue,onCurrent,onLocated}:{
  id:string;attempt:string;initialFile?:string;onReference?:(reference:WorkspaceObjectReference)=>void;
  onContinue?:()=>void;onCurrent?:(file:FileTarget)=>void;onLocated?:()=>void;
}){
  const [selectedFile,setSelectedFile]=useState(initialFile);
  const [delivery,setDelivery]=useState<DeliveryPreview>();
  const [error,setError]=useState('');
  const [retry,setRetry]=useState(0);
  useEffect(()=>{
    const ctl=new AbortController();
    setDelivery(undefined);setError('');
    const query=new URLSearchParams({id,attempt_id:attempt,...(selectedFile?{file:selectedFile}:{})});
    coreClient.request<DeliveryPreview>('v1/workspace-work-version?'+query,{signal:ctl.signal})
      .then(value=>{if(!ctl.signal.aborted)setDelivery(value);})
      .catch(error=>{if(!ctl.signal.aborted)setError(error.message);});
    return ()=>ctl.abort();
  },[id,attempt,retry,selectedFile]);
  if(error)return <p role="alert">{error} <Button size="xs" variant="outline" onClick={()=>setRetry(n=>n+1)}>重新读取文件</Button></p>;
  if(!delivery)return <p role="status">正在读取文件…</p>;
  const {file,files,after,current}=delivery;
  const shown=after||current;
  const changed=delivery.changed||(!!after&&current?.sha256!==after.sha256);
  return <section className="detailbox">
    {files.length>1&&<div className="tabline">{files.map(name=>
      <button type="button" key={name} className={'chip'+(name===file?' on':'')} aria-pressed={name===file}
        onClick={()=>setSelectedFile(name)}>{name}</button>)}</div>}
    <h4>{file}</h4>
    {delivery.location&&delivery.location!==file&&<p>当前位置 · {delivery.location}</p>}
    {changed&&<p role="status">{after?'项目文件已变化，这里显示的是历史交付文件。':'交付后文件已变化，以下为项目中的当前文件。'}</p>}
    {shown?<VersionFile key={shown.sha256} id={id} attempt={attempt} tab={after?'after':'current'}
      version={shown} onReference={onReference}/>:<p>项目中未找到此文件。</p>}
    {delivery.missing&&delivery.project_id&&<LocateFile key={file} id={id} attempt={attempt} file={file}
      project={delivery.project_id} sha256={delivery.missing} onLocated={()=>{setRetry(n=>n+1);onLocated?.();}}/>}
    {shown&&(changed?(current&&onCurrent&&<button type="button" className="chip"
      onClick={()=>onCurrent({file:delivery.location||file,sha256:current.sha256})}>按项目当前文件继续</button>):
      onContinue&&<button type="button" className="chip" onClick={onContinue}>继续修改</button>)}
  </section>;
}

export function QuoteList({quotes,view,onRemove}:{quotes:CapturedQuote[];view:View;onRemove?:(quote:CapturedQuote)=>void}) {
  if(!quotes.length)return null;
  if(onRemove)return <div className="wd-chat-quotes">
    {quotes.map(quote=><div className="quotechip" key={quoteKey(quote)}>
      <Quote size={14} aria-hidden="true"/><span className="cut" title={quote.text}>{quote.text}</span>
      <a href={quoteHref(view,quote)}>原文</a>
      <button type="button" className="ico" aria-label="移除引用" onClick={()=>onRemove(quote)}><X/></button>
    </div>)}
  </div>;
  return <div className="wd-chat-quotes">
    {quotes.map(quote=><blockquote key={quoteKey(quote)}>
      <div>
        <a href={quoteHref(view,quote)}>{quote.author||(quote.member?partnerName(quote.member.provider):quote.role==='user'?'你':'原文')} · r{quote.revision}</a>
      </div>
      <p>{quote.text}</p>
    </blockquote>)}
  </div>;
}

export function workSubject(work:Work){
  return work.title||work.files?.[0]||'伙伴工作';
}

export function MessageScope({message}:{message:MessagePrivacy}) {
  const pending=reviewPending(message);
  // The temporary hold protects the original. Only a manual restriction is final before the reply.
  const scope=pending?message.privacy_floor:message.memory_privacy;
  const label=[scope?.partner_id&&'仅两人可读',scope?.forbidden&&'禁记'].filter(Boolean).join(' · ');
  const partial=!pending&&!!message.memory_privacy?.spans?.length;
  if(!label)return null;
  return <small className="wd-memory-scope-note" data-pending={pending&&!label||undefined}
    title={pending?'这是本轮的记忆范围，不改变操作权限。':partial?'本条含受限内容，只能引用可共享的选段。':undefined}>
    {partial?'部分内容 · ':''}{label}
  </small>;
}

export function WorkCard({work,chatId,disabled,onRefresh,inspected}: {inspected?:boolean;work:Work;chatId:string;disabled?:boolean;onRefresh?:()=>void}) {
  const files=workFiles(work);
  const delivery=work.delivery;
  const delivered=delivery?(delivery.file_order??(delivery.manifest?Object.keys(delivery.manifest):files)):[];
  const sources=delivery?delivered.map(file=>({work:work.id,attempt:delivery.attempt_id,file,
    bytes:delivery.manifest?.[file]?.bytes,sha256:delivery.manifest?.[file]?.sha256||(delivered.length===1?delivery.sha256:undefined)})):[];
  const outcome=deliveryLines(work.outcome,sources);
  return <article className="msg wd-chat-work-card">
    <WorkspaceAvatar provider={work.partner_id}/>
    <div className="body">
      <div className="meta"><b>{partnerName(work.partner_id)}</b><time>{clock.format((work.answered_at||work.created)*1000)}</time>
        <span className="sub" role="status" data-state={work.state}>{workState(work.state)}</span><MessageScope message={work}/></div>
      {!inspected&&<WorkActivity runId={work.run_id} state={work.state} hasAgents={work.has_subagents}/>}
      <div>
        <p className={work.answer?'wd-work-subject':''}>{workSubject(work)}</p>
        {work.progress&&<ProgressLine progress={work.progress} recordHref={workspaceHref(work.origin.chat_id,work.origin.channel,'work',{kind:'task',id:work.id})+'/activity/'+encodeURIComponent(work.progress.attempt_id||'')}/>}
        {work.outcome?.length?outcome.body:work.answer&&<details><summary>查看伙伴回复</summary><SafeMarkdown text={work.answer}/></details>}
        <OutputImages images={work.output_images?.filter(image=>!sources.some(f=>f.sha256===image.sha256&&f.file===image.file))}/>
        <WorkspaceControls controls={work.controls} chatId={chatId} channel={work.origin.channel} disabled={disabled} onRefresh={onRefresh}/>
        <div className="row">
          {files.length>0&&!delivered.length&&<a className="trace filechip" href={workspaceHref(chatId,work.origin.channel,'work',{kind:'task',id:work.id,file:true})}><FileText aria-hidden="true"/>
            {files.length>1?`${files.length} 个交付文件`:files[0]}</a>}
          <a className="trace" href={workspaceHref(chatId,work.origin.channel,'work',{kind:'task',id:work.id})}><ClipboardList aria-hidden="true"/>任务详情</a>
          {work.truncated&&<span className="sub">详情中可查看完整回复</span>}
        </div>
      </div>
      {!!outcome.files.length&&<DeliveryFiles versionHref={delivered.length===1?workspaceHref(chatId,work.origin.channel,'work',{kind:'task',id:work.id,file:true}):undefined}
        files={outcome.files}/>}
      {delivery&&work.unarchived_files&&<UnarchivedFiles work={work.id} attempt={delivery.attempt_id} files={work.unarchived_files}/>}
      <SupplementQueue work={work} disabled={disabled} onRefresh={onRefresh}/>
      <WorkspaceApprovals approvals={work.approvals} disabled={disabled} onRefresh={onRefresh}/>
    </div>
  </article>;
}

function Verification({delivery}:{delivery:NonNullable<Work['delivery']>}) {
  const report=delivery.verification;
  if(!report)return null;
  return <details><summary>交付自检 · {verificationLabels[report.state]}</summary>
    {report.issues.map(issue=><p key={issue}>{issue}</p>)}
    {!!report.checks.length&&<p>正常退出的项目检查 · {report.checks.join('、')}</p>}
  </details>;
}

type VersionSelection = {attempt:string;tab:'before'|'after'|'diff';file?:string};

function workFiles(work:Work) {
  return work.files?.length?work.files:work.file?[work.file]:Object.keys(work.delivery?.manifest||{});
}

function taskFileVersion(work:WorkDetail):VersionSelection {
  if(work.delivery)return {attempt:work.delivery.attempt_id,tab:'after'};
  const lastVersion=[...work.rounds].reverse().find(round=>round.version&&(!round.version.manifest||Object.keys(round.version.manifest).length));
  return lastVersion?{attempt:lastVersion.attempt_id,tab:'after'}:
    {attempt:work.instructions.at(-1)!.attempt_id,tab:'before'};
}

export function WorkInspector({id,view,onDelivered,onClose,onFollowup,onRefresh,refreshKey,onReference,onTool,onDecisionSource,onStop,disabled}:{
  onStop:(runId:string)=>void; disabled?:boolean;
  onDelivered?:(work:WorkDetail)=>void;
  id:string;view:View;onClose:()=>void;onFollowup:(work:Work,basedOn?:string,currentBase?:FileTarget)=>void;onRefresh:()=>void;refreshKey:string;
  onReference?:(reference:WorkspaceObjectReference)=>void;
  onTool?:(kind:'document'|'computer',taskId:string)=>void;
  onDecisionSource?:(work:Work, origin:Work['origin'], id:string, text:string, kind:'instruction'|'activity')=>void;
}) {
  const [work,setWork]=useState<WorkDetail>();
  const [error,setError]=useState('');
  const [selectedVersion,setVersion]=useState<VersionSelection>();
  const [recordRevision,setRecordRevision]=useState(0);
  const [tab,setTab]=useState<'overview'|'record'>(view.workAttempt||view.workInstruction?'record':'overview');
  useEffect(()=>{setTab(view.workAttempt||view.workInstruction?'record':'overview');setVersion(undefined);},[id,view.workAttempt,view.workInstruction]);
  useEffect(()=>{setWork(undefined);setError('');},[id]);
  const sourceShown=work?.id===id;
  useEffect(()=>{
    if(!sourceShown||!view.workAttempt&&!view.workInstruction)return;
    const location=view.workAttempt?'workspace-round-'+view.workAttempt:'workspace-instruction-'+view.workInstruction;
    document.getElementById(location)?.scrollIntoView({block:'nearest'});
  },[sourceShown,view.workAttempt,view.workInstruction,tab]);
  useEffect(()=>{
    const ctl=new AbortController();
    coreClient.request<{work:WorkDetail}>('v1/workspace-work?'+new URLSearchParams({id}),{signal:ctl.signal})
      .then(value=>{if(!ctl.signal.aborted){if(value.work.origin.chat_id!==view.chatId)throw Error('此任务归属另一条聊天。');setWork(value.work);setError('');
        if(value.work.state==='DELIVERED'&&value.work.delivery)onDelivered?.(value.work);}})
      .catch(error=>{if(!ctl.signal.aborted)setError(error.message);});
    return ()=>ctl.abort();
  },[id,view.chatId,refreshKey,recordRevision]);
  const files=work?workFiles(work):[];
  const latest=work?.rounds.at(-1);
  const live=latest?.run_id&&['RESERVED','SEND_INTENT','RUNNING','WAITING_APPROVAL','WAITING_INPUT'].includes(latest.state.toUpperCase())?latest:undefined;
  const fixed=!!(work?.files?.length||work?.file);
  const version=selectedVersion||(view.taskFile&&work&&files.length?
    view.workVersion?{attempt:view.workVersion,tab:'after' as const}:taskFileVersion(work):undefined);
  const versionDelivery=work?.rounds.find(round=>round.attempt_id===version?.attempt)?.delivery;
  return <aside id="workspace-width-target-inspector" className="sidepanel wd-chat-inspector" aria-label="任务详情">
    <header className="panelhead"><PanelRight size={16} aria-hidden="true"/><span>{version?'查看文件':'任务详情'}</span>
      <button type="button" className="ico" aria-label="关闭任务详情" title="关闭右侧栏" onClick={onClose}><X/></button>
    </header>
    <div className="panelbody">
      {error&&<p role="alert">{error} <Button size="xs" variant="outline" onClick={onRefresh}>重新读取任务</Button></p>}
      {!error&&!work&&<p role="status">正在读取任务详情…</p>}
      {work?.id===id&&(version?<>
        <div className="tabline">{view.taskFile?
          <a className="chip" href={workspaceHref(view.chatId,view.channel,view.side,{kind:'task',id})}><ArrowLeft aria-hidden="true"/>返回任务详情</a>:
          <button type="button" className="chip" onClick={()=>setVersion(undefined)}><ArrowLeft aria-hidden="true"/>返回任务详情</button>}
        </div>
        <DeliveryFile key={version.attempt+':'+version.tab+':'+(version.file||'')} id={work.id} attempt={version.attempt}
          initialFile={version.file} onLocated={onRefresh} onReference={onReference} onContinue={()=>onFollowup(work,versionDelivery?.attempt_id)}
          onCurrent={fixed?current=>onFollowup(work,undefined,current):undefined}/>
      </>:<>
        <SupplementQueue work={work} disabled={disabled} onRefresh={onRefresh}/>
        {live?.run_id&&<section className="detailbox" aria-label="当前工作操作">
          <WorkspaceApprovals approvals={live.approvals} disabled={disabled} onRefresh={onRefresh}/>
          <WorkspaceRunSupplement runId={live.run_id} attemptId={live.attempt_id} enabled={live.can_steer}
            disabled={disabled} label="补充当前执行" onRefresh={onRefresh}/>
          <a className="chip" href={'#work/partners/run/'+encodeURIComponent(live.run_id)}>打开原生运行与审批</a>
          <button type="button" className="chip" disabled={disabled} onClick={()=>onStop(live.run_id!)}>停止本轮工作</button>
        </section>}
        <nav className="wd-work-detail-tabs"  aria-label="任务详情分页">
          {([['overview','任务详情'],['record','完整记录']] as const).map(([key,label])=>
            <button key={key} type="button" className={'chip'+(tab===key?' on':'')} aria-pressed={tab===key} onClick={()=>setTab(key)}>{label}</button>)}
        </nav>
        {tab==='overview'&&<><section className="detailbox">
          <h4>任务要求</h4>
          <InstructionSource instruction={work.instructions[0]}/>
          <p><strong>{workSubject({...work,requirement:work.instructions[0]?.text})}</strong></p>
           <div className="tabline">{files.map(file=>{
            const {attempt,tab}=taskFileVersion(work);
            const prior=work.instructions.find(row=>row.attempt_id===attempt);
            const delivered=work.delivery||work.rounds.find(row=>row.attempt_id===attempt)?.version;
            const sha256=tab==='before'?prior?.baselines?.[file]?.sha256||prior?.baseline?.sha256:
              delivered?.manifest?.[file]?.sha256||(files.length===1?delivered?.sha256:undefined);
            if(!sha256)return <button key={file} type="button" className="chip filechip"
              onClick={()=>setVersion({attempt,tab,file})}><FileText aria-hidden="true"/>{file}</button>;
            return <FileButton key={file} className="chip filechip" file={versionActions(id,attempt,tab,file,undefined,sha256)}
              open={()=>setVersion({attempt,tab,file})}><FileText aria-hidden="true"/>{file}</FileButton>;
           })}</div>
        </section>
        <section className="detailbox">
          <h4>分工与时间</h4>
          {live&&<WorkActivity runId={live.run_id} state={live.state} hasAgents={live.has_subagents}/>}
          {latest?.problem&&<p role="status">{latest.problem}</p>}
          {latest?.delivery&&<Verification delivery={latest.delivery}/>}
          <p>{partnerName(work.partner_id)} 执行</p>
          <p><span className="worktag">{workState(work.state)}</span>　委托 <time>{stamp.format(work.created*1000)}</time>
            {work.delivery&&<>　交付 <time>{stamp.format(work.delivery.at*1000)}</time></>}</p>
          {work.progress&&<ProgressLine progress={work.progress} recordHref={workspaceHref(work.origin.chat_id,work.origin.channel,'work',{kind:'task',id:work.id})+'/activity/'+encodeURIComponent(work.progress.attempt_id||'')}/>}
          <div className="tabline">
            <a className="chip" href={workspaceHref(work.origin.chat_id,work.origin.channel,'chat')}>回到{roomName(work.origin.channel)} Chat</a>
            <button type="button" className="chip" onClick={()=>onFollowup(work)}>{work.delivery?'继续修改':'补充修改'}</button>
            {work.delivery&&<button type="button" className="chip" onClick={()=>{
              const attempt=work.delivery!.attempt_id;
              if(files.length)setVersion({attempt,tab:'after'});
              else {
                setTab('record');
                location.hash=workspaceHref(view.chatId,view.channel,view.side,{kind:'task',id})+'/activity/'+encodeURIComponent(attempt);
              }
            }}>{files.length?'查看交付文件':'查看交付结果'}</button>}
          </div>
          {work.delivery&&<details><summary className="sub">后续安排</summary><div className="tabline">
            <a className="chip" href={'#planning/schedule/'+encodeURIComponent(work.task_id)}>查看相关计划</a>
            <WorkGoalButton taskId={work.task_id} inline defaults={{title:work.title,goal:work.instructions[0]?.text}}/>
          </div></details>}
          {onTool&&<details><summary className="sub">手动工具</summary>
            <div className="tabline">
              <button type="button" className="chip" onClick={()=>onTool('document',work.task_id)}>文档工具</button>
              <button type="button" className="chip" onClick={()=>onTool('computer',work.task_id)}>电脑与开发工具</button>
            </div>
          </details>}
        </section>
        </>}
        {tab==='record'&&<WorkspaceFullRecord key={id+'/'+(view.workAttempt||view.workInstruction||'')} work={work} view={view}
          onRefresh={()=>setRecordRevision(value=>value+1)} onVersion={(attempt,tab)=>setVersion({attempt,tab})}
          renderInstruction={(instruction,index)=><section className="detailbox wd-chat-round">
          <h4>{index===0?'原委托':'后续指令'} · {roomName(instruction.origin.channel)} {instruction.origin.side==='chat'?'Chat':'Work'}</h4>
          <small><time>{stamp.format(instruction.at*1000)}</time></small> <MessageScope message={instruction}/>
          {instruction.configuration&&<p className="sub" aria-label="派工时的配置">{[instruction.configuration.source_label,modelName(instruction.configuration.model),effortLabel(instruction.configuration.effort),instruction.configuration.tier==='fast'?'快速':'',instruction.configuration.work_access_label||permissionSummary[instruction.configuration.work_access||'']].filter(Boolean).join(' · ')}</p>}
          <InstructionSource instruction={instruction}/>
          {instruction.source_collaboration&&<p><a className="chip" href={instruction.source_collaboration.href}>
            原协作 · {instruction.source_collaboration.title}</a> 已带入 {instruction.source_collaboration.attempt_ids.length} 轮记录
            {instruction.source_collaboration.candidate&&<> · 候选路径 {instruction.source_collaboration.candidate}</>}
            {instruction.source_collaboration.output&&<> · 原交付路径 {instruction.source_collaboration.output}</>}</p>}
          <p className="wd-chat-message-text">{instruction.text}</p>
          {!instruction.source_message_id&&<a className="chip" href={workspaceHref(instruction.origin.chat_id,instruction.origin.channel,instruction.origin.side)}>回到原对话</a>}
          {instruction.source_message_id&&<a className="chip" href={workspaceHref(instruction.origin.chat_id,instruction.origin.channel,'chat',
            {kind:'message',id:instruction.source_message_id})}>回到原指令</a>}
          {instruction.continuation==='handoff'&&<p className="sub">原工作端无法准确续跑，此轮已在同一连接的新会话中接续，沿用原配置和交付文件。</p>}
          {onDecisionSource&&!restrictedMessage(work)&&!restrictedMessage(instruction)&&instruction.text.trim()&&<button type="button" className="chip" onClick={()=>
            onDecisionSource(work,instruction.origin,instruction.id,instruction.text,'instruction')}>设为约定</button>}
          <QuoteList quotes={instruction.references||[]} view={{...view,chatId:instruction.origin.chat_id,channel:instruction.origin.channel}}/>
          {(instruction.object_references||[]).map((entry,i)=><WorkspaceObjectSource key={i} object={entry}/>)}
          {!!(instruction.context_sources?.length||instruction.decision_refs?.length)&&<details><summary>本轮上下文来源</summary><ul>
            {instruction.decision_refs?.map(decision=><li key={decision.id}>
              <strong>{decision.title}</strong> · 第 {decision.revision} 版 · {decision.source.available!==false&&decision.source.href?.startsWith('#workspace/')?
                <a href={decision.source.href}>查看原文</a>:<small>原文当前不可访问</small>}
            </li>)}
            {instruction.context_sources?.map(source=><li key={source.message_id}><a href={source.href}>{roomName(source.location.channel)} · {source.location.side==='work'?'Work':'Chat'} · {stamp.format(source.at*1000)}</a>{source.on_demand&&' · 按需回读'}</li>)}
          </ul></details>}
        </section>}
          renderReply={(round,index)=><section className="detailbox wd-chat-round">
          <h4>第 {index+1} 轮 · {round.delivery?'已交付':workState(round.state)}</h4>
          {round.delivery&&<Verification delivery={round.delivery}/>}
          {round.delivery&&round.answer&&/\]\(/.test(round.answer)&&
            <ReplyAttachments work={work.id} attempt={round.attempt_id}/>}
          {round.compactions?.map(item=><div className="task-receipt" key={item.id}>
            <time dateTime={new Date(item.at*1000).toISOString()}>{stamp.format(item.at*1000)}</time>
            <span>{partnerName(item.provider)} 完成第 {item.number} 次压缩</span>
          </div>)}{round.answer&&<SafeMarkdown text={round.answer}/>}
          <OutputImages images={round.output_images}/>
          <WorkspaceControls controls={round.controls} chatId={view.chatId} channel={work.instructions[index].origin.channel} disabled={disabled} onRefresh={onRefresh}/>
          {onDecisionSource&&!restrictedMessage(work)&&round.answer?.trim()&&['COMPLETED','DELIVERY_PENDING','ROUND_COMPLETE','NO_FILE_CHANGE','DELIVERED'].includes(round.state.toUpperCase())&&
            <button type="button" className="chip" onClick={()=>onDecisionSource(work,work.origin,round.attempt_id,round.answer!,'activity')}>设为约定</button>}
          {round.problem&&<p role="status">{round.problem}</p>}
          {round.run_id&&<>
            <a className="chip" href={'#work/partners/run/'+encodeURIComponent(round.run_id)}>打开原生运行</a>
          </>}
        </section>}/>}
      </>)}
    </div>
  </aside>;
}

function InstructionSource({instruction}:{instruction?:WorkDetail['instructions'][number]}){
  const sender=instruction?.sent_by;
  if(!instruction||!sender?.href?.startsWith('#workspace/')||restrictedMessage(instruction))return null;
  return <p><a className="receipt-link" href={sender.href}>{partnerName(sender.partner)} 代发 · 查看原委托</a></p>;
}
