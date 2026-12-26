import {useDeferredValue, useEffect, useId, useMemo, useRef, useState, type RefObject} from 'react';
import {BookOpen, ChevronDown, ChevronRight, FolderOpen, Library, Link2, LockKeyhole, Pencil, Plus, Search, Settings2, UserRound, X} from 'lucide-react';
import {coreClient} from '../core/client';
import {labelProjects, type ResourceProject as Project} from './resource-project-labels';
import {Button} from '../components/ui/button';
import {Input} from '../components/ui/input';
import {Textarea} from '../components/ui/textarea';
import {partnerDisplayName, partnerIds, partnerName} from '../lib/partner-labels';
import {MemorySettings, idleChanged, type IdleDraft, type Policy, type PolicyChange} from './project-memory-policy';
import {
  authorName, categories, noFilters, readerName, readingList, statuses,
  type Catalog, type Category, type Citation, type Filters, type Memory, type MemoryLink, type Source,
} from './project-memory-reading';
import './project-memory.css';
import './project-memory-brief.css';
import {memoryText} from './memory-paths';

type Change={proposal_id:string;proposal_hash:string;operation:string;targets:{id:string;title:string;revision:number;project_id:string}[];effects:string[];parameters?:Record<string,any>;state?:string};
type Handoff = {id:string; sections:Record<string,{text:string;source:Source}[]>;updated:number};
type Detail = {memory:Memory;history_only?:boolean;versions:{revision:number;command_id:string}[]};
const areas:Record<string,string>={note:'笔记',goal:'目标',decision:'决定',blocker:'未决问题',next_step:'下一步'};
const sections:Record<string,string>={goals:'目标',material_versions:'材料版本',decisions:'决定',open_questions:'未决问题',next_steps:'下一步',notes:'补充资料'};
const refKey=(r:Source)=>JSON.stringify([r.kind,r.id,r.revision,r.version,r.citation,r.segment]);
const types:Record<string,string>={user_note:'用户交代事项',user_instruction:'用户明确要求与偏好',historical_fact:'历史事实',observation:'伙伴观察',inference:'伙伴推断',project_short_term:'项目短期记忆',project_long_term:'项目长期记忆',conversation:'对话记忆'};
const formations:Record<string,string>={explicit:'用户明确保存',observed:'伙伴观察整理',automatic:'本机自动整理'};
const life:Record<string,string>={active:'当前适用',deferred:'暂缓',abandoned:'已放弃'};
const linkKinds:Record<string,string>={project:'项目',partner:'伙伴小房间',room:'讨论室',dialogue:'对话'};
const blank={
  title:'',body:'',detail:'',area:'note',record_type:'user_note',condition:'',lifecycle:'active',links:[] as MemoryLink[],
  category:'recent' as Category|'',private_partner:'',retained:true,status:'',applies_to:'',project_id:'',
};
function partnerLabel(id:string) {
  const name=partnerDisplayName(id),official=partnerName(id);
  return name===official?name:name+'（'+official+'）';
}
const recordedBy=(id:string)=>id==='user'?'你亲自记录':authorName(id)+' 整理';
function sourceLink(ref:Source){
  if(ref.unavailable)return <span className="wd-memory-unavailable">原始记录或材料版本不可用，细节待核实。</span>;
  const label=ref.kind==='user_input'?'你保存的原文':ref.title||'原始记录';
  const text=label+(ref.revision?' · r'+ref.revision:'')+(ref.at?' · '+new Date(ref.at*1000).toLocaleString('zh-CN'):'');
  return ref.kind!=='user_input'&&ref.href&&(ref.href.startsWith('#')||ref.href.startsWith('api/v2/projects/'))
    ?<a href={ref.href}>{text}</a>:<span>{text}</span>;
}

type ReadingPosition={href:string;filters:Filters;expanded:string;id:string;limits:Record<string,number>;materials:boolean};
type Room = {id:string;title:string};
type Navigation = {projects:Project[];rooms:Room[];ready:boolean;projectError:string;roomError:string;retry:()=>void};

function MemoryScope({nav,project,personal,linked}:{nav:Navigation;project:string;personal:boolean;linked:string}) {
  const {projects,rooms,ready,projectError,roomError,retry}=nav;
  const [menu,setMenu]=useState<'project'|'linked'>();
  const [filter,setFilter]=useState('');
  const panel=useId();
  const visible=projects.filter(p=>p.name.toLowerCase().includes(filter.trim().toLowerCase()));
  const projectName=projects.find(p=>p.id===project)?.name;
  const association=(key:string,id:string)=>'#resources/memory?'+new URLSearchParams({
    project_id:project,...(personal?{scope:'personal'}:{}),[key]:id,
  });
  const trigger=useRef<HTMLButtonElement|null>(null);
  return <nav className="wd-memory-scope" aria-label="记忆范围"
    onKeyDown={e=>{if(menu&&e.key==='Escape'){e.preventDefault();setMenu(undefined);trigger.current?.focus();}}}>
    <div className="wd-memory-tabs">
      <a href="#resources/memory" aria-current={!personal&&!project&&!linked?'page':undefined}><Library size={16}/>全部记忆</a>
      <a href="#resources/memory?scope=personal" aria-current={personal&&!linked?'page':undefined}><UserRound size={16}/>个人记忆</a>
      <button type="button" aria-label="按项目查看" aria-current={project?'page':undefined}
        aria-controls={panel} aria-expanded={menu==='project'} onClick={e=>{trigger.current=e.currentTarget;setMenu(menu==='project'?undefined:'project');}}>
        <FolderOpen size={16}/><span title={projectName}>{projectName||'按项目查看'}</span><ChevronDown size={14}/>
      </button>
      <button type="button" aria-label="伙伴与讨论" aria-current={linked?'page':undefined}
        aria-controls={panel} aria-expanded={menu==='linked'} onClick={e=>{trigger.current=e.currentTarget;setMenu(menu==='linked'?undefined:'linked');}}>
        <Link2 size={16}/><span>{linked||'伙伴与讨论'}</span><ChevronDown size={14}/>
      </button>
    </div>
    <div id={panel} className="wd-memory-picker" hidden={!menu}>
      {menu==='project'&&<>
        <label className="wd-resource-search"><Search size={15}/><input autoFocus type="search" aria-label="筛选记忆项目" placeholder="查找项目" value={filter} onChange={e=>setFilter(e.target.value)}/></label>
        <div className="wd-memory-projects">{visible.map(p=><a key={p.id} href={'#resources/memory?project_id='+encodeURIComponent(p.id)}
          onClick={()=>setMenu(undefined)} aria-current={p.id===project?'page':undefined}>{p.name}</a>)}</div>
        {!visible.length&&!projectError&&<p>{!ready?'正在读取项目…':projects.length?'未找到匹配的项目':'暂无项目'}</p>}
      </>}
      {menu==='linked'&&<>
        {linked&&<a href={'#resources/memory'+(project?'?project_id='+encodeURIComponent(project):personal?'?scope=personal':'')}>清除关联筛选</a>}
        <h3>按伙伴查看</h3>
        <div className="wd-memory-projects">{partnerIds.map(id=><a key={id}
          onClick={()=>setMenu(undefined)} href={association('partner_id',id)}>{partnerLabel(id)}</a>)}</div>
        <h3>按讨论室查看</h3>
        <div className="wd-memory-projects">{rooms.map(r=><a key={r.id}
          onClick={()=>setMenu(undefined)} href={association('room_id',r.id)}>{r.title}</a>)}</div>
        {!rooms.length&&!roomError&&<p>暂无讨论室</p>}
      </>}
      {(menu==='project'?projectError:roomError)&&<p role="alert">{menu==='project'?projectError:roomError} <Button variant="outline" onClick={retry}>重新读取导航</Button></p>}
    </div>
  </nav>;
}

export function ProjectMemory({route}:{route:string}) {
  const [projects,setProjects]=useState<Project[]>([]),[rooms,setRooms]=useState<Room[]>([]);
  const [ready,setReady]=useState(false);
  const [revision,retry]=useState(0),[projectError,setProjectError]=useState(''),[roomError,setRoomError]=useState('');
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
      if(!signal.aborted){setProjects(labelProjects(rows));setReady(true);}
    }
    void loadProjects().catch(e=>{if(!signal.aborted)setProjectError(e.message);});
    void coreClient.request<{rooms:Room[]}>('v1/discussion-rooms',{signal})
      .then(data=>{if(!signal.aborted)setRooms(data.rooms);})
      .catch(e=>{if(!signal.aborted)setRoomError(e.message);});
    return ()=>ctl.abort();
  },[revision]);
  const position=useRef<ReadingPosition|null>(null);
  return <MemoryContent key={route} position={position} route={route} nav={{projects,rooms,ready,projectError,roomError,retry:()=>retry(n=>n+1)}}/>;
}

function MemoryContent({route,nav,position}:{route:string;nav:Navigation;position:RefObject<ReadingPosition|null>}) {
  const {projects,rooms}=nav;
  const params=new URLSearchParams(route.split('?')[1]||'');
  const project=params.get('project_id')||'', memoryId=params.get('id'), rev=params.get('revision');
  const partner=params.get('partner_id')||'',roomId=params.get('room_id')||'',dialogue=params.get('dialogue_id')||'',changeId=params.get('change_id');
  const scope=project?'project':'personal', query=new URLSearchParams({scope,project_id:project}).toString();
  const historical=params.get('history')==='true',personal=!project&&params.get('scope')==='personal';
  const all=!project&&!personal&&!memoryId;
  const [catalog,setCatalog]=useState<Catalog>({memories:[]});
  const {memories:rows,history_count:historyCount=0}=catalog;
  const restore=useRef(position.current?.href===location.hash?position.current:null);
  const [filters,setFilters]=useState<Filters>(restore.current?.filters||noFilters);
  const [filtersOpen,setFiltersOpen]=useState(false);
  const filterId=useId();
  const activeFilters=[filters.retained&&'明确保留',filters.privateOnly&&'只看私密记忆',
    areas[filters.area],statuses[filters.status],categories[filters.category as Category]].filter(Boolean).join(' · ');
  const [limits,setLimits]=useState<Record<string,number>>(restore.current?.limits||{});
  const deferredFilters=useDeferredValue(filters);
  const [expanded,setExpanded]=useState(restore.current?.expanded||'');
  const projectNames=useMemo(()=>new Map(projects.map(p=>[p.id,p.name])),[projects]);
  const {rows:visibleRows,groups,materials}=useMemo(()=>
    readingList(catalog,deferredFilters,{partner,roomId,dialogue},projectNames),
    [catalog,deferredFilters,partner,roomId,dialogue,projectNames]);
  const filtered=Object.values(filters).some(Boolean);
  const [showSettings,setShowSettings]=useState(()=>!memoryId&&params.get('settings')==='1');
  const [idleDraft,setIdleDraft]=useState<IdleDraft>();
  const [showMaterials,setShowMaterials]=useState(restore.current?.materials||false);
  const [handoffs,setHandoffs]=useState<Handoff[]>([]),[detail,setDetail]=useState<Detail>();
  const [citation]=useState<Source|undefined>(()=>{try{
    const c: Citation=JSON.parse(params.get('citation')||'null');
    if(c?.project_id===project && project && c.source_id && typeof c.locator==='string' && c.text_sha256)
      return {kind:'knowledge',citation:c,title:'知识段落 '+c.locator};
  }catch{/* An invalid deep link grants no source. */}return undefined;});
  const [sources,setSources]=useState<Source[]>(citation?[citation]:[]);
  const [selected,setSelected]=useState<string[]>(citation?[refKey(citation)]:[]),[updated,setUpdated]=useState(0);
  const [draft,setDraft]=useState(blank),[editing,setEditing]=useState<Memory>();
  const [correctedStatus,setCorrectedStatus]=useState('');
  const [busy,setBusy]=useState(false),[error,setError]=useState(''),[loaded,setLoaded]=useState(false);
  const [notice,setNotice]=useState(''),[showEditor,setShowEditor]=useState(false),[correction,setCorrection]=useState<Memory>(),[correctionText,setCorrectionText]=useState(''),[reason,setReason]=useState('');
  const [policy,setPolicy]=useState<Policy>(),[proposal,setProposal]=useState<Change>(),[approved,setApproved]=useState(false),[confirmId,setConfirmId]=useState('');
  const preview=useRef<HTMLElement>(null),problem=useRef<HTMLParagraphElement>(null);
  useEffect(()=>{
    if(!proposal)return;
    preview.current?.querySelector('h2')?.focus({preventScroll:true});
    preview.current?.scrollIntoView({block:'start'});
  },[proposal]);
  useEffect(()=>{if(error)problem.current?.scrollIntoView({block:'center'});},[error]);
  const [uncertain,setUncertain]=useState(()=>coreClient.uncertainCommands('memory'));
  const alive=useRef(true),lock=useRef(false);
  useEffect(()=>{alive.current=true;return()=>{alive.current=false;};},[]);
  const startUrl='#resources/memory'+(project?'?project_id='+encodeURIComponent(project):personal?'?scope=personal':'');
  const historyParams=new URLSearchParams(params);
  historyParams.delete('id');historyParams.delete('revision');historyParams.delete('change_id');historyParams.delete('citation');
  historyParams.set('history','true');
  const historyUrl='#resources/memory?'+historyParams;
  const returnHref=position.current?.id===memoryId?position.current.href:historical?historyUrl:startUrl;
  const currentLink=(id:string,revision?:number,projectId=project)=>'#resources/memory?'+new URLSearchParams({
    project_id:projectId,id,...(revision?{revision:String(revision)}:{}),...(historical?{history:'true'}:{}),
  });
  const linked=partner?partnerDisplayName(partner):roomId?rooms.find(r=>r.id===roomId)?.title||'讨论室关联记忆':dialogue?'对话关联记忆':'';
  const listRoot=useRef<HTMLDivElement>(null);
  useEffect(()=>{
    if(!loaded||memoryId||!restore.current||!nav.ready)return;
    const target=listRoot.current?.querySelector<HTMLAnchorElement>('[data-memory-id="'+CSS.escape(restore.current.id)+'"]');
    restore.current=null;
    position.current=null;
    target?.focus({preventScroll:true});
    target?.scrollIntoView({block:'center'});
  },[loaded,memoryId,nav.ready,position]);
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
      const [catalog,settings,change]=await Promise.all([
        read<Catalog>('v2/memories?'+query+(all?'&all=true':'')+(historical?'&history=true':'')),
        read<Policy>('v2/memory-policy'),
        changeId?read<Change>('v2/memory-change?id='+encodeURIComponent(changeId)):null,
      ]);
      if(signal.aborted)return;
      setCatalog(catalog);setLoaded(true);setPolicy(settings);
      if(change?.state==='PREPARED'){setProposal(change);setApproved(false);setConfirmId(crypto.randomUUID());}
      else if(change)setNotice(change.state==='CONFIRMED'?'这项变更已经执行。':'这项变更已失效。');
    }
    void load().catch(e=>{if(!signal.aborted)setError(String(e.message||e));});
    if(project&&!memoryId&&!historical){
      setHandoffError('');
      void read<{handoffs:Handoff[]}>('v2/project-handoffs?'+query)
        .then(data=>{if(!signal.aborted)setHandoffs(data.handoffs);})
        .catch(e=>{if(!signal.aborted)setHandoffError(e.message);});
    }
    return ()=>ctl.abort();
  },[query,updated,memoryId,rev,project,all,changeId,historical]);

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

  const {chosen,selectedMemories,selectedProject}=useMemo(()=>{
    const keys=new Set(selected);
    const refs:Source[]=[];
    let scopeProject=project;
    if(keys.size)for(const row of rows){
      const ref={kind:'memory',id:row.id,revision:row.revision,title:row.title};
      if(row.state!=='ACTIVE'||row.private_partner||!keys.has(refKey(ref)))continue;
      refs.push(ref);
      scopeProject=row.project_id||'';
    }
    return {chosen:[...refs,...sources.filter(ref=>keys.has(refKey(ref)))],selectedMemories:refs,selectedProject:scopeProject};
  },[project,rows,selected,sources]);
  function select(ref:Source){
    const key=refKey(ref);setSelected(old=>old.includes(key)?old.filter(k=>k!==key):[...old,key]);
  }
  async function mutate(kind:string,payload:object){
    if(lock.current||busy||uncertain.length)return;
    lock.current=true;
    setBusy(true);setError('');
    try{
      const saved=await coreClient.command<{duplicate?:boolean}>(kind,{scope,project_id:project,...payload},crypto.randomUUID(),'memory');
      if(!alive.current)return;
      setSelected([]);setDraft(blank);setEditing(undefined);
      setShowEditor(false);setCorrection(undefined);
      setNotice(kind==='project.handoff-create'?'已生成本地接续材料。':saved.receipt.duplicate?'相同记忆已经保存。':'记忆已保存。');
      if(memoryId)location.hash=returnHref;else setUpdated(n=>n+1);
    }catch(e){if(alive.current)setError(e instanceof Error?e.message:'操作未确认，请核对原回执。');}
    finally{lock.current=false;if(alive.current){setBusy(false);setUncertain(coreClient.uncertainCommands('memory'));}}
  }
  async function prepare(operation:string,payload:object,targetProject=project){
    if(lock.current||busy||uncertain.length)return;lock.current=true;setBusy(true);setError('');
    try{
      const value=await coreClient.command<Change>('memory.change-prepare',{
        operation,parameters:{scope:targetProject?'project':'personal',project_id:targetProject,...payload},
      },crypto.randomUUID(),'memory');
      if(alive.current){setProposal({...value.receipt,parameters:payload});setApproved(false);setConfirmId(crypto.randomUUID());}
    }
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
  async function savePolicy(next:Policy,change:PolicyChange){
    if(lock.current||uncertain.length)return;
    lock.current=true;setBusy(true);setError('');setNotice('');
    try {
      const {last_review,...settings}=next;
      const value=await coreClient.command<{policy:Policy}>('memory.policy-save',settings,crypto.randomUUID(),'memory');
      if(alive.current){
        const saved=value.receipt.policy;
        setPolicy(saved);
        if(change==='idle')setIdleDraft(undefined);
        if(change==='revoke'&&idleDraft){
          const pending={...idleDraft,revision:'',model:''};
          setIdleDraft(idleChanged(saved,pending)?pending:undefined);
        }
        setNotice({automatic:'自动整理开关已保存。',recall:'自动取用开关已保存。',idle:'空闲整理设置已保存。',revoke:'已撤销额外调用授权。'}[change]);
      }
    }catch(e){if(alive.current)setError(e instanceof Error?e.message:'设置保存失败');}
    finally{lock.current=false;if(alive.current){setBusy(false);setUncertain(coreClient.uncertainCommands('memory'));}}
  }
  const locked=busy||uncertain.length>0;
  const writing=showEditor||!!correction||!!proposal;
  const canCreate=!historical&&!memoryId&&!locked&&loaded&&!writing;
  const missingProject=(draft.category==='project'||draft.category==='experience')&&!draft.project_id;
  const invalidDraft=!!proposal||!draft.title.trim()||!draft.body.trim()||draft.links.some(l=>!l.id)||missingProject;
  function create(){
    setNotice('');setEditing(undefined);
    setDraft({...blank,project_id:selectedProject,category:selectedProject?'project':'recent',
      links:[...(partner?[{kind:'partner',id:partner}]:[]),...(roomId?[{kind:'room',id:roomId}]:[]),...(dialogue?[{kind:'dialogue',id:dialogue}]:[])],
    });
    setShowEditor(true);
  }
  async function edit(item:Memory){
    if(locked||writing)return;
    let row=item;
    if(item.faded){
      setBusy(true);
      try{
        const query=new URLSearchParams({scope:item.project_id?'project':'personal',project_id:item.project_id||'',id:item.id});
        const opened=await coreClient.request<Detail>('v2/memories?'+query);
        if(!alive.current)return;
        if(opened.history_only||opened.memory.revision!==item.revision)throw Error('记忆已变化，请刷新后再编辑。');
        row=opened.memory;
      }catch(e){if(alive.current)setError(e instanceof Error?e.message:'未能读取完整记忆。');return;}
      finally{if(alive.current)setBusy(false);}
    }
    setEditing(row);
    setDraft({
      title:row.title,body:row.body,area:row.area,detail:row.detail||'',category:row.category||'',
      record_type:row.record_type||'user_note',condition:row.condition||'',lifecycle:row.lifecycle||'active',links:row.links||[],
      private_partner:row.private_partner||'',retained:!!row.retained,status:row.status||'',applies_to:row.applies_to||'',project_id:row.project_id||'',
    });
    setSelected([]);setShowEditor(true);
  }
  function save(merge:boolean){
    if(invalidDraft)return;
    const refs=merge?selectedMemories:chosen;
    const base=editing?{id:editing.id,revision:editing.revision}:{};
    const {category,...fields}=draft;
    const payload={...fields,...(category?{category}:{}),...base,formation:'explicit',...(refs.length?{sources:refs}:{})};
    if(merge||editing)void prepare(merge?'memory.merge':'memory.save',payload,draft.project_id);
    else void mutate('memory.save',{scope:draft.project_id?'project':'personal',...payload});
  }
  function relations(row:Memory){
    return <div className="wd-memory-links">{row.links?.map(link=>{
      const target=link.kind==='room'?'#discussion/'+encodeURIComponent(link.id):
        '#resources/memory?'+new URLSearchParams({[link.kind+'_id']:link.id});
      const label=link.kind==='partner'?partnerDisplayName(link.id):link.kind==='project'?projectNames.get(link.id):rooms.find(r=>r.id===link.id)?.title;
      return <a key={link.kind+link.id} href={target}>{linkKinds[link.kind]}{label&&' · '+label}</a>;
    })}</div>;
  }
  function metadata(row:Memory){
    return <>
      <p className="wd-memory-meta">
        {[row.category?categories[row.category]:'既有记录',row.status&&statuses[row.status],
          row.lifecycle&&row.lifecycle!=='active'&&life[row.lifecycle],row.retained&&'明确保留',readerName(row.private_partner)].filter(Boolean).join(' · ')}
      </p>
      <p className="wd-memory-meta">
        {[row.author&&recordedBy(row.author),row.record_type&&row.record_type!=='user_note'&&types[row.record_type],!row.author&&formations[row.formation||'explicit'],
          row.occurred&&Math.abs(row.occurred-(row.updated||0))>1&&'发生于 '+new Date(row.occurred*1000).toLocaleString('zh-CN'),
          row.updated&&'更新于 '+new Date(row.updated*1000).toLocaleString('zh-CN')].filter(Boolean).join(' · ')}
      </p>
      {row.project_id&&<p>项目　<a href={'#resources/memory?project_id='+encodeURIComponent(row.project_id)}>{projectNames.get(row.project_id)||'关联项目'}</a></p>}
      {row.applies_to&&<p>适用伙伴　{partnerLabel(row.applies_to)}</p>}
      {row.condition&&<p className="wd-memory-text">适用条件与原因　{memoryText(row.condition,[row])}</p>}
      {row.reason&&<p className="wd-memory-text">更正依据　{memoryText(row.reason,[row])}</p>}
      {relations(row)}
      {row.source_quote&&<details><summary>用户原话</summary><blockquote>{row.source_quote}</blockquote></details>}
      {!!row.sources?.length&&<details className="wd-memory-sources" open>
        <summary>来源与修改依据（{row.sources.length}）</summary>
        {row.sources.map(ref=><div key={refKey(ref)}>{sourceLink(ref)}
          {!ref.unavailable&&ref.kind!=='user_input'&&ref.role&&<small> · {ref.role==='user'?'用户原话':ref.role==='assistant'?authorName(ref.partner_id)||'伙伴发言':'本机记录'}</small>}
          {!ref.unavailable&&ref.quote&&ref.quote!==row.source_quote&&<blockquote>{ref.quote}</blockquote>}
        </div>)}
      </details>}
    </>;
  }
  function correct(row:Memory){
    setCorrection(row);setCorrectionText(row.category?row.body:'');setReason('');setCorrectedStatus(row.status||'');
  }
  function promote(row:Memory){
    return row.project_id&&!row.private_partner&&<a className="wd-memory-promote" href={'#resources/knowledge?'+new URLSearchParams({
      project_id:row.project_id,memory_id:row.id,memory_revision:String(row.revision),
    })}>收录到知识库</a>;
  }
  // Search the complete list, and mount additional rows only on demand.
  const limit=(kind:string)=>limits[kind]||12;
  function more(kind:string,total:number){
    const count=limit(kind);
    return count<total&&<Button type="button" variant="ghost" size="sm" className="wd-memory-more"
      onClick={()=>setLimits({...limits,[kind]:count+24})}>继续查看 · 还有 {total-count} 条<ChevronDown size={14}/></Button>;
  }
  function renderRecord(row:Memory,showText=true){
    const ref={kind:'memory',id:row.id,revision:row.revision};
    const active=!historical&&row.state==='ACTIVE';
    const state=historical?row.state==='ARCHIVED'?'已归档':'历史':row.lifecycle&&row.lifecycle!=='active'?life[row.lifecycle]:areas[row.area];
    const origin=row.author?recordedBy(row.author):row.record_type==='observation'?'伙伴观察':row.record_type==='inference'?'伙伴推断':formations[row.formation||'explicit'];
    const href=currentLink(row.id,row.revision,row.project_id||'');
    const rememberPosition=()=>{position.current={href:location.hash,filters,expanded,id:row.id,limits,materials:showMaterials};};
    return <section className="wd-memory-record" key={refKey(ref)}>
      {showText&&<><h4><a href={href} onClick={rememberPosition}>{memoryText(row.title)}</a></h4>
        <p className="wd-memory-text">{memoryText(row.body,[row])}</p>
        {row.condition&&<p className="wd-memory-meta">{memoryText(row.condition,[row])}</p>}</>}
      <div className="wd-memory-record-info">
        {active&&!row.private_partner&&<label className="wd-memory-check">
          <input aria-label={'选择 '+row.title} type="checkbox" disabled={writing||!!chosen.length&&selectedProject!==(row.project_id||'')}
            checked={selected.includes(refKey(ref))} onChange={()=>select(ref)}/>选择
        </label>}
        <span>{[state,origin,row.applies_to&&'适用于 '+partnerDisplayName(row.applies_to),
          row.faded&&'已精简，详情可回查',showText&&row.private_partner&&readerName(row.private_partner),
          row.updated&&new Date(row.updated*1000).toLocaleDateString('zh-CN')].filter(Boolean).join(' · ')}</span>
      </div>
      <div className="wd-memory-actions">
        <a data-memory-id={row.id} href={href} onClick={rememberPosition}>详情与来源</a>
        {active&&<Button type="button" size="sm" variant="ghost" disabled={writing} onClick={()=>void edit(row)}><Pencil size={14}/>编辑记忆</Button>}
        {active&&promote(row)}
        <details><summary>管理这条记忆</summary><div className="wd-memory-actions">
          {active&&<Button type="button" size="sm" disabled={writing} variant="outline" onClick={()=>correct(row)}>追加补充或更正</Button>}
          {(active||row.state==='ARCHIVED')&&<Button type="button" size="sm" disabled={writing} variant="ghost"
            onClick={()=>void prepare('memory.archive',{id:row.id,revision:row.revision,archived:active},row.project_id||'')}>{active?'准备归档':'准备恢复'}</Button>}
          <Button type="button" size="sm" disabled={writing} variant="ghost" onClick={()=>void prepare('memory.delete',{id:row.id,revision:row.revision},row.project_id||'')}>准备删除</Button>
        </div></details>
      </div>
    </section>;
  }
  return <div ref={listRoot} className="wd-resource-content wd-memory-space wd-memory-content">
    <header className="wd-resource-header">
      <h1>记忆与项目接续</h1>
      {!memoryId&&<div className="wd-resource-heading-actions">
        <Button variant="ghost" aria-label="记忆整理与取用设置" aria-expanded={showSettings} onClick={()=>{setNotice('');setShowSettings(!showSettings);}}><Settings2/>设置</Button>
        {!historical&&<Button disabled={!canCreate} onClick={create}><Plus/>新增用户记忆</Button>}
      </div>}
    </header>
    {!memoryId&&<MemoryScope nav={nav} project={project} personal={personal} linked={linked}/>}
    {memoryId&&<a className="wd-memory-back" href={returnHref}>返回列表</a>}
    {error&&<p role="alert" ref={problem}>{error} <Button variant="outline" onClick={()=>setUpdated(n=>n+1)}>刷新</Button></p>}
    {notice&&<p role="status">{notice}</p>}{uncertain.length>0&&<section role="alert"><p>原操作回执待核对。</p>{uncertain.map(c=><Button key={c.id} variant="outline" disabled={busy} onClick={()=>void receipt(c.id)}>核对原操作 · {c.id.slice(0,8)}</Button>)}</section>}
    {showSettings&&policy&&<MemorySettings policy={policy} locked={locked||writing} save={savePolicy}
      pending={idleDraft} onEdit={next=>{setNotice('');setIdleDraft(next);}}/>}
    {!showSettings&&policy&&idleChanged(policy,idleDraft)&&<p role="status" className="wd-memory-pending">空闲整理尚未保存。请打开设置保存或放弃修改。</p>}
    {!memoryId&&<>
      <div className="wd-memory-filter" data-open={filtersOpen}>
        <label className="wd-resource-search"><Search size={15}/>
          <input type="search" aria-label="记忆话题" placeholder="查找话题、作品名或项目" value={filters.term} maxLength={300}
            onChange={e=>setFilters({...filters,term:e.target.value})}/>
        </label>
        <button type="button" className="wd-memory-filter-toggle" aria-label="筛选记忆" aria-controls={filterId}
          aria-expanded={filtersOpen} onClick={()=>setFiltersOpen(value=>!value)}>
          筛选 <ChevronDown size={15} aria-hidden="true"/>
        </button>
        <div id={filterId} className="wd-memory-options">
          <label className="wd-memory-check"><input type="checkbox" checked={filters.retained}
            onChange={e=>setFilters({...filters,retained:e.target.checked})}/>明确保留</label>
          <label className="wd-memory-check"><input type="checkbox" checked={filters.privateOnly}
            onChange={e=>setFilters({...filters,privateOnly:e.target.checked})}/>只看私密记忆</label>
          <select aria-label="筛选记忆用途" value={filters.area} onChange={e=>setFilters({...filters,area:e.target.value})}>
            <option value="">全部用途</option>{Object.entries(areas).map(([id,label])=><option key={id} value={id}>{label}</option>)}
          </select>
          <select aria-label="筛选进展" value={filters.status} onChange={e=>setFilters({...filters,status:e.target.value})}>
            <option value="">全部进展</option>{Object.entries(statuses).map(([id,label])=><option key={id} value={id}>{label}</option>)}
          </select>
          {!historical&&<div className="wd-resource-filter wd-memory-categories" role="group" aria-label="记忆类别">
            {Object.entries({'':'全部',...categories}).map(([id,label])=><button type="button" aria-pressed={filters.category===id}
              key={id} onClick={()=>setFilters({...filters,category:id})}>{label}</button>)}
          </div>}
        </div>
        {activeFilters&&<span className="wd-memory-filter-summary">{activeFilters}</span>}
        {filtered&&<button type="button" className="wd-memory-filter-clear" onClick={()=>setFilters(noFilters)}><X size={14}/>清除筛选</button>}
        {historical?<a href={startUrl}>返回当前记忆</a>:historyCount>0&&<a href={historyUrl}>历史记录 · {historyCount}</a>}
      </div>
    </>}
    {!loaded&&!error&&<p className="wd-resource-loading" role="status">正在读取记忆…</p>}
    {proposal&&<section ref={preview} className="wd-resource-detail-card wd-memory-change" role="region" aria-label="高权限记忆变更确认"><h2 tabIndex={-1}>确认具体记忆变更</h2>
      <p>本次操作　{({'memory.save':'覆盖当前文本','memory.delete':'删除记忆及历史正文','memory.merge':'合并并归档来源','memory.archive':proposal.parameters?.archived?'归档记忆':'恢复记忆'} as Record<string,string>)[proposal.operation]||proposal.operation}</p>
      <ul>{proposal.targets.map(t=><li key={t.id}>{t.title} · r{t.revision} · {t.project_id?projects.find(p=>p.id===t.project_id)?.name||t.project_id:'个人记忆'}</li>)}</ul><ul>{proposal.effects.map((effect,i)=><li key={i}>{effect}</li>)}</ul>
      {proposal.parameters?.body&&<section className="wd-memory-change-text">
        <h3>{proposal.parameters.title}</h3>
        <p className="wd-memory-text">{proposal.parameters.body}</p>
        {proposal.parameters.detail&&<p className="wd-memory-text">{proposal.parameters.detail}</p>}
        {proposal.parameters.condition&&<p className="wd-memory-text">适用条件与原因　{proposal.parameters.condition}</p>}
        <p className="wd-memory-hint">{[
          categories[proposal.parameters.category as Category],areas[proposal.parameters.area],statuses[proposal.parameters.status],life[proposal.parameters.lifecycle],
          proposal.parameters.applies_to&&'适用于 '+partnerLabel(proposal.parameters.applies_to),
          proposal.parameters.retained&&'明确保留',readerName(proposal.parameters.private_partner),
        ].filter(Boolean).join(' · ')}</p>
      </section>}
      <label className="wd-memory-check"><input type="checkbox" checked={approved} disabled={busy||uncertain.length>0||proposal.state==='CONFIRMED'} onChange={e=>setApproved(e.target.checked)}/>我已核对这些记忆、修订和影响，确认本次变更。</label>
      <div className="wd-memory-actions"><Button variant="outline" disabled={busy} onClick={()=>{setProposal(undefined);setApproved(false);}}>取消变更</Button><Button disabled={busy||uncertain.length>0||!approved||proposal.state==='CONFIRMED'} onClick={()=>void confirmChange()}>确认执行这项记忆变更</Button></div></section>}
    {correction&&<form className="wd-resource-detail-card" aria-label="追加记忆更正" onSubmit={e=>{
      e.preventDefault();
      void mutate('memory.append-correction',{
        scope:correction.project_id?'project':'personal',project_id:correction.project_id||'',id:correction.id,revision:correction.revision,
        body:correctionText,reason,...(correction.category?{status:correctedStatus}:{}),
      });
    }}>
      <h2>追加补充或更正 · {correction.title}</h2>
      <p>{correction.category?'写下订正后的完整概述。旧概述和展开正文保留在原修订中。':'新增用户补充并关联原修订，原条仍可阅读。'}{readerName(correction.private_partner)}。</p>
      <label>补充或更正内容<Textarea autoFocus required value={correctionText} disabled={locked} maxLength={320} onChange={e=>setCorrectionText(e.target.value)}/></label>
      <div className="wd-memory-fields">
        {correction.category&&<label>订正进展<select value={correctedStatus} disabled={locked} onChange={e=>setCorrectedStatus(e.target.value)}>
          <option value="">未指定</option>{Object.entries(statuses).map(([v,l])=><option key={v} value={v}>{l}</option>)}
        </select></label>}
        <label>依据或原因<Input value={reason} disabled={locked} maxLength={200} onChange={e=>setReason(e.target.value)}/></label>
      </div>
      <div className="wd-memory-actions">
        <Button type="button" variant="outline" disabled={locked} onClick={()=>setCorrection(undefined)}>取消补充</Button>
        <Button disabled={locked||!correctionText.trim()||!!correction.category&&correctionText.trim()===correction.body.trim()&&correctedStatus===(correction.status||'')}>保存追加更正</Button>
      </div>
    </form>}
    {detail&&<section className="wd-resource-detail-card wd-memory-detail">
      <h2>{memoryText(detail.memory.title,[detail.memory])}</h2>
      <p className="wd-memory-text">{memoryText(detail.memory.body,[detail.memory])}</p>
      {detail.memory.detail&&<p className="wd-memory-text">{memoryText(detail.memory.detail,[detail.memory])}</p>}
      {detail.history_only&&<p className="wd-memory-meta">仅供回查，伙伴不会自动取用这条记录。</p>}
      {detail.memory.supersedes&&<p><a href={currentLink(detail.memory.supersedes)}>查看此前结论</a></p>}
      {metadata(detail.memory)}
      <details className="wd-memory-history">
        <summary>历史修订 · 当前查看 r{detail.memory.revision}</summary>
        <nav aria-label="修订版本">
          {[...detail.versions].sort((a,b)=>b.revision-a.revision).map(v=><a key={v.revision}
            aria-current={v.revision===detail.memory.revision?'page':undefined} href={currentLink(detail.memory.id,v.revision)}>r{v.revision}</a>)}
        </nav>
      </details>
      {detail.memory.state==='ACTIVE'&&!detail.history_only&&!historical&&<div className="wd-memory-actions">
        <Button variant="outline" disabled={locked||writing} onClick={()=>correct(detail.memory)}>追加补充或更正</Button>
        {promote(detail.memory)}
      </div>}
    </section>}
    {loaded&&!detail&&<fieldset disabled={busy||uncertain.length>0} className="wd-memory-list">
      {showEditor&&!proposal&&<form className="wd-resource-detail-card wd-memory-editor" aria-label={editing?'编辑当前记忆':'新增用户记忆'} onSubmit={e=>{e.preventDefault();save(false);}}>
        <h2>{editing?'编辑记忆':'新增记忆'}</h2>
        <div className="wd-memory-fields">
          <label>阅读范围<select value={draft.private_partner} disabled={!!editing} onChange={e=>setDraft({...draft,private_partner:e.target.value})}>
            <option value="">本机伙伴共享</option>{partnerIds.map(id=><option key={id} value={id}>仅你和 {partnerLabel(id)} 可读</option>)}
          </select></label>
          <label>标题<Input autoFocus required value={draft.title} maxLength={160} placeholder={project?'例如，实验报告的误差说明':'例如，科研报告的写作偏好'} onChange={e=>setDraft({...draft,title:e.target.value})}/></label>
        </div>
        <div className="wd-memory-fields">
          <label>记忆类别<select value={draft.category} onChange={e=>{
            const category=e.target.value as Category;
            setDraft({...draft,category,applies_to:category==='preference'?draft.applies_to:''});
          }}>
            {editing&&!editing.category&&<option value="">保留原分类</option>}
            {Object.entries(categories).map(([id,label])=><option key={id} value={id}
              disabled={!draft.project_id&&!!(editing||chosen.length||personal)&&(id==='project'||id==='experience')}>{label}</option>)}
          </select></label>
          <label>所属项目<select value={draft.project_id} disabled={!!(editing||chosen.length||project||personal)}
            onChange={e=>setDraft({...draft,project_id:e.target.value})}>
            <option value="">不指定项目</option>
            {projects.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
          </select></label>
          {draft.category==='preference'&&<label>适用伙伴<select value={draft.applies_to} onChange={e=>setDraft({...draft,applies_to:e.target.value})}>
            <option value="">通用偏好</option>{partnerIds.map(id=><option key={id} value={id}>{partnerLabel(id)}</option>)}
          </select></label>}
        </div>
        {missingProject&&<p className="wd-memory-hint">请先选择这条记忆所属的项目。</p>}
        {draft.category==='topic'&&editing?.category!=='topic'&&<p className="wd-memory-hint">保存后开启长期话题，伙伴可随相关交流继续补充。</p>}
        {draft.private_partner&&<p className="wd-memory-hint">仅两人可读的记忆不会加入共享接续材料或知识库。</p>}
        {policy?.recall===false&&<p className="wd-memory-hint">当前已暂停自动取用。</p>}
        <label>记忆要点（最多 320 字）<Textarea required value={draft.body} maxLength={320}
          placeholder={project?'写下已经确定的做法和原因，例如，图表中的误差线统一表示标准差，便于跨批次比较。':'写下值得长期记住的事，例如，我习惯先看结论，再逐项核对数据和出处。'}
          onChange={e=>setDraft({...draft,body:e.target.value})}/></label>
        {draft.category&&<details open={!!draft.detail}><summary>展开正文（可选）</summary>
          <label>经过、转折与不同看法<Textarea maxLength={4000} value={draft.detail} placeholder="补充概述里放不下的经过或依据。"
            onChange={e=>setDraft({...draft,detail:e.target.value})}/></label>
        </details>}
        <label>适用条件与暂缓原因<Textarea value={draft.condition} maxLength={200} rows={2}
          placeholder={project?'例如，整理实验结果或改图时':'例如，撰写或审阅报告时'} onChange={e=>setDraft({...draft,condition:e.target.value})}/></label>
        <div className="wd-memory-fields">
          {draft.category&&<label>进展<select value={draft.status} onChange={e=>setDraft({...draft,status:e.target.value})}>
            <option value="">未指定</option>{Object.entries(statuses).map(([v,l])=><option key={v} value={v}>{l}</option>)}
          </select></label>}
          <label className="wd-memory-check"><input type="checkbox" checked={draft.retained}
            onChange={e=>setDraft({...draft,retained:e.target.checked})}/>明确保留这条记忆</label>
        </div>
        {draft.category==='recent'&&<p className="wd-memory-hint">{draft.retained?'保留这一件事，不会自动开启长期话题。':'已完成或仅供回顾的事项 7 天后精简，30 天后移至历史记录。'}</p>}
        <details><summary>用途、性质与状态 · {areas[draft.area]} · {types[draft.record_type]} · {life[draft.lifecycle]}</summary>
          <div className="wd-memory-fields">
        <label>用途 <select value={draft.area} onChange={e=>setDraft({...draft,area:e.target.value})}>{Object.entries(areas).map(([v,label])=><option key={v} value={v}>{label}</option>)}</select></label>
        <label>记录性质<select value={draft.record_type} onChange={e=>setDraft({...draft,record_type:e.target.value})}>{Object.entries(types).map(([v,l])=><option key={v} value={v}>{l}</option>)}</select></label><label>适用状态<select value={draft.lifecycle} onChange={e=>setDraft({...draft,lifecycle:e.target.value})}>{Object.entries(life).map(([v,l])=><option key={v} value={v}>{l}</option>)}</select></label>
          </div>
        </details>
        <details><summary>关联项目、伙伴与对话（{draft.links.length}）</summary>{draft.links.map((link,i)=><div className="wd-memory-link-editor" key={i}>
          <select aria-label={'关联类型 '+(i+1)} value={link.kind} onChange={e=>setDraft({...draft,links:draft.links.map((l,n)=>i===n?{kind:e.target.value,id:''}:l)})}>{Object.entries(linkKinds).map(([v,l])=><option key={v} value={v}>{l}</option>)}</select>
          {link.kind==='partner'?<select aria-label={'关联伙伴 '+(i+1)} value={link.id} onChange={e=>setDraft({...draft,links:draft.links.map((l,n)=>i===n?{...l,id:e.target.value}:l)})}><option value="">选择伙伴</option>{partnerIds.map(id=><option key={id} value={id}>{partnerLabel(id)}</option>)}</select>:
          link.kind==='project'||link.kind==='room'?<select aria-label={'关联对象 '+(i+1)} value={link.id} onChange={e=>setDraft({...draft,links:draft.links.map((l,n)=>i===n?{...l,id:e.target.value}:l)})}><option value="">选择对象</option>{(link.kind==='project'?projects.map(p=>({id:p.id,title:p.name})):rooms).map(r=><option key={r.id} value={r.id}>{r.title}</option>)}</select>:<Input aria-label={'对话标识 '+(i+1)} value={link.id} onChange={e=>setDraft({...draft,links:draft.links.map((l,n)=>i===n?{...l,id:e.target.value}:l)})}/>}
          <Button type="button" variant="ghost" onClick={()=>setDraft({...draft,links:draft.links.filter((_,n)=>i!==n)})}>移除关联</Button></div>)}<Button type="button" variant="outline" onClick={()=>setDraft({...draft,links:[...draft.links,{kind:'partner',id:''}]})}>增加关联</Button></details>
        {editing&&<p>保留旧修订，并记录这次确认的用户原文。确认范围与影响后执行。</p>}
        {!editing&&selectedMemories.length>1&&<p>合并后生成用户笔记，保留来源并归档所选记忆。</p>}
        <div className="wd-resource-heading-actions">
          <span className="wd-memory-permission">{draft.private_partner?<><LockKeyhole size={14}/>仅你和 {partnerLabel(draft.private_partner)} 可读</>:'本机伙伴共享'}</span>
          <Button type="button" variant="outline" disabled={!!proposal} onClick={()=>{setDraft(blank);setEditing(undefined);setShowEditor(false);}}>取消编辑</Button>
        <Button type="submit" disabled={invalidDraft}>{editing?'查看覆盖范围与影响':draft.category==='topic'?'保存并开启长期话题':'保存新增记忆'}</Button>
        {!editing&&selectedMemories.length>1&&<Button type="button" variant="outline" disabled={invalidDraft||chosen.length!==selectedMemories.length}
          onClick={()=>save(true)}>查看合并范围与影响</Button>}</div></form>}
      {historical?<section>
        <h2>历史记录 · {visibleRows.length}</h2>
        <p className="wd-memory-meta">归档、已淡出的近期事项和已更新的结论仅供回查。</p>
        {!visibleRows.length&&<p>没有符合条件的记录。</p>}
        {visibleRows.slice(0,limit('history')).map(row=>renderRecord(row))}
        {more('history',visibleRows.length)}
      </section>:<>
        {!!chosen.length&&<div className="wd-memory-actions wd-memory-selection">
          <details><summary>已选 {chosen.length} 条来源</summary>
            {chosen.map(ref=><p key={refKey(ref)}>{ref.title} · {ref.version?.sha256?.slice(0,12)||'r'+(ref.citation?.source_revision||ref.revision)}</p>)}
          </details>
          {!writing&&<Button type="button" size="sm" variant="outline" onClick={create}>{selectedMemories.length>1?'新增或合并记忆':'据此新增记忆'}</Button>}
          <Button type="button" size="sm" disabled={writing} variant="ghost" onClick={()=>setSelected([])}>清空选择</Button>
        </div>}
        {!groups.length&&!writing&&<div className="wd-memory-empty">
          <BookOpen size={24} aria-hidden="true"/>
          <h2>{filtered||linked?'没有符合条件的记忆':materials.length?'还没有整理成主题的记忆':project?'这个项目还没有记忆':personal?'还没有个人记忆':'还没有记忆'}</h2>
          <p>{filtered||linked?'可以调整筛选条件或换个词查找。':materials.length?'打开下方的原始记录，选取以后还会用到的内容。':project?'记下项目决定和理由，或下次继续时需要留意的事。':'可以从常做的事、写作偏好或想长期关注的话题开始。'}</p>
          {linked?<a href={startUrl}>清除关联筛选</a>:filtered?<Button size="sm" variant="outline" onClick={()=>setFilters(noFilters)}>显示全部记忆</Button>
            :<Button size="sm" variant="outline" onClick={create}>写下第一条记忆</Button>}
        </div>}
        {groups.map(({kind,name,items})=><section className="wd-memory-group" key={kind}>
          <h2>{name}</h2>
          <div className="wd-memory-topics">{items.slice(0,limit(kind)).map(({title,summary,when,details,entries})=>{
            const first=entries[0],open=expanded===first.id;
            const state=entries.find(row=>row.lifecycle&&row.lifecycle!=='active')?.lifecycle;
            const context=[!project&&first.project_id&&projectNames.get(first.project_id),first.status&&statuses[first.status],
              state&&life[state],first.retained&&kind==='recent'&&'明确保留'].filter(Boolean).join(' · ');
            return <article className="wd-memory-brief" key={first.id}>
              <h3><a aria-expanded={open} href={currentLink(first.id,first.revision,first.project_id||'')} onClick={e=>{
                if(e.ctrlKey||e.metaKey||e.altKey||e.shiftKey)return;
                e.preventDefault();setExpanded(open?'':first.id);
              }}>
                <span>{memoryText(title)}{context&&<small>{context}</small>}
                  {first.private_partner&&<small className="wd-memory-private"><LockKeyhole size={12}/>{readerName(first.private_partner)}</small>}
                </span>{open?<ChevronDown size={17}/>:<ChevronRight size={17}/>}
              </a></h3>
              <p className="wd-memory-preview">{memoryText(summary,entries)}</p>
              {when&&<p className="wd-memory-when"><span>适用条件</span>{memoryText(when,entries)}</p>}
              {open&&<div className="wd-memory-topic-detail">
                {first.detail&&<p className="wd-memory-text">{memoryText(first.detail,[first])}</p>}
                {!!details?.length&&<ul>{details.map((text,i)=><li key={i}>{memoryText(text,entries)}</li>)}</ul>}
                {entries.length>1&&<h4>相关记录 · {entries.length}</h4>}
                {entries.map(row=>renderRecord(row,entries.length>1&&!first.category))}
              </div>}
            </article>;
          })}</div>
          {more(kind,items.length)}
        </section>)}
        {!!materials.length&&<details className="wd-memory-materials" open={showMaterials} onToggle={e=>setShowMaterials(e.currentTarget.open)}>
          <summary>原始记录 · {materials.length}</summary>
          <p className="wd-memory-hint">这些任务记录或待核实的内容可供回查，尚未整理为主题。</p>
          {showMaterials&&materials.slice(0,limit('materials')).map(row=>renderRecord(row))}
          {showMaterials&&more('materials',materials.length)}
        </details>}
      </>}
      {project&&!historical&&<details className="wd-memory-handoffs" open={!!citation}>
        <summary>项目接续材料{handoffs.length?' · '+handoffs.length:''}</summary>
        <p className="wd-memory-hint">选择本项目的共享记忆、工作项和材料版本。生成的内容仅供本地核对，不会启动旧任务。</p>
        <details onToggle={event=>{if(event.currentTarget.open)setShowSources(true);}}><summary>选择工作项和材料版本</summary>
        {loadingSources&&<p role="status">正在读取工作项和材料版本…</p>}
        {sourceError&&<p role="alert">{sourceError} <Button type="button" onClick={()=>reloadSources(n=>n+1)}>重试</Button></p>}
        {sources.map(ref=><p key={refKey(ref)}><label className="wd-memory-check"><input type="checkbox" disabled={writing} checked={selected.includes(refKey(ref))} onChange={()=>select(ref)}/> {ref.title} · {ref.version?.sha256?.slice(0,12)||'r'+(ref.citation?.source_revision||ref.revision)}</label></p>)}
        {showSources&&!loadingSources&&!sourceError&&!sources.length&&<p>项目尚无工作项或已登记材料。</p>}</details>
        <Button type="button" disabled={writing||!chosen.length} onClick={()=>void mutate('project.handoff-create',{sources:chosen})}>按所选来源生成接续材料</Button>
        {handoffError&&<p role="alert">{handoffError} <Button type="button" onClick={()=>setUpdated(n=>n+1)}>重试</Button></p>}
        {handoffs.map(h=><details key={h.id} className="wd-resource-detail-card"><summary>{new Date(h.updated*1000).toLocaleString()} · 接续材料</summary>
          {Object.entries(sections).map(([section,label])=><section key={section}><h3>{label}</h3>{(h.sections[section]||[]).map((line,i)=><p key={i}>{line.text} · {sourceLink(line.source)}</p>)}</section>)}</details>)}</details>}
    </fieldset>}</div>;
}
