import { useEffect,useRef,useState } from 'react';
import { Button } from '../components/ui/button';
import { coreClient } from '../core/client';
import './stage4-dialog.css';

type Defaults={project?:string;goal?:string;title?:string;provider?:string;connection?:string;connectionRevision?:string;files?:string[];access?:string;selection?:{id:string;revision:string}};
type Connection={id:string;partner_id:string;choice_label:string;revision:string;available:boolean;auto_goal_supported:boolean};
type Goal={id:string;title:string;revision:string;criteria:string;max_rounds:number;task_id?:string;state:string;reason?:string;blocker?:string;file_selection?:{id:string};source_draft_id?:string};
type Catalog={projects:{id:string;name:string}[];partner_connections:Connection[];goals:Goal[]};
export function WorkGoalButton({taskId,defaults={},triggerRef,inline=false}:{taskId?:string;defaults?:Defaults;triggerRef?:React.RefObject<HTMLButtonElement|null>;inline?:boolean}){
 const dialog=useRef<HTMLDialogElement>(null),lock=useRef(false);
 const [catalog,setCatalog]=useState<Catalog|null>(null),[detail,setDetail]=useState<any>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false),[pending,setPending]=useState('');
 const [initial,setInitial]=useState<Defaults>({});
 const [saved,setSaved]=useState<Goal|null>(null);
 const [criteria,setCriteria]=useState(''),[limit,setLimit]=useState('0');
 const draftId=location.hash.startsWith('#work/draft/')?location.hash.split('/')[2]:'';
 const owner=taskId||(draftId?'draft:'+draftId:undefined);
 const pendingGoal=()=>coreClient.uncertainCommands(owner).find(c=>['planning.goal-save','planning.state','project.scratch'].includes(c.kind))?.id||'';
 useEffect(()=>{setSaved(null);setError('');dialog.current?.close();},[owner]);
 function savedGoal(goal:Goal){setSaved(goal);dialog.current?.close();}
 async function open(){
   setCatalog(null);setError('');setDetail(null);setInitial(structuredClone(defaults));
   setCriteria('逐项核对工作目标中的要求，交付结果并说明可复查的依据。');setLimit('0');
   if(inline)dialog.current?.show();else dialog.current?.showModal();
   try{await coreClient.loadIdentity();setPending(pendingGoal());
    const [data,d]=await Promise.all([coreClient.request<Catalog>('v1/planning'),taskId?coreClient.request('v1/task?id='+encodeURIComponent(taskId)):null]);
    if(!dialog.current?.open)return;
    if((d?.task.spec.access||defaults.access)==='computer_only')throw Error('仅操作选定窗口的权限仅用于本次独立工作。要设置持续目标，请从计划页单独选择连接和访问权限。');
    if(d){const t=d.task;setInitial({project:t.project_id,goal:defaults.goal||t.spec.goal,title:defaults.title||t.title,provider:t.spec.provider,connection:t.spec.partner_connection?.id,connectionRevision:t.spec.partner_connection?.revision,access:t.spec.access,files:Object.keys(t.spec.materials||{})});setDetail(d);}
    setCatalog(data);
   }catch(e){setError(String(e));}
 }
 async function save(form:HTMLFormElement){
   if(!catalog||lock.current||pending)return;
   lock.current=true;setBusy(true);setError('');
   try{
    const f=new FormData(form);
    const conn=connections.find(c=>c.id===(taskId?initial.connection:f.get('connection')));
    if(!conn)throw Error('请选择支持自动接续的连接。');
    if(taskId&&!detail?.attempts?.length)throw Error('原任务尚无可接续的回合。');
    const provider=conn.partner_id;
    const project=(taskId||initial.files?.length||initial.selection?initial.project:String(f.get('project')||''))||(await coreClient.command('project.scratch',{},undefined,owner)).receipt.project_id;
    const deadline=String(f.get('deadline')||'');
    const goal=String(f.get('goal')||'').trim();
    const payload={title:String(f.get('title')||goal).trim().slice(0,160),goal,criteria:f.get('criteria'),project_id:project,provider,
      access:initial.access||'workspace',max_rounds:Number(f.get('limit')),confirm:true,
      connection_id:conn.id,connection_revision:conn.revision,
      ...(deadline?{dispatch_before:new Date(deadline).getTime()/1000}:{}),
      ...(draftId&&!taskId?{source_draft_id:draftId}:{}),
      ...(taskId?{source_task:{task_id:taskId,attempt_id:detail.attempts.at(-1).id,spec_hash:detail.task.spec_hash}}:
       initial.files?.length||initial.selection?{files:initial.files||[],...(initial.selection?{selection_ref:initial.selection}:{})}:{})};
    const r=await coreClient.command('planning.goal-save',payload,undefined,owner);
    if(dialog.current?.open)savedGoal(r.receipt.job);
   }catch(e){setError(String(e));setPending(pendingGoal());}
   finally{lock.current=false;setBusy(false);}
 }
 async function changeState(goal:Goal){
   if(lock.current||pendingGoal())return;
   const start=goal.state==='PAUSED';lock.current=true;setBusy(true);setError('');
   try{const r=await coreClient.command('planning.state',{kind:'goal_job',id:goal.id,revision:goal.revision,state:start?'RUNNING':'PAUSED',confirm:start},undefined,owner);setSaved(r.receipt.job);}
   catch(e){setError(String(e));setPending(pendingGoal());}
   finally{lock.current=false;setBusy(false);}
 }
 const existing=catalog?.goals.filter(g=>taskId?g.task_id===taskId:!!draftId&&g.source_draft_id===draftId);
 const connections=(catalog?.partner_connections||[]).filter(c=>c.available&&c.auto_goal_supported&&(!taskId||(c.id===initial.connection&&String(c.revision)===String(initial.connectionRevision))));
 const knownConnection=connections.some(c=>c.id===initial.connection&&String(c.revision)===String(initial.connectionRevision));
 const chosenConnection=knownConnection?initial.connection:!initial.connection&&connections.length===1?connections[0].id:'';
 return <><Button ref={triggerRef} hidden={!!triggerRef} style={triggerRef?{display:'none'}:undefined} type="button" variant="outline" size="sm" onClick={open}>按完成条件继续</Button>
 {saved&&<div className="wd-goal-status" role="status"><strong>{saved.title}</strong> · {saved.state==='PAUSED'?'已暂停':saved.state==='RUNNING'?'已启用':'状态已更新'}
   <p>{saved.criteria} · {saved.max_rounds?'最多 '+saved.max_rounds+' 回合':'未设回合上限'}</p>
   {(saved.blocker||saved.reason)&&<p>{saved.blocker||saved.reason}</p>}
   {['PAUSED','RUNNING'].includes(saved.state)&&<Button type="button" size="sm" variant="outline" disabled={busy||!!pending} onClick={()=>void changeState(saved)}>{saved.state==='PAUSED'?'确认启用自动运行':'暂停后续运行'}</Button>}
   {' '}<a href={'#planning/goal/'+saved.id}>目标详情</a>
   {error&&<p role="alert">{error}</p>}</div>}
 <dialog ref={dialog} className={inline?'wd-inline-goal':'wd-stage4-dialog'} aria-label="创建持续目标"><h2>创建持续目标</h2>
 {error&&<p role="alert">{error}</p>}
 {existing?.map(g=><Button type="button" key={g.id} variant="outline" onClick={()=>savedGoal(g)}>{g.title} · 查看已有目标</Button>)}
 {catalog&&!connections.length?<div className="wd-goal-connect">
   <p>{taskId?'此任务的连接不支持自动接续。':'持续目标需要支持自动接续的工作端连接。'}</p>
   <Button asChild size="sm"><a href="#settings/accounts" onClick={()=>dialog.current?.close()}>配置账号与模型</a></Button>
 </div>:catalog?<form onSubmit={e=>{e.preventDefault();void save(e.currentTarget);}}>
 {initial.goal&&<p>{initial.goal.length>180?initial.goal.slice(0,179)+'…':initial.goal}</p>}
 <p>{criteria} · {Number(limit)?'最多 '+limit+' 回合':'未设回合上限'}{initial.access==='full'?' · 沿用完全访问权限':''}</p>
 <details open={!initial.goal||!chosenConnection}><summary>调整目标与执行条件</summary>
 <label>完成标准<textarea name="criteria" required maxLength={8000} value={criteria} onChange={e=>setCriteria(e.target.value)}/></label>
 <label>最多后续回合（0 表示不限）<input name="limit" type="number" required min={0} max={1000} value={limit} onChange={e=>setLimit(e.target.value)}/></label>
 <label>工作目标<textarea name="goal" required maxLength={12000} defaultValue={initial.goal}/></label>
 <label>目标名称<input name="title" maxLength={160} defaultValue={(initial.title||initial.goal||'').slice(0,100)}/></label>
 <label>目标项目<select name="project" disabled={!!taskId||!!initial.files?.length||!!initial.selection} defaultValue={initial.project||''}><option value="">项目外工作目录</option>{catalog.projects.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
 <label>工作连接<select name="connection" required disabled={!!taskId} defaultValue={chosenConnection}><option value="">选择连接</option>
 {connections.map(c=><option key={c.id} value={c.id}>{c.choice_label}</option>)}</select></label>
 {initial.files?.length?<details><summary>沿用的材料（{initial.files.length}）</summary>{initial.files.map(file=><div key={file}>{file}</div>)}</details>:null}
 <label>最晚派发时间（可选）<input name="deadline" type="datetime-local"/></label>
 </details><p>需手动启动。仅按伙伴明确的下一步接续，按实际调用计费。</p>
 <Button disabled={busy||!!pending} type="submit">保存持续目标</Button></form>:!error&&<p role="status">正在读取工作端与任务…</p>}
 {pending&&<Button type="button" onClick={async()=>{try{const r=await coreClient.receipt(pending);if(r.state==='RECORDED'){setPending('');if(r.receipt?.job?.id)savedGoal(r.receipt.job);}else setError('无操作回执，请稍后查询。');}catch(e){setError(String(e));}}}>核对原目标命令</Button>}
 <Button type="button" variant="outline" onClick={()=>dialog.current?.close()}>关闭</Button></dialog></>;
}
