import {useCallback,useEffect,useLayoutEffect,useMemo,useRef,useState} from 'react';
import {coreClient} from '../core/client';
import {Button} from '../components/ui/button';
import {Textarea} from '../components/ui/textarea';
import {SafeMarkdown} from '../components/safe-markdown';
import {OutputImages,type OutputImage} from '../components/output-images';
import {isMaintenanceRequest,MaintenanceReferral,transferUserRequest} from './maintenance-handoff';
import {modelName,partnerIds,partnerName,partnerModelLabel} from '../lib/partner-labels';
import {TurnActivity} from './turn-activity';
import './discussion-room.css';

type Model={id:string;name?:string;efforts?:string[];default_effort?:string;tiers?:string[]};
type Selection={provider:string;model:string;effort:string;tier:string;connection_id:string;connection_revision:string;name?:string};
type ConnectionRoute='account'|'api';
type Connection={id:string;revision:string|number;provider:string;name:string;choice_label?:string;kind?:string;route?:ConnectionRoute;model?:string;available:boolean;turn_models?:Model[]};
type Catalog={connections:Connection[];preferred_routes?:Record<string,ConnectionRoute>;endpoints:{id:string;model_catalog:{models:{model:string;display_name?:string;runnable?:boolean;selection_efforts?:string[];efforts?:string[];tiers?:string[];default_effort?:string}[]}}[]};
type Link={href:string;title?:string;label?:string};
type ReferenceKey={kind:string;id:string;mode:'related'|'whole'|'current';revision?:number|string};
type Reference={kind:string;id:string;title:string;href:string;project_id?:string;state?:string;revision?:number|string;reference?:ReferenceKey;mode?:ReferenceKey['mode'];captured_at?:number;snapshot_hash?:string;unavailable?:boolean;availability?:string;anchors?:{id:string;revision?:number;text_sha256:string;excerpt?:string}[]};
type Message={id:string;role:string;text:string;at:number;member?:Selection;command_id?:string;maintenance_request_id?:string;links?:Link[];kind?:string;references?:Reference[];mentions?:Selection[];output_images?:OutputImage[];source?:{task_id?:string;attempt_id?:string;run_id?:string}};
type Draft={id:string;text:string;at?:number;member?:Selection;work_item_id?:string;linked_item_id?:string};
type Room={id:string;revision:number;title:string;participants:Selection[];messages:Message[];display_messages?:Message[];drafts?:Draft[];updated:number;problem?:string;pending?:{member:Selection;task_id:string;attempt_id:string;kind:string;run_id?:string;source?:Message['source']}};
type LocalDraft={text:string;participants:Selection[];references?:Reference[];mentions?:Selection[];draftTexts?:Record<string,string>;[key:string]:unknown};
type Mention={kind:'reference'|'partner';start:number;end:number;query:string};
const emptySelection:Selection={provider:'',model:'',effort:'default',tier:'standard',connection_id:'',connection_revision:''};
const emptyCatalog:Catalog={connections:[],endpoints:[]};
const memberName=(m?:Selection,catalog?:Catalog)=>m?partnerModelLabel(m.provider,m.model,models(catalog?.connections.find(c=>c.id===m.connection_id),catalog||emptyCatalog).find(model=>model.id===m.model)?.name):'';
function models(c:Connection|undefined,catalog:Catalog):Model[]{
  if(!c)return [];
  return c.turn_models||catalog.endpoints.find(e=>e.id===c.provider)?.model_catalog.models.filter(m=>m.runnable!==false).map(m=>({id:m.model,name:m.display_name,efforts:m.selection_efforts||m.efforts,tiers:m.tiers,default_effort:m.default_effort}))||[];
}
function valid(m:Selection,catalog:Catalog){
  const c=catalog.connections.find(c=>c.available&&c.id===m.connection_id&&String(c.revision)===String(m.connection_revision));
  return !!c&&models(c,catalog).some(model=>model.id===m.model);
}
function wire(m:Selection){return Object.fromEntries(['provider','model','effort','tier','connection_id','connection_revision'].map(k=>[k,m[k as keyof Selection]]));}
function appLink(href:string){return /^#(?:work-items\/(?:conversation|item)\/|work\/(?:task|dialogue)\/|chat\/|discussion\/|control\/task\/|resources\/(?:item\/|memory(?:\?|$))|projects\/)/.test(href)&&!/[\u0000-\u0020\u007f]/.test(href);}
const referenceName=(kind:string)=>({cooperation:'合作任务',task:'任务',chat:'聊天',dialogue:'工作对话',discussion:'讨论'} as Record<string,string>)[kind]||'来源';
const referenceState=(state:string)=>({COMPLETED:'已完成',RESULTS_AVAILABLE:'已交付',RUNNING:'执行中',OPEN:'未关闭',CLOSED:'已关闭',PAUSED:'已暂停',ARCHIVED:'已归档',FAILED:'失败',WAITING_INPUT:'等待输入'} as Record<string,string>)[state]||state;
const referenceKey=(ref:Reference)=>JSON.stringify([ref.kind,ref.id,ref.reference?.mode||ref.mode||'related']);
const partnerKey=(partner:Selection)=>JSON.stringify(wire(partner));
function mentionAt(text:string,caret:number):Mention|null{
  const start=Math.max(text.lastIndexOf('@',caret-1),text.lastIndexOf('/',caret-1));
  if(start<0||start>0&&!/[\s（(，,。；;：]/.test(text[start-1]))return null;
  const query=text.slice(start+1,caret);if(query.length>80||/[\n@/\\:?#]/.test(query))return null;
  if(text[start]==='@'&&/[\s？!！，,。；;]/.test(query))return null;
  return {kind:text[start]==='@'?'partner':'reference',start,end:caret,query};
}
function MemberPicker({index,value,catalog,onChange,disabled,onRemove}:{index:number;value:Selection;catalog:Catalog;onChange:(value:Selection)=>void;disabled:boolean;onRemove:()=>void}){
  const label='接话伙伴 '+(index+1),c=catalog.connections.find(c=>c.available&&c.id===value.connection_id&&String(c.revision)===String(value.connection_revision));
  const available=catalog.connections.filter(row=>row.available);
  const family=available.filter(row=>row.provider===value.provider);
  const entries=new Map(family.flatMap(row=>models(row,catalog).map(m=>[m.id,m] as const)));
  const matching=family.filter(row=>models(row,catalog).some(m=>m.id===value.model));
  const model=models(c,catalog).find(m=>m.id===value.model),efforts=model?.efforts?.length?model.efforts:['default'];
  function choose(provider:string,id:string,connection?:Connection){
    const m=models(connection,catalog).find(m=>m.id===id);
    onChange({...emptySelection,provider,model:id,connection_id:connection?.id||'',connection_revision:connection?String(connection.revision):'',
      effort:m?.default_effort||'default',tier:connection?.kind==='partner_connection'?'standard':m?.tiers?.[0]||'standard'});
  }
  function chooseModel(provider:string,id:string){
    const rows=available.filter(row=>row.provider===provider&&models(row,catalog).some(m=>m.id===id));
    const route=catalog.preferred_routes?.[provider];
    const defaults=rows.filter(row=>!route||row.route===route);
    choose(provider,id,rows.find(row=>row===c)||(defaults.length===1?defaults[0]:undefined));
  }
  return <fieldset className="wd-room-member" disabled={disabled}><legend>{label}</legend>
    <label>伙伴<select aria-label={label+'伙伴'} value={value.provider} required onChange={e=>{
      const provider=e.target.value;
      const rows=available.filter(row=>row.provider===provider);
      const route=catalog.preferred_routes?.[provider];
      const preferred=route?rows.filter(row=>row.route===route):[];
      const auto=preferred.length===1?preferred[0]:undefined;
      const options=models(auto,catalog);
      const ids=new Set(rows.flatMap(row=>models(row,catalog).map(m=>m.id)));
      chooseModel(provider,options.find(m=>m.id===auto?.model)?.id||options[0]?.id||(ids.size===1?[...ids][0]:''));
    }}><option value="">选择伙伴</option>{partnerIds.filter(id=>available.some(row=>row.provider===id)).map(id=><option key={id} value={id} disabled={!available.some(row=>row.provider===id&&models(row,catalog).length)}>{partnerName(id)}</option>)}</select></label>
    <label>型号<select aria-label={label+'型号'} required disabled={!value.provider} value={entries.has(value.model)?value.model:''} onChange={e=>chooseModel(value.provider,e.target.value)}>
      <option value="">选择型号</option>{[...entries.values()].map(m=><option key={m.id} value={m.id}>{modelName(m.id,m.name)}</option>)}</select></label>
    {(matching.length>1||matching.length===1&&!c)&&<label>连接<select aria-label={label+'连接'} required value={c?.id||''} onChange={e=>choose(value.provider,value.model,matching.find(row=>row.id===e.target.value))}>
      <option value="">选择连接</option>{matching.map(row=><option key={row.id} value={row.id}>{row.choice_label||row.name}{row.route&&row.route===catalog.preferred_routes?.[row.provider]?' · 默认':''}</option>)}</select></label>}
    <label>思考强度<select aria-label={label+'思考强度'} value={value.effort||'default'} onChange={e=>onChange({...value,effort:e.target.value})}>{efforts.map(v=><option key={v} value={v}>{v==='default'?'默认':v}</option>)}</select></label>
    <Button type="button" variant="ghost" aria-label={'移除'+label} onClick={onRemove}>移除</Button>
  </fieldset>;
}

export function DiscussionRoom({roomId}:{roomId?:string}){
  const [room,setRoom]=useState<Room>(),[catalog,setCatalog]=useState<Catalog>(emptyCatalog);
  const [local,setLocalState]=useState<LocalDraft>({text:'',participants:[{...emptySelection}]}),[busy,setBusy]=useState(false),[loading,setLoading]=useState(true),[error,setError]=useState('');
  const [readError,setReadError]=useState(''),[readVersion,setReadVersion]=useState(0),[visibleCount,setVisibleCount]=useState(40);
  const moreAnchor=useRef<{element:Element;top:number}|null>(null),atBottom=useRef(true);
  const [uncertain,setUncertain]=useState(()=>coreClient.uncertainCommands(roomId||'discussion:new'));
  const [mention,setMention]=useState<Mention|null>(null),[candidates,setCandidates]=useState<Reference[]>([]),[candidateIndex,setCandidateIndex]=useState(0),[referenceLoading,setReferenceLoading]=useState(false),[referenceError,setReferenceError]=useState('');
  const input=useRef<HTMLTextAreaElement>(null),dismissedMention=useRef<{text:string;caret:number}|null>(null);
  const alive=useRef(false),lock=useRef(false),localValue=useRef(local),loadedRoom=useRef<string|undefined>(undefined),restored=useRef(false),reads=useRef(coreClient.createReadScope()),viewport=useRef<HTMLDivElement>(null),lastMessage=useRef('');
  const identity=coreClient.identity();
  const storageKey=(id=roomId||'new')=>identity?'workdesk.room.editor:'+JSON.stringify([identity.instance_id,identity.data_root,id]):'';
  function storeDraft(value:LocalDraft,id=roomId||'new'){const key=storageKey(id);if(key)try{sessionStorage.setItem(key,JSON.stringify(value));}catch{/* Keep the current editor available. */}}
  function setLocal(value:LocalDraft|((current:LocalDraft)=>LocalDraft)){
    const next=typeof value==='function'?value(localValue.current):value;localValue.current=next;storeDraft(next);setLocalState(next);
  }
  useEffect(()=>{
    const key=storageKey();if(!key)return;
    try{const saved=JSON.parse(sessionStorage.getItem(key)||'null');if(saved&&typeof saved.text==='string'&&Array.isArray(saved.participants)){setLocal(saved);if(typeof saved.lastError==='string')setError(saved.lastError);restored.current=true;}}catch{/* Saved messages remain on the server. */}
  },[identity?.instance_id,identity?.data_root,roomId]);
  const refresh=useCallback(async(checkIdentity=false)=>{
    const read=reads.current.begin();
    const deadline=AbortSignal.timeout(15000),signal=AbortSignal.any([read.signal,deadline]);
    try{
      if(checkIdentity||!coreClient.identity()){
        await coreClient.loadIdentity(signal);
        if(!alive.current||!read.isCurrent())return;
        setUncertain(coreClient.uncertainCommands(roomId||'discussion:new'));
      }
      const [list,detail]=await Promise.all([coreClient.request<{rooms:Room[];connections:Catalog}>('v1/discussion-rooms',{signal}),roomId?coreClient.request<{room:Room;connections:Catalog}>('v1/discussion-rooms?id='+encodeURIComponent(roomId),{signal}):Promise.resolve(null)]);
      const data=detail||{connections:list.connections,room:undefined};
      if(!alive.current||!read.isCurrent())return;window.WorkdeskWorkbench?.updateDiscussionRooms?.(list.rooms);setCatalog(data.connections);setRoom(data.room);setReadError('');
      if(data.room&&loadedRoom.current!==data.room.id){loadedRoom.current=data.room.id;if(!restored.current)setLocal(old=>({...old,participants:data.room!.participants}));}
    }catch(e){if(alive.current&&read.isCurrent())setReadError(deadline.aborted?'读取讨论超过 15 秒。':e instanceof Error?'读取讨论失败。'+e.message:'读取讨论失败。');}
    finally{if(alive.current&&read.isCurrent()){setLoading(false);setReadVersion(v=>v+1);}}
  },[roomId]);
  useEffect(()=>{
    alive.current=true;void refresh(true);
    const focus=()=>document.getElementById('wd-room-message')?.focus();window.addEventListener('workdesk-new-discussion',focus);
    return()=>{alive.current=false;reads.current.cancel();window.removeEventListener('workdesk-new-discussion',focus);};
  },[refresh]);
  useEffect(()=>{if(!room?.pending)return;const timer=setTimeout(()=>void refresh(),readError?4000:1600);return()=>clearTimeout(timer);},[room?.pending,refresh,readError,readVersion]);
  useEffect(()=>{
    if(!mention||mention.kind!=='reference'){setCandidates([]);setReferenceLoading(false);setCandidateIndex(0);return;}
    const ctl=new AbortController();setReferenceLoading(true);setReferenceError('');setCandidates([]);setCandidateIndex(0);
    const timer=setTimeout(()=>{void coreClient.request<{references:Reference[]}>('v1/discussion-references?'+new URLSearchParams({q:mention.query}),{signal:ctl.signal})
      .then(result=>{if(!ctl.signal.aborted){setCandidates(result.references);setReferenceLoading(false);}})
      .catch(e=>{if(!ctl.signal.aborted){setReferenceError(e instanceof Error?e.message:'读取本机引用失败');setReferenceLoading(false);}});},130);
    return()=>{clearTimeout(timer);ctl.abort();};
  },[mention?.kind,mention?.query]);
  const partnerCandidates=local.participants.filter((partner,index,all)=>valid(partner,catalog)&&all.findIndex(other=>partnerKey(other)===partnerKey(partner))===index).filter(partner=>{
    const query=mention?.query.toLocaleLowerCase()||'';return [partner.name,memberName(partner,catalog),partner.provider,partner.model,catalog.connections.find(c=>c.id===partner.connection_id)?.name].filter(Boolean).some(value=>String(value).toLocaleLowerCase().includes(query));
  });
  const candidateCount=mention?.kind==='partner'?partnerCandidates.length:candidates.length;
  useEffect(()=>{if(mention)document.getElementById('wd-room-reference-option-'+candidateIndex)?.scrollIntoView({block:'nearest'});},[candidateIndex,mention?.kind,mention?.query]);
  function chooseReference(ref:Reference){
    const current=localValue.current;if(!mention)return;
    const existing=current.references||[],present=existing.some(row=>referenceKey(row)===referenceKey(ref));if(!present&&existing.length>=8)return;
    const text=current.text.slice(0,mention.start)+current.text.slice(mention.end),position=mention.start;
    setLocal({...current,text,references:present?existing:[...existing,ref]});dismissedMention.current={text,caret:position};setMention(null);
    requestAnimationFrame(()=>{input.current?.focus();input.current?.setSelectionRange(position,position);});
  }
  function choosePartner(partner:Selection){
    const current=localValue.current;if(!mention)return;
    const existing=current.mentions||[],text=current.text.slice(0,mention.start)+current.text.slice(mention.end),position=mention.start;
    setLocal({...current,text,mentions:existing.some(member=>partnerKey(member)===partnerKey(partner))?existing:[...existing,partner]});dismissedMention.current={text,caret:position};setMention(null);
    requestAnimationFrame(()=>{input.current?.focus();input.current?.setSelectionRange(position,position);});
  }
  function openLookup(kind:'reference'|'partner'){
    const current=localValue.current,start=input.current?.selectionStart??current.text.length,end=input.current?.selectionEnd??start;
    const active=start===end?mentionAt(current.text,start):null;
    if(active?.kind===kind){dismissedMention.current=null;setMention(active);setCandidateIndex(0);input.current?.focus();return;}
    const prefix=start>0&&!/\s/.test(current.text[start-1])?' ':'';
    const text=current.text.slice(0,start)+prefix+(kind==='partner'?'@':'/')+current.text.slice(end),position=start+prefix.length+1;
    setLocal({...current,text});dismissedMention.current=null;setMention({kind,start:start+prefix.length,end:position,query:''});setCandidateIndex(0);
    requestAnimationFrame(()=>{input.current?.focus();input.current?.setSelectionRange(position,position);});
  }
  const messages=useMemo<Message[]>(()=>[...(room?.display_messages||[
    ...(room?.messages||[]),...(room?.drafts||[]).map(d=>({id:'historical-draft:'+d.id,role:'assistant',kind:'draft',text:d.text,at:d.at||room?.updated||0,member:d.member,
      links:d.work_item_id||d.linked_item_id?[{title:'打开合作任务',href:'#work-items/conversation/'+encodeURIComponent((d.work_item_id||d.linked_item_id)!)}]:[]})),
  ]),
    ...(room?.drafts||[]).filter(d=>local.draftTexts?.[d.id]&&local.draftTexts[d.id]!==d.text).map(d=>({id:'local-draft:'+d.id,role:'user',text:local.draftTexts![d.id],kind:'local_draft',at:d.at||room?.updated||0})),
  ].sort((a,b)=>a.at-b.at),[room,local.draftTexts]);
  useLayoutEffect(()=>{
    const anchor=moreAnchor.current;
    if(anchor&&viewport.current&&anchor.element.isConnected){
      viewport.current.scrollTop+=anchor.element.getBoundingClientRect().top-anchor.top;
    }
    moreAnchor.current=null;
  },[visibleCount]);
  useLayoutEffect(()=>{
    const el=viewport.current;if(!el)return;const newest=messages.at(-1)?.id||'';
    if(newest!==lastMessage.current&&(!lastMessage.current||atBottom.current))el.scrollTop=el.scrollHeight;lastMessage.current=newest;
  },[messages]);
  const waiting=!!room?.pending,blocked=busy||loading||Boolean(roomId&&!room)||uncertain.length>0,recipientsValid=local.participants.length>0&&local.participants.length<=8&&local.participants.every(m=>valid(m,catalog));
  const unresolvedPartner=mention?.kind==='partner'||mentionAt(local.text,local.text.length)?.kind==='partner';
  const reporting=isMaintenanceRequest(local.text);
  async function send(){
    if(lock.current||blocked||waiting||!local.text.trim())return;
    if(reporting){
      const reply=messages.filter(m=>m.role==='assistant'&&!m.kind).at(-1);
      transferUserRequest(local.text,room?.title||(roomId?'讨论':'新讨论'),reply?.text,location.hash,reply?.id,reply?.maintenance_request_id);return;
    }
    if(!recipientsValid||unresolvedPartner)return;
    const text=local.text.trim(),participants=structuredClone(local.participants),references=structuredClone(local.references||[]),mentions=structuredClone(local.mentions||[]);let created:Room|undefined,sent=false,failure='';
    lock.current=true;setBusy(true);setError('');
    try{
      let target=room;
      if(!target){const response=await coreClient.command<{room:Room;id:string}>('discussion.create',{title:text.slice(0,40),participants:participants.map(wire)},crypto.randomUUID(),'discussion:new');created=target=response.receipt.room;
        if(!target?.id)throw Error('新讨论回执缺少房间身份，请核对原操作。');storeDraft({...localValue.current,text,participants,references,mentions},target.id);}
      await coreClient.command('discussion.message',{id:target.id,revision:target.revision,text,participants:participants.map(wire),...(references.length?{references:references.map(ref=>ref.reference||{kind:ref.kind,id:ref.id,mode:ref.mode||'related'})}:{}),...(mentions.length?{mentions:mentions.map(wire)}:{})},crypto.randomUUID(),target.id);sent=true;
      if(created)storeDraft({...localValue.current,text:'',participants,references:[],mentions:[],lastError:undefined},created.id);
      if(alive.current){setLocal(old=>old.text.trim()===text?{...old,text:'',references:[],mentions:[],lastError:undefined}:old);if(!created)await refresh();}
    }catch(e){failure=e instanceof Error?e.message:'操作回执待核对。';if(alive.current)setError(failure);}
    finally{
      lock.current=false;
      if(alive.current){setBusy(false);setUncertain(coreClient.uncertainCommands(roomId||'discussion:new'));if(created){if(!sent)storeDraft({...localValue.current,text,participants,references,mentions,lastError:failure},created.id);location.hash='#discussion/'+encodeURIComponent(created.id);}}
    }
  }
  async function checkReceipt(id:string){
    if(lock.current)return;lock.current=true;setBusy(true);
    try{const result=await coreClient.receipt(id);if(!alive.current)return;setUncertain(coreClient.uncertainCommands(roomId||'discussion:new'));
      if(result.state==='RECORDED'){setError('');setLocal(old=>({...old,lastError:undefined}));}
      const created=result.state==='RECORDED'&&result.kind==='discussion.create'?result.receipt?.room:undefined;
      if(created?.id){storeDraft(localValue.current,created.id);location.hash='#discussion/'+encodeURIComponent(created.id);return;}
      if(result.state==='RECORDED'&&roomId){const current=await coreClient.request<{room:Room}>('v1/discussion-rooms?id='+encodeURIComponent(roomId));if(alive.current){if(current.room.messages.some(m=>m.command_id===id&&m.text===localValue.current.text.trim()))setLocal(old=>({...old,text:'',references:[],mentions:[]}));setRoom(current.room);}}
      if(alive.current)await refresh();
    }catch(e){if(alive.current)setError(e instanceof Error?e.message:'原回执读取失败');}
    finally{lock.current=false;if(alive.current)setBusy(false);}
  }
  async function stop(){if(lock.current||blocked||!room)return;lock.current=true;setBusy(true);setError('');try{await coreClient.command('discussion.stop',{id:room.id,revision:room.revision},crypto.randomUUID(),room.id);if(alive.current)await refresh();}catch(e){if(alive.current)setError(e instanceof Error?e.message:'停止回执待核对');}finally{lock.current=false;if(alive.current){setBusy(false);setUncertain(coreClient.uncertainCommands(room.id));}}}
  const entries=useMemo(()=>messages.slice(-visibleCount).map(m=><article key={m.id} className="wd-room-message" data-role={m.role}>
        <header><strong>{m.role==='user'?'你':memberName(m.member,catalog)||'Workdesk'}{m.kind==='draft'?' · 草稿':m.kind==='local_draft'?' · 本窗口保留的草稿文字':''}</strong>{m.at>0&&<time>{new Date(m.at*1000).toLocaleString('zh-CN')}</time>}</header>
        {m.source?.run_id&&<TurnActivity runId={m.source.run_id} active={false} deferred/>}<SafeMarkdown text={m.text}/>
        <OutputImages images={m.output_images}/>
        {m.role==='assistant'&&!m.kind&&<MaintenanceReferral id={m.maintenance_request_id}/>}
        {!!m.mentions?.length&&<div className="wd-room-message-mentions" aria-label="本条消息点名伙伴">{m.mentions.map(partner=><span key={partnerKey(partner)}>@{memberName(partner,catalog)}</span>)}</div>}
        {!!m.references?.length&&<div className="wd-room-message-references" aria-label="本条消息引用来源">{m.references.map(ref=><div key={referenceKey(ref)} className="wd-room-source-reference">
          {!ref.unavailable&&appLink(ref.href)?<a href={ref.href} title={referenceName(ref.kind)+(ref.revision?' · r'+ref.revision:'')}>/{ref.title}</a>:<span>/{ref.title}</span>}
          {ref.unavailable&&<small>{ref.availability||'来源已不可用。'}</small>}
          {!ref.unavailable&&!!ref.anchors?.some(anchor=>anchor.excerpt)&&<details><summary>引用时的片段</summary>{ref.anchors.filter(anchor=>anchor.excerpt).map((anchor,index)=><blockquote key={anchor.id+':'+index}>{anchor.excerpt}</blockquote>)}</details>}
        </div>)}</div>}
        {!!m.links?.length&&<div className="wd-room-links">{m.links.filter(link=>appLink(link.href)).map(link=><a key={link.href} href={link.href}>{link.title||link.label||'打开关联内容'}</a>)}</div>}
      </article>),[messages,visibleCount,catalog]);
  return <section className="wd-discussion-room"><div className="wd-room-main"><header className="wd-room-heading"><h1>{room?.title||(roomId?'讨论':'新讨论')}</h1></header>
    <div className="wd-room-messages" ref={viewport} onScroll={e=>{const el=e.currentTarget;atBottom.current=el.scrollHeight-el.scrollTop-el.clientHeight<180;}} aria-label="讨论内容">
      {loading&&<p role="status">正在读取讨论…</p>}
      {!loading&&!readError&&!messages.length&&<p className="wd-room-empty">选择伙伴，开始聊天。</p>}
      {messages.length>visibleCount&&<Button variant="outline" size="sm" onClick={()=>{
        const first=viewport.current?.querySelector('.wd-room-message');
        if(first)moreAnchor.current={element:first,top:first.getBoundingClientRect().top};
        setVisibleCount(n=>n+40);
      }}>加载更早的消息（剩余 {messages.length-visibleCount} 条）</Button>}
      {entries}
      {waiting&&<div className="wd-room-progress" role="status">{memberName(room.pending?.member,catalog)} 正在处理…{(room.pending?.run_id||room.pending?.source?.run_id)&&<TurnActivity runId={room.pending.run_id||room.pending.source!.run_id!} active/>}<Button variant="outline" size="sm" disabled={blocked} onClick={()=>void stop()}>停止本轮回复</Button></div>}
    </div>
    <footer className="wd-room-footer">
      {readError&&<div role="alert">{readError} <Button variant="outline" size="sm" onClick={()=>void refresh(true)}>重新读取讨论</Button></div>}
      {(error||room?.problem)&&<p role="alert">{error||room?.problem}</p>}
      {uncertain.length>0&&<div role="alert"><p>原操作回执待核对。</p>{uncertain.map(c=><Button key={c.id} variant="outline" disabled={busy} onClick={()=>void checkReceipt(c.id)}>核对原操作 · {c.id.slice(0,8)}</Button>)}</div>}
      <form className="wd-room-composer" aria-label="讨论消息" onSubmit={e=>{e.preventDefault();void send();}}>
        <details open={!recipientsValid} className="wd-room-partners"><summary>接话伙伴 · {local.participants.length} 位</summary>
          {local.participants.map((m,i)=><MemberPicker key={i} index={i} value={m} catalog={catalog} disabled={blocked||waiting} onChange={value=>setLocal({...local,participants:local.participants.map((m,n)=>n===i?value:m)})} onRemove={()=>setLocal({...local,participants:local.participants.filter((_,n)=>n!==i)})}/>)}
          <Button type="button" variant="ghost" size="sm" disabled={blocked||waiting||local.participants.length>=8} onClick={()=>setLocal({...local,participants:[...local.participants,{...emptySelection}]})}>添加接话伙伴</Button>
          {!loading&&!readError&&!catalog.connections.some(c=>c.available)&&<p>暂无可用伙伴连接。<a href="#settings/accounts">配置账号与模型</a></p>}
        </details>
        {!!local.references?.length&&<div className="wd-room-reference-chips" aria-label="待发送引用">{local.references.map(ref=><span key={referenceKey(ref)} className="wd-room-reference-chip">
          {appLink(ref.href)?<a href={ref.href} title={referenceName(ref.kind)}>/{ref.title}</a>:<span>/{ref.title}</span>}
          <button type="button" aria-label={'移除引用 '+ref.title} disabled={blocked||waiting} onClick={()=>{setLocal(old=>({...old,references:old.references?.filter(row=>referenceKey(row)!==referenceKey(ref))}));requestAnimationFrame(()=>input.current?.focus());}}>×</button>
        </span>)}</div>}
        {!!local.mentions?.length&&<div className="wd-room-reference-chips wd-room-mention-chips" aria-label="待发送点名">{local.mentions.map(partner=><span key={partnerKey(partner)} className="wd-room-reference-chip">
          <span>@{memberName(partner,catalog)}</span><button type="button" aria-label={'移除点名 '+memberName(partner,catalog)} disabled={blocked||waiting} onClick={()=>{setLocal(old=>({...old,mentions:old.mentions?.filter(member=>partnerKey(member)!==partnerKey(partner))}));requestAnimationFrame(()=>input.current?.focus());}}>×</button>
        </span>)}</div>}
        <div className="wd-room-input-wrap"><label className="wd-room-input-label"><span className="sr-only">消息</span><Textarea ref={input} id="wd-room-message" aria-label="消息" aria-autocomplete="list" aria-haspopup="listbox" aria-controls={mention?'wd-room-reference-list':undefined} aria-activedescendant={mention&&candidateCount?'wd-room-reference-option-'+candidateIndex:undefined}
          value={local.text} maxLength={16000} disabled={blocked||waiting} placeholder="和伙伴聊聊，/ 引用任务或聊天，@ 点名伙伴…"
          onChange={e=>{dismissedMention.current=null;setLocal({...local,text:e.target.value});setMention(mentionAt(e.target.value,e.target.selectionStart));}}
          onSelect={e=>{const field=e.currentTarget;if(field.selectionStart!==field.selectionEnd)return;if(dismissedMention.current?.text===field.value&&dismissedMention.current.caret===field.selectionStart)return;dismissedMention.current=null;setMention(mentionAt(field.value,field.selectionStart));}}
          onBlur={()=>setMention(null)}
          onKeyDown={e=>{
            if(e.nativeEvent.isComposing)return;
            if(mention){
              if((e.key==='ArrowDown'||e.key==='ArrowUp')&&candidateCount){e.preventDefault();setCandidateIndex(index=>(index+(e.key==='ArrowDown'?1:-1)+candidateCount)%candidateCount);return;}
              if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();if(mention.kind==='partner'){if(partnerCandidates[candidateIndex])choosePartner(partnerCandidates[candidateIndex]);}else if(candidates[candidateIndex])chooseReference(candidates[candidateIndex]);return;}
              if(e.key==='Escape'){e.preventDefault();dismissedMention.current={text:localValue.current.text,caret:e.currentTarget.selectionStart};setMention(null);return;}
              if(e.key==='Tab')setMention(null);
            }
            if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();if(!e.repeat)void send();}
          }}/></label>
          {mention&&<div className="wd-room-reference-picker"><div className="wd-room-reference-picker-heading">{mention.kind==='partner'?'点名房间伙伴':'引用任务或聊天'} <small>↑↓ 选择 · Enter {mention.kind==='partner'?'点名':'引用'} · Esc 关闭</small></div>
            {mention.kind==='reference'&&referenceLoading&&<p role="status">正在查找本机来源…</p>}{mention.kind==='reference'&&referenceError&&<p role="status">{referenceError}</p>}
            {mention.kind==='reference'&&!referenceLoading&&!referenceError&&!candidates.length&&<p role="status">没有匹配的本机任务或聊天。</p>}
            {mention.kind==='partner'&&!partnerCandidates.length&&<p role="status">没有匹配的已选伙伴。</p>}
            <div id="wd-room-reference-list" role="listbox" aria-label={mention.kind==='partner'?'点名房间伙伴':'引用任务或聊天'}>{mention.kind==='partner'?partnerCandidates.map((partner,index)=><button id={'wd-room-reference-option-'+index} key={partnerKey(partner)} type="button" role="option" tabIndex={-1} aria-selected={index===candidateIndex} onMouseDown={e=>e.preventDefault()} onMouseEnter={()=>setCandidateIndex(index)} onClick={()=>choosePartner(partner)}>
              <span>{memberName(partner,catalog)}</span><small>{catalog.connections.find(connection=>connection.id===partner.connection_id)?.choice_label||catalog.connections.find(connection=>connection.id===partner.connection_id)?.name}{partner.effort!=='default'?' · '+partner.effort:''}{local.mentions?.some(member=>partnerKey(member)===partnerKey(partner))?' · 已点名':''}</small>
            </button>):candidates.map((ref,index)=>{
              const limit=(local.references?.length||0)>=8&&!local.references?.some(row=>referenceKey(row)===referenceKey(ref));
              return <button id={'wd-room-reference-option-'+index} key={referenceKey(ref)} type="button" role="option" tabIndex={-1} aria-selected={index===candidateIndex} aria-disabled={limit} onMouseDown={e=>e.preventDefault()} onMouseEnter={()=>setCandidateIndex(index)} onClick={()=>{if(!limit)chooseReference(ref);}}>
                <span>{ref.title}</span><small>{referenceName(ref.kind)}{ref.state?' · '+referenceState(ref.state):''}</small>
              </button>;
            })}</div>{mention.kind==='reference'&&(local.references?.length||0)>=8&&<p role="status">每条消息最多引用 8 项。</p>}
          </div>}
        </div>
        <div className="wd-room-send"><div className="wd-room-input-actions"><button type="button" aria-label="引用任务或聊天" title="引用任务或聊天 /" disabled={blocked||waiting} onMouseDown={e=>e.preventDefault()} onClick={()=>openLookup('reference')}>/</button><button type="button" aria-label="点名房间伙伴" title="点名房间伙伴 @" disabled={blocked||waiting} onMouseDown={e=>e.preventDefault()} onClick={()=>openLookup('partner')}>@</button></div><Button formNoValidate={reporting} disabled={blocked||waiting||!local.text.trim()||(!reporting&&(!recipientsValid||unresolvedPartner))}>发送</Button></div>
      </form>
    </footer>
  </div></section>;
}
