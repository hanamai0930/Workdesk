import {useEffect,useState,type FormEvent} from 'react';
import {coreClient} from '../core/client';
import {partnerName} from '../lib/partner-labels';
import {roomName,type CapturedQuote,type Original,type View} from './workspace-chat-data';

export function WorkspaceOriginals({view,onQuote,onClose}:{view:View;onQuote:(quote:CapturedQuote)=>void;onClose:()=>void}) {
  const [input,setInput]=useState('');
  const [search,setSearch]=useState({value:''});
  const [records,setRecords]=useState<Original[]>([]);
  const [status,setStatus]=useState('正在读取原文…');
  useEffect(()=>{
    const abort=new AbortController();
    const params=new URLSearchParams({id:view.chatId,channel:view.channel,q:search.value});
    void coreClient.request<{records:Original[]}>('v1/workspace-context?'+params,{signal:abort.signal}).then(result=>{
      if(abort.signal.aborted)return;
      setRecords(result.records);setStatus(result.records.length?'':'此工作区暂时没有匹配的原文。');
    }).catch(error=>{if(!abort.signal.aborted)setStatus(error instanceof Error?error.message:String(error));});
    return ()=>abort.abort();
  },[view.chatId,view.channel,search]);
  function submit(event:FormEvent) {
    event.preventDefault();setStatus('正在查找原文…');setRecords([]);setSearch({value:input.trim()});
  }
  return <div className="workspace-summary-body">
    <form onSubmit={submit}>
      <label>搜索当前工作区的 Chat 和 Work 原文<input type="search" value={input} maxLength={180} onChange={event=>setInput(event.target.value)}/></label>
      <button className="secondary" type="submit">搜索</button>
    </form>
    {status&&<p role="status">{status}</p>}
    {records.map(record=><article className="detailbox" key={record.message_id}>
      <small>{roomName(record.location.channel)} · {record.location.side==='work'?'Work':'Chat'} · {record.author?partnerName(record.author):'你'}</small>
      <p>{record.text&&record.text.length>420?record.text.slice(0,420)+'…':record.text}</p>
      <div className="actions">
        <a className="chip" href={record.href} onClick={onClose}>打开原记录</a>
        {record.text&&<button className="chip" type="button" onClick={()=>{
          const text=record.text!;
          onQuote({chat_id:record.location.chat_id,channel:record.location.channel,side:record.location.side,href:record.href,
            message_id:record.message_id,revision:record.revision,
            text_sha256:record.text_sha256,start:0,end:[...text].length,text,author:record.author?partnerName(record.author):'你'});
          onClose();
        }}>引用原文</button>}
      </div>
    </article>)}
  </div>;
}
