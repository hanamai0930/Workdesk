import {useEffect,useRef,useState} from 'react';
import {ArrowUpRight} from 'lucide-react';
import {SafeMarkdown} from '../components/safe-markdown';
import {coreClient} from '../core/client';
import {partnerName} from '../lib/partner-labels';
import {WorkspaceAvatar} from './workspace-avatar';
import type {WorkReceipt} from './workspace-chat-data';
import {DeliveryPreview} from './workspace-delivery-preview';
import './workspace-delivery-receipt.css';

export type ReceiptMode='message'|'preview';
type Props={mode:ReceiptMode;receipt:WorkReceipt;provider?:string;href:string};
type Step={at:number;provider:string;label:string};
type DeliveryFile={file:string;sha256:string;run_id?:string};
type Preview={provider:string;requirement:string;answer:string;truncated:boolean;steps:Step[];files:DeliveryFile[]};
const clock=new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false});

function WorkLink({href}:{href:string}){
  return <a className="receipt-link" href={href}>去 Work 查看<ArrowUpRight aria-hidden="true"/></a>;
}

function Message({receipt,provider,href}:Omit<Props,'mode'>){
  const at=new Date(receipt.at*1000);
  return <article className="task-receipt wd-delivery-message" data-work-receipt={receipt.work_id} data-receipt-style="message">
    <time dateTime={at.toISOString()}>{clock.format(at)}</time>
    <span>{provider&&partnerName(provider)+' '}{receipt.text}</span>
    <WorkLink href={href}/>
  </article>;
}

function Milestones({steps,owner}:{steps:Step[];owner:string}){
  if(!steps.length)return null;
  return <ol className="wd-receipt-steps" aria-label="本轮工作过程">
    {steps.map((step,index)=><li key={index}>
      <time dateTime={new Date(step.at*1000).toISOString()}>{clock.format(step.at*1000)}</time>
      {step.provider&&step.provider!==owner&&<b>{partnerName(step.provider)} </b>}{step.label}
    </li>)}
  </ol>;
}

function Artifacts({receipt,files}:{receipt:WorkReceipt;files:DeliveryFile[]}){
  if(!files.length||!receipt.attempt_id)return null;
  const attempt=receipt.attempt_id;
  const ordered=[...files].sort((left,right)=>Number(/\.(?:png|jpe?g|webp|gif|avif)$/i.test(right.file))-Number(/\.(?:png|jpe?g|webp|gif|avif)$/i.test(left.file)));
  const render=(f:DeliveryFile)=>f.run_id?
    <DeliveryPreview key={f.file} team={receipt.work_id} run={f.run_id} file={f.file} sha256={f.sha256}/>:
    <DeliveryPreview key={f.file} work={receipt.work_id} attempt={attempt} file={f.file} sha256={f.sha256}/>;
  return <>{render(ordered[0])}{ordered.length>1&&<details className="wd-receipt-files">
    <summary>其余 {ordered.length-1} 个交付文件</summary>{ordered.slice(1).map(render)}
  </details>}</>;
}

function PreviewReply({receipt,provider,href}:Omit<Props,'mode'>){
  const marker=useRef<HTMLDivElement>(null);
  const [preview,setPreview]=useState<Preview|null>(null);
  useEffect(()=>{
    const ctl=new AbortController();
    const file=marker.current;
    if(!file||!receipt.attempt_id)return;
    const query=new URLSearchParams({work_id:receipt.work_id,attempt_id:receipt.attempt_id});
    const observer=new IntersectionObserver(entries=>{
      if(!entries.some(entry=>entry.isIntersecting))return;
      observer.disconnect();
      coreClient.request<{preview:Preview|null}>('v1/workspace-delivery-receipt?'+query,{signal:ctl.signal})
        .then(data=>{if(!ctl.signal.aborted)setPreview(data.preview);})
        .catch(()=>{ /* The delivery notice and its history link remain available. */ });
    },{rootMargin:'220px'});
    observer.observe(file);
    return ()=>{observer.disconnect();ctl.abort();};
  },[receipt.work_id,receipt.attempt_id]);
  if(!preview?.answer?.trim())return <div ref={marker}><Message receipt={receipt} provider={provider} href={href}/></div>;
  const at=new Date(receipt.at*1000);
  return <article className="msg wd-receipt-reply" data-work-receipt={receipt.work_id} data-receipt-style="preview">
    <WorkspaceAvatar provider={preview.provider}/>
    <div className="body">
      <header className="meta"><b>{partnerName(preview.provider)}</b>
        <time dateTime={at.toISOString()}>{clock.format(at)}</time><small>{receipt.text}</small></header>
      {preview.requirement&&<p className="wd-receipt-requirement">{preview.requirement}</p>}
      <SafeMarkdown text={preview.answer}/>
      <Milestones steps={preview.steps} owner={preview.provider}/>
      <Artifacts receipt={receipt} files={preview.files}/>
      <footer>{preview.truncated&&<small>完整回复保存在 Work</small>}<WorkLink href={href}/></footer>
    </div>
  </article>;
}

export function DeliveryReceipt({mode,receipt,provider,href}:Props){
  const props={receipt,provider,href};
  return mode==='preview'&&receipt.attempt_id?
    <PreviewReply key={receipt.work_id+'/'+receipt.attempt_id} {...props}/>:<Message {...props}/>;
}
