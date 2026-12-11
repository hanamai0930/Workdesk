import {useEffect,useRef,useState,type MouseEvent} from 'react';
import {coreClient} from '../core/client';
import type {WorkspaceObjectReference} from './workspace-file-sidebar';

type FileOption={file:string;project:string;title:string;sha256:string;number:number;at:number;
  version:{id:string;attempt_id:string;tab:'after'}};
type Options={files:FileOption[];more:boolean};

export function PriorDeliveries({chat,chosen,onChange,reveal,onUseCurrent}:{chat:string;chosen:WorkspaceObjectReference[];
  reveal:number;onUseCurrent:(event:MouseEvent<HTMLButtonElement>)=>void;onChange:(value:WorkspaceObjectReference[])=>void}) {
  const panel=useRef<HTMLDetailsElement>(null);
  const [open,setOpen]=useState(false);
  useEffect(()=>{if(reveal&&panel.current)panel.current.open=true;},[reveal]);
  const [query,setQuery]=useState('');
  const [options,setOptions]=useState<Options>();
  const [error,setError]=useState('');
  useEffect(()=>{
    if(!open)return;
    const ctl=new AbortController();
    setOptions(undefined);setError('');
    const timer=setTimeout(()=>{
      coreClient.request<Options>('v1/workspace-work-prior-files?'+new URLSearchParams({chat_id:chat,q:query}),{signal:ctl.signal})
        .then(value=>{if(!ctl.signal.aborted)setOptions(value);})
        .catch(cause=>{if(!ctl.signal.aborted)setError(String(cause.message||cause));});
    },query?150:0);
    return ()=>{clearTimeout(timer);ctl.abort();};
  },[chat,open,query]);
  return <details ref={panel} className="wd-prior-picker" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary className="sub">引用以前交付的文件</summary>
    {open&&<div className="wd-prior-files">
      {reveal>0&&!chosen.length&&<div className="tabline">选用哪份交付？<button className="chip" type="button" onClick={onUseCurrent}>仅用当前会话开始</button></div>}
      <input type="search" aria-label="筛选历史交付" placeholder="按文件、任务或工作区筛选" value={query} onChange={event=>setQuery(event.target.value)}/>
      {error?<p role="alert">{error}</p>:!options?<p role="status">正在读取交付记录…</p>:<>
        {options.files.map(item=>{
          const index=chosen.findIndex(ref=>ref.kind==='delivery'&&ref.file===item.file&&ref.version?.id===item.version.id&&ref.version.attempt_id===item.version.attempt_id);
          return <label key={JSON.stringify([item.version,item.file])} title={item.title}>
            <input type="checkbox" checked={index>=0} disabled={index<0&&chosen.length>=8} onChange={()=>onChange(index>=0?
              chosen.filter((_,i)=>i!==index):[...chosen,{kind:'delivery',file:item.file,sha256:item.sha256,version:item.version}])}/>
            <span>{item.file} · 第 {item.number} 版<small>{new Date(item.at*1000).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})} · {item.project} · {item.title}</small></span>
          </label>;
        })}
        {!options.files.length&&<p>没有匹配的已保存文件版本</p>}
        {options.more&&<p>输入文件或任务名可缩小范围</p>}
      </>}
    </div>}
  </details>;
}
