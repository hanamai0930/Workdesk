import { useEffect, useRef, useState } from 'react';
import { coreClient } from '../core/client';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { Textarea } from '../components/ui/textarea';
import './project-memory.css';
import './project-memory-brief.css';

type Citation = {project_id:string;collection_id:string;source_id:string;source_revision:number;locator:string;text_sha256:string};
type Source = {citation?:Citation;kind:string; id?:string; revision?:number; title?:string; href?:string; version?:Record<string,string>;room_id?:string;text_sha256?:string;role?:string;quote?:string;at?:number};
type MemoryLink={kind:string;id:string};
type Memory = {id:string;supersedes?:string;revision:number;project_id?:string;title:string;body:string;state:string;area:string;sources?:Source[];command_id:string;record_type?:string;formation?:string;links?:MemoryLink[];condition?:string;lifecycle?:string;source_quote?:string;updated?:number};
type Policy={revision:number;automatic:boolean;recall:boolean};
type Change={proposal_id:string;proposal_hash:string;operation:string;targets:{id:string;title:string;revision:number;project_id:string}[];effects:string[];parameters?:Record<string,any>;state?:string};
type Handoff = {id:string; sections:Record<string,{text:string;source:Source}[]>;updated:number};
type Detail = {memory:Memory;history_only?:boolean;versions:{revision:number;command_id:string}[]};
const areas:Record<string,string>={note:'笔记',goal:'目标',decision:'决定',blocker:'未决问题',next_step:'下一步'};
const sections:Record<string,string>={goals:'目标',material_versions:'材料版本',decisions:'决定',open_questions:'未决问题',next_steps:'下一步',notes:'补充资料'};
const refKey=(r:Source)=>JSON.stringify([r.kind,r.id,r.revision,r.version,r.citation]);
const types:Record<string,string>={user_note:'用户交代事项',user_instruction:'用户明确要求与偏好',historical_fact:'历史事实',observation:'伙伴观察',inference:'伙伴推断',project_short_term:'项目短期记忆',project_long_term:'项目长期记忆',conversation:'对话记忆'};
const formations:Record<string,string>={explicit:'用户明确保存',observed:'伙伴观察整理',automatic:'本机自动整理'};
const life:Record<string,string>={active:'当前适用',deferred:'暂缓',abandoned:'已放弃'};
const linkKinds:Record<string,string>={project:'项目',partner:'伙伴小房间',room:'讨论室',dialogue:'对话'};
const partners:Record<string,string>={codex:'ChatGPT',deepseek:'DeepSeek',claude:'Claude',qwen:'Qwen',kimi:'Kimi',gemini:'Gemini',glm:'GLM',grok:'Grok'};
const blank={title:'',body:'',area:'note',record_type:'user_note',condition:'',lifecycle:'active',links:[] as MemoryLink[]};
function sourceLink(ref:Source){
  const text=(ref.title||ref.id||ref.kind)+(ref.revision?' · r'+ref.revision:'');
  return ref.href?<a href={ref.href}>{text}</a>:<span>{text}</span>;
}

type Project = {id:string;name:string};
type Room = {id:string;title:string};
export function ProjectMemory({route}:{route:string}) {
  const project=new URLSearchParams(route.split('?')[1]).get('project_id')||'';
  const [projects,setProjects]=useState<Project[]>([]),[rooms,setRooms]=useState<Room[]>([]);
  const [projectFilter,setProjectFilter]=useState(''),[ready,setReady]=useState(false);
  const [revision,retry]=useState(0),[projectError,setProjectError]=useState(''),[roomError,setRoomError]=useState('');
  const visibleProjects=projects.filter(p=>p.name.toLowerCase().includes(projectFilter.trim().toLowerCase()));
  useEffect(()=>{
    const ctl=new AbortController(),{signal}=ctl;
    setProjectError('');setRoomError('');
    async function loadProjects(){
      const rows:Project[]=[];
      let cursor='0';
      do{
        const page=await coreClient.request<{projects:Project[];has_more:boolean;cursor:string}>(
          'v2/projects?limit=200&cursor='+encodeURIComponent(cursor),{signal});
        rows.push(...page.projects);
        cursor=page.has_more?page.cursor:'';
      }while(cursor&&!signal.aborted);
      if(!signal.aborted){setProjects(rows);setReady(true);}
    }
    void loadProjects().catch(e=>{if(!signal.aborted)setProjectError(e.message);});
    void coreClient.request<{rooms:Room[]}>('v1/discussion-rooms',{signal})
      .then(data=>{if(!signal.aborted)setRooms(data.rooms);})
      .catch(e=>{if(!signal.aborted)setRoomError(e.message);});
    return ()=>ctl.abort();
  },[revision]);
  return <section className="wd-resource-space wd-memory-space"><aside className="wd-resource-index" aria-label="记忆范围">
    <a href="#resources">返回资料空间</a><nav><a href="#resources/memory" aria-current={!project?'page':undefined}>个人记忆</a>
    <div className="wd-memory-project-label">项目记忆</div>
    {projects.length>5&&<Input aria-label="筛选记忆项目" placeholder="查找项目" value={projectFilter} onChange={e=>setProjectFilter(e.target.value)}/>}
    <div className="wd-memory-projects">{visibleProjects.map(p=><a key={p.id} href={'#resources/memory?project_id='+encodeURIComponent(p.id)} aria-current={p.id===project?'page':undefined}>{p.name}</a>)}{!visibleProjects.length&&<p>{projectError||(!ready?'正在读取项目…':projects.length?'未找到匹配的项目':'暂无项目')}</p>}</div>
    <details><summary>伙伴小房间</summary>{Object.entries(partners).map(([id,name])=><a key={id} href={'#resources/memory?partner_id='+id}>{name}</a>)}</details>
    <details><summary>讨论室关联</summary>{roomError&&<p role="alert">{roomError}</p>}{rooms.map(r=><a key={r.id} href={'#resources/memory?room_id='+encodeURIComponent(r.id)}>{r.title}</a>)}</details></nav>
    {(projectError||roomError)&&<Button variant="outline" onClick={()=>retry(n=>n+1)}>重新读取导航</Button>}
  </aside>
    <MemoryContent key={route} route={route} projects={projects} rooms={rooms}/>
  </section>;
}

function MemoryContent({route,projects,rooms}:{route:string;projects:Project[];rooms:Room[]}) {
  const params=new URLSearchParams(route.split('?')[1]||'');
  const project=params.get('project_id')||'', memoryId=params.get('id'), rev=params.get('revision');
  const partner=params.get('partner_id')||'',roomId=params.get('room_id')||'',dialogue=params.get('dialogue_id')||'',changeId=params.get('change_id');
  const scope=project?'project':'personal', query=new URLSearchParams({scope,project_id:project}).toString();
  const historical=params.get('history')==='true';
  const [historyCount,setHistoryCount]=useState(0);
  const [filter,setFilter]=useState('');
  const [rows,setRows]=useState<Memory[]>([]);
  const [handoffs,setHandoffs]=useState<Handoff[]>([]),[detail,setDetail]=useState<Detail>();
  const [citation]=useState<Source|undefined>(()=>{try{
    const c: Citation=JSON.parse(params.get('citation')||'null');
    if(c?.project_id===project && project && c.source_id && typeof c.locator==='string' && c.text_sha256)
      return {kind:'knowledge',citation:c,title:'知识段落 '+c.locator};
  }catch{/* An invalid deep link grants no source. */}return undefined;});
  const [sources,setSources]=useState<Source[]>(citation?[citation]:[]);
  const [selected,setSelected]=useState<string[]>(citation?[refKey(citation)]:[]),[updated,setUpdated]=useState(0);
  const [draft,setDraft]=useState(blank),[editing,setEditing]=useState<Memory>();
  const [busy,setBusy]=useState(false),[error,setError]=useState(''),[loaded,setLoaded]=useState(false);
  const [notice,setNotice]=useState(''),[showEditor,setShowEditor]=useState(false),[correction,setCorrection]=useState<Memory>(),[correctionText,setCorrectionText]=useState(''),[reason,setReason]=useState('');
  const [policy,setPolicy]=useState<Policy>(),[proposal,setProposal]=useState<Change>(),[approved,setApproved]=useState(false),[confirmId,setConfirmId]=useState('');
  const [topic,setTopic]=useState(''),[related,setRelated]=useState<Memory[]>([]),[searched,setSearched]=useState(false);
  const [uncertain,setUncertain]=useState(()=>coreClient.uncertainCommands('memory'));
  const alive=useRef(true),lock=useRef(false);
  const topicRead=useRef<AbortController|null>(null);
  useEffect(()=>{alive.current=true;return()=>{alive.current=false;topicRead.current?.abort();};},[]);
  const startUrl='#resources/memory'+(project?'?project_id='+encodeURIComponent(project):'');
  const historyUrl='#resources/memory?'+new URLSearchParams({project_id:project,history:'true'});
  const currentLink=(id:string,revision?:number)=>'#resources/memory?'+new URLSearchParams({project_id:project,id,...(revision?{revision:String(revision)}:{}),...(historical?{history:'true'}:{})});
  const projectName=projects.find(row=>row.id===project)?.name;
  const visibleRows=rows.filter(row=>!filter||row.area===filter);
  // The current route owns the draft and the requests. Navigation stays mounted across projects.
  const [showSources,setShowSources]=useState(false),[loadingSources,setLoadingSources]=useState(false);
  const [sourceError,setSourceError]=useState(''),[retrySources,reloadSources]=useState(0);
  const [handoffError,setHandoffError]=useState('');
  useEffect(()=>{
    const ctl=new AbortController(),{signal}=ctl;
    const read=<T,>(url:string)=>coreClient.request<T>(url,{signal});
    setError('');
    async function load(){
      if(memoryId){
        const open=await read<Detail>('v2/memories?'+query+'&id='+encodeURIComponent(memoryId)+(rev?'&revision='+encodeURIComponent(rev):''));
        if(!signal.aborted){setDetail(open);setLoaded(true);}
        return;
      }
      const [catalog,settings,context,change]=await Promise.all([
        read<{memories:Memory[];history_count?:number}>('v2/memories?'+query+(historical?'&history=true':'')),
        read<Policy>('v2/memory-policy'),
        partner||roomId||dialogue?read<{memories:Memory[]}>('v2/memory-context?'+new URLSearchParams({
          project_id:project,partner_id:partner,room_id:roomId,dialogue_id:dialogue,limit:'12'})):null,
        changeId?read<Change>('v2/memory-change?id='+encodeURIComponent(changeId)):null,
      ]);
      if(signal.aborted)return;
      setRows(catalog.memories);setHistoryCount(catalog.history_count||0);setLoaded(true);setPolicy(settings);
      if(context){setRelated(context.memories);setSearched(true);}
      if(change){setProposal(change);setApproved(false);setConfirmId(crypto.randomUUID());}
    }
    void load().catch(e=>{if(!signal.aborted)setError(String(e.message||e));});
    if(project&&!memoryId&&!historical){
      setHandoffError('');
      void read<{handoffs:Handoff[]}>('v2/project-handoffs?'+query)
        .then(data=>{if(!signal.aborted)setHandoffs(data.handoffs);})
        .catch(e=>{if(!signal.aborted)setHandoffError(e.message);});
    }
    return ()=>ctl.abort();
  },[query,updated,memoryId,rev,project,partner,roomId,dialogue,changeId,historical]);

  useEffect(()=>{
    if(!showSources||!project)return;
    const ctl=new AbortController(),{signal}=ctl;
    setLoadingSources(true);setSourceError('');
    async function materials(){
      const refs:Source[]=[];
      let cursor='0';
      do{
        const page=await coreClient.request<{materials:{name:string;version:Record<string,string>}[];has_more:boolean;cursor:string}>(
          'v2/projects/'+encodeURIComponent(project)+'/materials?limit=100&cursor='+encodeURIComponent(cursor),{signal});
        refs.push(...page.materials.map(m=>({kind:'material',title:m.name,version:m.version})));
        cursor=page.has_more?page.cursor:'';
      }while(cursor&&!signal.aborted);
      return refs;
    }
    void Promise.all([coreClient.request<{work_items:{id:string;revision:number;title:string}[]}>(
      'v1/work-items?project='+encodeURIComponent(project),{signal}),materials()])
      .then(([items,refs])=>{
        if(!signal.aborted)setSources([...(citation?[citation]:[]),
          ...items.work_items.map(i=>({kind:'work_item',id:i.id,revision:i.revision,title:i.title})),...refs]);
      }).catch(e=>{if(!signal.aborted)setSourceError(e.message);})
      .finally(()=>{if(!signal.aborted)setLoadingSources(false);});
    return ()=>ctl.abort();
  },[showSources,project,citation,retrySources,updated]);

  const memories=rows.filter(r=>r.state==='ACTIVE').map(r=>({kind:'memory',id:r.id,revision:r.revision,title:r.title}));
  const chosen=[...memories,...sources].filter(r=>selected.includes(refKey(r)));
  const selectedMemories=chosen.filter(r=>r.kind==='memory');
  function select(ref:Source){
    const key=refKey(ref);setSelected(old=>old.includes(key)?old.filter(k=>k!==key):[...old,key]);
  }
  async function mutate(kind:string,payload:object){
    if(lock.current||busy||uncertain.length)return;
    lock.current=true;
    setBusy(true);setError('');
    try{
      const saved=await coreClient.command<{created?:number;skipped?:number;duplicate?:boolean}>(kind,{scope,project_id:project,...payload},crypto.randomUUID(),'memory');
      if(!alive.current)return;
      setSelected([]);setDraft(blank);setEditing(undefined);
      setShowEditor(false);setCorrection(undefined);setNotice(kind==='memory.refresh'?('已整理，新增 '+(saved.receipt.created||0)+' 条记忆。'+(saved.receipt.skipped?'有 '+saved.receipt.skipped+' 条较长的交代留在原会话，可提炼后手动保存。':'')):saved.receipt.duplicate?'相同记忆已经保存。':'记忆已保存。');
      if(memoryId)location.hash=startUrl;else setUpdated(n=>n+1);
    }catch(e){if(alive.current)setError(e instanceof Error?e.message:'操作未确认，请核对原回执。');}
    finally{lock.current=false;if(alive.current){setBusy(false);setUncertain(coreClient.uncertainCommands('memory'));}}
  }
  async function prepare(operation:string,payload:object,targetProject=project){
    if(lock.current||busy||uncertain.length)return;lock.current=true;setBusy(true);setError('');
    try{const value=await coreClient.command<Change>('memory.change-prepare',{operation,parameters:{scope:targetProject?'project':'personal',project_id:targetProject,...payload}},crypto.randomUUID(),'memory');if(alive.current){setProposal({...value.receipt,parameters:payload});setApproved(false);setConfirmId(crypto.randomUUID());setTimeout(()=>document.getElementById('wd-memory-confirm-title')?.focus(),0);}}
    catch(e){if(alive.current)setError(e instanceof Error?e.message:'变更预览读取失败');}
    finally{lock.current=false;if(alive.current){setBusy(false);setUncertain(coreClient.uncertainCommands('memory'));}}
  }
  async function confirmChange(){
    if(lock.current||busy||uncertain.length||!proposal||!approved)return;lock.current=true;setBusy(true);setError('');
    try{await coreClient.request('v2/memory-change/confirm',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:confirmId,proposal_id:proposal.proposal_id,proposal_hash:proposal.proposal_hash,confirm:true})});if(alive.current){setProposal(undefined);setApproved(false);setShowEditor(false);setEditing(undefined);setDraft(blank);setSelected([]);setUpdated(n=>n+1);setNotice('已按确认范围完成记忆变更。');}}
    catch(e){if(alive.current)setError(e instanceof Error?e.message:'记忆变更回执待核对');}
    finally{lock.current=false;if(alive.current){setBusy(false);setUncertain(coreClient.uncertainCommands('memory'));}}
  }
  async function receipt(id:string){if(lock.current)return;lock.current=true;setBusy(true);try{const value=await coreClient.receipt(id);if(alive.current){setUncertain(coreClient.uncertainCommands('memory'));setNotice(value.state==='RECORDED'?'已找到原操作回执，请刷新查看。':'原操作仍待核对。');setUpdated(n=>n+1);}}catch(e){if(alive.current)setError(e instanceof Error?e.message:'原回执读取失败');}finally{lock.current=false;if(alive.current)setBusy(false);}}
  function updateTopic(value:string){
    if(topicRead.current){topicRead.current.abort();topicRead.current=null;setBusy(false);}
    setTopic(value);setSearched(false);setRelated([]);
  }
  async function readContext(){
    if(busy||!loaded||!topic.trim())return;
    const ctl=new AbortController();
    topicRead.current=ctl;setBusy(true);setError('');
    try{
      const value=await coreClient.request<{memories:Memory[]}>('v2/memory-context?'+new URLSearchParams({
        topic,project_id:project,partner_id:partner,room_id:roomId,dialogue_id:dialogue,limit:'12'}),{signal:ctl.signal});
      if(!ctl.signal.aborted){setRelated(value.memories);setSearched(true);}
    }catch(e){
      if(!ctl.signal.aborted)setError(e instanceof Error?e.message:'记忆检索失败');
    }finally{
      if(!ctl.signal.aborted){topicRead.current=null;setBusy(false);}
    }
  }
  async function savePolicy(next:Policy){if(lock.current||uncertain.length)return;lock.current=true;setBusy(true);try{const value=await coreClient.command<{policy:Policy}>('memory.policy-save',next,crypto.randomUUID(),'memory');if(alive.current)setPolicy(value.receipt.policy);}catch(e){if(alive.current)setError(e instanceof Error?e.message:'设置保存失败');}finally{lock.current=false;if(alive.current){setBusy(false);setUncertain(coreClient.uncertainCommands('memory'));}}}
  function edit(row:Memory){setEditing(row);setDraft({title:row.title,body:row.body,area:row.area,record_type:row.record_type||'user_note',condition:row.condition||'',lifecycle:row.lifecycle||'active',links:row.links||[]});setSelected([]);setShowEditor(true);}
  function save(merge:boolean){
    const refs=merge?selectedMemories:chosen;
    const base=editing?{id:editing.id,revision:editing.revision}:{};
    const payload={...draft,...base,formation:'explicit',...(refs.length?{sources:refs}:editing?{sources:editing.sources||[]}:{})};
    if(merge||editing)void prepare(merge?'memory.merge':'memory.save',payload,editing?.project_id||project);else void mutate('memory.save',payload);
  }
  function relations(row:Memory){return <div className="wd-memory-links">{row.links?.map(link=><a key={link.kind+link.id} href={link.kind==='project'?'#resources/memory?project_id='+encodeURIComponent(link.id):link.kind==='room'?'#discussion/'+encodeURIComponent(link.id):'#resources/memory?'+new URLSearchParams({[link.kind==='partner'?'partner_id':'dialogue_id']:link.id})}>{linkKinds[link.kind]||link.kind} · {link.kind==='partner'?partners[link.id]||link.id:link.kind==='project'?projects.find(p=>p.id===link.id)?.name||link.id:rooms.find(r=>r.id===link.id)?.title||link.id}</a>)}</div>;}
  function metadata(row:Memory){return <><p className="wd-memory-meta">{types[row.record_type||'user_note']} · {formations[row.formation||'explicit']} · {life[row.lifecycle||'active']}{row.updated?' · '+new Date(row.updated*1000).toLocaleString('zh-CN'):''}</p>{row.condition&&<p><strong>适用条件与原因：</strong>{row.condition}</p>}{relations(row)}{row.source_quote&&<details><summary>用户原话</summary><blockquote>{row.source_quote}</blockquote></details>}{!!row.sources?.length&&<details><summary>来源与修改依据（{row.sources.length}）</summary>{row.sources.map(ref=><div key={refKey(ref)}>{sourceLink(ref)}{ref.role&&<small> · {ref.role==='user'?'用户原话':ref.role==='assistant'?'伙伴发言':ref.role}</small>}{ref.quote&&ref.quote!==row.source_quote&&ref.quote!==row.body&&<blockquote>{ref.quote}</blockquote>}</div>)}</details>}</>;}
  return <main className="wd-resource-content wd-memory-content"><header className="wd-resource-header"><h1>{partner?(partners[partner]||partner)+'的小房间':roomId?'讨论室关联记忆':dialogue?'对话关联记忆':project?projectName||'项目记忆':'个人记忆'}</h1>
      <Button variant="outline" disabled={busy||uncertain.length>0} onClick={()=>{setEditing(undefined);setDraft({...blank,links:[...(project?[{kind:'project',id:project}]:[]),...(partner?[{kind:'partner',id:partner}]:[]),...(roomId?[{kind:'room',id:roomId}]:[])]});setShowEditor(true);}}>新增用户记忆</Button></header>
    {!memoryId&&<p className="wd-memory-subtitle">{project?'记录项目决定、理由、约束和待解决的问题。':'记录跨项目沿用的个人偏好、习惯和约定。'} 完整讨论可从来源回查。</p>}
    {error&&<p role="alert">{error} <Button variant="outline" onClick={()=>setUpdated(n=>n+1)}>刷新</Button></p>}
    {notice&&<p role="status">{notice}</p>}{uncertain.length>0&&<section role="alert"><p>原操作回执待核对。</p>{uncertain.map(c=><Button key={c.id} variant="outline" disabled={busy} onClick={()=>void receipt(c.id)}>核对原操作 · {c.id.slice(0,8)}</Button>)}</section>}
    {!memoryId&&<details className="wd-resource-detail-card"><summary>记忆整理与取用设置</summary>{policy?<>
      <label className="wd-memory-check"><input type="checkbox" checked={policy.automatic} disabled={busy||uncertain.length>0} onChange={e=>void savePolicy({...policy,automatic:e.target.checked})}/>自动整理本机项目与对话记录</label>
      <label className="wd-memory-check"><input type="checkbox" checked={policy.recall} disabled={busy||uncertain.length>0} onChange={e=>void savePolicy({...policy,recall:e.target.checked})}/>按当前话题取用相关记忆</label><p>依据本机已有原文整理并保留来源。伙伴观察和推断分别标记；在你主动问起时再展开往事。</p>
      <Button variant="outline" size="sm" disabled={busy||!policy.automatic||uncertain.length>0} onClick={()=>void mutate('memory.refresh',{project_id:project,room_id:roomId})}>整理本机已有记录</Button></>:<p>正在读取设置…</p>}</details>}
    {!memoryId&&!historical&&<form className="wd-memory-search" onSubmit={e=>{e.preventDefault();void readContext();}}><Input aria-label="记忆话题" placeholder="按话题查找，例如 Origin 绘图暂缓原因" value={topic} maxLength={300} onChange={e=>updateTopic(e.target.value)}/><Button disabled={!loaded||busy||!topic.trim()}>查找相关记忆</Button></form>}
    {!loaded&&!error&&<p className="wd-resource-loading" role="status">正在读取记忆…</p>}
    {searched&&<section aria-label="相关记忆"><h2>相关记忆</h2>{!related.length&&<p>{policy?.recall===false?'话题取用已暂停；原有记忆仍可在列表中阅读。':'没有找到当前条件下的相关本机记忆。'}</p>}{related.map(row=><article key={row.id} className="wd-resource-detail-card"><h3><a href={'#resources/memory?'+new URLSearchParams({project_id:row.project_id||'',id:row.id,revision:String(row.revision)})}>{row.title}</a></h3><p className="wd-memory-text">{row.body}</p>{metadata(row)}</article>)}</section>}
    {proposal&&<section className="wd-resource-detail-card wd-memory-change" role="region" aria-label="高权限记忆变更确认"><h2 id="wd-memory-confirm-title" tabIndex={-1}>确认具体记忆变更</h2>
      <p>本次操作：{({'memory.save':'覆盖当前文本','memory.delete':'删除记忆及历史正文','memory.merge':'合并并归档来源','memory.archive':'更改归档状态'} as Record<string,string>)[proposal.operation]||proposal.operation}</p>
      <ul>{proposal.targets.map(t=><li key={t.id}>{t.title} · r{t.revision} · {t.project_id?projects.find(p=>p.id===t.project_id)?.name||t.project_id:'个人记忆'}</li>)}</ul><ul>{proposal.effects.map((effect,i)=><li key={i}>{effect}</li>)}</ul>
      {proposal.parameters?.body&&<details><summary>查看将保存的文本</summary><p className="wd-memory-text">{proposal.parameters.body}</p></details>}
      <label className="wd-memory-check"><input type="checkbox" checked={approved} disabled={busy||uncertain.length>0||proposal.state==='CONFIRMED'} onChange={e=>setApproved(e.target.checked)}/>我已核对这些记忆、修订和影响，确认本次变更。</label>
      <div className="wd-memory-actions"><Button variant="outline" disabled={busy} onClick={()=>{setProposal(undefined);setApproved(false);}}>取消变更</Button><Button disabled={busy||uncertain.length>0||!approved||proposal.state==='CONFIRMED'} onClick={()=>void confirmChange()}>确认执行这项记忆变更</Button></div></section>}
    {correction&&<form className="wd-resource-detail-card" aria-label="追加记忆更正" onSubmit={e=>{e.preventDefault();void mutate('memory.append-correction',{scope:correction.project_id?'project':'personal',project_id:correction.project_id||'',id:correction.id,revision:correction.revision,body:correctionText,reason});}}><h2>追加补充或更正 · {correction.title}</h2><p>新增用户补充并关联原修订，原条仍可阅读。</p>
      <label>补充或更正内容<Textarea required value={correctionText} maxLength={320} onChange={e=>setCorrectionText(e.target.value)}/></label><label>依据或原因<Input value={reason} maxLength={200} onChange={e=>setReason(e.target.value)}/></label><div className="wd-memory-actions"><Button type="button" variant="outline" onClick={()=>setCorrection(undefined)}>取消补充</Button><Button disabled={busy||uncertain.length>0||!correctionText.trim()}>保存追加更正</Button></div></form>}
    {detail&&<section className="wd-resource-detail-card"><a href={historical?historyUrl:startUrl}>返回列表</a><h2>{detail.memory.title} · r{detail.memory.revision}</h2>
      <p className="wd-memory-text">{detail.memory.body}</p>
      {detail.history_only&&<p className="wd-memory-meta">仅供回查，伙伴不会自动取用这条记录。</p>}
      {detail.memory.supersedes&&<p><a href={currentLink(detail.memory.supersedes)}>查看此前结论</a></p>}
      {project&&detail.memory.state==='ACTIVE'&&!detail.history_only&&!historical&&<a className="wd-memory-promote" href={'#resources/knowledge?'+new URLSearchParams({project_id:project,memory_id:detail.memory.id,memory_revision:String(detail.memory.revision)})}>收录到知识库</a>}
      {metadata(detail.memory)}
      <Button variant="outline" disabled={busy||uncertain.length>0} onClick={()=>{setCorrection(detail.memory);setCorrectionText('');setReason('');}}>追加补充或更正</Button>
      <details><summary>历史修订</summary>{detail.versions.map(v=><p key={v.revision}><a href={currentLink(detail.memory.id,v.revision)}>r{v.revision}</a> · {v.command_id}</p>)}</details></section>}
    {loaded&&!detail&&<fieldset disabled={busy||uncertain.length>0} style={{border:0,padding:0,minWidth:0}}>
      {showEditor&&<form className="wd-resource-detail-card wd-memory-editor" aria-label={editing?'编辑当前记忆':'新增用户记忆'} onSubmit={e=>{e.preventDefault();save(false);}}>
        <h2>{editing?'编辑记忆':'新增记忆'}</h2><label>标题<Input required value={draft.title} maxLength={160} onChange={e=>setDraft({...draft,title:e.target.value})}/></label>
        <label>用途 <select value={draft.area} onChange={e=>setDraft({...draft,area:e.target.value})}>{Object.entries(areas).map(([v,label])=><option key={v} value={v}>{label}</option>)}</select></label>
        <div className="wd-memory-fields"><label>记录性质<select value={draft.record_type} onChange={e=>setDraft({...draft,record_type:e.target.value})}>{Object.entries(types).map(([v,l])=><option key={v} value={v}>{l}</option>)}</select></label><label>适用状态<select value={draft.lifecycle} onChange={e=>setDraft({...draft,lifecycle:e.target.value})}>{Object.entries(life).map(([v,l])=><option key={v} value={v}>{l}</option>)}</select></label></div>
        <label>记忆要点（最多 320 字）<Textarea placeholder="写下一条会影响后续协作的结论或偏好。" required value={draft.body} maxLength={320} onChange={e=>setDraft({...draft,body:e.target.value})}/></label>
        <label>适用条件与暂缓原因<Textarea value={draft.condition} maxLength={200} onChange={e=>setDraft({...draft,condition:e.target.value})}/></label>
        <details><summary>关联项目、伙伴与对话（{draft.links.length}）</summary>{draft.links.map((link,i)=><div className="wd-memory-link-editor" key={i}>
          <select aria-label={'关联类型 '+(i+1)} value={link.kind} onChange={e=>setDraft({...draft,links:draft.links.map((l,n)=>i===n?{kind:e.target.value,id:''}:l)})}>{Object.entries(linkKinds).map(([v,l])=><option key={v} value={v}>{l}</option>)}</select>
          {link.kind==='partner'?<select aria-label={'关联伙伴 '+(i+1)} value={link.id} onChange={e=>setDraft({...draft,links:draft.links.map((l,n)=>i===n?{...l,id:e.target.value}:l)})}><option value="">选择伙伴</option>{Object.entries(partners).map(([v,l])=><option key={v} value={v}>{l}</option>)}</select>:
          link.kind==='project'||link.kind==='room'?<select aria-label={'关联对象 '+(i+1)} value={link.id} onChange={e=>setDraft({...draft,links:draft.links.map((l,n)=>i===n?{...l,id:e.target.value}:l)})}><option value="">选择对象</option>{(link.kind==='project'?projects.map(p=>({id:p.id,title:p.name})):rooms).map(r=><option key={r.id} value={r.id}>{r.title}</option>)}</select>:<Input aria-label={'对话标识 '+(i+1)} value={link.id} onChange={e=>setDraft({...draft,links:draft.links.map((l,n)=>i===n?{...l,id:e.target.value}:l)})}/>}
          <Button type="button" variant="ghost" onClick={()=>setDraft({...draft,links:draft.links.filter((_,n)=>i!==n)})}>移除关联</Button></div>)}<Button type="button" variant="outline" onClick={()=>setDraft({...draft,links:[...draft.links,{kind:'partner',id:''}]})}>增加关联</Button></details>
        {editing&&<p>保留旧修订，并记录这次确认的用户原文。确认范围与影响后执行。</p>}
        {!editing&&selectedMemories.length>1&&<p>合并后生成用户笔记，保留来源并归档所选记忆。</p>}
        <div className="wd-resource-heading-actions"><Button type="button" variant="outline" onClick={()=>{setDraft(blank);setEditing(undefined);setShowEditor(false);}}>取消编辑</Button>
        <Button type="submit" disabled={draft.links.some(l=>!l.id)}>{editing?'查看覆盖范围与影响':'保存新增记忆'}</Button>
        {!editing&&selectedMemories.length>1&&<Button type="button" variant="outline" disabled={!draft.body.trim()||!draft.title.trim()||chosen.length!==selectedMemories.length}
          onClick={()=>save(true)}>查看合并范围与影响</Button>}</div></form>}
      <div className="wd-memory-filter">
        <h2>{historical?'历史记录':'当前记忆'} · {rows.length}</h2>
        <select aria-label="筛选记忆用途" value={filter} onChange={e=>setFilter(e.target.value)}>
          <option value="">全部用途</option>{Object.entries(areas).map(([id,label])=><option key={id} value={id}>{label}</option>)}
        </select>
        {historical?<a href={startUrl}>返回当前记忆</a>:historyCount>0&&<a href={historyUrl}>历史记录 · {historyCount}</a>}
      </div>
      {historical&&<p className="wd-memory-meta">归档、旧版原文索引和已更新的结论仅供回查。</p>}
      {!visibleRows.length&&<p>{filter?'没有符合这一用途的记忆。':'当前范围尚无记忆。'}</p>}
      {visibleRows.map(row=>{const ref={kind:'memory',id:row.id,revision:row.revision};return <article className="wd-resource-detail-card wd-memory-brief" key={row.id}>
        <h3>{!historical&&row.state==='ACTIVE'&&<input aria-label={'选择 '+row.title} type="checkbox" checked={selected.includes(refKey(ref))} onChange={()=>select(ref)}/>} <a href={currentLink(row.id,row.revision)}>{row.title}</a>
        <small>{historical?row.state==='ARCHIVED'?'已归档':'历史':row.lifecycle&&row.lifecycle!=='active'?life[row.lifecycle]:areas[row.area]}</small></h3>
        <p className="wd-memory-preview">{row.body}</p>
        {!!row.condition&&!historical&&<p className="wd-memory-meta">{row.condition}</p>}
        <div className="wd-memory-actions">
        <a href={currentLink(row.id,row.revision)}>详情与来源{row.sources?.length?' · '+row.sources.length:''}</a>
        <span className="wd-memory-meta">{row.record_type==='observation'?'伙伴观察':row.record_type==='inference'?'伙伴推断':formations[row.formation||'explicit']}{row.updated?' · '+new Date(row.updated*1000).toLocaleDateString('zh-CN'):''}</span>
        <details><summary>管理这条记忆</summary><div className="wd-memory-actions">
        <Button type="button" variant="outline" onClick={()=>{setCorrection(row);setCorrectionText('');setReason('');}}>追加补充或更正</Button>
        {!historical&&row.state==='ACTIVE'&&<Button type="button" variant="ghost" onClick={()=>edit(row)}>准备覆盖当前文本</Button>}
        <Button type="button" variant="ghost" onClick={()=>void prepare('memory.archive',{id:row.id,revision:row.revision,archived:row.state==='ACTIVE'},row.project_id||'')}>{row.state==='ACTIVE'?'准备归档':'准备恢复'}</Button>
        <Button type="button" variant="ghost" onClick={()=>void prepare('memory.delete',{id:row.id,revision:row.revision},row.project_id||'')}>准备删除</Button></div></details></div></article>;})}
      {project&&!historical&&<section><h2>项目接续材料</h2><details onToggle={event=>{if(event.currentTarget.open)setShowSources(true);}}><summary>选择工作项和材料版本</summary>
        {loadingSources&&<p role="status">正在读取工作项和材料版本…</p>}
        {sourceError&&<p role="alert">{sourceError} <Button type="button" onClick={()=>reloadSources(n=>n+1)}>重试</Button></p>}
        {sources.map(ref=><p key={refKey(ref)}><label className="wd-memory-check"><input type="checkbox" checked={selected.includes(refKey(ref))} onChange={()=>select(ref)}/> {ref.title} · {ref.version?.sha256?.slice(0,12)||'r'+(ref.citation?.source_revision||ref.revision)}</label></p>)}
        {showSources&&!loadingSources&&!sourceError&&!sources.length&&<p>项目尚无工作项或已登记材料。</p>}</details>
        <Button type="button" disabled={!chosen.length} onClick={()=>void mutate('project.handoff-create',{sources:chosen})}>按所选来源生成接续材料</Button>
        {handoffError&&<p role="alert">{handoffError} <Button type="button" onClick={()=>setUpdated(n=>n+1)}>重试</Button></p>}
        {handoffs.map(h=><details key={h.id} className="wd-resource-detail-card"><summary>{new Date(h.updated*1000).toLocaleString()} · 接续材料</summary>
          {Object.entries(sections).map(([section,label])=><section key={section}><h3>{label}</h3>{(h.sections[section]||[]).map((line,i)=><p key={i}>{line.text} · {sourceLink(line.source)}</p>)}</section>)}</details>)}</section>}
    </fieldset>}</main>;
}
