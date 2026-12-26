import {useCallback,useEffect,useRef,useState} from 'react';
import {coreClient as core,CoreRequestError} from './client';
import {PlanEditor} from './coordination-editor';
import {DeliverPanel,RunPanel} from './coordination-delivery';
import {NodeAccounting,PlanHistory} from './coordination-accounting';
import {labelState,levelLabels,type Connection,type Material,type Mutate,type View,vkey} from './coordination-types';
import './document-tools.css';
import './project-coordination.css';

type Props={context:{project_id:string;name?:string};onClose:()=>void};
type MaterialsPage={materials:Material[];cursor:string;has_more:boolean};
type Budget={reserved_dispatches:number;settled_dispatches:number;policy:{max_dispatches:number|null;max_concurrent:number|null;unknown_cost_policy:string}};
type Usage={record_count:number;cost:{known_model_cny:string|null;estimated_cny:string|null;unknown_records:number}};
const tabs={plan:'计划',work:'执行与检查',delivery:'交付文件'};
type Tab=keyof typeof tabs;
export default function ProjectCoordination(props:Props){return <Panel key={props.context.project_id} {...props}/>;}
function Panel({context,onClose}:Props){
  const project=context.project_id,base='v2/projects/'+encodeURIComponent(project)+'/';
  const [tab,setTab]=useState<Tab>(()=>{const t=sessionStorage.getItem('coord-tab.'+project)||'plan';return Object.hasOwn(tabs,t)?t as Tab:'plan';});
  const [view,setView]=useState<View>(),[rows,setRows]=useState<Connection[]>([]),[materials,setMaterials]=useState<Material[]>([]),[cursor,setCursor]=useState('');
  const [budget,setBudget]=useState<Budget>(),[usage,setUsage]=useState<Usage>(),[error,setError]=useState(''),[notice,setNotice]=useState(''),[pending,setPending]=useState('');
  const [busy,setBusy]=useState(false),[editorEpoch,resetEditor]=useState(0),[decision,setDecision]=useState({key:'',value:'',note:''});
  const [ledgerOpen,setLedgerOpen]=useState(false);
  const alive=useRef(true),lock=useRef(false),seq=useRef(0);
  const reload=useCallback(async()=>{
    const read=++seq.current;
    const next=await core.request<View>(base+'coordination');
    if(alive.current&&read===seq.current)setView(next);
    return next;
  },[base]);
  const loadMaterials=useCallback(async(after='')=>{
    const result=await core.request<MaterialsPage>(base+'materials?'+new URLSearchParams({limit:'75',...(after?{cursor:after}:{})}));
    if(!alive.current)return;
    const latest=result.materials.filter(m=>!!m.task_id&&!!m.attempt_id&&['job','result','reply'].includes(m.version.kind));
    setMaterials(old=>after?[...old,...latest.filter(m=>!old.some(v=>vkey(v.version)===vkey(m.version)))]:latest);
    setCursor(result.has_more?result.cursor:'');
  },[base]);
  const loadAccounts=useCallback(async()=>{
    const data=await core.request('v1/workspace?view=workbench');
    if(alive.current)setRows(data.partner_connections?.connections||[]);
  },[]);
  const loadLedger=useCallback(async()=>{
    const [b,u]=await Promise.all([core.request<Budget>('v2/project-budget?project_id='+encodeURIComponent(project)),
      core.request<Usage>('v1/project-usage?'+new URLSearchParams({project_id:project,days:'365',group_by:'task_id',page:'1'}))]);
    if(alive.current){setBudget(b);setUsage(u);}
  },[project]);
  const message=(e:unknown)=>e instanceof Error?e.message:'读取失败，请刷新核对。';
  async function refresh(){
    try{await Promise.all([reload(),loadMaterials(),loadAccounts(),loadLedger()]);}catch(e){if(alive.current)setError(message(e));}
  }
  useEffect(()=>{alive.current=true;void (async()=>{await core.loadIdentity();if(!alive.current)return;
    setPending(core.uncertainCommands(project).find(x=>x.owner===project&&x.kind.startsWith('coordination.'))?.id||'');await refresh();
  })().catch(e=>{if(alive.current)setError(message(e));});
    return ()=>{alive.current=false;seq.current++;};
  },[project]);
  const plan=view?.plan;
  const active=!!view&&(plan?.state==='ACTIVE'||!!view.planner&&!['READY','INVALID','REJECTED','STOPPED_RUNTIME','CANCELLED','DONE','COMPLETED','FAILED','UNKNOWN','FAILED_NO_SEND'].includes(view.planner.state));
  useEffect(()=>{
    if(!active)return;
    const timer=window.setInterval(()=>{if(lock.current||document.hidden)return;void reload().catch(e=>{if(alive.current)setError(message(e));});},3000);
    return ()=>window.clearInterval(timer);
  },[active,reload]);
  const switchTab=(t:Tab)=>{setTab(t);sessionStorage.setItem('coord-tab.'+project,t);if(t!=='plan')void Promise.all([loadMaterials(),loadLedger()]).catch(e=>{if(alive.current)setError(message(e));});};
  const mutate:Mutate=async(action,fields={},revision=plan?.revision||0)=>{
    if(lock.current||pending||!view)return false;
    lock.current=true;setBusy(true);setError('');setNotice('');
    try{
      await core.command('coordination.'+action,{...fields,project_id:project,revision},crypto.randomUUID(),project);
      if(!alive.current)return true;
      await reload();void Promise.all([loadMaterials(),loadLedger()]).catch(e=>{if(alive.current)setError(message(e));});
      if(alive.current){setNotice('已保存。');if(action==='save')resetEditor(n=>n+1);}
      return true;
    }catch(e){if(alive.current){setError(message(e));if(e instanceof CoreRequestError&&e.unknown)setPending(e.commandId||'');else await reload().catch(()=>{});}return false;}
    finally{lock.current=false;if(alive.current)setBusy(false);}
  };
  async function receipt(){
    setError('');setBusy(true);
    try{const result=await core.receipt(pending);if(!alive.current)return;if(result.state==='RECORDED'){setPending('');await refresh();}else setNotice('原操作仍待核对。');}
    catch(e){if(alive.current)setError(message(e));}finally{if(alive.current)setBusy(false);}
  }
  const noActions=busy||!!pending||!view;
  const moreMaterials=cursor?()=>void loadMaterials(cursor).catch(e=>{if(alive.current)setError(message(e));}):undefined;
  const control=(action:string,label:string)=><button type="button" disabled={noActions} onClick={()=>void mutate(action,{confirm:true})}>{label}</button>;
  return <section className="dt-panel coord-panel" aria-label="项目统筹">
    <header><div>{context.name&&<small>{context.name}</small>}<h2>项目统筹</h2></div><div className="coord-actions"><button type="button" disabled={busy} onClick={()=>{setError('');void refresh();}}>刷新</button><button type="button" onClick={onClose}>关闭</button></div></header>
    {error&&<p role="alert">{error}</p>}{notice&&<p role="status">{notice}</p>}{pending&&<p role="status">操作待核对 <code>{pending}</code> <button disabled={busy} onClick={()=>void receipt()}>查原回执</button></p>}
    {!view&&<p role="status">正在读取项目…</p>}
    {plan&&<div className="coord-summary"><strong>{plan.goal}</strong><p>{labelState(plan.state)} · 版本 {plan.revision} · {levelLabels[plan.participation]}</p><small>完成标准 · {plan.criteria}</small>
      <div className="coord-actions">
      {plan.state==='DRAFT'&&control('confirm','确认项目路线')}
      {plan.state==='CONFIRMED'&&control('start','授权并开始项目')}
      {plan.state==='ACTIVE'&&control('pause','暂停后续派发')}
      {plan.state==='PAUSED'&&control('resume','核对并恢复项目')}
      {['DELIVERED','ACCEPTED'].includes(plan.state)&&control('continue','继续工作')}</div>
      <PlanHistory project={project} current={plan.revision}/></div>}
    {view&&<nav aria-label="统筹视图" className="coord-tabs">{Object.entries(tabs).map(([k,l])=><button type="button" key={k} aria-pressed={tab===k} disabled={!plan&&k!=='plan'} onClick={()=>switchTab(k as Tab)}>{l}</button>)}</nav>}
    {view&&(!plan||tab==='plan')&&(!plan||['DRAFT','PAUSED','CONFIRMED'].includes(plan.state)?<PlanEditor key={editorEpoch} project={project} plan={plan||null} planner={view.planner}
      rows={rows} materials={materials} moreMaterials={moreMaterials} mutate={mutate} busy={noActions}/>:<section><h3>里程碑与分工</h3><ol>{plan.nodes.map(n=><li key={n.id}>{n.milestone} · {n.title} · {labelState(n.state)}</li>)}</ol></section>)}
    {plan&&tab==='work'&&<><RunPanel project={project} plan={plan} materials={materials} moreMaterials={moreMaterials} mutate={mutate} busy={noActions}/>
    {plan.state==='ACTIVE'&&<details><summary>阶段转入与待决定事项</summary>
      <fieldset disabled={noActions}>{plan.participation==='more'&&[...new Set(plan.nodes.map(n=>n.milestone).filter(Boolean))].map(m=><button type="button" key={m} disabled={!!plan.gates?.[m]} onClick={()=>void mutate('gate',{milestone:m,confirm:true})}>{plan.gates?.[m]?'已批准':'批准进入'} {m}</button>)}
      {plan.nodes.filter(n=>n.review_point&&['PENDING','BLOCKED','READY'].includes(n.state||'')).map(n=><button key={n.id} type="button" onClick={()=>void mutate('decision',{key:'node:'+n.id,value:'approve',note:n.recommendation||'采用已确认路线的任务安排',confirm:true})}>采用建议 · {n.title} {n.recommendation}</button>)}
      <label>分支决定名称<input value={decision.key} onChange={e=>setDecision({...decision,key:e.target.value})}/></label>
      <label>选择结果<input value={decision.value} onChange={e=>setDecision({...decision,value:e.target.value})}/></label>
      <label>判断依据<input value={decision.note} onChange={e=>setDecision({...decision,note:e.target.value})}/></label>
      <button type="button" disabled={!decision.key.trim()||!decision.value.trim()||!decision.note.trim()} onClick={()=>void mutate('decision',{...decision,confirm:true})}>记录项目决定</button></fieldset></details>}
    {!!plan.decisions?.some(d=>d.kind==='coordination.decision')&&<details><summary>项目决定记录</summary>{plan.decisions.filter(d=>d.kind==='coordination.decision').map((d,i)=><p key={i}>{d.key} · {d.value} · {d.note}</p>)}</details>}
    <details onToggle={e=>setLedgerOpen(e.currentTarget.open)}><summary>项目预算与用量</summary>
      {budget&&<p>预留 {budget.reserved_dispatches} 次 · 已结算 {budget.settled_dispatches} 次 · 累计上限 {budget.policy.max_dispatches??'未设置'} · 并发上限 {budget.policy.max_concurrent??'未设置'}</p>}
      {usage&&<p>近 365 天共 {usage.record_count} 条记录 · 已知费用 {usage.cost.known_model_cny??'未知'} 元 · 估算 {usage.cost.estimated_cny??'未知'} 元 · 费用未知 {usage.cost.unknown_records} 条</p>}
      {ledgerOpen&&<NodeAccounting project={project} plan={plan}/>}<a href="#settings/usage">打开用量与预算</a></details></>}
    {plan&&tab==='delivery'&&<DeliverPanel key={plan.delivery?.manifest_id||'new'} plan={plan} project={project} mutate={mutate} busy={noActions} materials={materials} moreMaterials={moreMaterials}/>}
  </section>;
}
