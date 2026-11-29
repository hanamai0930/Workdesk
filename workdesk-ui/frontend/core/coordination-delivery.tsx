import {lazy,Suspense,useEffect,useState} from 'react';
import {coreClient as core} from './client';
import {AttachExisting} from './coordination-attach';
import {ExportVersion,ExportManifest,saveBlob} from './coordination-export';
import {labelState,modeLabels,vkey,type Plan,type Node,type Material,type Mutate} from './coordination-types';
const VersionPreview=lazy(()=>import('./coordination-preview'));

function versionName(m:Material){return (m.name||m.version.entry)+' · '+m.version.sha256.slice(0,12);}
function toggle<T>(arr:T[],val:T,on:boolean){return on?[...arr.filter(v=>v!==val),val]:arr.filter(v=>v!==val);}
function reportDownload(md:string){
  saveBlob(new Blob([md],{type:'text/markdown;charset=utf-8'}),'项目交付说明.md');
}
function PickFiles({rows,selected,change}:{rows:Material[];selected:string[];change:(ids:string[])=>void}){
  return <>{rows.map(m=><label className="coord-check" key={vkey(m.version)}><input type="checkbox" checked={selected.includes(vkey(m.version))}
    onChange={e=>change(toggle(selected,vkey(m.version),e.target.checked))}/>{versionName(m)}</label>)}</>;
}
type TaskProps={project:string;plan:Plan;node:Node;materials:Material[];mutate:Mutate;busy:boolean;moreMaterials?:()=>void};
function TaskCard({project,plan,node:n,materials,mutate,busy,moreMaterials}:TaskProps){
  const [selected,setSelected]=useState<string[]>([]),[subjectId,setSubject]=useState(''),[checked,setChecked]=useState<string[]>([]),[note,setNote]=useState(''),[stop,setStop]=useState(false);
  const producer=plan.nodes.find(x=>x.id===subjectId);
  const subjects=plan.nodes.filter(x=>n.depends?.includes(x.id)&&x.outputs?.length);
  const reviewVersions=(producer?.outputs||[]).filter(x=>checked.includes(vkey(x.version))).map(x=>x.version);
  const cooperative=n.mode!=='independent'&&!!n.item_id;
  const [members,setMembers]=useState<{task_id:string;attempt_id:string}[]>([]),[membersError,setMembersError]=useState('');
  useEffect(()=>{
    if(!cooperative||n.state==='DONE')return;
    const ctl=new AbortController();
    void core.request('v1/work-items?id='+encodeURIComponent(n.item_id!),{signal:ctl.signal}).then(page=>{
      if(ctl.signal.aborted)return;
      const item=page.work_items?.find((i:{id:string})=>i.id===n.item_id);
      setMembers(item?.cooperation?.runs||[]);setMembersError('');
    }).catch(e=>{if(!ctl.signal.aborted)setMembersError(e.message);});
    return ()=>ctl.abort();
  },[cooperative,n.item_id,n.state,materials]);
  const rows=materials.filter(m=>cooperative?members.some(r=>r.task_id===m.task_id&&r.attempt_id===m.attempt_id):!!n.attempt_id&&m.task_id===n.task_id&&n.attempt_id===m.attempt_id);
  const selectedOutput=rows.filter(m=>selected.includes(vkey(m.version))).map(m=>m.version);
  const taskHref=n.task_id?'#work/task/'+encodeURIComponent(n.task_id):'';
  const itemHref=cooperative?'#work-items/conversation/'+encodeURIComponent(n.item_id!):'';
  return <article data-coord-node={n.id}><div className="coord-line"><h3>{n.title}</h3><span>{labelState(n.state)}</span></div>
    <p>{n.milestone} · {modeLabels[n.mode]||n.mode}</p>
    {n.reason&&<p role="status">{n.reason}</p>}
    <p>{n.goal}</p><small>完成条件 · {n.criteria}</small>
    {!!n.depends?.length&&<small>等待或使用 · {n.depends.map(id=>plan.nodes.find(x=>x.id===id)?.title||id).join('、')}</small>}
    {['DRAFT','PAUSED'].includes(plan.state)&&n.state==='PENDING'&&!n.inputs?.length&&!n.depends?.length&&!n.condition&&!n.review_point&&<AttachExisting node={n} project={project} mutate={mutate} busy={busy}/>}
    <div className="coord-actions">{taskHref&&<a href={taskHref}>原任务与审批</a>}{itemHref&&<a href={itemHref}>成员与合作记录</a>}
      {['RUNNING','DISPATCHING','UNKNOWN','RECONCILE'].includes(n.state||'')&&!stop&&<button type="button" onClick={()=>setStop(true)}>停止此项运行</button>}
      {stop&&<button type="button" disabled={busy} onClick={()=>void mutate('stop',{node_id:n.id,confirm:true}).then(ok=>{if(ok)setStop(false);})}>确认停止成员并暂停项目</button>}</div>
    {!!n.inputs?.length&&<details><summary>已选输入版本（{n.inputs.length}）</summary>{n.inputs.map(i=><p key={vkey(i.version)}><a href={'#work/task/'+encodeURIComponent(i.task_id)}>原任务</a> · {i.version.sha256.slice(0,12)}</p>)}</details>}
    {!!n.outputs?.length&&<section><h4>已交接版本</h4>{n.outputs.map(m=><p key={vkey(m.version)}><ExportVersion project={project} version={m.version}>{versionName(m)}</ExportVersion></p>)}</section>}
    {!!n.reviews?.length&&<section><h4>独立检查记录</h4>{n.reviews.map((r,i)=><div key={i}><p>{r.outcome==='pass'?'通过':r.outcome==='revise'?'需返工':r.outcome} · {plan.nodes.find(x=>x.id===r.node_id)?.title} · {r.note}</p>
      {r.source?.version&&<ExportVersion project={project} version={r.source.version}>检查依据 · {r.source.version.sha256.slice(0,12)}</ExportVersion>}
      {r.versions?.map(v=><small key={vkey(v)}>核对版本 · {v.sha256.slice(0,12)} </small>)}</div>)}</section>}
    {(n.task_id||n.item_id)&&['RUNNING','AWAITING_HANDOFF'].includes(n.state||'')&&<details data-coord-handoff><summary>选择本次交接的成果</summary>
      {membersError&&<p role="alert">{membersError}</p>}
      <PickFiles rows={rows} selected={selected} change={setSelected}/>
      {!rows.length&&<p>当前尚无可交接版本。</p>}{moreMaterials&&<button type="button" onClick={moreMaterials}>更多项目版本</button>}
      <button type="button" disabled={busy||!selectedOutput.length} onClick={()=>void mutate('handoff',{node_id:n.id,versions:selectedOutput})}>交接选定版本</button></details>}
    {!!subjects.length&&n.state==='DONE'&&['ACTIVE','PAUSED'].includes(plan.state)&&<details data-coord-review><summary>登记此成员的独立检查</summary>
      <label>检查哪项成果<select value={subjectId} onChange={e=>{setSubject(e.target.value);setChecked([]);}}><option value="">选择已交接的前置任务</option>{subjects.map(x=><option key={x.id} value={x.id}>{x.title}</option>)}</select></label>
      <PickFiles rows={producer?.outputs||[]} selected={checked} change={setChecked}/>
      <label>检查依据或需返工的问题<textarea value={note} onChange={e=>setNote(e.target.value)}/></label>
      <div className="coord-actions">{(['pass','revise'] as const).map(outcome=><button type="button" key={outcome} disabled={busy||!reviewVersions.length||!note.trim()}
        onClick={()=>void mutate('review',{node_id:n.id,subject_node_id:subjectId,versions:reviewVersions,outcome,note}).then(ok=>{if(ok){setNote('');setChecked([]);}})}>{outcome==='pass'?'登记检查通过':'退回指定版本返工'}</button>)}</div>
    </details>}
    {n.dispatch&&Object.keys(n.dispatch).length>0&&<details><summary>派工与回执依据</summary><dl>{Object.entries(n.dispatch).filter(([k,v])=>typeof v==='string'&&['command_id','run_id','attempt_id','task_id','state','reason','error','recovery','item_id','owner'].includes(k)).map(([k,v])=><div key={k}><dt>{{command_id:'命令',run_id:'原生运行',attempt_id:'尝试',task_id:'任务',state:'状态',reason:'说明',error:'执行反馈',recovery:'恢复依据',item_id:'合作事项',owner:'负责执行方'}[k]}</dt><dd>{String(v)}</dd></div>)}</dl></details>}
  </article>;
}
export function RunPanel(props:Omit<TaskProps,'node'>){
  const {plan}=props;
  const [selection,setSelection]=useState(sessionStorage.getItem('coord-focus.'+props.project)||'');
  const node=plan.nodes.find(n=>n.id===selection)||plan.nodes[0];
  return <><label>查看任务<select value={node?.id||''} onChange={e=>{setSelection(e.target.value);sessionStorage.setItem('coord-focus.'+props.project,e.target.value);}}>
    {plan.nodes.map(n=><option key={n.id} value={n.id}>{n.title} · {labelState(n.state)}</option>)}</select></label>
    {node&&<TaskCard key={node.id} {...props} node={node}/>}</>;
}
export function DeliverPanel({plan,project,mutate,busy,materials,moreMaterials}:{plan:Plan;project:string;mutate:Mutate;busy:boolean;materials:Material[];moreMaterials?:()=>void}){
  const [ids,setIds]=useState<string[]>([]),[note,setNote]=useState('');
  const [preview,setPreview]=useState('');
  const manifest=plan.delivery;
  const candidates=plan.nodes.filter(n=>n.outputs?.length);
  const frozen=!!manifest&&plan.state==='DELIVERED';
  return <section><h3>{manifest?'最终交付清单':'准备最终交付'}</h3>
    {manifest?.entries?.map(m=><article key={m.node_id+vkey(m.version)}><strong>{versionName(m)}</strong><small>{plan.nodes.find(n=>n.id===m.node_id)?.title} · {m.criteria}</small>
      <div className="coord-actions"><ExportVersion project={project} version={m.version}>下载此版本</ExportVersion>
        <button type="button" onClick={()=>setPreview(preview===vkey(m.version)?'':vkey(m.version))}>{preview===vkey(m.version)?'收起预览':'预览与比较'}</button>
        {m.review_version&&<ExportVersion project={project} version={m.review_version}>检查依据 · {plan.nodes.find(n=>n.id===m.reviewer_node_id)?.title}</ExportVersion>}</div>
      {preview===vkey(m.version)&&<Suspense fallback={<p>正在打开预览…</p>}><VersionPreview project={project} row={m} others={materials} more={moreMaterials}/></Suspense>}</article>)}
    {manifest?.note&&<p>{manifest.note}</p>}{manifest&&<div className="coord-actions"><ExportManifest project={project} manifest={manifest}/>
      {manifest.report_markdown&&<button type="button" onClick={()=>reportDownload(manifest.report_markdown!)}>下载交付说明</button>}</div>}
    {plan.state!=='ACCEPTED'&&<><fieldset disabled={busy}><legend>{frozen?'选择需要退回的任务':'选择纳入交付的任务成果'}</legend>
      {(frozen?candidates.filter(n=>manifest.entries.some(e=>e.node_id===n.id)):candidates).map(n=><label className="coord-check" key={n.id}><input type="checkbox" checked={ids.includes(n.id)} onChange={e=>setIds(toggle(ids,n.id,e.target.checked))}/>{n.title} · {n.outputs!.length} 个版本</label>)}
      {!candidates.length&&<small>各任务交接成果并完成独立检查后，可在此生成清单。</small>}
      <label>{frozen?'验收意见':'交付说明'}<textarea value={note} onChange={e=>setNote(e.target.value)}/></label>
      {frozen?<div className="coord-actions"><button type="button" onClick={()=>void mutate('decide',{manifest_id:manifest.manifest_id,decision:'accept',node_ids:[],note,confirm:true})}>接受整份清单</button>
        <button type="button" disabled={!note.trim()||!ids.length} onClick={()=>void mutate('decide',{manifest_id:manifest.manifest_id,decision:'return',node_ids:ids,note,confirm:true})}>退回所选任务</button></div>:
        <button type="button" disabled={!ids.length} onClick={()=>void mutate('deliver',{node_ids:ids,note})}>生成待验收清单</button>}</fieldset></>}
  </section>;
}
