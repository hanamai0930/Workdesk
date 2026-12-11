import {useEffect,useId,useRef,useState,type ReactNode} from 'react';
import {coreClient} from '../core/client';
import './workspace-quota.css';

type Identity={id:string;revision:number|string};
export type WorkspaceQuota={
  connection_id:string;connection_revision:string;state:'unknown'|'available'|'low'|'exhausted'|'stale';
  remaining_percent:number|null;reset_at:number|null;observed_at:number|null;readable:boolean;checking:boolean;source:string|null;
  windows:{minutes:number|null;remaining_percent:number;reset_at:number|null;name:string}[];
  balances:{currency:string;total_balance:string}[];
};
type MapByConnection=Record<string,WorkspaceQuota|undefined>;
export function useWorkspaceQuota(connections:readonly Identity[]):MapByConnection {
  const key=JSON.stringify([...new Map(connections.map(c=>[c.id,String(c.revision)])).entries()].sort());
  const [received,setReceived]=useState<{key:string;values:MapByConnection}>();
  useEffect(()=>{
    const entries=JSON.parse(key) as [string,string][];
    if(!entries.length)return;
    const controller=new AbortController();
    let timer:number|undefined,busy=false,lastRefresh=0,checkCount=0;
    async function read(){
      if(controller.signal.aborted||busy||document.hidden)return;
      busy=true;
      let delay=15000;
      try{
        const params=new URLSearchParams(entries.map(([id])=>['id',id]));
        if(Date.now()-lastRefresh>=120000){params.set('refresh','1');lastRefresh=Date.now();checkCount=0;}
        const data=await coreClient.request<{connections:MapByConnection}>('v1/workspace-quota?'+params,{signal:controller.signal});
        const values:MapByConnection=Object.create(null);
        for(const [id,rev] of entries){
          const q=data.connections[id];
          if(q?.connection_id===id&&String(q.connection_revision)===rev)values[id]=q;
        }
        if(!controller.signal.aborted)setReceived({key,values});
        if(Object.values(values).some(row=>row?.checking)&&++checkCount<=4)delay=2500;
      }catch{if(!controller.signal.aborted)setReceived({key,values:{}});}
      finally{busy=false;if(!controller.signal.aborted&&!document.hidden){window.clearTimeout(timer);timer=window.setTimeout(read,delay);}}
    }
    const visible=()=>{window.clearTimeout(timer);if(!document.hidden)void read();};
    document.addEventListener('visibilitychange',visible);
    void read();
    return ()=>{controller.abort();window.clearTimeout(timer);document.removeEventListener('visibilitychange',visible);};
  },[key]);
  return received?.key===key?received.values:{};
}
const percent=(n:number|null)=>n==null?'':new Intl.NumberFormat('zh-CN',{maximumFractionDigits:2}).format(n)+'%';
function when(n:number|null){
  if(!n)return '';
  const d=new Date(n*1000);
  return new Intl.DateTimeFormat('zh-CN',{...(d.toDateString()===new Date().toDateString()?{}:{month:'numeric',day:'numeric'}),hour:'2-digit',minute:'2-digit',hour12:false}).format(d);
}
function label(q:WorkspaceQuota){
  if(q.state==='exhausted')return '耗尽';
  if(q.state==='stale')return '待更新';
  if(q.state==='unknown')return '未知';
  return percent(q.remaining_percent)||(q.state==='low'?'偏低':'可用');
}
function windowName(v:WorkspaceQuota['windows'][number]){
  const m=v.minutes;
  return m===10080?'周额度':m===1440?'日额度':m&&m%60===0?m/60+' 小时额度':m?m+' 分钟额度':v.name||'额度窗口';
}
export function PartnerQuota({name,quota:q,children}:{name:string;quota?:WorkspaceQuota;children:ReactNode}){
  const [expanded,setExpanded]=useState<string>();
  const id=useId(),btn=useRef<HTMLButtonElement>(null);
  if(!q)return <>{children}</>;
  const identity=JSON.stringify([q.connection_id,q.connection_revision]);
  const open=expanded===identity;
  const summary=name+'额度 · '+label(q);
  return <div className="wd-peer-quota" data-quota-state={q.state} onKeyDown={e=>{if(open&&e.key==='Escape'){e.stopPropagation();setExpanded(undefined);btn.current?.focus();}}}>
    {children}<button type="button" ref={btn} className="wd-quota-summary" aria-label={summary} title={summary}
      aria-expanded={open} aria-controls={open?id:undefined} onClick={()=>setExpanded(open?undefined:identity)}>{label(q)}</button>
    {open&&<div className="wd-quota-detail" id={id} role="region" aria-label={name+'额度详情'}>
      {q.state==='stale'&&<div>上次读数已过期</div>}
      {q.state==='unknown'&&<div>暂无可核实的额度</div>}
      {q.windows.map((v,i)=><div key={i}><b>{windowName(v)}</b> · 剩余 {percent(v.remaining_percent)}
        {v.reset_at!=null&&<small>{when(v.reset_at)} 重置</small>}</div>)}
      {q.balances.map((v,i)=><div key={i}>余额 {v.total_balance} {v.currency}</div>)}
      {!q.windows.length&&q.reset_at!=null&&<div>{when(q.reset_at)} 重置</div>}
      {q.observed_at!=null&&<small>{when(q.observed_at)} 观测</small>}
      {q.checking&&<small>正在读取额度</small>}
    </div>}
  </div>;
}
export function QuotaHint({name,quota:q}:{name:string;quota?:WorkspaceQuota}){
  if(!q||!['low','exhausted'].includes(q.state))return null;
  return <small className="wd-quota-hint">{name}额度{q.state==='low'?'偏低':'已耗尽'}{q.remaining_percent!=null?' · 剩余 '+percent(q.remaining_percent):''}{q.reset_at?' · '+when(q.reset_at)+' 重置':''}</small>;
}
