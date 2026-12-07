import {useEffect, useRef, useState} from 'react';
import {coreClient} from '../core/client';

type Step = {id:string; label?:string; state:string; text?:string; append?:boolean; stream?:string};
type ActivityPage = {steps:Step[]; reported_model?:string; upstream_model?:boolean; cursor:number; has_more:boolean};
const states:Record<string,string> = {
  accepted:'已接收，待下一步采用', not_applied:'本轮结束前未采用', unknown:'回执待核对',
  running:'执行中', in_progress:'执行中', pending:'等待执行', received:'已接收', completed:'已完成', failed:'失败', cancelled:'已取消',
};

export function TurnActivity({runId, active, deferred, onModel}:{runId:string; active:boolean; deferred?:boolean; onModel?:(name:string)=>void}) {
  const cursor=useRef(0);
  const latestID=useRef('');
  const upstreamModel=useRef(false);
  const entries=useRef(new Map<string,Step>());
  const lastStream=useRef<{id:string;name:string} | null>(null);
  const [steps,setSteps]=useState<Step[]>([]);
  const [open,setOpen]=useState(false);
  const [error,setError]=useState('');
  const [retry,setRetry]=useState(0);
  const load= !deferred || open;
  useEffect(()=>{
    if(!load)return;
    const ctl=new AbortController();
    let timer:ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const page=await coreClient.request<ActivityPage>(
          'v2/partner-runs/'+encodeURIComponent(runId)+'/events?view=activity&after='+cursor.current,
          {signal:ctl.signal},
        );
        if(ctl.signal.aborted)return;
        if(page.reported_model && (page.upstream_model || !upstreamModel.current)){
          upstreamModel.current=!!page.upstream_model;
          onModel?.(page.reported_model);
        }
        for(const step of page.steps){
          const id=step.stream && lastStream.current?.name===step.stream ? lastStream.current.id : step.id;
          latestID.current=id;
          lastStream.current=step.stream ? {id,name:step.stream} : null;
          const previous=entries.current.get(id);
          entries.current.set(id,{
            ...previous,...step,id,label:step.label || previous?.label || '调用工具',
            text:step.append ? (previous?.text || '')+(step.text || '') : step.text ?? previous?.text,
          });
        }
        if(page.steps.length)setSteps([...entries.current.values()]);
        cursor.current=page.cursor;
        setError('');
        if(page.has_more || active)timer=setTimeout(refresh,page.has_more ? 0 : 900);
      } catch(e) {
        if(ctl.signal.aborted)return;
        setError(e instanceof Error ? e.message : '读取执行过程失败');
        if(active)timer=setTimeout(refresh,2400);
      }
    }
    void refresh();
    return ()=>{ctl.abort();clearTimeout(timer);};
  },[runId,active,retry,onModel,load]);
  if(!deferred && !steps.length && !error)return null;
  const current=entries.current.get(latestID.current);
  return <details className="wd-turn-activity" open={open} onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary>{active && current ? current.label+' · '+(states[current.state] || current.state) : '执行过程'} {steps.length>0&&<small>{steps.length} 项</small>}</summary>
    {open&&<ol>{steps.map(step=><li key={step.id} data-step-state={step.state}>
      <span>{step.label}</span> <small>{states[step.state] || step.state}</small>
      {step.text && <div>{step.text}</div>}
    </li>)}</ol>}
    {error&&<p role="status">{error} <button type="button" onClick={()=>setRetry(v=>v+1)}>重新读取</button></p>}
  </details>;
}
