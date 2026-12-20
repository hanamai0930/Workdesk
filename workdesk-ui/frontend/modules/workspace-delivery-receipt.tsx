import {useEffect,useRef,useState} from 'react';
import {ArrowUpRight} from 'lucide-react';
import {coreClient} from '../core/client';
import {partnerDisplayName as partnerName} from '../lib/partner-labels';
import {WorkspaceAvatar} from './workspace-avatar';
import {OutputImages} from '../components/output-images';
import type {DeliveryVerification,WorkReceipt} from './workspace-chat-data';
import {DeliveryFiles,UnarchivedFiles} from './workspace-delivery-preview';
import './workspace-delivery-receipt.css';

export type ReceiptMode='message'|'preview';
type Props={mode:ReceiptMode;receipt:WorkReceipt;provider?:string;href:string};
type DeliveryFile={file:string;sha256:string;run_id?:string};
type Preview={provider:string;outcome?:string[];files:DeliveryFile[];unarchived?:boolean;current_files?:string[];verification?:DeliveryVerification['state']};
export const verificationLabels={passed:'已通过',failed:'有失败项',incomplete:'证据待补'};
const clock=new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false});

function WorkLink({href}:{href:string}){
  return <a className="receipt-link" href={href}>去 Work 查看<ArrowUpRight aria-hidden="true"/></a>;
}

function Message({receipt,provider,href}:Omit<Props,'mode'>){
  const at=new Date(receipt.at*1000);
  return <article className="task-receipt wd-delivery-message" data-work-receipt={receipt.work_id} data-receipt-style="message">
    <time dateTime={at.toISOString()}>{clock.format(at)}</time>
    <span>{provider&&partnerName(provider)+' '}{receipt.text}</span>
    <OutputImages images={receipt.output_images}/>
    <WorkLink href={href}/>
  </article>;
}

function Artifacts({receipt,files,href}:{receipt:WorkReceipt;files:DeliveryFile[];href:string}){
  if(!files.length||!receipt.attempt_id)return <footer><WorkLink href={href}/></footer>;
  const attempt=receipt.attempt_id;
  const source=(file:DeliveryFile)=>file.run_id?
    {team:receipt.work_id,run:file.run_id,file:file.file,sha256:file.sha256}:
    {work:receipt.work_id,attempt,file:file.file,sha256:file.sha256};
  return <DeliveryFiles files={files.map(source)}><WorkLink href={href}/></DeliveryFiles>;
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
  if(!preview||(!preview.outcome?.length&&!preview.files.length&&!preview.unarchived))return <div ref={marker}><Message receipt={receipt} provider={provider} href={href}/></div>;
  const at=new Date(receipt.at*1000);
  return <article className="msg wd-receipt-reply" data-work-receipt={receipt.work_id} data-receipt-style="preview">
    <WorkspaceAvatar provider={preview.provider}/>
    <div className="body">
      <header className="meta"><b>{partnerName(preview.provider)}</b>
        <time dateTime={at.toISOString()}>{clock.format(at)}</time><small>{receipt.text}</small></header>
      {!!preview.outcome?.length&&<div className="wd-receipt-outcome">
        {preview.outcome.map((paragraph,index)=><p key={index}>{paragraph}</p>)}
      </div>}
      {preview.verification&&<p className="sub">交付自检 · {verificationLabels[preview.verification]}</p>}
      {preview.unarchived&&receipt.attempt_id&&<UnarchivedFiles work={receipt.work_id} attempt={receipt.attempt_id} files={preview.current_files??[]}/>}
      <OutputImages images={receipt.output_images}/>
      <Artifacts receipt={receipt} files={preview.files} href={href}/>
    </div>
  </article>;
}

export function DeliveryReceipt({mode,receipt,provider,href}:Props){
  const props={receipt,provider,href};
  return mode==='preview'&&receipt.attempt_id?
    <PreviewReply key={receipt.work_id+'/'+receipt.attempt_id} {...props}/>:<Message {...props}/>;
}
