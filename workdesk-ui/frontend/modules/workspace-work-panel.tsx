import {verificationLabels} from './workspace-delivery-receipt';
import {ProgressLine,WorkActivity} from './workspace-progress';
import {useEffect, useRef, useState} from 'react';
import {ArrowLeft, ClipboardList, FileText, GitPullRequest, PanelRight, Quote, X} from 'lucide-react';
import {Button} from '../components/ui/button';
import {SafeMarkdown} from '../components/safe-markdown';
import {OutputImages} from '../components/output-images';
import {coreClient,CoreRequestError} from '../core/client';
import {modelName,partnerDisplayName as partnerName} from '../lib/partner-labels';
import {WorkspaceRunSupplement,SupplementQueue} from './workspace-run-supplement';
import {WorkspaceApprovals} from './workspace-collaboration';
import {WorkspaceAvatar} from './workspace-avatar';
import {ReplyAttachments,WorkspaceFullRecord} from './workspace-full-record';
import {WorkGoalButton} from './work-goal';
import {DeliveryFiles,UnarchivedFiles} from './workspace-delivery-preview';
import {FileButton,FileSurface,FileTools} from '../components/file-actions';
import {previewActions,FileObjectContents,WorkspaceObjectSource,type WorkspaceFilePreview,type WorkspaceObjectReference} from './workspace-file-sidebar';
import {reviewPending, restrictedMessage, type MessagePrivacy, effortLabel, messageAuthor, quoteHref, quoteKey, roomName, stamp, workspaceHref, workState, type CapturedQuote, type Version, type VersionRead, type View, type Work, type WorkDetail} from './workspace-chat-data';

type FileEntry = {name:string; file:string; directory:boolean};
type Review = {id:string; revision:string; snapshot_hash:string; decision?:{value:'accept'|'return'}};
type ReviewChoice = 'accept'|'return';
const clock = new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false});
const permissionSummary:Record<string,string>={workspace:'请求批准',auto:'官方自动审核',full:'完全访问权限'};
export type FileTarget = {file:string;sha256:string};
type TargetVersion = FileTarget & {bytes:number};

export function WorkspaceWorkTargets({projectId,targets,fixed,quiet,picking,onPicked,onTargets,onVersions}:{
  projectId:string;targets:string[];fixed:boolean;quiet?:boolean;picking?:boolean;onPicked?:()=>void;onTargets:(files:string[])=>void;onVersions:(versions:FileTarget[])=>void;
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
          }}>{entry.name}{entry.directory?' /':''}</button>)}
    </div>
  </div>;
  if(fixed&&quiet)return versionError?<p role="alert">{versionError} <button type="button" className="chip" onClick={()=>setRetry(value=>value+1)}>重新核对目标版本</button></p>:null;
  return <div className="wd-chat-target">
    {targets.length>0&&files.map((file,index)=><div className="tabline" key={index}>
      <label>{files.length===1?'交付文件路径':`交付文件 ${index+1}`}
        <input value={file} readOnly={fixed} onFocus={()=>setSlot(index)}
          onChange={event=>change(files.map((value,i)=>i===index?event.target.value:value))}
           placeholder={files.length===1?'可留空。文件使用工作区相对路径':'工作区内的相对路径'}/>
      </label>
      {!fixed&&targets.length>0&&<button type="button" className="chip" aria-label={`移除交付文件 ${index+1}`}
        onClick={()=>{change(files.filter((_,i)=>i!==index));setSlot(0);}}>移除</button>}
    </div>)}

    {!fixed&&targets.some(Boolean)&&files.length<8&&<button type="button" className="chip" onClick={()=>{change([...files,'']);setSlot(files.length);}}>添加交付文件</button>}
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
        }}>{entry.name}{entry.directory?' /':''}</Button>)}
        {fileError&&<p role="alert">{fileError}</p>}
      </div>
    </details>}
    {versionError&&<p role="alert">{versionError}</p>}
    {!versionError&&targets.length>0&&targets.every(Boolean)&&!versions.length&&<p role="status">正在核对交付文件…</p>}
    {!!versions.length&&<ul>{versions.map(({file,sha256,bytes})=><li key={file}>
      {file} · {sha256?sha256.slice(0,12)+' · '+bytes.toLocaleString()+' 字节':'本轮新建'}
    </li>)}</ul>}
    {targets.length>0&&targets.every(Boolean)&&<Button type="button" size="xs" variant="ghost"
      onClick={()=>{setVersions([]);versionCallback.current([]);setRetry(value=>value+1);}}>重新核对目标版本</Button>}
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
  const [file,setFile]=useState<WorkspaceFilePreview>();
  const [sheet,setSheet]=useState<string>();
  const [error,setError]=useState('');
  const inline=version.kind==='text'&&!/\.csv$/i.test(version.file);
  useEffect(()=>{
    if(inline)return;
    const ctl=new AbortController();
    setFile(undefined);setError('');
    const query=new URLSearchParams({id,attempt_id:attempt,file:version.file,tab,...(sheet?{sheet}:{}),
      ...(tab==='current'?{sha256:version.sha256}:{})});
    coreClient.request<WorkspaceFilePreview>('v1/workspace-work-version?'+query,{signal:ctl.signal}).then(value=>{
      if(ctl.signal.aborted)return;
      if(value.sha256!==version.sha256||value.file!==version.file)throw Error('文件字节与版本记录不一致。');
      setFile(value);
    }).catch(cause=>{if(!ctl.signal.aborted)setError(cause.message);});
    return ()=>ctl.abort();
  },[id,attempt,tab,version.file,version.sha256,inline,sheet]);
  const preview=inline?version:file;
  if(error)return <p role="alert">{error}</p>;
  if(!preview)return <p role="status">正在读取文件版本…</p>;
  const actions=versionActions(id,attempt,tab,version.file,preview);
  return <FileSurface className="wd-chat-file-preview" file={actions}>
    <div className="wd-version-tools">
      <FileTools file={actions}/>
      <VersionChecksum sha256={version.sha256}/>
    </div>
    <FileObjectContents preview={preview} onSheet={setSheet} onReference={onReference?locator=>onReference({...locator,
      file:version.file,sha256:version.sha256,...(tab==='current'?{}:{version:{id,attempt_id:attempt,tab}})}):undefined}/>
  </FileSurface>;
}

function versionActions(work:string,attempt:string,tab:string,file:string,data?:WorkspaceFilePreview){
  return previewActions({source:'work',work,attempt,tab,file},
    'v1/workspace-work-version?'+new URLSearchParams({id:work,attempt_id:attempt,file,tab}),data);
}

type VersionComparison=VersionRead & {current?:Version|null;current_diff?:string;undo_block?:string;can_undo?:boolean};
function VersionPreview({id,attempt,initial,initialFile,onReference,onContinue,onCurrent,onRefresh}:{id:string;attempt:string;initial:'before'|'after'|'diff';
  initialFile?:string;onReference?:(reference:WorkspaceObjectReference)=>void;onContinue?:()=>void;onCurrent?:(file:FileTarget)=>void;onRefresh:()=>void}) {
  const [active,setActive]=useState<'before'|'after'|'diff'|'current'>(initial);
  const [selectedFile,setSelectedFile]=useState(initialFile);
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
    const query=new URLSearchParams({id,attempt_id:attempt,...(selectedFile?{file:selectedFile}:{})});
    coreClient.request<VersionComparison>('v1/workspace-work-version?'+query,{signal:ctl.signal})
      .then(value=>{if(!ctl.signal.aborted)setVersion(value);})
      .catch(error=>{if(!ctl.signal.aborted)setError(error.message);});
    return ()=>ctl.abort();
  },[id,attempt,retry,selectedFile]);
  if(error)return <p role="alert">{error} <Button size="xs" variant="outline" onClick={()=>setRetry(n=>n+1)}>重新读取版本</Button></p>;
  if(!version)return <p role="status">正在读取文件版本…</p>;
  const selected=active==='before'?version.before:active==='after'?version.after:undefined;
  const after=version.after;
  const changed=!!after&&version.current!==undefined&&version.current?.sha256!==after.sha256;
  const compareObjects=active==='diff'&&version.before&&after&&(version.before.kind!=='text'||after.kind!=='text');
  const compareCurrent=active==='current'&&version.current&&after&&(version.current.kind!=='text'||after.kind!=='text');
  async function undo() {
    if(!after||busy||unknown)return;
    setBusy(true);setUndoError('');setConfirm(false);
    try{
      await coreClient.command('workspace-work.undo',{id,attempt_id:attempt,file:after.file,sha256:after.sha256,confirm:true},undefined,owner);
      setNotice(version?.before?'已恢复本轮改前版本。':'已撤销本轮创建的文件。');onRefresh();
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
    {version.files.length>1&&<label>查看文件<select value={version.file} onChange={event=>{
      setSelectedFile(event.target.value);setVersion(undefined);setConfirm(false);setUndoError('');setNotice('');
    }}>{version.files.map(file=><option key={file}>{file}</option>)}</select></label>}
    {version.files.length===1&&<strong className="wd-version-file">{version.file}</strong>}
    {after&&version.undo_block&&<p className="wd-version-state" data-changed={changed} role="status">{version.undo_block}</p>}
    <div className="tabs">
      {([['before','改前版本'],['after','交付版本'],['diff','修改差异'],['current','交付与当前']] as const)
        .filter(([key])=>key==='before'||(key==='current'?version.current!==undefined:after)).map(([key,label])=>
        <button key={key} type="button" className={'chip'+(active===key?' on':'')} data-changed={key==='current'&&changed}
          aria-pressed={active===key} onClick={()=>setActive(key)}>{label}</button>)}
    </div>
    {active==='current'&&version.current&&!compareCurrent&&<VersionChecksum sha256={version.current.sha256} current/>}
    {selected&&(active==='before'||active==='after')?<VersionFile key={active+':'+selected.file} id={id} attempt={attempt}
      tab={active} version={selected} onReference={onReference}/>:
      active==='before'?<p>本轮开始时此文件尚不存在。</p>:
        active==='after'?<p>本轮尚无此文件的交付版本。</p>:
        compareCurrent?<>
          <p>{version.current_diff||'当前文件与交付版本一致。'}</p>
          <div className="wd-work-version-compare" aria-label="交付与当前版本对照">
            <section><h5>交付版本</h5><VersionFile id={id} attempt={attempt} tab="after" version={after!} onReference={onReference}/></section>
            <section><h5>当前版本</h5><VersionFile id={id} attempt={attempt} tab="current" version={version.current!} onReference={onReference}/></section>
          </div>
        </>:compareObjects?<>
          <p>{version.diff||'文件内容没有变化。'}</p>
          <div className="wd-work-version-compare" aria-label="改前与交付版本对照">
            <section><h5>改前版本</h5><VersionFile id={id} attempt={attempt} tab="before" version={version.before!} onReference={onReference}/></section>
            <section><h5>交付版本</h5><VersionFile id={id} attempt={attempt} tab="after" version={after!} onReference={onReference}/></section>
          </div>
        </>:
          <pre>{active==='current'?(version.current===null?'当前工作区中找不到此文件。':version.current_diff||'当前文件与交付版本一致。'):version.diff||'文件内容没有变化。'}</pre>}
    {after&&<div className="tabline">
      {version.can_undo&&!confirm&&!unknown&&<button type="button" className="chip" disabled={busy} onClick={()=>setConfirm(true)}>撤销本轮修改</button>}
      {onContinue&&<button type="button" className="chip" onClick={onContinue}>继续修改</button>}
      {onCurrent&&active==='current'&&version.current&&version.files.length===1&&version.current.sha256!==after.sha256&&
        <button type="button" className="chip" onClick={()=>onCurrent({file:version.file,sha256:version.current!.sha256})}>以当前版继续</button>}
      <button type="button" className="chip" disabled={busy} onClick={()=>{setConfirm(false);setRetry(n=>n+1);}}>重新检查当前文件</button>
    </div>}
    {confirm&&<div className="detailbox"><p>{version.before?'将 '+version.file+' 恢复成本轮改前版本。':'将删除本轮新建的 '+version.file+'。'}任务中仍可查看交付版本。</p>
      <button type="button" className="chip" onClick={()=>void undo()}>确认撤销</button>
      <button type="button" className="chip" onClick={()=>setConfirm(false)}>取消</button>
    </div>}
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

export function workSubject(work:Work){
  const text=work.requirement?.trim();
  if(!text||text===work.title||!text.startsWith(work.title))return work.title;
  const sentences=text.split(/(?<=[。！？])|\n/).map(line=>line.trim()).filter(Boolean);
  const first=sentences[0];
  const subject=sentences.length>1&&first.length<40&&/^(接续上轮|接着上次|基于上轮)/.test(first)?sentences[1]:first;
  if(subject.length<=110)return subject;
  const excerpt=subject.slice(0,96);
  return (excerpt.replace(/[a-zA-Z0-9_-]+$/,'').trimEnd()||excerpt)+'…';
}

export function MessageScope({message}:{message:MessagePrivacy}) {
  const pending=reviewPending(message);
  // The temporary hold protects the original. Only a manual restriction is final before the reply.
  const scope=pending?message.privacy_floor:message.memory_privacy;
  const label=[scope?.partner_id&&'仅两人可读',scope?.forbidden&&'禁记'].filter(Boolean).join(' · ');
  const partial=!pending&&!!message.memory_privacy?.spans?.length;
  if(!label&&!pending)return null;
  return <small className="wd-memory-scope-note" data-pending={pending&&!label||undefined}
    title={pending?'伙伴尚未确认本条的阅读范围，暂不向其他伙伴共享。':partial?'本条含受限内容，只能引用可共享的选段。':undefined}>
    {partial?'部分内容 · ':''}{label||'暂不共享'}
  </small>;
}

export function WorkCard({work,chatId,disabled,onRefresh,inspected}: {inspected?:boolean;work:Work;chatId:string;disabled?:boolean;onRefresh?:()=>void}) {
  const files=workFiles(work);
  const delivery=work.delivery;
  const delivered=delivery?(delivery.file_order??(delivery.manifest?Object.keys(delivery.manifest):files)):[];
  return <article className="msg wd-chat-work-card">
    <WorkspaceAvatar provider={work.partner_id}/>
    <div className="body">
      <div className="meta"><b>{partnerName(work.partner_id)}</b><time>{clock.format((work.answered_at||work.created)*1000)}</time>
        <span className="sub" role="status" data-state={work.state}>{workState(work.state)}</span><MessageScope message={work}/></div>
      {!inspected&&<WorkActivity runId={work.run_id} state={work.state} hasAgents={work.has_subagents}/>}
      <div>
        <p className={work.answer?'wd-work-subject':''} title={work.requirement}>{workSubject(work)}</p>
        {work.progress&&<ProgressLine progress={work.progress} recordHref={workspaceHref(work.origin.chat_id,work.origin.channel,'work',{kind:'task',id:work.id})+'/activity/'+encodeURIComponent(work.progress.attempt_id||'')}/>}
        {work.outcome?work.outcome.map((line,i)=><p key={i}>{line}</p>):work.answer&&<SafeMarkdown text={work.answer}/>}
        <OutputImages images={work.output_images}/>
        <div className="row">
          {files.length>0&&!delivered.length&&<a className="trace filechip" href={workspaceHref(chatId,work.origin.channel,'work',{kind:'task',id:work.id,file:true})}><FileText aria-hidden="true"/>
            {files.length>1?`${files.length} 个交付文件`:files[0]}</a>}
          <a className="trace" href={workspaceHref(chatId,work.origin.channel,'work',{kind:'task',id:work.id})}><ClipboardList aria-hidden="true"/>任务详情</a>
          {work.truncated&&<span className="sub">详情中可查看完整回复</span>}
        </div>
      </div>
      {delivery&&delivered.length>0&&<DeliveryFiles versionHref={delivered.length===1?workspaceHref(chatId,work.origin.channel,'work',{kind:'task',id:work.id,file:true}):undefined}
        files={delivered.map(file=>({work:work.id,attempt:delivery.attempt_id,
        file,sha256:delivery.manifest?.[file]?.sha256||(delivered.length===1?delivery.sha256:undefined)}))}/>}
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
    <Verification delivery={delivery}/>
    <p role="status">{result?.decision?.value==='accept'?'已验收':result?.decision?.value==='return'?'已退回':result?'已交付':'正在核对交付版本…'}</p>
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

export function WorkInspector({id,view,onDelivered,onClose,onFollowup,onRefresh,refreshKey,onReference,onTool,onDecisionSource}:{
  onDelivered?:(work:WorkDetail)=>void;
  id:string;view:View;onClose:()=>void;onFollowup:(work:Work,basedOn?:string,currentBase?:FileTarget)=>void;onRefresh:()=>void;refreshKey:string;
  onReference?:(reference:WorkspaceObjectReference)=>void;
  onTool?:(kind:'document'|'computer',taskId:string)=>void;
  onDecisionSource?:(work:Work, origin:Work['origin'], id:string, text:string, kind:'instruction'|'activity')=>void;
}) {
  const [work,setWork]=useState<WorkDetail>();
  const [error,setError]=useState('');
  const [selectedVersion,setVersion]=useState<VersionSelection>();
  const [tab,setTab]=useState<'overview'|'activity'|'versions'|'review'|'record'>(view.workAttempt?'activity':'overview');
  useEffect(()=>{setTab(view.workAttempt?'activity':'overview');setVersion(undefined);},[id,view.workAttempt,view.workInstruction]);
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
  },[id,view.chatId,refreshKey]);
  const files=work?workFiles(work):[];
  const fixed=!!(work?.files?.length||work?.file);
  const hasDeliveredFiles=work?.delivery?.manifest?Object.keys(work.delivery.manifest).length>0:fixed;
  const resultAnswer=work?.rounds.find(round=>round.attempt_id===work?.delivery?.attempt_id)?.answer;
  const version=selectedVersion||(view.taskFile&&work&&files.length?
    view.workVersion?{attempt:view.workVersion,tab:'after' as const}:taskFileVersion(work):undefined);
  const versionDelivery=work?.rounds.find(round=>round.attempt_id===version?.attempt)?.delivery;
  return <aside id="workspace-width-target-inspector" className="sidepanel wd-chat-inspector" aria-label="任务详情">
    <header className="panelhead"><PanelRight size={16} aria-hidden="true"/><span>{version?'文件版本':'任务详情'}</span>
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
        <VersionPreview key={version.attempt+':'+version.tab+':'+(version.file||'')} id={work.id} attempt={version.attempt} initial={version.tab}
          initialFile={version.file} onRefresh={onRefresh} onReference={onReference} onContinue={()=>onFollowup(work,versionDelivery?.attempt_id)}
          onCurrent={fixed?current=>onFollowup(work,undefined,current):undefined}/>
        {versionDelivery&&<DeliveryReview key={versionDelivery.result_id} taskId={work.task_id} delivery={versionDelivery}/>}
      </>:<>
        <SupplementQueue work={work} onRefresh={onRefresh}/>
        <nav className="wd-work-detail-tabs"  aria-label="任务详情分页">
          {([['overview','任务详情'],['activity','运行记录'],['versions','文件版本'],['review','交付验收'],['record','完整记录']] as const).filter(([key])=>key!=='versions'||files.length).map(([key,label])=>
            <button key={key} type="button" className={'chip'+(tab===key?' on':'')} aria-pressed={tab===key} onClick={()=>setTab(key)}>{label}</button>)}
        </nav>
        {tab==='record'&&<WorkspaceFullRecord key={id} work={work} view={view} onVersion={(attempt,tab)=>setVersion({attempt,tab})}/>}
        {tab==='overview'&&<><section className="detailbox">
          <h4>任务要求</h4>
          <p><strong>{workSubject({...work,requirement:work.instructions[0]?.text})}</strong></p>
           <div className="tabline">{files.map(file=>{
            const {attempt,tab}=taskFileVersion(work);
            return <FileButton key={file} className="chip filechip" file={versionActions(id,attempt,tab,file)}
              open={()=>setVersion({attempt,tab,file})}><FileText aria-hidden="true"/>{file}</FileButton>;
           })}</div>
        </section>
        <section className="detailbox">
          <h4>分工与时间</h4>
          <WorkActivity runId={work.rounds.at(-1)?.run_id} state={work.state} hasAgents={work.rounds.at(-1)?.has_subagents}/>
          <p>{partnerName(work.partner_id)} 执行</p>
          <p><span className="worktag">{workState(work.state)}</span>　委托 <time>{stamp.format(work.created*1000)}</time>
            {work.delivery&&<>　交付 <time>{stamp.format(work.delivery.at*1000)}</time></>}</p>
          {work.progress&&<ProgressLine progress={work.progress} recordHref={workspaceHref(work.origin.chat_id,work.origin.channel,'work',{kind:'task',id:work.id})+'/activity/'+encodeURIComponent(work.progress.attempt_id||'')}/>}
          <div className="tabline">
            <a className="chip" href={workspaceHref(work.origin.chat_id,work.origin.channel,'chat')}>回到{roomName(work.origin.channel)} Chat</a>
            <button type="button" className="chip" onClick={()=>onFollowup(work)}>{work.delivery?'继续修改':'补充修改'}</button>
             {work.delivery&&<button type="button" className="chip" onClick={()=>files.length?setVersion({attempt:work.delivery!.attempt_id,tab:'after'}):setTab('review')}>{files.length?'查看交付版本':'查看交付结果'}</button>}
          </div>
          {work.delivery&&<details><summary className="sub">后续安排</summary><div className="tabline">
            <a className="chip" href={'#planning/schedule/'+encodeURIComponent(work.task_id)}>安排下一次执行</a>
            <WorkGoalButton taskId={work.task_id} inline defaults={{title:work.title,goal:work.instructions[0]?.text}}/>
          </div></details>}
          {onTool&&<details><summary className="sub">手动工具</summary>
            <div className="tabline">
              <button type="button" className="chip" onClick={()=>onTool('document',work.task_id)}>文档工具</button>
              <button type="button" className="chip" onClick={()=>onTool('computer',work.task_id)}>电脑与开发工具</button>
            </div>
          </details>}
        </section>
        {work.instructions.map((instruction,index)=><section key={instruction.id} id={'workspace-instruction-'+instruction.id} className="detailbox wd-chat-round">
          <h4>{index===0?'原委托':'后续指令'} · {roomName(instruction.origin.channel)} {instruction.origin.side==='chat'?'Chat':'Work'}</h4>
          <small><time>{stamp.format(instruction.at*1000)}</time></small> <MessageScope message={instruction}/>
          {instruction.configuration&&<p className="sub" aria-label="派工时的配置">{[instruction.configuration.source_label,modelName(instruction.configuration.model),effortLabel(instruction.configuration.effort),instruction.configuration.work_access_label||permissionSummary[instruction.configuration.work_access||'']].filter(Boolean).join(' · ')}</p>}
          {instruction.source_collaboration&&<p><a className="chip" href={instruction.source_collaboration.href}>
            原协作 · {instruction.source_collaboration.title}</a> 已带入 {instruction.source_collaboration.attempt_ids.length} 轮记录
            {instruction.source_collaboration.candidate&&<> · 候选路径 {instruction.source_collaboration.candidate}</>}
            {instruction.source_collaboration.output&&<> · 原交付路径 {instruction.source_collaboration.output}</>}</p>}
          <p className="wd-chat-message-text">{instruction.text}</p>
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
           {fixed&&instruction.attempt_id&&<button type="button" className="chip" onClick={()=>setVersion({attempt:instruction.attempt_id,tab:'before'})}>查看本轮原稿</button>}
           {Boolean(Object.keys(instruction.baselines||{}).length||work.file)&&<details><summary>改前文件指纹</summary>
             {Object.entries(instruction.baselines||(work.file?{[work.file]:instruction.baseline}:{})).map(([file,baseline])=><div key={file} className="wd-chat-hash">
               {file} · {baseline?<>改前 SHA-256 <ChecksumValue key={baseline.sha256} sha256={baseline.sha256}/></>:'本轮开始时尚不存在'}
             </div>)}
           </details>}
        </section>)}
        {!!work.source_messages?.length&&<details className="detailbox">
          <summary>查看来源消息</summary>
          {work.source_messages.map(message=><article key={message.id}>
            {message.href?.startsWith('#workspace/')?<a href={message.href}>{messageAuthor(message)} · 查看原文</a>:<strong>{messageAuthor(message)}</strong>}
            <p className="wd-chat-message-text">{message.text}</p>
          </article>)}
        </details>}</>}
        {(tab==='activity'||tab==='versions')&&work.rounds.map((round,index)=><section className="detailbox wd-chat-round" id={'workspace-round-'+round.attempt_id} key={round.attempt_id}>
          <h4>第 {index+1} 轮 · {round.delivery?'已交付':workState(round.state)}</h4>
          {round.delivery&&<Verification delivery={round.delivery}/>}
          {tab==='activity'&&<>{round.delivery&&!Object.keys(round.delivery.manifest||{}).length&&!round.delivery.sha256&&round.answer&&/\]\(/.test(round.answer)&&
            <ReplyAttachments work={work.id} attempt={round.attempt_id}/>}
          {round.compactions?.map(item=><div className="task-receipt" key={item.id}>
            <time dateTime={new Date(item.at*1000).toISOString()}>{stamp.format(item.at*1000)}</time>
            <span>{partnerName(item.provider)} 完成第 {item.number} 次压缩</span>
          </div>)}{round.answer&&<SafeMarkdown text={round.answer}/>}
          <OutputImages images={round.output_images}/>
          {onDecisionSource&&!restrictedMessage(work)&&round.answer?.trim()&&['COMPLETED','DELIVERY_PENDING','ROUND_COMPLETE','NO_FILE_CHANGE','DELIVERED'].includes(round.state.toUpperCase())&&
            <button type="button" className="chip" onClick={()=>onDecisionSource(work,work.origin,round.attempt_id,round.answer!,'activity')}>设为约定</button>}
          {round.problem&&<p role="status">{round.problem}</p>}
          {round.run_id&&<>
             <a className="chip" href={'#work/partners/run/'+encodeURIComponent(round.run_id)}>打开原生运行与审批</a>
            <WorkActivity runId={round.run_id} state={round.state} hasAgents={round.has_subagents}/>
            <WorkspaceApprovals approvals={round.approvals} onRefresh={onRefresh}/>
            <WorkspaceRunSupplement runId={round.run_id} attemptId={round.attempt_id} enabled={round.can_steer}
              label="补充当前执行" onRefresh={onRefresh}/>
          </>}</>}
           {fixed&&tab==='versions'&&<button type="button" className="chip" onClick={()=>setVersion({attempt:round.attempt_id,tab:'before'})}>查看本轮原稿</button>}
          {round.version&&(!round.version.manifest||Object.keys(round.version.manifest).length>0)&&<div className="tabline">
            <button type="button" className="chip" onClick={()=>setVersion({attempt:round.attempt_id,tab:'after'})}><FileText aria-hidden="true"/>{round.delivery?'交付版本':'本轮文件版本'}</button>
             {fixed&&<button type="button" className="chip" onClick={()=>setVersion({attempt:round.attempt_id,tab:'diff'})}><GitPullRequest aria-hidden="true"/>修改差异</button>}
          </div>}
        </section>)}
         {tab==='review'&&(work.delivery?<>{resultAnswer&&(hasDeliveredFiles?<details className="detailbox"><summary>交付回复原文</summary><SafeMarkdown text={resultAnswer}/></details>:
           <section className="detailbox"><h4>交付结果</h4><SafeMarkdown text={resultAnswer}/></section>)}
           <DeliveryReview key={work.delivery.result_id} taskId={work.task_id} delivery={work.delivery}/></>:
          <section className="detailbox"><p>尚未交付。</p></section>)}
      </>)}
    </div>
  </aside>;
}
