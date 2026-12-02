import {useCallback,useEffect,useRef,useState} from 'react';
import {coreClient} from '../core/client';
import {Button} from '../components/ui/button';
import {Input} from '../components/ui/input';
import {Textarea} from '../components/ui/textarea';
import {SafeMarkdown} from '../components/safe-markdown';
import {TurnActivity} from './turn-activity';
import './discussion-room.css';

type Model={id:string;name?:string;efforts?:string[];default_effort?:string;tiers?:string[]};
type Selection={provider:string;model:string;effort:string;tier:string;connection_id:string;connection_revision:string;name?:string};
type Connection={id:string;revision:string|number;provider:string;name:string;choice_label?:string;kind?:string;available:boolean;model?:string;effort?:string;turn_models?:Model[]};
type Catalog={connections:Connection[];endpoints:{id:string;model_catalog:{models:{model:string;display_name?:string;runnable?:boolean;selection_efforts?:string[];efforts?:string[];tiers?:string[];default_effort?:string}[]}}[]};
type Message={id:string;revision:number;role:string;text:string;at:number;member?:Selection;source?:{task_id?:string;attempt_id?:string;run_id?:string}};
type Draft={id:string;revision:number;text:string;message_ids:string[];instruction:string;member?:Selection;work_item_id?:string;source?:Message['source']};
type Room={id:string;revision:number;title:string;project_id:string|null;participants:Selection[];messages:Message[];drafts:Draft[];updated:number;problem?:string;pending?:{member:Selection;task_id:string;attempt_id:string;kind:string;run_id?:string;source?:Message['source']};links?:{draft_id:string;work_item_id:string}[];memory_capture_status?:Record<string,any>;memory_status?:Record<string,any>};
type Project={id:string;name:string};
type LocalDraft={text:string;participants:Selection[];selected:string[];instruction:string;organizer:Selection|null;draftTexts:Record<string,string>;selectionMode:string;title?:string;project?:string};
const emptySelection:Selection={provider:'',model:'',effort:'default',tier:'standard',connection_id:'',connection_revision:''};
const emptyCatalog:Catalog={connections:[],endpoints:[]};
const emptyLocal=():LocalDraft=>({text:'',participants:[],selected:[],instruction:'只整理我指定的话题，保留约束、待决定事项和验收条件，形成可编辑的提示词或任务草稿。',organizer:null,draftTexts:{},selectionMode:'selected'});
const phaseNames={plan:'P · 计划',do:'D · 执行',check:'C · 检查',act:'A · 改进'};
const memberName=(m?:Selection)=>m?.name||[m?.provider,m?.model].filter(Boolean).join(' · ');
const when=(at:number)=>new Date(at*1000).toLocaleString('zh-CN');
function models(c:Connection|undefined,catalog:Catalog):Model[]{
  if(!c)return [];
  return c.turn_models||catalog.endpoints.find(e=>e.id===c.provider)?.model_catalog.models.filter(m=>m.runnable!==false).map(m=>({id:m.model,name:m.display_name,efforts:m.selection_efforts||m.efforts,tiers:m.tiers,default_effort:m.default_effort}))||[];
}
function valid(m:Selection|null|undefined,catalog:Catalog){
  const c=catalog.connections.find(c=>c.available&&c.id===m?.connection_id&&String(c.revision)===String(m.connection_revision));
  return !!m&&!!c&&models(c,catalog).some(model=>model.id===m.model);
}
function wire(m:Selection){return Object.fromEntries(['provider','model','effort','tier','connection_id','connection_revision'].map(k=>[k,m[k as keyof Selection]]));}
function MemberPicker({label,value,catalog,onChange,disabled}:{label:string;value:Selection|null;catalog:Catalog;onChange:(value:Selection)=>void;disabled?:boolean}){
  const c=catalog.connections.find(c=>c.available&&c.id===value?.connection_id&&String(c.revision)===String(value.connection_revision));
  const entries=models(c,catalog),model=entries.find(m=>m.id===value?.model),efforts=model?.efforts?.length?model.efforts:['default'];
  return <fieldset className="wd-room-member" disabled={disabled}><legend>{label}</legend>
    <label>连接<select aria-label={label+'连接'} value={c?c.id+'@'+c.revision:''} required onChange={e=>{
      const next=catalog.connections.find(c=>c.id+'@'+c.revision===e.target.value),entries=models(next,catalog),single=entries.length===1?entries[0]:null;
      onChange(next?{provider:next.provider,connection_id:next.id,connection_revision:String(next.revision),model:single?.id||'',effort:single?.default_effort||'default',tier:next.kind==='partner_connection'?'standard':single?.tiers?.[0]||'standard'}:{...emptySelection});
    }}><option value="">选择连接</option>{catalog.connections.filter(c=>c.available).map(c=><option key={c.id} value={c.id+'@'+c.revision}>{c.choice_label||c.name||c.provider}</option>)}</select></label>
    <label>型号<select aria-label={label+'型号'} required value={model?.id||''} onChange={e=>{const m=entries.find(m=>m.id===e.target.value);onChange({...value!,model:e.target.value,effort:m?.default_effort||'default',tier:c?.kind==='partner_connection'?'standard':m?.tiers?.[0]||value?.tier||'standard',name:undefined});}}>
      <option value="">选择型号</option>{entries.map(m=><option key={m.id} value={m.id}>{m.name||m.id}</option>)}</select></label>
    <label>思考强度<select aria-label={label+'思考强度'} value={value?.effort||'default'} onChange={e=>onChange({...value!,effort:e.target.value})}>{efforts.map(v=><option key={v} value={v}>{v==='default'?'默认':v}</option>)}</select></label>
  </fieldset>;
}

function DispatchDraft({draft,room,catalog,projects,busy,onCancel,onDispatch}:{draft:Draft;room:Room;catalog:Catalog;projects:Project[];busy:boolean;onCancel:()=>void;onDispatch:(payload:object)=>void}){
  const fallback=room.participants[0]||null;
  const [mode,setMode]=useState('leader'),[project,setProject]=useState(room.project_id||''),[goal,setGoal]=useState(draft.text),[acceptance,setAcceptance]=useState('');
  const [coordinator,setCoordinator]=useState<Selection|null>(fallback),[stages,setStages]=useState<Record<string,Selection|null>>(()=>Object.fromEntries(Object.keys(phaseNames).map((s,i)=>[s,room.participants[i%room.participants.length]||null])));
  const [rounds,setRounds]=useState(1),[access,setAccess]=useState('workspace'),[approved,setApproved]=useState(false),[full,setFull]=useState(false);
  const [experts,setExperts]=useState<number[]>([0]);
  const ready=goal.trim()&&Object.values(stages).every(s=>valid(s,catalog))&&(mode==='fixed'||valid(coordinator,catalog))&&(mode!=='host_experts'||experts.length>0)&&approved&&(access!=='full'||full);
  return <form className="wd-room-card wd-room-dispatch" aria-label="确认草稿派工" onSubmit={e=>{
    e.preventDefault();if(!ready)return;
    onDispatch({id:room.id,revision:room.revision,draft_id:draft.id,confirm_execution:true,confirm_full:access==='full'&&full,configuration:{mode,goal:goal.trim(),acceptance:acceptance.trim(),rounds,run_until_complete:true,access,
      ...(project?{project_id:project}:{}),stages:Object.fromEntries(Object.entries(stages).map(([k,v])=>[k,wire(v!)])),
      ...(mode==='fixed'?{}:{coordinator:wire(coordinator!)}),...(mode==='host_experts'?{discussion_experts:experts.map(i=>wire(room.participants[i]))}:{}),files:[],attachments:[]}});
  }}><h2>确认草稿派工</h2><p>本次来源为所选 {draft.message_ids.length} 条消息。确认后建立合作任务，其他话题继续留在讨论室。</p>
    <fieldset disabled={busy}><label>任务目标<Textarea required maxLength={16000} value={goal} onChange={e=>setGoal(e.target.value)}/></label>
    <div className="wd-room-grid"><label>合作方式<select value={mode} onChange={e=>setMode(e.target.value)}><option value="leader">负责人带队</option><option value="fixed">固定流程</option><option value="host_experts">主持人—专家</option></select></label>
    <label>项目<select value={project} onChange={e=>setProject(e.target.value)}><option value="">临时工作区</option>{projects.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
    <label>PDCA 轮数<select value={rounds} onChange={e=>setRounds(Number(e.target.value))}>{[1,2,3,4].map(n=><option key={n}>{n}</option>)}</select></label>
    <label>执行权限<select value={access} onChange={e=>{setAccess(e.target.value);setFull(false);}}><option value="workspace">项目目录 · 沿用工作端审批</option><option value="full">完全访问</option></select></label></div>
    <label>验收条件<Textarea value={acceptance} maxLength={4000} onChange={e=>setAcceptance(e.target.value)} placeholder="写明本次工作完成的判断依据"/></label>
    {mode!=='fixed'&&<MemberPicker label={mode==='host_experts'?'主持人':'负责人'} value={coordinator} catalog={catalog} onChange={setCoordinator}/>}
    {Object.entries(phaseNames).map(([key,label])=><MemberPicker key={key} label={label} value={stages[key]} catalog={catalog} onChange={value=>setStages({...stages,[key]:value})}/>)}
    {mode==='host_experts'&&<fieldset><legend>讨论专家（1 至 4 位）</legend>{room.participants.map((m,i)=><label className="wd-room-check" key={i}><input type="checkbox" checked={experts.includes(i)} onChange={e=>setExperts(e.target.checked?[...experts,i].slice(0,4):experts.filter(n=>n!==i))}/>{memberName(m)}</label>)}</fieldset>}
    <p className="wd-room-muted">按已确认轮数运行至完成；各工作端沿用所选连接的权限和计费来源。</p>
    <label className="wd-room-check"><input type="checkbox" checked={approved} onChange={e=>setApproved(e.target.checked)} required/>我确认将这份草稿按上述目标和分工下发合作任务。</label>
    {access==='full'&&<label className="wd-room-check"><input type="checkbox" checked={full} onChange={e=>setFull(e.target.checked)} required/>允许本次合作完全访问本机文件、运行程序和网络。</label>}
    <div className="wd-room-actions"><Button type="button" variant="outline" onClick={onCancel}>取消派工</Button><Button disabled={!ready}>确认并下发合作</Button></div></fieldset></form>;
}

export function DiscussionRoom({roomId}:{roomId?:string}){
  const [rooms,setRooms]=useState<Room[]>([]),[room,setRoom]=useState<Room>(),[catalog,setCatalog]=useState<Catalog>(emptyCatalog),[projects,setProjects]=useState<Project[]>([]);
  const [local,setLocalState]=useState<LocalDraft>(emptyLocal),[title,setTitle]=useState('新的讨论'),[project,setProject]=useState(''),[create,setCreate]=useState(!roomId);
  const localValue=useRef(local);
  const [busy,setBusy]=useState(false),[loading,setLoading]=useState(true),[error,setError]=useState(''),[notice,setNotice]=useState(''),[dispatch,setDispatch]=useState<string>(),[memory,setMemory]=useState<Message>();
  const [memoryTitle,setMemoryTitle]=useState(''),[memoryType,setMemoryType]=useState('user_note'),[memoryBusy,setMemoryBusy]=useState(false);
  const [uncertain,setUncertain]=useState(()=>coreClient.uncertainCommands(roomId||'discussion:new'));
  const alive=useRef(false),lock=useRef(false),loadedRoom=useRef<string|undefined>(undefined),restored=useRef(false),reads=useRef(coreClient.createReadScope()),lastMessage=useRef(''),viewport=useRef<HTMLDivElement>(null);
  const identity=coreClient.identity(),storageKey=identity?'workdesk.room.editor:'+JSON.stringify([identity.instance_id,identity.data_root,roomId||'new']):'';
  function setLocal(value:LocalDraft|((current:LocalDraft)=>LocalDraft)){
    const next=typeof value==='function'?value(localValue.current):value;localValue.current=next;
    if(storageKey)try{sessionStorage.setItem(storageKey,JSON.stringify({...next,title,project}));}catch{/* Keep the current editor available. */}
    setLocalState(next);
  }
  useEffect(()=>{
    if(!storageKey)return;
    try{const saved=JSON.parse(sessionStorage.getItem(storageKey)||'null');if(saved&&typeof saved.text==='string'&&Array.isArray(saved.participants)&&saved.draftTexts){setLocal({...emptyLocal(),...saved});if(saved.title)setTitle(saved.title);if(saved.project)setProject(saved.project);restored.current=true;}}catch{/* Saved server messages remain available. */}
  },[storageKey]);
  useEffect(()=>{if(storageKey&&!loading)try{sessionStorage.setItem(storageKey,JSON.stringify({...local,title,project}));}catch{/* Keep the current editor available. */}},[local,title,project,storageKey,loading]);
  const refresh=useCallback(async()=>{
    const read=reads.current.begin();
    try{
      const [list,detail]=await Promise.all([coreClient.request<{rooms:Room[];connections:Catalog}>('v1/discussion-rooms',{signal:read.signal}),roomId?coreClient.request<{room:Room;connections:Catalog}>('v1/discussion-rooms?id='+encodeURIComponent(roomId),{signal:read.signal}):Promise.resolve(null)]);
      if(!alive.current||!read.isCurrent())return;
      setRooms(list.rooms);setCatalog(detail?.connections||list.connections);setRoom(detail?.room);
      if(detail&&loadedRoom.current!==detail.room.id){loadedRoom.current=detail.room.id;if(!restored.current)setLocal(old=>({...old,participants:detail.room.participants,organizer:detail.room.participants[0]||null}));}
      setLoading(false);
    }catch(e){if(alive.current&&read.isCurrent()){setError(e instanceof Error?e.message:'读取讨论室失败');setLoading(false);}}
  },[roomId]);
  useEffect(()=>{
    alive.current=true;
    void(async()=>{try{await coreClient.loadIdentity();await refresh();const all:Project[]=[];let cursor='0',more=true;while(more){const p=await coreClient.request<{projects:Project[];has_more:boolean;cursor:string}>('v2/projects?limit=200&cursor='+cursor);all.push(...p.projects);more=p.has_more;cursor=p.cursor;}if(alive.current)setProjects(all);}catch(e){if(alive.current){setLoading(false);setError(e instanceof Error?e.message:'读取项目失败');}}})();
    const newRoom=()=>{setCreate(true);setTimeout(()=>document.getElementById('wd-room-title')?.focus(),0);};
    window.addEventListener('workdesk-new-discussion',newRoom);
    return()=>{alive.current=false;reads.current.cancel();window.removeEventListener('workdesk-new-discussion',newRoom);};
  },[refresh]);
  useEffect(()=>{
    if(!room?.pending)return;
    const timer=setTimeout(()=>void refresh(),1600);return()=>clearTimeout(timer);
  },[room,refresh]);
  useEffect(()=>{
    const el=viewport.current;if(!el||!room)return;
    const newest=room.messages.at(-1)?.id||'';
    if(newest!==lastMessage.current&&(!lastMessage.current||el.scrollHeight-el.scrollTop-el.clientHeight<180))el.scrollTop=el.scrollHeight;
    lastMessage.current=newest;
  },[room]);
  async function perform(kind:string,payload:object,onSuccess?:(receipt:any)=>void){
    if(lock.current||uncertain.length)return;lock.current=true;setBusy(true);setError('');setNotice('');
    try{const response=await coreClient.command(kind,payload,crypto.randomUUID(),roomId||'discussion:new');if(alive.current){onSuccess?.(response.receipt);await refresh();}}
    catch(e){if(alive.current)setError(e instanceof Error?e.message:'操作结果待核对。');}
    finally{lock.current=false;if(alive.current){setBusy(false);setUncertain(coreClient.uncertainCommands(roomId||'discussion:new'));}}
  }
  async function checkReceipt(id:string){if(lock.current)return;lock.current=true;setBusy(true);try{const result=await coreClient.receipt(id);if(alive.current){setNotice(result.state==='RECORDED'?'已找到原操作回执。':'原操作仍待核对。');setUncertain(coreClient.uncertainCommands(roomId||'discussion:new'));await refresh();}}catch(e){if(alive.current)setError(e instanceof Error?e.message:'回执读取失败');}finally{lock.current=false;if(alive.current)setBusy(false);}}
  const blocked=busy||uncertain.length>0,waiting=!!room?.pending;
  const recipientsValid=local.participants.length>0&&local.participants.length<=8&&local.participants.every(m=>valid(m,catalog));
  const selected=room?.messages.filter(m=>local.selected.includes(m.id))||[];
  const chosenMessages=local.selectionMode==='all'?room?.messages||[]:selected;
  const recipients=<div className="wd-room-recipients">{local.participants.map((m,i)=><div key={i}><MemberPicker label={'接话伙伴 '+(i+1)} value={m} catalog={catalog} disabled={blocked||waiting} onChange={value=>setLocal({...local,participants:local.participants.map((m,n)=>n===i?value:m)})}/>
    <Button type="button" variant="ghost" disabled={blocked||waiting} onClick={()=>setLocal({...local,participants:local.participants.filter((_,n)=>n!==i)})}>移除伙伴 {i+1}</Button></div>)}
    <Button type="button" variant="outline" disabled={blocked||waiting||local.participants.length>=8} onClick={()=>setLocal({...local,participants:[...local.participants,{...emptySelection}]})}>邀请接话伙伴</Button></div>;
  async function saveMemory(){
    if(!memory||!room||memoryBusy)return;setMemoryBusy(true);setError('');
    try{
      const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(memory.text)))).map(v=>v.toString(16).padStart(2,'0')).join('');
      await coreClient.command('memory.save',{scope:room.project_id?'project':'personal',project_id:room.project_id||'',title:memoryTitle.trim(),body:memory.text,area:'note',record_type:memoryType,formation:'explicit',source_quote:memory.text,
        lifecycle:'active',links:[{kind:'room',id:room.id},{kind:'dialogue',id:room.id},...(room.project_id?[{kind:'project',id:room.project_id}]:[]),...(memory.member?[{kind:'partner',id:memory.member.provider}]:[])],
        sources:[{kind:'discussion_message',id:memory.id,room_id:room.id,revision:memory.revision,text_sha256:hash}]},crypto.randomUUID(),room.id);
      if(alive.current){setNotice('已按所选原文保存本机记忆。');setMemory(undefined);}
    }catch(e){if(alive.current){setError(e instanceof Error?e.message:'记忆保存结果待核对');setUncertain(coreClient.uncertainCommands(room.id));}}finally{if(alive.current)setMemoryBusy(false);}
  }
  return <section className="wd-discussion-room"><aside className="wd-room-index" aria-label="讨论室列表"><h1>讨论室</h1><Button asChild variant="outline"><a href="#discussion">新建讨论室</a></Button>
    <nav>{rooms.sort((a,b)=>b.updated-a.updated).map(row=><a key={row.id} href={'#discussion/'+encodeURIComponent(row.id)} aria-current={row.id===roomId?'page':undefined}><strong>{row.title}</strong><small>{row.participants.map(memberName).join('、')} · {when(row.updated)}</small></a>)}</nav>
    {!loading&&!rooms.length&&<p>创建讨论室，选择一位或多位伙伴开始聊。</p>}<a href="#resources/memory">本机共享记忆</a></aside>
    <main className="wd-room-main"><header className="wd-room-heading"><div><h1>{room?.title||'新的讨论'}</h1><p>自由换题；需要时再选择消息整理草稿和派工。</p></div><Button variant="outline" disabled={busy} onClick={()=>void refresh()}>刷新讨论</Button></header>
    {error&&<p role="alert" className="wd-room-error">{error}</p>}{notice&&<p role="status">{notice}</p>}
    {uncertain.length>0&&<div role="alert" className="wd-room-card"><p>有原操作回执待核对。</p>{uncertain.map(c=><Button key={c.id} variant="outline" disabled={busy} onClick={()=>void checkReceipt(c.id)}>核对原操作 · {c.id.slice(0,8)}</Button>)}</div>}
    {loading&&<p role="status">正在读取本机讨论记录…</p>}
    {create&&!roomId&&<form className="wd-room-card" aria-label="新建讨论室" onSubmit={e=>{e.preventDefault();if(recipientsValid)void perform('discussion.create',{title,project_id:project||null,participants:local.participants.map(wire)},result=>{location.hash='#discussion/'+encodeURIComponent(result.room?.id||result.id);});}}>
      <label>讨论室名称<Input id="wd-room-title" value={title} required maxLength={160} onChange={e=>setTitle(e.target.value)}/></label>
      <label>关联项目<select value={project} onChange={e=>setProject(e.target.value)}><option value="">个人讨论</option>{projects.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></label>{recipients}
      {!catalog.connections.some(c=>c.available)&&<p>尚无可用伙伴连接。<a href="#settings/accounts">配置账号与模型</a></p>}<Button disabled={blocked||!recipientsValid||!title.trim()}>创建讨论室</Button></form>}
    {room&&<><div className="wd-room-messages" ref={viewport} aria-label="讨论内容">{!room.messages.length&&<p>从任意话题开始，或点名另一位伙伴接话。</p>}
      {room.messages.map(m=><article key={m.id} id={'room-message-'+m.id} className="wd-room-message" data-role={m.role}>
        <header><label className="wd-room-check"><input type="checkbox" aria-label={'选择消息 '+m.id} checked={local.selected.includes(m.id)} onChange={e=>setLocal({...local,selected:e.target.checked?[...local.selected,m.id]:local.selected.filter(id=>id!==m.id)})}/><strong>{m.role==='user'?'你':memberName(m.member)||'伙伴'}</strong></label><time>{when(m.at)}</time></header>
        {m.source?.run_id&&<TurnActivity runId={m.source.run_id} active={false} deferred/>}<SafeMarkdown text={m.text}/>
        <div className="wd-room-actions"><Button size="sm" variant="ghost" onClick={()=>{setMemory(m);setMemoryTitle(m.text.slice(0,50));setMemoryType(m.role==='user'?'user_note':'observation');}}>保存这条原文为记忆</Button>{m.source?.task_id&&<a href={'#control/task/'+encodeURIComponent(m.source.task_id)}>查看原回执</a>}</div></article>)}
      {waiting&&<article className="wd-room-card" role="status">{memberName(room.pending?.member)} 正在{room.pending?.kind==='organize'?'整理所选草稿':'接话'}。{(room.pending?.run_id||room.pending?.source?.run_id)&&<TurnActivity runId={room.pending.run_id||room.pending.source!.run_id!} active/>}<a href={'#control/task/'+encodeURIComponent(room.pending!.task_id)}>查看执行与审批</a><Button variant="outline" disabled={blocked} onClick={()=>void perform('discussion.stop',{id:room.id,revision:room.revision})}>停止本轮接话</Button></article>}
    </div>{room.problem&&<p role="alert">{room.problem}</p>}
    {room.memory_capture_status&&<p role={room.memory_capture_status.state==='unavailable'?'alert':'status'}>
      {room.memory_capture_status.state==='indexed'?'本机记忆来源已核对。'+(room.memory_capture_status.result?.created?'新增 '+room.memory_capture_status.result.created+' 条记录。':'本次没有新增记录。'):room.memory_capture_status.message||'本条记忆尚未保存，请在记忆库核对。'} <a href={'#resources/memory'+(room.project_id?'?project_id='+encodeURIComponent(room.project_id):'')}>查看本机记忆</a></p>}
    {room.memory_status&&<details><summary>本次记忆取用状态</summary><p>{room.memory_status.state==='unavailable'?room.memory_status.message||'相关记忆暂时无法读取。':room.memory_status.message||'按当前话题取用本机已有资料。'}</p><a href="#resources/memory">查看记忆库与设置</a></details>}
    <form className="wd-room-composer" aria-label="继续讨论" onSubmit={e=>{e.preventDefault();if(!room||!recipientsValid||!local.text.trim()||waiting)return;const text=local.text;void perform('discussion.message',{id:room.id,revision:room.revision,text,participants:local.participants.map(wire)},()=>setLocal(old=>old.text===text?{...old,text:''}:old));}}>
      <details><summary>接话伙伴 · {local.participants.length} 位</summary>{recipients}</details><label>消息<Textarea value={local.text} maxLength={16000} disabled={blocked||waiting} placeholder="可以换话题，也可以点名伙伴接着聊…" onChange={e=>setLocal({...local,text:e.target.value})}/></label><Button disabled={blocked||waiting||!recipientsValid||!local.text.trim()}>发送讨论消息</Button></form>
    <section className="wd-room-card" aria-label="整理指定内容"><h2>整理指定内容</h2><p>选中 {selected.length} 条消息。草稿保留所用原文，其他话题继续留在本室。</p>
      <label>整理范围<select value={local.selectionMode} onChange={e=>setLocal({...local,selectionMode:e.target.value})}><option value="selected">只使用勾选的消息</option><option value="all">按要求从本室谈话中筛选</option></select></label>
      <label>整理要求<Textarea maxLength={4000} value={local.instruction} onChange={e=>setLocal({...local,instruction:e.target.value})}/></label>
      <MemberPicker label="整理伙伴" value={local.organizer} catalog={catalog} onChange={organizer=>setLocal({...local,organizer})} disabled={blocked||waiting}/>
      <Button disabled={blocked||waiting||!chosenMessages.length||!local.instruction.trim()||!valid(local.organizer,catalog)} onClick={()=>void perform('discussion.organize',{id:room.id,revision:room.revision,message_ids:chosenMessages.map(m=>m.id),instruction:local.instruction,member:wire(local.organizer!)},()=>setNotice('已请所选伙伴整理这部分谈话。'))}>请伙伴整理草稿</Button></section>
    <section className="wd-room-drafts" aria-label="讨论草稿"><h2>讨论草稿</h2>{!room.drafts.length&&<p>选消息并说明整理要求后，草稿会保存在这里。</p>}{room.drafts.map(d=>{
      const text=local.draftTexts[d.id]??d.text,dirty=text!==d.text;return <article className="wd-room-card" key={d.id}><h3>草稿 · r{d.revision}</h3><p>{memberName(d.member)} · 来源 {d.message_ids.length} 条消息</p>
        <details><summary>查看所用原文和整理要求</summary><p>{d.instruction}</p>{d.message_ids.map(id=>{const m=room.messages.find(m=>m.id===id);return <blockquote key={id}><a href={'#discussion/'+encodeURIComponent(room.id)} onClick={e=>{e.preventDefault();document.getElementById('room-message-'+id)?.scrollIntoView({block:'center'});}}>定位消息</a><p>{m?.text||'原文暂不可读'}</p></blockquote>;})}</details>
        {d.work_item_id?<><SafeMarkdown text={d.text}/><a href={'#work-items/conversation/'+encodeURIComponent(d.work_item_id)}>打开已下发的合作任务</a></>:
          <><label>可编辑草稿<Textarea maxLength={16000} value={text} disabled={blocked} onChange={e=>setLocal({...local,draftTexts:{...local.draftTexts,[d.id]:e.target.value}})}/></label><div className="wd-room-actions"><Button variant="outline" disabled={blocked||!dirty||!text.trim()} onClick={()=>void perform('discussion.draft-save',{id:room.id,revision:room.revision,draft_id:d.id,text},()=>setNotice('草稿修改已保存。'))}>保存草稿修改</Button>
          <Button disabled={blocked||waiting||dirty} onClick={()=>setDispatch(dispatch===d.id?undefined:d.id)}>将这份草稿下发合作</Button>{dirty&&<span>先保存草稿修改，再核对派工。</span>}</div></>}
        {dispatch===d.id&&!d.work_item_id&&<DispatchDraft draft={d} room={room} catalog={catalog} projects={projects} busy={blocked} onCancel={()=>setDispatch(undefined)} onDispatch={payload=>void perform('discussion.dispatch-draft',payload,()=>{setDispatch(undefined);setNotice('已建立关联的合作任务，讨论室可以继续聊。');})}/>}</article>;
    })}</section></>}
    {memory&&room&&<section className="wd-room-card" role="region" aria-label="保存原文记忆"><h2>保存原文记忆</h2><p>保存到{room.project_id?'当前项目':'个人'}记忆，并关联本室、本条消息和原文。</p><label>记忆标题<Input value={memoryTitle} maxLength={160} onChange={e=>setMemoryTitle(e.target.value)}/></label>
      <label>记录性质<select value={memoryType} onChange={e=>setMemoryType(e.target.value)}>{memory.role==='user'?<><option value="user_note">用户交代事项</option><option value="user_instruction">用户明确要求与偏好</option></>:<><option value="observation">伙伴观察</option><option value="inference">伙伴推断</option></>}</select></label><blockquote>{memory.text}</blockquote>
      <div className="wd-room-actions"><Button variant="outline" disabled={memoryBusy} onClick={()=>setMemory(undefined)}>取消保存记忆</Button><Button disabled={memoryBusy||!memoryTitle.trim()} onClick={()=>void saveMemory()}>确认保存这条原文</Button></div></section>}
    </main></section>;
}
