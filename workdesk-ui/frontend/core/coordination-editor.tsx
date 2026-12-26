import {useEffect,useState} from 'react';
import {coreClient as core} from './client';
import {definition,freshNode,frozenNode,originalDefinition,labelState,levelLabels,member,modeLabels,vkey,type Connection,type Material,type Member,type Mutate,type Node,type Plan,type Planner,type Preset} from './coordination-types';

const scenes:Record<string,string>={documents:'文档处理',research:'科研探索',development:'代码开发',computer:'电脑操作'};
const roles:Record<string,string>={plan:'计划成员',do:'执行成员',check:'检查成员',act:'改进成员'};
export function ConnectionPick({name,rows,value,change}:{name:string;rows:Connection[];value?:Partial<Member>;change:(ref:Member)=>void}){
  const available=rows.filter(c=>c.available);
  if(!available.length)return <label>{name}<a href="#settings/accounts">配置账号与模型</a></label>;
  const valid=available.some(c=>c.id===value?.connection_id&&String(c.revision)===value.connection_revision);
  return <label>{name}<select aria-label={name} value={valid?value?.connection_id||'':''} onChange={e=>{const row=rows.find(c=>c.id===e.target.value);if(row)change(member(row));}}>
    <option value="">{value?.connection_id?'原连接已变化，请重选':'选择工作端、账号和模型'}</option>
    {available.map(c=><option key={c.id} value={c.id}>{c.choice_label}</option>)}</select></label>;
}
function Config({n,rows,change}:{n:Node;rows:Connection[];change:(p:Preset)=>void}){
  const p=n.preset;
  const patch=(part:Partial<Preset>)=>change({...p,...part});
  function setDefault(ref:Member){
    const stages=Object.fromEntries(Object.keys(roles).map(k=>[k,ref]));
    change({...p,...ref,access:'workspace',parallel_readonly:false,...(n.mode==='independent'?{}:{stages,coordinator:ref})});
  }
  const experts=p.discussion_experts||[];
  const current=rows.find(c=>c.id===p.connection_id);
  return <><div className="coord-cols"><ConnectionPick name="执行连接" rows={rows} value={p} change={setDefault}/>
    <label>工作场景<select value={p.work_scene||'documents'} onChange={e=>patch({work_scene:e.target.value})}>{Object.entries(scenes).map(([v,label])=><option key={v} value={v}>{label}</option>)}</select></label></div>
    <label className="coord-check"><input type="checkbox" checked={!!p.manual_handoff} onChange={e=>patch({manual_handoff:e.target.checked})}/>运行完成后由我选择交接文件</label>
    {n.mode==='independent'&&<details><summary>权限、交付文件与检查方式</summary>
      <label>工作端权限<select disabled={p.parallel_readonly} value={p.access||'workspace'} onChange={e=>patch({access:e.target.value})}>
        {(current?.permission_modes?.filter(m=>m.supported&&!m.requires_computer_window&&m.id!=='computer_only')||[{id:'workspace',name:'工作端默认审批'}]).map(m=><option key={m.id} value={m.id}>{m.name}</option>)}</select></label>
      {p.provider==='codex'&&<label className="coord-check"><input type="checkbox" checked={!!p.parallel_readonly} onChange={e=>patch({parallel_readonly:e.target.checked,...(e.target.checked?{access:'workspace'}:{})})}/>只读，可与其他账号的只读任务并行</label>}
      {!p.parallel_readonly&&<label>交付文件（相对路径，每行一项）<textarea value={(p.deliverable_files||[]).join('\n')} onChange={e=>patch({deliverable_files:e.target.value.split('\n')})}/></label>}
      {!!n.depends?.length&&<><label className="coord-check"><input type="checkbox" checked={!!p.review_dependencies} onChange={e=>patch({review_dependencies:e.target.checked})}/>独立检查所收到的前置文件，按实际结果登记结论</label>
        {p.review_dependencies&&<label>最少决策档允许的自动返工次数<select value={p.auto_rework_limit||0} onChange={e=>patch({auto_rework_limit:Number(e.target.value)})}>{[0,1,2].map(v=><option key={v} value={v}>{v} 次</option>)}</select></label>}</>}
    </details>}
    {n.mode!=='independent'&&<details open={n.mode==='host_experts'||undefined}><summary>成员分工及授权回合</summary>
      <div className="coord-cols">{Object.entries(roles).map(([k,label])=><ConnectionPick key={k} name={label} rows={rows} value={p.stages?.[k]||p} change={r=>patch({stages:{...p.stages,[k]:r}})}/>)}
      {n.mode!=='fixed'&&<ConnectionPick name={n.mode==='leader'?'负责人':'主持人'} rows={rows} value={p.coordinator||p} change={r=>patch({coordinator:r})}/>}</div>
      {n.mode==='host_experts'&&<div>{Array.from({length:Math.max(experts.length,1)},(_,i)=><div key={i}>
        <ConnectionPick name={'专家 '+(i+1)} rows={rows} value={experts[i]} change={r=>{const next=[...experts];next[i]=r;patch({discussion_experts:next});}}/>
        {i>0&&<button type="button" onClick={()=>patch({discussion_experts:experts.filter((_,j)=>j!==i)})}>移除专家 {i+1}</button>}</div>)}
        <button type="button" disabled={!experts.length||experts.length>=3} onClick={()=>patch({discussion_experts:[...experts,experts[0]]})}>增加专家</button></div>}
      <div className="coord-cols">{([['rounds','PDCA 轮数',1,4,1],['max_work_rounds','最多工作回合',1,1000,20],['dispatch_hours','允许派发小时',1,168,24]] as const).map(([k,l,min,max,d])=><label key={k}>{l}<input type="number" required min={min} max={max} value={p[k]??d} onChange={e=>patch({[k]:Number(e.target.value)})}/></label>)}</div>
    </details>}</>;
}

type Draft = {goal:string;scope:string;criteria:string;participation:string;nodes:Node[];revision:number;planner_id?:string};
function initial(plan?:Plan|null):Draft{
  return {goal:plan?.goal||'',scope:plan?.scope||'',criteria:plan?.criteria||'',participation:plan?.participation||'necessary',nodes:plan?.nodes.map(definition)||[freshNode()],revision:plan?.revision||0,planner_id:plan?.planner_id};
}
export function PlanEditor({project,plan,planner,rows,materials,mutate,busy,moreMaterials}:{project:string;plan:Plan|null;planner?:Planner|null;rows:Connection[];materials:Material[];mutate:Mutate;busy:boolean;moreMaterials?:()=>void}){
  const key='workdesk.coord.draft.'+String(core.identity()?.instance_id)+'.'+project;
  const [draft,setDraft]=useState<Draft>(()=>{try{const x=JSON.parse(sessionStorage.getItem(key)||'null');if(x?.revision===(plan?.revision||0)&&Array.isArray(x.nodes))return x;}catch{}return initial(plan);});
  const [error,setError]=useState(''),[planningMember,setPlanningMember]=useState<Member>(),[adding,setAdding]=useState(false);
  const changedRevision=draft.revision!==(plan?.revision||0);
  useEffect(()=>{try{sessionStorage.setItem(key,JSON.stringify(draft));}catch{}},[key,draft]);
  function field(part:Partial<Draft>){setDraft(old=>({...old,...part}));}
  function node(id:string,part:Partial<Node>){setDraft(old=>({...old,nodes:old.nodes.map(n=>n.id===id?{...n,...part}:n)}));}
  async function addInput(n:Node,m:Material){
    const ver=vkey(m.version);if(n.inputs.some(i=>vkey(i.version)===ver)){node(n.id,{inputs:n.inputs.filter(i=>vkey(i.version)!==ver)});return;}
    setAdding(true);setError('');
    try{
      const task=await core.request('v1/task?id='+encodeURIComponent(m.task_id));
      const hash=m.snapshot_hash||task.task?.spec?.scene_snapshot?.snapshot_hash;
      if(!hash)throw Error('原任务没有可复用的场景快照。');
      if(task.task?.spec?.work_mode!=='independent')throw Error('合作成果请在前置任务中选择对应节点，交接后将自动带入。');
      await core.request('v2/projects/'+encodeURIComponent(project)+'/scene-member-input?'+new URLSearchParams({task_id:m.task_id,attempt_id:m.attempt_id,snapshot_hash:hash,version:JSON.stringify(m.version)}));
      node(n.id,{inputs:[...n.inputs,{task_id:m.task_id,attempt_id:m.attempt_id,snapshot_hash:hash,version:m.version}]});
    }catch(e){setError(e instanceof Error?e.message:'文件读取失败');}finally{setAdding(false);}
  }
  async function save(){
    setError('');
    for(const n of draft.nodes){
      if(frozenNode(plan?.nodes.find(o=>o.id===n.id)))continue;
      const p=n.preset;
      if(p.connection_id&&!rows.some(c=>c.available&&c.id===p.connection_id&&String(c.revision)===p.connection_revision)){setError(n.title+'：请选择当前可用的执行连接。');return;}
      if(n.mode==='host_experts'&&p.connection_id&&!p.discussion_experts?.length){setError(n.title+'：请选择讨论专家。');return;}
      if(p.parallel_readonly&&(n.write_paths.some(v=>v.trim())||p.deliverable_files?.some(v=>v.trim()))){setError(n.title+'：只读并行任务与写入要求不一致。');return;}
    }
    const nodes=draft.nodes.map(n=>{
      const old=plan?.nodes.find(o=>o.id===n.id);
      if(old&&frozenNode(old))return originalDefinition(old);
      const p=n.preset;
      const preset=n.mode==='independent'?{...p,...(p.deliverable_files?{deliverable_files:p.deliverable_files.map(f=>f.trim()).filter(Boolean)}:{})}:
        {...p,rounds:p.rounds??1,max_work_rounds:p.max_work_rounds??20,dispatch_hours:p.dispatch_hours??24};
      return definition({...n,preset});
    });
    if(await mutate('save',{...draft,nodes},draft.revision)){try{sessionStorage.removeItem(key);}catch{}}
  }
  return <form className="coord-editor" onSubmit={e=>{e.preventDefault();void save();}}>
    <fieldset disabled={busy||adding}><legend>项目第 0 轮</legend>
      <label>项目目标<textarea required value={draft.goal} placeholder="希望完成什么，最终要交付给谁？" onChange={e=>field({goal:e.target.value})}/></label>
      <label>完成标准<textarea required value={draft.criteria} placeholder="怎样核对交付成果？" onChange={e=>field({criteria:e.target.value})}/></label>
      <label>范围与约束<input value={draft.scope} onChange={e=>field({scope:e.target.value})}/></label>
      <label>决策参与度<select value={draft.participation} onChange={e=>field({participation:e.target.value})}>{Object.entries(levelLabels).map(([v,l])=><option key={v} value={v}>{l}</option>)}</select></label>
      <details><summary>请统筹 Agent 建议任务安排</summary>
        <ConnectionPick name="规划连接" value={planningMember} rows={rows} change={setPlanningMember}/>
        <button type="button" disabled={!draft.goal.trim()||!draft.criteria.trim()||!planningMember||changedRevision} onClick={()=>void mutate('plan-request',{goal:draft.goal,scope:draft.scope,criteria:draft.criteria,...planningMember,confirm:true},draft.revision)}>调用所选工作端规划</button>
        {planner&&<div><p>{planner.error||('规划状态 · '+labelState(planner.state))} {planner.task_id&&<a href={'#work/task/'+encodeURIComponent(planner.task_id)}>打开规划任务</a>}</p>
          {!!planner.suggestions?.length&&<><ol>{planner.suggestions.map((s,i)=><li key={i}>{s.title} · {s.criteria}</li>)}</ol>
          <button type="button" disabled={!!plan?.nodes.some(n=>n.task_id||n.item_id)} onClick={()=>field({nodes:planner.suggestions!.map(s=>definition({...freshNode(),...s})),planner_id:planner.id})}>用建议替换草案任务</button></>}</div>}
      </details>
    </fieldset>
    <fieldset disabled={busy||adding}><legend>里程碑与任务</legend>
    {draft.nodes.map((n,i)=>{const old=plan?.nodes.find(o=>o.id===n.id);const locked=frozenNode(old);
      return <fieldset className="coord-node-edit" key={n.id} disabled={locked} data-node-editor={n.id}><legend>{n.title||'任务 '+(i+1)}</legend>
        <div className="coord-cols"><label>任务名称<input required value={n.title} onChange={e=>node(n.id,{title:e.target.value})}/></label>
        <label>所属里程碑<input required value={n.milestone} onChange={e=>node(n.id,{milestone:e.target.value})}/></label></div>
        <label>任务目标<textarea required value={n.goal} onChange={e=>node(n.id,{goal:e.target.value})}/></label>
        <label>任务完成要求<input required value={n.criteria} onChange={e=>node(n.id,{criteria:e.target.value})}/></label>
        {n.role&&<small>建议分工 · {n.role}</small>}
        <label>工作方式<select value={n.mode} onChange={e=>node(n.id,{mode:e.target.value,preset:{...n.preset,parallel_readonly:false}})}>{Object.entries(modeLabels).map(([v,l])=><option key={v} value={v}>{l}</option>)}</select></label>
        <Config n={n} rows={rows} change={preset=>node(n.id,{preset})}/>
        {draft.nodes.length>1&&<div>前置任务{draft.nodes.filter(x=>x.id!==n.id).map((x,j)=><label className="coord-check" key={x.id}><input type="checkbox" checked={n.depends.includes(x.id)} onChange={e=>node(n.id,{depends:e.target.checked?[...n.depends,x.id]:n.depends.filter(d=>d!==x.id)})}/>{x.title||'待命名任务 '+(j+1)}</label>)}</div>}
        <details><summary>输入文件、写入范围与分支条件</summary>
          <label>决策节点<select value={n.review_point||''} onChange={e=>node(n.id,{review_point:e.target.value})}><option value="">按现有安排</option><option value="choice">重要取舍</option><option value="required">须由用户决定</option></select></label>
          {n.review_point&&<label>推荐及影响<input required value={n.recommendation||''} onChange={e=>node(n.id,{recommendation:e.target.value})}/></label>}
          <label>允许写入的位置（每行一项）<textarea value={n.write_paths.join('\n')} onChange={e=>node(n.id,{write_paths:e.target.value.split('\n')})}/></label>
          <div className="coord-cols"><label>决定名称<input value={n.condition?.key||''} onChange={e=>node(n.id,{condition:{value:n.condition?.value||'',key:e.target.value}})}/></label>
          <label>执行此分支的决定值<input value={n.condition?.value||''} onChange={e=>node(n.id,{condition:{key:n.condition?.key||'',value:e.target.value}})}/></label></div>
          <p>选定独立任务的交付文件</p>{materials.map(m=><label className="coord-check" key={vkey(m.version)}><input type="checkbox" checked={n.inputs.some(x=>vkey(x.version)===vkey(m.version))} onChange={()=>void addInput(n,m)}/><span title={m.version.sha256}>{m.name}</span></label>)}
          {!materials.length&&<small>尚无可选文件。</small>}{moreMaterials&&<button type="button" onClick={moreMaterials}>更多项目文件</button>}
          {n.inputs.filter(x=>!materials.some(m=>vkey(m.version)===vkey(x.version))).map(x=><label key={vkey(x.version)} className="coord-check"><input type="checkbox" checked onChange={()=>node(n.id,{inputs:n.inputs.filter(i=>vkey(i.version)!==vkey(x.version))})}/><span title={x.version.sha256}>{x.version.entry}</span></label>)}
        </details>
        <button type="button" disabled={draft.nodes.length<2||!!old?.dispatch?.rework||draft.nodes.some(o=>o.depends.includes(n.id))} onClick={()=>field({nodes:draft.nodes.filter(o=>o.id!==n.id)})}>移除此任务</button>
      </fieldset>;})}
      <button type="button" onClick={()=>field({nodes:[...draft.nodes,freshNode()]})}>添加任务</button>
    </fieldset>
    {error&&<p role="alert">{error}</p>}
    {changedRevision&&<p role="status">项目已有新修订。<button type="button" onClick={()=>setDraft(initial(plan))}>读取当前计划</button></p>}
    <button type="submit" disabled={busy||adding||changedRevision}>保存计划草案</button>
  </form>;
}
