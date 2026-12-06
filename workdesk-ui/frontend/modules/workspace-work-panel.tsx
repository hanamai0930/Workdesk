import {useEffect, useRef, useState} from 'react';
import {ArrowLeft, FileText, X} from 'lucide-react';
import {Button} from '../components/ui/button';
import {SafeMarkdown} from '../components/safe-markdown';
import {coreClient} from '../core/client';
import {partnerName} from '../lib/partner-labels';
import {TurnActivity} from './turn-activity';
import {isMarkdownPath, messageAuthor, quoteHref, quoteKey, roomName, stamp, workspaceHref, workState, type CapturedQuote, type VersionRead, type View, type Work, type WorkDetail} from './workspace-chat-data';

type FileEntry = {name:string; file:string; directory:boolean};
type FileInspection = {file:string; sha256:string; kind:string; content:string};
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

function VersionPreview({id,attempt,initial}:{id:string;attempt:string;initial:'before'|'after'|'diff'}) {
  const [active,setActive]=useState(initial);
  const [version,setVersion]=useState<VersionRead>();
  const [error,setError]=useState('');
  const [retry,setRetry]=useState(0);
  useEffect(()=>{
    const ctl=new AbortController();
    setVersion(undefined);setError('');
    coreClient.request<VersionRead>('v1/workspace-work-version?'+new URLSearchParams({id,attempt_id:attempt}),{signal:ctl.signal})
      .then(value=>{if(!ctl.signal.aborted)setVersion(value);})
      .catch(error=>{if(!ctl.signal.aborted)setError(error.message);});
    return ()=>ctl.abort();
  },[id,attempt,retry]);
  if(error)return <p role="alert">{error} <Button size="xs" variant="outline" onClick={()=>setRetry(n=>n+1)}>重新读取版本</Button></p>;
  if(!version)return <p role="status">正在读取文件版本…</p>;
  const selected=active==='before'?version.before:active==='after'?version.after:undefined;
  return <section className="wd-chat-version" aria-label="文件版本">
    <div className="wd-chat-actions">
      {([['before','改前版本'],['after','交付版本'],['diff','修改差异']] as const).filter(([key])=>key==='before'||version.after).map(([key,label])=>
        <Button key={key} size="xs" variant={active===key?'secondary':'ghost'} aria-pressed={active===key} onClick={()=>setActive(key)}>{label}</Button>)}
      {selected&&<Button size="xs" variant="outline" onClick={()=>downloadVersion(selected.file,selected.content)}>下载此版本</Button>}
    </div>
    {selected&&<p className="wd-chat-hash">SHA-256 <code>{selected.sha256}</code></p>}
    <pre>{selected?.content??version.diff??''}</pre>
  </section>;
}

export function QuoteList({quotes,view,onRemove}:{quotes:CapturedQuote[];view:View;onRemove?:(quote:CapturedQuote)=>void}) {
  if(!quotes.length)return null;
  return <div className="wd-chat-quotes">
    {quotes.map(quote=><blockquote key={quoteKey(quote)}>
      <div>
        <a href={quoteHref(view,quote)}>{quote.author||(quote.member?partnerName(quote.member.provider):quote.role==='user'?'你':'原文')} · r{quote.revision}</a>
        {onRemove&&<Button type="button" size="icon-xs" variant="ghost" aria-label="移除引用" onClick={()=>onRemove(quote)}><X/></Button>}
      </div>
      <p>{quote.text}</p>
    </blockquote>)}
  </div>;
}

export function WorkCard({work,chatId}: {work:Work;chatId:string}) {
  return <article className="wd-chat-message wd-chat-work-card">
    <header><strong>{partnerName(work.partner_id)}</strong><time>{stamp.format(work.created*1000)}</time></header>
    <p>{work.title}</p>
    <div className="wd-chat-actions"><span><FileText size={14}/>{work.file}</span><span role="status">{workState(work.state)}</span>
      {work.delivery&&work.state!=='DELIVERED'&&<small>已有交付版本</small>}
      <a href={workspaceHref(chatId,work.origin.channel,'work',{kind:'task',id:work.id})}>任务详情</a>
    </div>
  </article>;
}

export function WorkInspector({id,view,onClose,onFollowup,onRefresh,refreshKey}:{
  id:string;view:View;onClose:()=>void;onFollowup:(work:Work)=>void;onRefresh:()=>void;refreshKey:string;
}) {
  const [work,setWork]=useState<WorkDetail>();
  const [error,setError]=useState('');
  const [version,setVersion]=useState<{attempt:string;tab:'before'|'after'|'diff'}>();
  useEffect(()=>{
    const ctl=new AbortController();
    coreClient.request<{work:WorkDetail}>('v1/workspace-work?'+new URLSearchParams({id}),{signal:ctl.signal})
      .then(value=>{if(!ctl.signal.aborted){if(value.work.origin.chat_id!==view.chatId)throw Error('此任务归属另一条聊天。');setWork(value.work);setError('');}})
      .catch(error=>{if(!ctl.signal.aborted)setError(error.message);});
    return ()=>ctl.abort();
  },[id,view.chatId,refreshKey]);
  return <aside className="wd-chat-inspector" aria-label="任务详情">
    <header><h2>任务详情</h2><Button variant="ghost" size="icon-sm" aria-label="关闭任务详情" onClick={onClose}><X/></Button></header>
    {error&&<p role="alert">{error} <Button size="xs" variant="outline" onClick={onRefresh}>重新读取任务</Button></p>}
    {!error&&!work&&<p role="status">正在读取任务详情…</p>}
    {work&&<>
      <h3>{work.title}</h3>
      <p>{partnerName(work.partner_id)} · {workState(work.state)}</p>
      <p>{work.file}</p>
      {work.delivery&&<p>交付时间 <time>{stamp.format(work.delivery.at*1000)}</time></p>}
      <div className="wd-chat-actions">
        <a href={workspaceHref(work.origin.chat_id,work.origin.channel,'chat')}>回到{roomName(work.origin.channel)} Chat</a>
        <a href={'#work/task/'+encodeURIComponent(work.task_id)}>原生运行和验收记录</a>
        {!work.delivery&&<Button variant="outline" size="xs" onClick={()=>onFollowup(work)}>补充修改</Button>}
      </div>
      {work.instructions.map((instruction,index)=><section key={instruction.id} className="wd-chat-round">
        <h4>{index===0?'原委托':'后续指令'} · {roomName(instruction.origin.channel)} {instruction.origin.side==='chat'?'Chat':'Work'}</h4>
        <time>{stamp.format(instruction.at*1000)}</time>
        <p className="wd-chat-message-text">{instruction.text}</p>
        <QuoteList quotes={instruction.references||[]} view={{...view,chatId:instruction.origin.chat_id,channel:instruction.origin.channel}}/>
        {instruction.attempt_id&&<Button size="xs" variant="outline" onClick={()=>setVersion({attempt:instruction.attempt_id,tab:'before'})}>查看本轮原稿</Button>}
        {instruction.baseline?.sha256&&<p className="wd-chat-hash">改前 SHA-256 <code>{instruction.baseline.sha256}</code></p>}
      </section>)}
      {!!work.source_messages?.length&&<details>
        <summary>查看来源消息</summary>
        {work.source_messages.map(message=><article key={message.id}>
          {message.href?.startsWith('#workspace/')?<a href={message.href}>{messageAuthor(message)} · 查看原文</a>:<strong>{messageAuthor(message)}</strong>}
          <p className="wd-chat-message-text">{message.text}</p>
        </article>)}
      </details>}
      {work.rounds.map((round,index)=><section className="wd-chat-round" key={round.attempt_id}>
        <h4>第 {index+1} 轮 · {round.delivery?'已交付':workState(round.state)}</h4>
        {round.answer&&<SafeMarkdown text={round.answer}/>}
        {round.problem&&<p role="status">{round.problem}</p>}
        {round.run_id&&<TurnActivity key={round.run_id} runId={round.run_id} active={!work.delivery&&round.state.toLowerCase()==='running'} deferred/>}
        {round.version&&<div className="wd-chat-actions">
          <Button size="xs" variant="outline" onClick={()=>setVersion({attempt:round.attempt_id,tab:'after'})}>{round.delivery?'交付版本':'本轮文件版本'}</Button>
          <Button size="xs" variant="outline" onClick={()=>setVersion({attempt:round.attempt_id,tab:'diff'})}>修改差异</Button>
        </div>}
      </section>)}
      {version&&<VersionPreview key={version.attempt+':'+version.tab} id={work.id} attempt={version.attempt} initial={version.tab}/>}
    </>}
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
