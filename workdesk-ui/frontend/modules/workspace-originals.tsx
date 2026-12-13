import {useEffect,useState,type FormEvent} from 'react';
import {coreClient} from '../core/client';
import {SafeMarkdown} from '../components/safe-markdown';
import {partnerDisplayName as partnerName} from '../lib/partner-labels';
import {roomName,type CapturedQuote,type Original,type View} from './workspace-chat-data';

const when=new Intl.DateTimeFormat('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});
function OriginalResult({record,query,onQuote,onClose}:{record:Original;query:string;onQuote:(quote:CapturedQuote)=>void;onClose:()=>void}) {
  const [expanded,setExpanded]=useState(false);
  const author=record.role==='user'?'你':record.author?partnerName(record.author):'伙伴';
  const channel=roomName(record.location.channel);
  const text=record.text||'';
  const plain=text.replace(/\[([^\]]+)\]\(([^)]+)\)/g,'$1').replace(/\*\*([^*]+)\*\*/g,'$1').replace(/\s+/g,' ').trim();
  const found=query?plain.toLowerCase().indexOf(query.toLowerCase()):-1;
  const before=Array.from(found<0?'':plain.slice(0,found));
  const start=Math.max(0,before.length-30);
  const chars=Array.from(plain),length=Math.max(115,Array.from(query).length+45);
  const snippet=(start?'…':'')+chars.slice(start,start+length).join('')+(chars.length>start+length?'…':'');
  const match=query?snippet.toLowerCase().indexOf(query.toLowerCase()):-1;
  return <article className="workspace-original-row">
    <div className="workspace-reading-meta"><span>{[author,channel===author?'':channel,record.location.side==='work'?'Work':'Chat'].filter(Boolean).join(' · ')}</span><time dateTime={new Date(record.at*1000).toISOString()}>{when.format(record.at*1000)}</time></div>
    {expanded?<SafeMarkdown text={text}/>:<p>{match<0?snippet:<>{snippet.slice(0,match)}<mark>{snippet.slice(match,match+query.length)}</mark>{snippet.slice(match+query.length)}</>}</p>}
    <div className="workspace-reading-actions">
      {chars.length>length&&<button className="chip" type="button" aria-expanded={expanded} onClick={()=>setExpanded(!expanded)}>{expanded?'收起':'展开全文'}</button>}
      <a className="chip" href={record.href} onClick={onClose}>打开原记录</a>
      {text&&<button className="chip" type="button" onClick={()=>{
        onQuote({chat_id:record.location.chat_id,channel:record.location.channel,side:record.location.side,href:record.href,
          message_id:record.message_id,revision:record.revision,text_sha256:record.text_sha256,start:0,end:Array.from(text).length,text,author});
        onClose();
      }}>引用原文</button>}
    </div>
  </article>;
}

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
    <form className="workspace-original-search" onSubmit={submit}>
      <input aria-label="搜索当前工作区的 Chat 和 Work 原文" placeholder="在当前工作区搜索关键词" type="search" value={input} maxLength={180} onChange={event=>setInput(event.target.value)}/>
      <button className="secondary" type="submit">搜索</button>
    </form>
    {status&&<p role="status">{status}</p>}
    {records.map(record=><OriginalResult key={record.href+record.message_id} record={record} query={search.value} onQuote={onQuote} onClose={onClose}/>)}
  </div>;
}
