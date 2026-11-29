import {useEffect,useState} from 'react';
import {coreClient as core} from './client';
import {ExportVersion} from './coordination-export';
import {labelState,type Node,type Plan} from './coordination-types';

type Step={id:string;task_id:string;title?:string;state?:string};
type Report={record_count:number;has_more:boolean;cost:{known_model_cny:string|null;estimated_cny:string|null;unknown_records:number};
  rows:{id:string;source:string;status:string;model?:string;account_label?:string;tokens:number|null;estimate?:{amount:string};model_cost_cny?:string|null}[]};

function Receipts({node,project}:{node:Node;project:string}){
  const [steps,setSteps]=useState<Step[]>([]),[selected,setSelected]=useState(''),[report,setReport]=useState<Report>(),[page,setPage]=useState(1),[error,setError]=useState('');
  useEffect(()=>{
    const ctl=new AbortController();setError('');
    if(node.mode==='independent'){
      setSteps(node.task_id&&node.attempt_id?[{id:node.attempt_id,task_id:node.task_id,title:node.title,state:node.state}]:[]);
    }else if(node.item_id){
      void core.request<{task:{id:string;steps:Step[]}}>('v1/work-usage?id='+encodeURIComponent(node.item_id),{signal:ctl.signal})
        .then(result=>{if(!ctl.signal.aborted&&result.task.id===node.item_id)setSteps(result.task.steps);})
        .catch(e=>{if(!ctl.signal.aborted)setError(e.message);});
    }
    return ()=>ctl.abort();
  },[node.id,node.task_id,node.attempt_id,node.item_id,node.state,node.mode,node.title]);
  const step=steps.find(s=>s.id===selected)||steps[0];
  useEffect(()=>{
    setReport(undefined);
    if(!step)return;
    const ctl=new AbortController();
    const q=new URLSearchParams({project_id:project,days:'365',task_id:step.task_id,attempt_id:step.id,page:String(page)});
    void core.request<Report>('v1/project-usage?'+q,{signal:ctl.signal})
      .then(r=>{if(!ctl.signal.aborted){setReport(r);setError('');}})
      .catch(e=>{if(!ctl.signal.aborted)setError(e.message);});
    return ()=>ctl.abort();
  },[project,step?.task_id,step?.id,page]);
  return <div>{error&&<p role="alert">{error}</p>}
    <p>{node.mode==='independent'?'本节点原尝试':'合作事项原尝试'} · {steps.length} 条</p>
    {node.mode!=='independent'&&node.item_id&&<a href={'#work-items/item/'+encodeURIComponent(node.item_id)+'/usage'}>打开合作事项用量</a>}
    {step&&<><label>查看成员尝试<select value={step.id} onChange={e=>{setSelected(e.target.value);setPage(1);}}>{steps.map(s=><option key={s.id} value={s.id}>{s.title||s.task_id} · {s.id.slice(0,10)}</option>)}</select></label>
    <a href={'#'+(node.mode==='independent'?'work':'control')+'/task/'+encodeURIComponent(step.task_id)}>打开原工作与用量回执</a>
    {report&&<><p>近 365 天 · {report.record_count} 条 · 已知费用 {report.cost.known_model_cny??'未知'} 元 · 估算 {report.cost.estimated_cny??'未知'} 元 · 费用未知 {report.cost.unknown_records} 条</p>
      {report.rows.map(r=><p key={r.source+'/'+r.id}>{r.model||r.source} · {r.account_label||r.status} · {r.tokens??'未知'} Token · {r.model_cost_cny??(r.estimate?'估算 '+r.estimate.amount:'未知')} 元 <small>{r.id}</small></p>)}
      {page>1&&<button type="button" onClick={()=>setPage(page-1)}>上一页回执</button>}{report.has_more&&<button type="button" onClick={()=>setPage(page+1)}>下一页回执</button>}</>}</>}
  </div>;
}
export function NodeAccounting({plan,project}:{plan:Plan;project:string}){
  const [stage,setStage]=useState(''),[chosen,setChosen]=useState('');
  const nodes=plan.nodes.filter(n=>!stage||n.milestone===stage);
  const node=nodes.find(n=>n.id===chosen)||nodes[0];
  return <><div className="coord-cols"><label>按里程碑查账<select value={stage} onChange={e=>{setStage(e.target.value);setChosen('');}}><option value="">全部里程碑</option>
    {[...new Set(plan.nodes.map(n=>n.milestone))].map(m=><option key={m}>{m}</option>)}</select></label>
    <label>查账任务<select value={node?.id||''} onChange={e=>setChosen(e.target.value)}>{nodes.map(n=><option key={n.id} value={n.id}>{n.title}</option>)}</select></label></div>
    {node&&<Receipts key={node.id} project={project} node={node}/>}</>;
}
export function PlanHistory({project,current}:{project:string;current:number}){
  const [revision,setRevision]=useState(''),[past,setPast]=useState<Plan>(),[error,setError]=useState('');
  const show=async()=>{setError('');setPast(undefined);try{
    const res=await core.request<{plan:Plan}>('v2/projects/'+encodeURIComponent(project)+'/coordination?'+new URLSearchParams({revision}));
    setPast(res.plan);
  }catch(e){setError(e instanceof Error?e.message:'修订读取失败。');}};
  return <details><summary>查阅计划历史修订</summary><label>修订号（1 至 {current}）<input type="number" min="1" max={current} value={revision} onChange={e=>setRevision(e.target.value)}/></label>
    <button type="button" disabled={!Number.isInteger(Number(revision))||Number(revision)<1||Number(revision)>current} onClick={()=>void show()}>读取历史修订</button>
    {error&&<p role="alert">{error}</p>}{past&&<section><h4>第 {past.revision} 版 · {labelState(past.state)}</h4><p>{past.goal} · {past.criteria}</p>
      {past.nodes.map(n=><p key={n.id}>{n.milestone} · {n.title} · {labelState(n.state)} {n.task_id&&<a href={'#work/task/'+encodeURIComponent(n.task_id)}>原任务</a>}
        {n.mode!=='independent'&&n.item_id&&<a href={'#work-items/item/'+encodeURIComponent(n.item_id)}>原合作事项</a>}
        {n.outputs?.map(o=><ExportVersion key={o.version.source+o.version.entry} project={project} version={o.version}>{o.name} · {o.version.sha256.slice(0,12)}</ExportVersion>)}</p>)}</section>}
  </details>;
}
