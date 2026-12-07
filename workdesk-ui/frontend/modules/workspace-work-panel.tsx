import {useEffect, useRef, useState} from 'react';
import {ArrowLeft, ClipboardList, Download, FileText, GitPullRequest, PanelRight, Quote, X} from 'lucide-react';
import {Button} from '../components/ui/button';
import {SafeMarkdown} from '../components/safe-markdown';
import {coreClient,CoreRequestError} from '../core/client';
import {modelName,partnerName} from '../lib/partner-labels';
import {TurnActivity} from './turn-activity';
import {WorkspaceAvatar} from './workspace-avatar';
import {WorkspaceFullRecord} from './workspace-full-record';
import {FileSourceSelection,objectReferenceLabel,type WorkspaceObjectReference} from './workspace-file-sidebar';
import {effortLabel,isMarkdownPath, messageAuthor, quoteHref, quoteKey, roomName, stamp, workspaceHref, workState, type CapturedQuote, type VersionRead, type View, type Work, type WorkDetail} from './workspace-chat-data';

type FileEntry = {name:string; file:string; directory:boolean};
type FileInspection = {file:string; sha256:string; kind:string; content:string};
type Review = {id:string; revision:string; snapshot_hash:string; decision?:{value:'accept'|'return'}};
type ReviewChoice = 'accept'|'return';
const clock = new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false});
const permissionSummary:Record<string,string>={workspace:'请求批准',auto:'官方自动审核',full:'完全访问权限'};
export function MarkdownTarget({projectId,file,fixed,onFile,onVersion}:{
  projectId:string; file:string; fixed:boolean; onFile:(file:string)=>void; onVersion:(sha256:string)=>void;
}) {
  const [folder,setFolder]=useState('');
  const [entries,setEntries]=useState<FileEntry[]>([]);
  const [fileError,setFileError]=useState('');
  const [preview,setPreview]=useState<FileInspection>();
  const [versionError,setVersionError]=useState('');
  const [retry,setRetry]=useState(0);
  const picker=useRef<HTMLDetailsElement>(null);
  const versionCallback=useRef(onVersion);
  versionCallback.current=onVersion;
  const [browse,setBrowse]=useState(false);
  useEffect(()=>{
    if(!browse)return;
    const ctl=new AbortController();
    setEntries([]);setFileError('');
    coreClient.request<{files:FileEntry[]}>('v1/work-files?'+new URLSearchParams({project:projectId,folder}),{signal:ctl.signal})
      .then(result=>{if(!ctl.signal.aborted)setEntries(result.files.filter(entry=>entry.directory||isMarkdownPath(entry.file)));})
      .catch(error=>{if(!ctl.signal.aborted)setFileError(error.message);});
    return ()=>ctl.abort();
  },[projectId,folder,browse]);
  useEffect(()=>{
    setPreview(undefined);setVersionError('');versionCallback.current('');
    if(!isMarkdownPath(file))return;
    const ctl=new AbortController();
    const timer=window.setTimeout(()=>{
      coreClient.request<FileInspection>('v1/file-inspect?'+new URLSearchParams({project:projectId,file}),{signal:ctl.signal})
        .then(value=>{
          if(ctl.signal.aborted)return;
          if(value.kind!=='text'||!value.sha256)throw Error('目标文件须为 UTF-8 Markdown。');
          setPreview(value);versionCallback.current(value.sha256);
        }).catch(error=>{if(!ctl.signal.aborted)setVersionError(error.message);});
    },250);
    return ()=>{clearTimeout(timer);ctl.abort();};
  },[file,projectId,retry]);
  return <div className="wd-chat-target">
    <label>目标 Markdown 文件
      <input value={file} readOnly={fixed} onChange={event=>{versionCallback.current('');onFile(event.target.value);}}
        placeholder="工作区内的相对路径" required/>
    </label>
    {!fixed&&<details ref={picker} onToggle={event=>setBrowse(event.currentTarget.open)}>
      <summary>浏览工作区文件</summary>
      {folder&&<Button type="button" size="xs" variant="outline" onClick={()=>setFolder(folder.split(/[\\/]/).slice(0,-1).join('/'))}><ArrowLeft size={14}/>上一级</Button>}
      <div className="wd-chat-file-picker" aria-label="工作区文件">
        {entries.map(entry=><Button type="button" key={entry.file} variant="ghost" size="sm" onClick={()=>{
          if(entry.directory)setFolder(entry.file);
          else {versionCallback.current('');onFile(entry.file);if(picker.current)picker.current.open=false;}
        }}>{entry.name}{entry.directory?' /':''}</Button>)}
        {fileError&&<p role="alert">{fileError}</p>}
      </div>
    </details>}
    {!!file&&(!isMarkdownPath(file)?<p role="status">请选择 Markdown 文件。</p>:preview?
      <details><summary>查看原稿 · {preview.sha256.slice(0,12)}</summary><pre>{preview.content}</pre></details>:
      <p role={versionError?'alert':'status'}>{versionError||'正在核对原稿版本…'}</p>)}
    {isMarkdownPath(file)&&<Button type="button" size="xs" variant="ghost" onClick={()=>{versionCallback.current('');setRetry(value=>value+1);}}>重新核对原稿</Button>}
  </div>;
}

function downloadVersion(file:string,content:string) {
  const url=URL.createObjectURL(new Blob([content],{type:'text/markdown;charset=utf-8'}));
  const link=document.createElement('a');
  link.href=url;link.download=file.split(/[\\/]/).at(-1)||'交付.md';
  link.click();
  window.setTimeout(()=>URL.revokeObjectURL(url),1000);
}

type VersionComparison=VersionRead & {current?:{sha256:string};current_diff?:string;undo_block?:string;can_undo?:boolean};
function VersionPreview({id,attempt,initial,onReference,onContinue,onRefresh}:{id:string;attempt:string;initial:'before'|'after'|'diff';
  onReference?:(reference:WorkspaceObjectReference)=>void;onContinue?:()=>void;onRefresh:()=>void}) {
  const [active,setActive]=useState<'before'|'after'|'diff'|'current'>(initial);
  const [version,setVersion]=useState<VersionComparison>();
  const [error,setError]=useState('');
  const [retry,setRetry]=useState(0);
  const [confirm,setConfirm]=useState(false);
  const [busy,setBusy]=useState(false);
  const [notice,setNotice]=useState('');
  const [undoError,setUndoError]=useState('');
  const owner='workspace-work-undo:'+id+':'+attempt;
  const [unknown,setUnknown]=useState(()=>coreClient.uncertainCommands(owner).find(command=>command.kind==='workspace-work.undo')?.id||'');
  useEffect(()=>{
    const ctl=new AbortController();
    setVersion(undefined);setError('');
    coreClient.request<VersionComparison>('v1/workspace-work-version?'+new URLSearchParams({id,attempt_id:attempt}),{signal:ctl.signal})
      .then(value=>{if(!ctl.signal.aborted)setVersion(value);})
      .catch(error=>{if(!ctl.signal.aborted)setError(error.message);});
    return ()=>ctl.abort();
  },[id,attempt,retry]);
  if(error)return <p role="alert">{error} <Button size="xs" variant="outline" onClick={()=>setRetry(n=>n+1)}>重新读取版本</Button></p>;
  if(!version)return <p role="status">正在读取文件版本…</p>;
  const selected=active==='before'?version.before:active==='after'?version.after:undefined;
  const after=version.after;
  async function undo() {
    if(!after||busy||unknown)return;
    setBusy(true);setUndoError('');setConfirm(false);
    try{
      await coreClient.command('workspace-work.undo',{id,attempt_id:attempt,sha256:after.sha256,confirm:true},undefined,owner);
      setNotice('已恢复本轮改前版本。');onRefresh();
    }catch(cause){
      setUndoError(cause instanceof Error?cause.message:'撤销失败。');
      if(cause instanceof CoreRequestError&&cause.unknown)setUnknown(cause.commandId||'');
    }finally{setBusy(false);setRetry(n=>n+1);}
  }
  async function checkReceipt() {
    setBusy(true);setUndoError('');
    try{
      const reply=await coreClient.receipt(unknown);
      if(reply.state==='RECORDED'){setUnknown('');setNotice('已取得原撤销操作回执。');setRetry(n=>n+1);onRefresh();}
      else setNotice('原撤销操作仍待核对。');
    }catch(cause){setUndoError(cause instanceof Error?cause.message:'无法读取原操作回执。');}
    finally{setBusy(false);}
  }
  return <section className="detailbox wd-chat-version" aria-label="文件版本">
    <div className="tabs">
      {([['before','改前版本'],['after','交付版本'],['diff','修改差异'],['current','交付与当前']] as const)
        .filter(([key])=>key==='before'||(key==='current'?version.current:after)).map(([key,label])=>
        <button key={key} type="button" className={'chip'+(active===key?' on':'')} aria-pressed={active===key} onClick={()=>setActive(key)}>{label}</button>)}
      {selected&&<button type="button" className="chip" onClick={()=>downloadVersion(selected.file,selected.content)}><Download aria-hidden="true"/>下载此版本</button>}
    </div>
    {selected&&<p className="wd-chat-hash">SHA-256 <code>{selected.sha256}</code></p>}
    {active==='current'&&version.current&&<p className="wd-chat-hash">当前 SHA-256 <code>{version.current.sha256}</code></p>}
    {selected&&onReference&&(active==='before'||active==='after')?
      <FileSourceSelection key={active} content={selected.content} onSelect={(start,end)=>onReference({kind:'text',start,end,file:selected.file,
        sha256:selected.sha256,version:{id,attempt_id:attempt,tab:active}})}/>:
      <pre>{selected?.content??(active==='current'?version.current_diff||'当前文件与交付版本一致。':version.diff)??''}</pre>}
    {after&&<div className="tabline">
      {version.can_undo&&!confirm&&!unknown&&<button type="button" className="chip" disabled={busy} onClick={()=>setConfirm(true)}>撤销本轮修改</button>}
      {onContinue&&<button type="button" className="chip" onClick={onContinue}>继续修改</button>}
      <button type="button" className="chip" disabled={busy} onClick={()=>{setConfirm(false);setRetry(n=>n+1);}}>重新检查当前文件</button>
    </div>}
    {confirm&&<div className="detailbox"><p>将当前工作区文件恢复成本轮改前版本。任务中仍可查看交付版本。</p>
      <button type="button" className="chip" onClick={()=>void undo()}>确认撤销</button>
      <button type="button" className="chip" onClick={()=>setConfirm(false)}>取消</button>
    </div>}
    {after&&version.undo_block&&<p role="status">{version.undo_block}</p>}
    {undoError&&<p role="alert">{undoError}</p>}{notice&&<p role="status">{notice}</p>}
    {unknown&&<button type="button" className="chip" disabled={busy} onClick={()=>void checkReceipt()}>核对原撤销回执</button>}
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

export function WorkCard({work,chatId}: {work:Work;chatId:string}) {
  return <article className="msg wd-chat-work-card">
    <WorkspaceAvatar provider={work.partner_id}/>
    <div className="body">
      <div className="meta"><b>{partnerName(work.partner_id)}</b><time>{clock.format(work.created*1000)}</time></div>
      <div className="deliver">
        <div className="row"><strong>{work.title}</strong><span className="worktag" role="status">{workState(work.state)}</span></div>
        <small>委托 {clock.format(work.created*1000)}{work.delivery&&<>　交付 {clock.format(work.delivery.at*1000)}</>}</small>
        <div className="row">
          <a className="chip filechip" href={workspaceHref(chatId,work.origin.channel,'work',{kind:'task',id:work.id,file:true})}><FileText aria-hidden="true"/>{work.file}</a>
          <a className="chip" href={workspaceHref(chatId,work.origin.channel,'work',{kind:'task',id:work.id})}><ClipboardList aria-hidden="true"/>任务详情</a>
        </div>
      </div>
    </div>
  </article>;
}

function DeliveryReview({taskId,delivery}:{taskId:string;delivery:NonNullable<Work['delivery']>}) {
  const owner='workspace-result:'+delivery.result_id;
  const [result,setResult]=useState<Review>();
  const [review,setReview]=useState<ReviewChoice>();
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [retry,setRetry]=useState(0);
  const [pending,setPending]=useState(()=>coreClient.uncertainCommands(owner).filter(item=>item.owner===owner));
  const inFlight=useRef(false);
  useEffect(()=>{
    const ctl=new AbortController();
    async function read() {
      if(!coreClient.identity())await coreClient.loadIdentity(ctl.signal);
      if(!ctl.signal.aborted)setPending(coreClient.uncertainCommands(owner).filter(item=>item.owner===owner));
      const value=await coreClient.request<{results:Review[]}>('v1/result-catalog?'+new URLSearchParams({task:taskId}),{signal:ctl.signal});
      const match=value.results.find(row=>row.id===delivery.result_id&&row.snapshot_hash===delivery.snapshot_hash);
      if(!match)throw Error('交付版本待核对。');
      if(!ctl.signal.aborted){setResult(match);setError('');}
    }
    void read().catch(cause=>{if(!ctl.signal.aborted)setError(cause instanceof Error?cause.message:'读取验收记录失败。');});
    return ()=>ctl.abort();
  },[taskId,delivery.result_id,delivery.snapshot_hash,owner,retry]);

  async function run(action:()=>Promise<void>) {
    if(inFlight.current)return;
    inFlight.current=true;setBusy(true);setError('');
    try{await action();}
    catch(cause){setError(cause instanceof Error?cause.message:'验收状态待核对。');}
    finally{inFlight.current=false;setBusy(false);setPending(coreClient.uncertainCommands(owner).filter(item=>item.owner===owner));}
  }

  return <section className="detailbox" aria-label="交付验收">
    <h4>交付验收</h4>
    <p role="status">{result?.decision?.value==='accept'?'已验收':result?.decision?.value==='return'?'已退回':result?'待验收':'正在核对交付版本…'}</p>
    {error&&<p role="alert">{error} <button type="button" className="chip" onClick={()=>{setResult(undefined);setRetry(n=>n+1);}}>重新读取验收记录</button></p>}
    {pending.map(item=><button key={item.id} type="button" className="chip" disabled={busy} onClick={()=>void run(async()=>{
      const receipt=await coreClient.receipt(item.id);
      if(receipt.state!=='RECORDED')throw Error('原操作仍待核对。');
      setReview(undefined);setRetry(n=>n+1);
    })}>核对原操作</button>)}
    {result&&!pending.length&&(review?<>
      <p>{review==='accept'?'确认验收此交付版本？':'确认退回此交付版本？'}</p>
      <div className="row">
        <button type="button" className="chip on" disabled={busy} onClick={()=>void run(async()=>{
          const {id,revision,snapshot_hash}=result;
          const response=await coreClient.command<{result:Review}>('result.decide',{id,revision,snapshot_hash,decision:review,confirm:true},undefined,owner);
          setResult(response.receipt.result);setReview(undefined);
        })}>{review==='accept'?'确认验收此版本':'确认退回此版本'}</button>
        <button type="button" className="chip" disabled={busy} onClick={()=>setReview(undefined)}>取消</button>
      </div>
    </>:<div className="row">
      {result.decision?.value!=='accept'&&<button type="button" className="chip" disabled={busy} onClick={()=>setReview('accept')}>验收此版</button>}
      {result.decision?.value!=='return'&&<button type="button" className="chip" disabled={busy} onClick={()=>setReview('return')}>退回此版</button>}
    </div>)}
  </section>;
}

type VersionSelection = {attempt:string;tab:'before'|'after'|'diff'};

function taskFileVersion(work:WorkDetail):VersionSelection {
  if(work.delivery)return {attempt:work.delivery.attempt_id,tab:'after'};
  const lastVersion=[...work.rounds].reverse().find(round=>round.version);
  return lastVersion?{attempt:lastVersion.attempt_id,tab:'after'}:
    {attempt:work.instructions.at(-1)!.attempt_id,tab:'before'};
}

export function WorkInspector({id,view,onClose,onFollowup,onRefresh,refreshKey,onReference,onContinue}:{
  id:string;view:View;onClose:()=>void;onFollowup:(work:Work)=>void;onRefresh:()=>void;refreshKey:string;
  onReference?:(reference:WorkspaceObjectReference)=>void;onContinue?:(file:string)=>void;
}) {
  const [work,setWork]=useState<WorkDetail>();
  const [error,setError]=useState('');
  const [selectedVersion,setVersion]=useState<VersionSelection>();
  const [tab,setTab]=useState<'overview'|'activity'|'versions'|'review'|'record'>('overview');
  useEffect(()=>{setTab('overview');setVersion(undefined);setWork(undefined);setError('');},[id]);
  useEffect(()=>{
    const ctl=new AbortController();
    coreClient.request<{work:WorkDetail}>('v1/workspace-work?'+new URLSearchParams({id}),{signal:ctl.signal})
      .then(value=>{if(!ctl.signal.aborted){if(value.work.origin.chat_id!==view.chatId)throw Error('此任务归属另一条聊天。');setWork(value.work);setError('');}})
      .catch(error=>{if(!ctl.signal.aborted)setError(error.message);});
    return ()=>ctl.abort();
  },[id,view.chatId,refreshKey]);
  const version=selectedVersion||(view.taskFile&&work?taskFileVersion(work):undefined);
  return <aside className="sidepanel wd-chat-inspector" aria-label="任务详情">
    <header className="panelhead"><PanelRight size={16} aria-hidden="true"/><span>{version?'文件版本':'任务详情'}</span>
      <button type="button" className="ico" aria-label="关闭任务详情" title="关闭右侧栏" onClick={onClose}><X/></button>
    </header>
    <div className="panelbody">
      {error&&<p role="alert">{error} <Button size="xs" variant="outline" onClick={onRefresh}>重新读取任务</Button></p>}
      {!error&&!work&&<p role="status">正在读取任务详情…</p>}
      {work?.id===id&&(version?<>
        <div className="tabline">{view.taskFile?
          <a className="chip" href={workspaceHref(view.chatId,view.channel,'work',{kind:'task',id})}><ArrowLeft aria-hidden="true"/>返回任务详情</a>:
          <button type="button" className="chip" onClick={()=>setVersion(undefined)}><ArrowLeft aria-hidden="true"/>返回任务详情</button>}
        </div>
        <VersionPreview key={version.attempt+':'+version.tab} id={work.id} attempt={version.attempt} initial={version.tab} onRefresh={onRefresh}
          onReference={onReference} onContinue={work.delivery?(onContinue?()=>onContinue(work.file):undefined):()=>onFollowup(work)}/>
        {work.delivery?.attempt_id===version.attempt&&<DeliveryReview key={work.delivery.result_id} taskId={work.task_id} delivery={work.delivery}/>}
      </>:<>
        <nav className="wd-work-detail-tabs" aria-label="任务详情分页">
          {([['overview','任务详情'],['activity','运行记录'],['versions','文件版本'],['review','交付验收'],['record','完整记录']] as const).map(([key,label])=>
            <button key={key} type="button" className={'chip'+(tab===key?' on':'')} aria-pressed={tab===key} onClick={()=>setTab(key)}>{label}</button>)}
        </nav>
        {tab==='record'&&<WorkspaceFullRecord key={id} work={work} view={view} onVersion={(attempt,tab)=>setVersion({attempt,tab})}/>}
        {tab==='overview'&&<><section className="detailbox">
          <h4>任务要求</h4>
          <p><strong>{work.title}</strong></p>
          <div className="tabline"><button type="button" className="chip filechip" onClick={()=>setVersion(taskFileVersion(work))}><FileText aria-hidden="true"/>{work.file}</button></div>
        </section>
        <section className="detailbox">
          <h4>分工与时间</h4>
          <p>{partnerName(work.partner_id)} 执行</p>
          <p><span className="worktag">{workState(work.state)}</span>　委托 <time>{stamp.format(work.created*1000)}</time>
            {work.delivery&&<>　交付 <time>{stamp.format(work.delivery.at*1000)}</time></>}</p>
          <div className="tabline">
            <a className="chip" href={workspaceHref(work.origin.chat_id,work.origin.channel,'chat')}>回到{roomName(work.origin.channel)} Chat</a>
            {!work.delivery&&<button type="button" className="chip" onClick={()=>onFollowup(work)}>补充修改</button>}
            {work.delivery&&<button type="button" className="chip" onClick={()=>setVersion({attempt:work.delivery!.attempt_id,tab:'after'})}>查看交付版本</button>}
          </div>
        </section>
        {work.instructions.map((instruction,index)=><section key={instruction.id} className="detailbox wd-chat-round">
          <h4>{index===0?'原委托':'后续指令'} · {roomName(instruction.origin.channel)} {instruction.origin.side==='chat'?'Chat':'Work'}</h4>
          <small><time>{stamp.format(instruction.at*1000)}</time></small>
          {instruction.configuration&&<p className="sub" aria-label="派工时的配置">{[instruction.configuration.source_label,modelName(instruction.configuration.model),effortLabel(instruction.configuration.effort),instruction.configuration.work_access_label||permissionSummary[instruction.configuration.work_access||'']].filter(Boolean).join(' · ')}</p>}
          <p className="wd-chat-message-text">{instruction.text}</p>
          <QuoteList quotes={instruction.references||[]} view={{...view,chatId:instruction.origin.chat_id,channel:instruction.origin.channel}}/>
          {(instruction.object_references||[]).map((entry,i)=><blockquote key={i}>
            <strong>{objectReferenceLabel(entry)}</strong>{entry.text&&<p>{entry.text}</p>}
          </blockquote>)}
          {instruction.attempt_id&&<button type="button" className="chip" onClick={()=>setVersion({attempt:instruction.attempt_id,tab:'before'})}>查看本轮原稿</button>}
          {instruction.baseline?.sha256&&<p className="wd-chat-hash">改前 SHA-256 <code>{instruction.baseline.sha256}</code></p>}
        </section>)}
        {!!work.source_messages?.length&&<details className="detailbox">
          <summary>查看来源消息</summary>
          {work.source_messages.map(message=><article key={message.id}>
            {message.href?.startsWith('#workspace/')?<a href={message.href}>{messageAuthor(message)} · 查看原文</a>:<strong>{messageAuthor(message)}</strong>}
            <p className="wd-chat-message-text">{message.text}</p>
          </article>)}
        </details>}</>}
        {(tab==='activity'||tab==='versions')&&work.rounds.map((round,index)=><section className="detailbox wd-chat-round" key={round.attempt_id}>
          <h4>第 {index+1} 轮 · {round.delivery?'已交付':workState(round.state)}</h4>
          {tab==='activity'&&<>{round.answer&&<SafeMarkdown text={round.answer}/>}
          {round.problem&&<p role="status">{round.problem}</p>}
          {round.run_id&&<TurnActivity key={round.run_id} runId={round.run_id} active={!work.delivery&&round.state.toLowerCase()==='running'} deferred/>}</>}
          {tab==='versions'&&<button type="button" className="chip" onClick={()=>setVersion({attempt:round.attempt_id,tab:'before'})}>查看本轮原稿</button>}
          {round.version&&<div className="tabline">
            <button type="button" className="chip" onClick={()=>setVersion({attempt:round.attempt_id,tab:'after'})}><FileText aria-hidden="true"/>{round.delivery?'交付版本':'本轮文件版本'}</button>
            <button type="button" className="chip" onClick={()=>setVersion({attempt:round.attempt_id,tab:'diff'})}><GitPullRequest aria-hidden="true"/>修改差异</button>
          </div>}
        </section>)}
        {tab==='review'&&(work.delivery?<DeliveryReview key={work.delivery.result_id} taskId={work.task_id} delivery={work.delivery}/>:
          <section className="detailbox"><p>等待交付后验收。</p></section>)}
      </>)}
    </div>
  </aside>;
}

export function WorkOptions({works,channel,value,onChange}:{works:Work[];channel:string;value:string;onChange:(id:string)=>void}) {
  const open=works.filter(work=>!work.delivery);
  return open.length>0&&<label>补充已有任务
    <select value={value} onChange={event=>onChange(event.target.value)}>
      <option value="">发起新任务</option>
      {open.map(work=><option key={work.id} value={work.id}>{work.title} · {work.origin.channel===channel?'当前位置':roomName(work.origin.channel)}</option>)}
    </select>
  </label>;
}
