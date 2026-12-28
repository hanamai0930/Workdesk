import {useEffect,useState} from 'react';
import {coreClient} from '../core/client';

type Plan = {ref:string;title:string;when:string;brief:string;revision:string;partner:string;trigger:string;
  state:string;origin?:object;pending:{text:string;created:number;status:string}[];wake?:{due:number;interval:number;remaining:number}};

export function PlanNotices({chat,channel,side,version,disabled}:{
  chat:string;channel:string;side:string;version:string;disabled:boolean;
}){
  const [items,setItems]=useState<Plan[]>([]);
  const [problem,setProblem]=useState('');
  const [readState,setReadState]=useState<'loading'|'ready'|'failed'>('loading');
  const [generation,refresh]=useState(0);
  const [busy,setBusy]=useState(false);
  useEffect(()=>{
    const request=new AbortController();
    const params=new URLSearchParams({view:'journal',chat,channel,side});
    setReadState('loading');
    void coreClient.request<{plans:Plan[]}>('v1/planning?'+params,{signal:request.signal}).then(data=>{
      if(request.signal.aborted)return;
      setItems(data.plans.filter(p=>p.pending.length||p.ref.startsWith('partner_plan/')));
      setReadState('ready');
    }).catch(()=>{if(!request.signal.aborted)setReadState('failed');});
    return ()=>request.abort();
  },[chat,channel,side,version,generation]);
  async function consent(plan:Plan,allow:boolean){
    if(busy||disabled||readState!=='ready')return;
    setBusy(true);setProblem('');
    try{
      await coreClient.command('planning.allow-wake',{ref:plan.ref,revision:plan.revision,origin:plan.origin,allow},undefined,'workspace-chat:'+chat+':'+channel);
      refresh(n=>n+1);
    }catch(error){setProblem(error instanceof Error?error.message:'请刷新后核对原安排。');}
    finally{setBusy(false);}
  }
  if(!items.length&&readState!=='failed')return null;
  return <section className="task-receipt" aria-label="本对话的计划">
    {items.map(plan=><details key={plan.ref} open={!!plan.pending.length||!!plan.wake&&plan.state==='PROPOSED'}>
      <summary>{plan.title} · {plan.pending.length?'有调整待处理':plan.trigger||'查看安排'}</summary>
      <p>{plan.partner} · {plan.when}</p><p>{plan.brief}</p>
      {plan.pending.map((n,i)=><p key={i}>{n.status} · {n.text}</p>)}
      {plan.wake&&<><p>定时唤起 {plan.partner} · {new Date(plan.wake.due*1000).toLocaleString()}
        {' · '}{plan.wake.interval===604800?'每 7 天':plan.wake.interval?'每 24 小时':'一次'} · 剩余 {plan.wake.remaining} 次</p>
        {plan.state==='ACTIVE'?<button type="button" className="chip" disabled={busy||disabled||readState!=='ready'} onClick={()=>void consent(plan,false)}>撤回后续唤起授权</button>:
         !plan.pending.length&&plan.wake.due>Date.now()/1000&&<>
           <p>授权后只在本对话按上述时间调用原工作端，按实际用量计费。沿用项目范围，重启或错过时间不补发。</p>
           <button type="button" className="chip" disabled={busy||disabled||readState!=='ready'} onClick={()=>void consent(plan,true)}>允许按此安排唤起伙伴</button>
         </>}</>}
      {' '}<a className="receipt-link" href={'#planning/item/'+encodeURIComponent(plan.ref)}>查看计划</a>
    </details>)}
    {readState==='failed'&&<p role="alert">{items.length?'计划更新失败，仍显示上次的安排。':'未能读取本对话的计划。'}
      <button type="button" className="chip" onClick={()=>refresh(n=>n+1)}>重新读取计划</button></p>}
    {problem&&<p role="alert">{problem}</p>}
  </section>;
}
