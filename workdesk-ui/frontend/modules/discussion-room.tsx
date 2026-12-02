import {useCallback,useEffect,useRef,useState} from 'react';
import {coreClient} from '../core/client';
import {Button} from '../components/ui/button';
import {Textarea} from '../components/ui/textarea';
import {SafeMarkdown} from '../components/safe-markdown';
import {modelName,partnerModelLabel} from '../lib/partner-labels';
import {TurnActivity} from './turn-activity';
import './discussion-room.css';

type Model={id:string;name?:string;efforts?:string[];default_effort?:string;tiers?:string[]};
type Selection={provider:string;model:string;effort:string;tier:string;connection_id:string;connection_revision:string;name?:string};
type Connection={id:string;revision:string|number;provider:string;name:string;choice_label?:string;kind?:string;available:boolean;turn_models?:Model[]};
type Catalog={connections:Connection[];endpoints:{id:string;model_catalog:{models:{model:string;display_name?:string;runnable?:boolean;selection_efforts?:string[];efforts?:string[];tiers?:string[];default_effort?:string}[]}}[]};
type Link={href:string;title?:string;label?:string};
type Message={id:string;role:string;text:string;at:number;member?:Selection;command_id?:string;links?:Link[];kind?:string;source?:{task_id?:string;attempt_id?:string;run_id?:string}};
type Draft={id:string;text:string;at?:number;member?:Selection;work_item_id?:string;linked_item_id?:string};
type Room={id:string;revision:number;title:string;participants:Selection[];messages:Message[];display_messages?:Message[];drafts?:Draft[];updated:number;problem?:string;pending?:{member:Selection;task_id:string;attempt_id:string;kind:string;run_id?:string;source?:Message['source']}};
type LocalDraft={text:string;participants:Selection[];draftTexts?:Record<string,string>;[key:string]:unknown};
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
function appLink(href:string){return /^#(?:work-items\/(?:conversation|item)\/|work\/task\/|control\/task\/|resources\/(?:item\/|memory(?:\?|$))|projects\/)/.test(href)&&!/[\u0000-\u0020\u007f]/.test(href);}
function MemberPicker({index,value,catalog,onChange,disabled,onRemove}:{index:number;value:Selection;catalog:Catalog;onChange:(value:Selection)=>void;disabled:boolean;onRemove:()=>void}){
  const label='接话伙伴 '+(index+1),c=catalog.connections.find(c=>c.available&&c.id===value.connection_id&&String(c.revision)===String(value.connection_revision));
  const entries=models(c,catalog),model=entries.find(m=>m.id===value.model),efforts=model?.efforts?.length?model.efforts:['default'];
  return <fieldset className="wd-room-member" disabled={disabled}><legend>{label}</legend>
    <label>连接<select aria-label={label+'连接'} value={c?c.id+'@'+c.revision:''} required onChange={e=>{
      const next=catalog.connections.find(c=>c.id+'@'+c.revision===e.target.value),entries=models(next,catalog),single=entries.length===1?entries[0]:null;
      onChange(next?{provider:next.provider,connection_id:next.id,connection_revision:String(next.revision),model:single?.id||'',effort:single?.default_effort||'default',tier:next.kind==='partner_connection'?'standard':single?.tiers?.[0]||'standard'}:{...emptySelection});
    }}><option value="">选择连接</option>{catalog.connections.filter(c=>c.available).map(c=><option key={c.id} value={c.id+'@'+c.revision}>{c.choice_label||c.name||c.provider}</option>)}</select></label>
    <label>型号<select aria-label={label+'型号'} required value={model?.id||''} onChange={e=>{const m=entries.find(m=>m.id===e.target.value);onChange({...value,model:e.target.value,effort:m?.default_effort||'default',tier:c?.kind==='partner_connection'?'standard':m?.tiers?.[0]||value.tier,name:undefined});}}>
      <option value="">选择型号</option>{entries.map(m=><option key={m.id} value={m.id}>{modelName(m.id,m.name)}</option>)}</select></label>
    <label>思考强度<select aria-label={label+'思考强度'} value={value.effort||'default'} onChange={e=>onChange({...value,effort:e.target.value})}>{efforts.map(v=><option key={v} value={v}>{v==='default'?'默认':v}</option>)}</select></label>
    <Button type="button" variant="ghost" aria-label={'移除'+label} onClick={onRemove}>移除</Button>
  </fieldset>;
}

export function DiscussionRoom({roomId}:{roomId?:string}){
  const [room,setRoom]=useState<Room>(),[catalog,setCatalog]=useState<Catalog>(emptyCatalog);
  const [local,setLocalState]=useState<LocalDraft>({text:'',participants:[{...emptySelection}]}),[busy,setBusy]=useState(false),[loading,setLoading]=useState(true),[error,setError]=useState('');
  const [uncertain,setUncertain]=useState(()=>coreClient.uncertainCommands(roomId||'discussion:new'));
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
  const refresh=useCallback(async()=>{
    const read=reads.current.begin();
    try{
      const [list,detail]=await Promise.all([coreClient.request<{rooms:Room[];connections:Catalog}>('v1/discussion-rooms',{signal:read.signal}),roomId?coreClient.request<{room:Room;connections:Catalog}>('v1/discussion-rooms?id='+encodeURIComponent(roomId),{signal:read.signal}):Promise.resolve(null)]);
      const data=detail||{connections:list.connections,room:undefined};
      if(!alive.current||!read.isCurrent())return;window.WorkdeskWorkbench?.updateDiscussionRooms?.(list.rooms);setCatalog(data.connections);setRoom(data.room);setLoading(false);
      if(data.room&&loadedRoom.current!==data.room.id){loadedRoom.current=data.room.id;if(!restored.current)setLocal(old=>({...old,participants:data.room!.participants}));}
    }catch(e){if(alive.current&&read.isCurrent()){setError(e instanceof Error?e.message:'读取讨论失败');setLoading(false);}}
  },[roomId]);
  useEffect(()=>{
    alive.current=true;void coreClient.loadIdentity().then(refresh).catch(e=>{if(alive.current){setError(e instanceof Error?e.message:'读取讨论失败');setLoading(false);}});
    const focus=()=>document.getElementById('wd-room-message')?.focus();window.addEventListener('workdesk-new-discussion',focus);
    return()=>{alive.current=false;reads.current.cancel();window.removeEventListener('workdesk-new-discussion',focus);};
  },[refresh]);
  useEffect(()=>{if(!room?.pending)return;const timer=setTimeout(()=>void refresh(),1600);return()=>clearTimeout(timer);},[room,refresh]);
  const messages:Message[]=[...(room?.display_messages||[
    ...(room?.messages||[]),...(room?.drafts||[]).map(d=>({id:'historical-draft:'+d.id,role:'assistant',kind:'draft',text:d.text,at:d.at||room?.updated||0,member:d.member,
      links:d.work_item_id||d.linked_item_id?[{title:'打开合作任务',href:'#work-items/conversation/'+encodeURIComponent((d.work_item_id||d.linked_item_id)!)}]:[]})),
  ]),
    ...(room?.drafts||[]).filter(d=>local.draftTexts?.[d.id]&&local.draftTexts[d.id]!==d.text).map(d=>({id:'local-draft:'+d.id,role:'user',text:local.draftTexts![d.id],kind:'local_draft',at:d.at||room?.updated||0})),
  ].sort((a,b)=>a.at-b.at);
  useEffect(()=>{
    const el=viewport.current;if(!el)return;const newest=messages.at(-1)?.id||'';
    if(newest!==lastMessage.current&&(!lastMessage.current||el.scrollHeight-el.scrollTop-el.clientHeight<180))el.scrollTop=el.scrollHeight;lastMessage.current=newest;
  },[room]);
  const waiting=!!room?.pending,blocked=busy||uncertain.length>0,recipientsValid=local.participants.length>0&&local.participants.length<=8&&local.participants.every(m=>valid(m,catalog));
  async function send(){
    if(lock.current||blocked||waiting||!recipientsValid||!local.text.trim())return;
    const text=local.text.trim(),participants=structuredClone(local.participants);let created:Room|undefined,sent=false,failure='';
    lock.current=true;setBusy(true);setError('');
    try{
      let target=room;
      if(!target){const response=await coreClient.command<{room:Room;id:string}>('discussion.create',{title:text.slice(0,40),participants:participants.map(wire)},crypto.randomUUID(),'discussion:new');created=target=response.receipt.room;
        if(!target?.id)throw Error('新讨论回执缺少房间身份，请核对原操作。');storeDraft({...localValue.current,text,participants},target.id);}
      await coreClient.command('discussion.message',{id:target.id,revision:target.revision,text,participants:participants.map(wire)},crypto.randomUUID(),target.id);sent=true;
      if(created)storeDraft({...localValue.current,text:'',participants,lastError:undefined},created.id);
      if(alive.current){setLocal(old=>old.text.trim()===text?{...old,text:'',lastError:undefined}:old);if(!created)await refresh();}
    }catch(e){failure=e instanceof Error?e.message:'操作回执待核对。';if(alive.current)setError(failure);}
    finally{
      lock.current=false;
      if(alive.current){setBusy(false);setUncertain(coreClient.uncertainCommands(roomId||'discussion:new'));if(created){if(!sent)storeDraft({...localValue.current,text,participants,lastError:failure},created.id);location.hash='#discussion/'+encodeURIComponent(created.id);}}
    }
  }
  async function checkReceipt(id:string){
    if(lock.current)return;lock.current=true;setBusy(true);
    try{const result=await coreClient.receipt(id);if(!alive.current)return;setUncertain(coreClient.uncertainCommands(roomId||'discussion:new'));
      if(result.state==='RECORDED'){setError('');setLocal(old=>({...old,lastError:undefined}));}
      const created=result.state==='RECORDED'&&result.kind==='discussion.create'?result.receipt?.room:undefined;
      if(created?.id){storeDraft(localValue.current,created.id);location.hash='#discussion/'+encodeURIComponent(created.id);return;}
      if(result.state==='RECORDED'&&roomId){const current=await coreClient.request<{room:Room}>('v1/discussion-rooms?id='+encodeURIComponent(roomId));if(alive.current){if(current.room.messages.some(m=>m.command_id===id&&m.text===localValue.current.text.trim()))setLocal(old=>({...old,text:''}));setRoom(current.room);}}
      if(alive.current)await refresh();
    }catch(e){if(alive.current)setError(e instanceof Error?e.message:'原回执读取失败');}
    finally{lock.current=false;if(alive.current)setBusy(false);}
  }
  async function stop(){if(lock.current||blocked||!room)return;lock.current=true;setBusy(true);setError('');try{await coreClient.command('discussion.stop',{id:room.id,revision:room.revision},crypto.randomUUID(),room.id);if(alive.current)await refresh();}catch(e){if(alive.current)setError(e instanceof Error?e.message:'停止回执待核对');}finally{lock.current=false;if(alive.current){setBusy(false);setUncertain(coreClient.uncertainCommands(room.id));}}}
  return <section className="wd-discussion-room"><div className="wd-room-main"><header className="wd-room-heading"><h1>{room?.title||'新讨论'}</h1></header>
    <div className="wd-room-messages" ref={viewport} aria-label="讨论内容">
      {loading&&<p role="status">正在读取讨论…</p>}
      {!loading&&!messages.length&&<p className="wd-room-empty">选择伙伴，开始聊天。</p>}
      {messages.map(m=><article key={m.id} className="wd-room-message" data-role={m.role}>
        <header><strong>{m.role==='user'?'你':memberName(m.member,catalog)||'Workdesk'}{m.kind==='draft'?' · 草稿':m.kind==='local_draft'?' · 本窗口保留的草稿文字':''}</strong>{m.at>0&&<time>{new Date(m.at*1000).toLocaleString('zh-CN')}</time>}</header>
        {m.source?.run_id&&<TurnActivity runId={m.source.run_id} active={false} deferred/>}<SafeMarkdown text={m.text}/>
        {!!m.links?.length&&<div className="wd-room-links">{m.links.filter(link=>appLink(link.href)).map(link=><a key={link.href} href={link.href}>{link.title||link.label||'打开关联内容'}</a>)}</div>}
      </article>)}
      {waiting&&<div className="wd-room-progress" role="status">{memberName(room.pending?.member,catalog)} 正在处理…{(room.pending?.run_id||room.pending?.source?.run_id)&&<TurnActivity runId={room.pending.run_id||room.pending.source!.run_id!} active/>}<Button variant="outline" size="sm" disabled={blocked} onClick={()=>void stop()}>停止本轮回复</Button></div>}
    </div>
    <footer className="wd-room-footer">
      {(error||room?.problem)&&<p role="alert">{error||room?.problem}</p>}
      {uncertain.length>0&&<div role="alert"><p>原操作回执待核对。</p>{uncertain.map(c=><Button key={c.id} variant="outline" disabled={busy} onClick={()=>void checkReceipt(c.id)}>核对原操作 · {c.id.slice(0,8)}</Button>)}</div>}
      <form className="wd-room-composer" aria-label="讨论消息" onSubmit={e=>{e.preventDefault();void send();}}>
        <details open={!recipientsValid} className="wd-room-partners"><summary>接话伙伴 · {local.participants.length} 位</summary>
          {local.participants.map((m,i)=><MemberPicker key={i} index={i} value={m} catalog={catalog} disabled={blocked||waiting} onChange={value=>setLocal({...local,participants:local.participants.map((m,n)=>n===i?value:m)})} onRemove={()=>setLocal({...local,participants:local.participants.filter((_,n)=>n!==i)})}/>)}
          <Button type="button" variant="ghost" size="sm" disabled={blocked||waiting||local.participants.length>=8} onClick={()=>setLocal({...local,participants:[...local.participants,{...emptySelection}]})}>添加接话伙伴</Button>
          {!loading&&!catalog.connections.some(c=>c.available)&&<p>暂无可用伙伴连接。<a href="#settings/accounts">配置账号与模型</a></p>}
        </details>
        <label className="wd-room-input-label"><span className="sr-only">消息</span><Textarea id="wd-room-message" aria-label="消息" value={local.text} maxLength={16000} disabled={blocked||waiting} placeholder="和伙伴聊聊…" onChange={e=>setLocal({...local,text:e.target.value})} onKeyDown={e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.nativeEvent.isComposing){e.preventDefault();if(!e.repeat)void send();}}}/></label>
        <div className="wd-room-send"><Button disabled={blocked||waiting||!recipientsValid||!local.text.trim()}>发送</Button></div>
      </form>
    </footer>
  </div></section>;
}
