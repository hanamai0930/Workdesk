import {useEffect, useLayoutEffect, useRef, useState, type FormEvent} from 'react';
import {createPortal} from 'react-dom';
import {ArrowUp, AtSign, Columns2, FolderClosed, Globe2, MessageSquare, Plus, Quote as QuoteIcon, Users, X} from 'lucide-react';
import {Button} from '../components/ui/button';
import {Textarea} from '../components/ui/textarea';
import {OutputImages} from '../components/output-images';
import {coreClient} from '../core/client';
import {partnerIds, partnerName} from '../lib/partner-labels';
import {TurnActivity} from './turn-activity';
import {choices, messageAuthor, quoteFromSelection, quoteKey, quoteRange, quoteWire, roomName, stamp, workspaceHref, type CapturedQuote, type ChatRead, type Message, type View, type Work, type WorkRead} from './workspace-chat-data';
import {MarkdownTarget, QuoteList, WorkCard, WorkInspector, WorkOptions} from './workspace-work-panel';
import './workspace-chat.css';

type Draft = {text:string; quotes:CapturedQuote[]; mentions:Record<string,string>; file:string; connection:string; followup:string; deliver:boolean; handoff:boolean};
const emptyDraft:Draft={text:'',quotes:[],mentions:{},file:'',connection:'',followup:'',deliver:true,handoff:false};
const noWork:WorkRead={tasks:[],receipts:[]};
const errText=(error:unknown)=>error instanceof Error?error.message:String(error);
const roomOwner=(view:View)=>'workspace-chat:'+view.chatId+':'+view.channel;
const workOwner=(view:View)=>'workspace-work:'+view.chatId;
const draftKey=(view:View)=>roomOwner(view)+':'+view.side;
const timeElement=(at:number)=><time dateTime={new Date(at*1000).toISOString()}>{stamp.format(at*1000)}</time>;

function MessageCard({message,selected,focused,sourceSelection,onCompare,onQuote}:{message:Message;selected:boolean;focused:boolean;sourceSelection?:View['selection'];onCompare?:()=>void;onQuote:(quote:CapturedQuote)=>void}) {
  const content=useRef<HTMLDivElement>(null);
  const [selection,setSelection]=useState<CapturedQuote>();
  function updateSelection(){if(content.current)setSelection(quoteFromSelection(content.current,message));}
  const author=messageAuthor(message);
  let original:React.ReactNode=message.text;
  if(focused&&sourceSelection?.revision===message.revision){
    const {start,end}=sourceSelection;
    const points=[...message.text];
    if(start<end&&start>=0&&end<=points.length)original=<>{points.slice(0,start).join('')}<mark>{points.slice(start,end).join('')}</mark>{points.slice(end).join('')}</>;
  }
  return <article id={onCompare?'workspace-message-'+message.id:undefined} className="wd-chat-message" data-role={message.role} data-focused={focused||undefined} data-compared={selected||undefined}>
    <header><strong>{author}</strong>{timeElement(message.at)}</header>
    {!!message.mentions?.length&&<div className="wd-chat-mentions" aria-label="本条点名">{message.mentions.map(member=><span key={member.connection_id}>@{partnerName(member.provider)}</span>)}</div>}
    <div ref={content} className="wd-chat-message-text" tabIndex={0} aria-label={author+'的原文'} onPointerUp={updateSelection} onKeyUp={updateSelection}>{original}</div>
    <OutputImages images={message.output_images}/>
    {message.source?.run_id&&<TurnActivity runId={message.source.run_id} active={false} deferred/>}
    <div className="wd-chat-actions">
      {!!message.text&&<Button variant="ghost" size="xs" onClick={()=>onQuote(quoteRange(message))}><QuoteIcon/>引用整条</Button>}
      {selection&&<Button variant="outline" size="xs" onClick={()=>onQuote(selection)}>引用选段</Button>}
      {onCompare&&message.role==='assistant'&&!!message.text&&<label><input type="checkbox" checked={selected} onChange={onCompare}/>选中比较</label>}
    </div>
  </article>;
}

function CandidateCompare({messages,onQuote,onClose}:{messages:Message[];onQuote:(quote:CapturedQuote)=>void;onClose:()=>void}) {
  return <section className="wd-chat-compare" aria-label="候选并排比较">
    <header><h2>候选比较</h2><Button variant="ghost" size="icon-sm" aria-label="关闭比较" onClick={onClose}><X/></Button></header>
    <div className="wd-chat-compare-grid">
      {messages.map(message=><MessageCard key={message.id} message={message} selected={false} focused={false} onQuote={onQuote}/>)}
    </div>
  </section>;
}

function InitialChat({data,onCreate,busy,pending,check,error}:{data?:ChatRead;onCreate:(project:string,title:string)=>void;busy:boolean;pending:string[];check:(id:string)=>void;error:string}) {
  const dialog=useRef<HTMLDialogElement>(null);
  const [project,setProject]=useState('');
  const [title,setTitle]=useState('');
  const selected=useRef('');
  selected.current=project;
  useEffect(()=>{
    function open(){
      delete document.body.dataset.workspaceCreateRequested;
      if(!dialog.current?.open)dialog.current?.showModal();
    }
    window.addEventListener('workdesk-new-workspace-chat',open);
    if(document.body.dataset.workspaceCreateRequested)open();
    return ()=>window.removeEventListener('workdesk-new-workspace-chat',open);
  },[]);
  useEffect(()=>{
    if(!data?.projects.some(value=>value.id===selected.current))setProject(data?.chat?.project_id||data?.projects[0]?.id||'');
  },[data?.projects,data?.chat?.project_id]);
  function submit(event:FormEvent) {
    event.preventDefault();
    if(!title.trim()||!project)return;
    onCreate(project,title.trim());
  }
  return <dialog className="wd-chat-new" ref={dialog} aria-label="新建聊天">
    <form onSubmit={submit}>
      <header><h2>新建聊天</h2><Button type="button" size="icon-sm" variant="ghost" aria-label="关闭新建聊天" onClick={()=>dialog.current?.close()}><X/></Button></header>
      <label>工作区<select value={project} onChange={event=>setProject(event.target.value)} required>
        {!project&&<option value="">选择工作区</option>}{data?.projects.map(value=><option key={value.id} value={value.id}>{value.name}</option>)}
      </select></label>
      <label>聊天标题<input autoFocus value={title} onChange={event=>setTitle(event.target.value)} maxLength={100} required/></label>
      {!data?.projects.length&&<p><a href="#projects">登记正式工作区</a>后可建立聊天。</p>}
      {error&&<p role="alert">{error}</p>}
      {pending.map(id=><Button key={id} type="button" disabled={busy} variant="outline" onClick={()=>check(id)}>核对原操作 · {id.slice(0,8)}</Button>)}
      <Button type="submit" disabled={!!pending.length||busy||!project||!title.trim()}>建立聊天</Button>
    </form>
  </dialog>;
}

export function WorkspaceChatPage({view}:{view:View}) {
  const [data,setData]=useState<ChatRead>();
  const [workData,setWorkData]=useState<{chatId:string;value:WorkRead}>();
  const [roomData,setRoomData]=useState<{key:string;value:ChatRead}>();
  const [readError,setReadError]=useState('');
  const [workError,setWorkError]=useState('');
  const [actionError,setActionError]=useState('');
  const [busy,setBusy]=useState(false);
  const [revision,refresh]=useState(0);
  const [workRevision,setWorkRevision]=useState(0);
  const [drafts,setDrafts]=useState<Record<string,Draft>>({});
  const [baseline,setBaseline]=useState<{key:string;file:string;sha256:string}>();
  const [comparison,setComparison]=useState<{key:string;ids:string[];open:boolean}>();
  const [pending,setPending]=useState(coreClient.uncertainCommands);
  const alive=useRef(true);
  const lock=useRef(false);
  const route=useRef(view);
  route.current=view;
  const viewport=useRef<HTMLDivElement>(null);
  const input=useRef<HTMLTextAreaElement>(null);
  const pinnedBottom=useRef(true);
  const key=roomOwner(view);
  const currentDraftKey=draftKey(view);
  const draft=drafts[currentDraftKey]||emptyDraft;
  const room=roomData?.key===key?roomData.value.room:undefined;
  const chat=roomData?.key===key?roomData.value.chat:data?.chats.find(value=>value.id===view.chatId);
  const project=data?.projects.find(value=>value.id===chat?.project_id);
  const work=workData?.chatId===view.chatId?workData.value:noWork;
  const allChoices=choices(data?.connections);
  const members=(provider:string)=>allChoices.filter(choice=>choice.member.provider===provider);
  const openTask=work.tasks.find(task=>task.id===draft.followup&&!task.delivery);
  const isWork=view.side==='work'||draft.handoff;
  const connection=allChoices.find(item=>item.connection.id===draft.connection);
  const file=openTask?.file||draft.file;
  const sha256=baseline?.key===currentDraftKey&&baseline.file===file?baseline.sha256:'';
  const uncertain=pending.filter(item=>[key,workOwner(view),'workspace-chat:new'].includes(item.owner||''));
  const blocked=busy||!!uncertain.length;
  const messages=room?.messages||[];
  const receipts=work.receipts.filter(item=>item.channel===view.channel);
  const timeline=[
    ...messages.map(item=>({at:item.at,id:item.id,message:item,receipt:undefined})),
    ...receipts.map(item=>({at:item.at,id:item.id,message:undefined,receipt:item})),
  ].sort((a,b)=>a.at-b.at);
  const selected=comparison?.key===key?comparison.ids:[];
  const comparisonOpen=comparison?.key===key&&comparison.open;
  const typedMentionProviders=partnerIds.filter(provider=>new RegExp('@'+provider+'(?=$|[\\s，。！？、；：,.:!?])','i').test(draft.text));
  const mentions=view.channel==='group'?partnerIds.flatMap(provider=>{
    const id=draft.mentions[provider];
    const choicesForPartner=members(provider);
    const choice=id?choicesForPartner.find(item=>item.connection.id===id):typedMentionProviders.includes(provider)&&choicesForPartner.length===1?choicesForPartner[0]:undefined;
    return choice?[choice.member]:[];
  }):members(view.channel).filter((item,_index,all)=>all.length===1||item.connection.id===draft.mentions[view.channel]).map(item=>item.member);
  const missingMention=typedMentionProviders.find(provider=>view.channel==='group'&&!mentions.some(member=>member.provider===provider));
  const privateNeedsConnection=view.channel!=='group'&&!mentions.length;

  useEffect(()=>{
    alive.current=true;
    if(!coreClient.identity())void coreClient.loadIdentity().then(()=>{if(alive.current)setPending(coreClient.uncertainCommands());}).catch(()=>{});
    return ()=>{alive.current=false;};
  },[]);
  useEffect(()=>{
    const ctl=new AbortController();
    let timer:number|undefined;
    async function load() {
      const params=view.chatId?'?'+new URLSearchParams({id:view.chatId,channel:view.channel}):'';
      try {
        const response=await coreClient.request<ChatRead>('v1/workspace-chats'+params,{signal:ctl.signal});
        if(ctl.signal.aborted)return;
        setData(response);setRoomData({key,value:response});setReadError('');
      } catch(error) {if(!ctl.signal.aborted)setReadError(errText(error));}
      if(!ctl.signal.aborted)timer=window.setTimeout(load,2300);
    }
    void load();
    return ()=>{ctl.abort();clearTimeout(timer);};
  },[key,revision,view.chatId,view.channel]);
  useEffect(()=>{
    if(!view.chatId)return;
    const ctl=new AbortController();
    let timer:number|undefined;
    async function load() {
      try{
        const value=await coreClient.request<WorkRead>('v1/workspace-work?'+new URLSearchParams({chat_id:view.chatId}),{signal:ctl.signal});
        if(ctl.signal.aborted)return;
        setWorkData({chatId:view.chatId,value});setWorkError('');
        setWorkRevision(previous=>previous+1);
      }catch(error){if(!ctl.signal.aborted)setWorkError(errText(error));}
      if(!ctl.signal.aborted)timer=window.setTimeout(load,2300);
    }
    void load();
    return ()=>{ctl.abort();clearTimeout(timer);};
  },[view.chatId,revision]);
  useEffect(()=>{setActionError('');pinnedBottom.current=true;},[key,view.side]);
  useLayoutEffect(()=>{
    const node=view.messageId?document.getElementById('workspace-message-'+view.messageId):undefined;
    if(node){node.scrollIntoView({block:'nearest'});pinnedBottom.current=false;}
    else if(viewport.current&&pinnedBottom.current)viewport.current.scrollTop=viewport.current.scrollHeight;
  },[key,view.side,view.messageId,messages.length,receipts.length,work.tasks.length]);

  function changeDraft(update:Partial<Draft>|((previous:Draft)=>Partial<Draft>)) {
    setDrafts(previous=>{const value=previous[currentDraftKey]||emptyDraft;
      return {...previous,[currentDraftKey]:{...value,...(typeof update==='function'?update(value):update)}};});
  }
  function addQuote(quote:CapturedQuote) {
    changeDraft(value=>value.quotes.some(item=>quoteKey(item)===quoteKey(quote))?{}:{quotes:[...value.quotes,quote]});
    input.current?.focus({preventScroll:true});
  }
  function toggleCompare(id:string) {
    setComparison({key,ids:selected.includes(id)?selected.filter(value=>value!==id):[...selected,id],open:!!comparisonOpen});
  }
  function openNew(){window.dispatchEvent(new Event('workdesk-new-workspace-chat'));}
  function reload(){refresh(value=>value+1);}
  async function act(action:()=>Promise<void>) {
    if(lock.current)return;
    lock.current=true;setBusy(true);setActionError('');
    try{await action();}
    catch(error){if(alive.current&&roomOwner(route.current)===key)setActionError(errText(error));}
    finally{lock.current=false;if(alive.current){setBusy(false);setPending(coreClient.uncertainCommands());reload();}}
  }
  function create(projectId:string,title:string) {
    const source=location.hash;
    void act(async()=>{
      const response=await coreClient.command<{id:string}>('workspace-chat.create',{project_id:projectId,title},undefined,'workspace-chat:new');
      if(alive.current&&source===location.hash&&route.current===view)location.hash=workspaceHref(response.receipt.id);
    });
  }
  function selectFollowup(task?:Work) {
    if((task?.id||'')===draft.followup&&isWork)return;
    setBaseline(undefined);
    changeDraft({followup:task?.id||'',handoff:view.side==='chat'});
  }
  useEffect(()=>{
    if(draft.followup&&!view.taskId)input.current?.focus({preventScroll:true});
  },[draft.followup,view.taskId]);
  function submit(event:FormEvent,stop=false) {
    event.preventDefault();
    if(blocked||!chat||!room)return;
    if(!stop&&!draft.text.trim())return;
    const source=location.hash;
    void act(async()=>{
      const identity={chat_id:chat.id,channel:view.channel};
      const references=quoteWire(draft.quotes);
      const text=draft.text.trim();
      let taskId:string|undefined;
      if(stop){
        await coreClient.command('discussion.stop',{id:room.id,revision:room.revision},undefined,key);
        return;
      }
      if(isWork){
        if(!sha256||!openTask&&!connection)return;
        const payload={...identity,side:view.side,text,sha256,references,deliver:draft.deliver};
        const result=openTask?await coreClient.command<{id:string}>('workspace-work.follow-up',{...payload,id:openTask.id},undefined,workOwner(view)):
          await coreClient.command<{id:string}>('workspace-work.send',{...payload,file,partner_id:connection!.member.provider,
            connection_id:connection!.connection.id,connection_revision:String(connection!.connection.revision)},undefined,workOwner(view));
        taskId=result.receipt.id;
      }else{
        if(room.pending||missingMention||privateNeedsConnection)return;
        await coreClient.command('workspace-chat.message',{...identity,revision:room.revision,text,mentions,quotes:references},undefined,key);
      }
      if(!alive.current)return;
      setDrafts(previous=>previous[currentDraftKey]===draft?{...previous,[currentDraftKey]:emptyDraft}:previous);
      if(taskId&&source===location.hash&&draftKey(route.current)===currentDraftKey)location.hash=workspaceHref(chat.id,openTask?.origin.channel||view.channel,'work',{kind:'task',id:taskId});
    });
  }
  async function check(id:string) {
    const source=location.hash;
    await act(async()=>{
      const result=await coreClient.receipt(id);
      if(!alive.current)return;
      if(result.state!=='RECORDED')throw Error('原操作仍待核对，请保留当前草稿。');
      const receipt=result.receipt;
      if(source!==location.hash||route.current!==view)return;
      if(receipt?.id&&result.kind==='workspace-chat.create')location.hash=workspaceHref(receipt.id);
      if(result.kind==='workspace-chat.message'){
        const latest=await coreClient.request<ChatRead>('v1/workspace-chats?'+new URLSearchParams({id:view.chatId,channel:view.channel}));
        if(latest.room?.messages.some(message=>message.command_id===id&&message.text===draft.text.trim()))changeDraft({text:'',quotes:[],mentions:{}});
      }
      if(receipt?.id&&String(result.kind).startsWith('workspace-work.')){
        const latest=await coreClient.request<{work:Work}>('v1/workspace-work?'+new URLSearchParams({id:receipt.id}));
        if(source!==location.hash||route.current!==view)return;
        changeDraft(emptyDraft);
        location.hash=workspaceHref(latest.work.origin.chat_id,latest.work.origin.channel,'work',{kind:'task',id:receipt.id});
      }
    });
  }

  const nav=<nav className="wd-chat-navigation" aria-label="工作区与聊天">
    {!data?.projects.length&&<a href="#projects"><FolderClosed size={16}/>登记正式工作区</a>}
    {data?.projects.map(project=><section key={project.id} className="wd-chat-project-list">
      <h3 title={project.root}><FolderClosed size={16}/>{project.name}</h3>
      {data.chats.filter(item=>item.project_id===project.id).map(item=><a key={item.id} href={workspaceHref(item.id)}
        aria-current={item.id===view.chatId?'page':undefined}><MessageSquare size={14}/>{item.title}</a>)}
    </section>)}
    <div className="wd-chat-legacy">
      <a href="#chat"><Globe2 size={15}/>网页聊天与旧 Chat 记录</a>
      <a href="#discussion">旧讨论记录</a><a href="#work">旧 Work 记录</a>
      <a href="#projects">管理工作区</a>
    </div>
  </nav>;
  const sidebar=document.getElementById('workspace-chats-nav');
  const activity=room?.pending?.run_id||room?.pending?.source?.run_id;
  return <section className="wd-chat-workspace">
    {sidebar&&createPortal(nav,sidebar)}
    <InitialChat key={view.chatId} data={data} onCreate={create} busy={busy}
      pending={uncertain.filter(item=>item.kind==='workspace-chat.create').map(item=>item.id)} check={id=>void check(id)} error={actionError}/>
    {!chat?<section className="wd-chat-home">
      <MessageSquare aria-hidden="true" size={34}/>
      <h1>协作工作台</h1>
      {readError?<p role="alert">{readError} <Button size="xs" variant="outline" onClick={reload}>重新读取</Button></p>:
        !data?<p role="status">正在读取工作区…</p>:view.chatId?<p role="status">正在读取聊天…</p>:<p>打开一条工作区聊天，或新建聊天。</p>}
      <Button onClick={openNew}><Plus/>新建聊天</Button>
      {actionError&&<p role="alert">{actionError}</p>}
      {uncertain.map(item=><Button key={item.id} disabled={busy} variant="outline" onClick={()=>void check(item.id)}>核对原操作 · {item.id.slice(0,8)}</Button>)}
      {data?.chats.map(item=><a key={item.id} href={workspaceHref(item.id)}>{item.title}</a>)}
    </section>:<>
      <nav className="wd-chat-partners" aria-label="伙伴与群聊">
        <h2>伙伴与群聊</h2>
        {['group',...partnerIds].map(provider=>{
          const available=members(provider);
          return <a key={provider} className="wd-chat-peer" href={workspaceHref(chat.id,provider,view.side)} aria-current={view.channel===provider?'page':undefined}>
            <span className="wd-chat-avatar" aria-hidden="true" data-person={provider}>{provider==='group'?<Users size={16}/>:partnerName(provider).slice(0,1)}</span>
            <span>{roomName(provider)}<small>{provider==='group'?'8 位伙伴':available.length?'连接可用':'当前无可用连接'}</small></span>
          </a>;
        })}
      </nav>
      <div className="wd-chat-current">
        <header className="wd-chat-heading">
          <div><p>{project?.name}</p><h1>{chat.title}</h1><small>{roomName(view.channel)}</small></div>
          {view.side==='chat'&&<Button variant="outline" size="sm" disabled={selected.length<2} onClick={()=>setComparison({key,ids:selected,open:!comparisonOpen})}><Columns2/>并排比较{selected.length>0?' '+selected.length:''}</Button>}
        </header>
        {view.side==='chat'&&comparisonOpen&&selected.length>=2&&<CandidateCompare messages={messages.filter(item=>selected.includes(item.id))}
          onQuote={quote=>{addQuote(quote);setComparison({key,ids:selected,open:false});}} onClose={()=>setComparison({key,ids:selected,open:false})}/>}
        <div ref={viewport} className="wd-chat-stream" role="log" aria-label={view.side==='chat'?'Chat 时间线':'Work 时间线'}
          onScroll={event=>{const element=event.currentTarget;pinnedBottom.current=element.scrollHeight-element.scrollTop-element.clientHeight<100;}}>
          {view.side==='chat'?<>
            {!room&&!readError&&<p role="status">正在读取聊天…</p>}
            {room&&!timeline.length&&<p className="wd-chat-empty">{view.channel==='group'?'发送群消息，或点名伙伴回复。':'给'+roomName(view.channel)+'发送消息。'}</p>}
            {timeline.map(item=>item.message?<div key={item.id}>
              <MessageCard message={item.message} focused={view.messageId===item.id} sourceSelection={view.selection} selected={selected.includes(item.id)} onCompare={()=>toggleCompare(item.id)} onQuote={addQuote}/>
              {!!item.message.quotes?.length&&<QuoteList quotes={item.message.quotes} view={view}/>}
            </div>:<article key={item.id} className="wd-chat-receipt" data-work-receipt={item.receipt!.work_id}>
              {timeElement(item.at)}<span>{partnerName(work.tasks.find(task=>task.id===item.receipt!.work_id)?.partner_id||'')} {item.receipt!.text}</span><a href={workspaceHref(chat.id,view.channel,'work',{kind:'task',id:item.receipt!.work_id})}>去 Work 查看</a>
            </article>)}
            {room?.pending&&<section className="wd-chat-pending">
              <p role="status">{partnerName(room.pending.member.provider)} 正在回复</p>
              {activity&&<TurnActivity key={activity} runId={activity} active deferred/>}
              <Button variant="outline" size="xs" disabled={blocked} onClick={event=>submit(event,true)}>停止本轮回复</Button>
            </section>}
          </>:<>
            {work.tasks.filter(item=>item.origin.channel===view.channel).map(item=><WorkCard key={item.id} work={item} chatId={chat.id}/>)}
            {!work.tasks.some(item=>item.origin.channel===view.channel)&&<p className="wd-chat-empty">交代要修改的文件和执行伙伴。</p>}
          </>}
        </div>
        <div className="wd-chat-footer">
          {(actionError||readError||workError||room?.problem)&&<div role="alert">
            {actionError||readError||workError||room?.problem}{(readError||workError)&&<Button size="xs" variant="outline" onClick={reload}>重新读取记录</Button>}
          </div>}
          {uncertain.map(item=><Button key={item.id} disabled={busy} variant="outline" onClick={()=>void check(item.id)}>核对原操作 · {item.id.slice(0,8)}</Button>)}
          <form className="wd-chat-composer" aria-label={view.side==='work'?'Work 消息':'Chat 消息'} onSubmit={submit}>
            <QuoteList quotes={draft.quotes} view={view} onRemove={quote=>changeDraft({quotes:draft.quotes.filter(item=>quoteKey(item)!==quoteKey(quote))})}/>
            <Textarea value={draft.text} ref={input} maxLength={16000} rows={2} aria-label={isWork?'委托指令':'聊天消息'}
              disabled={blocked} placeholder={isWork?'交代要做的修改…':view.channel==='group'?'给群聊发消息，输入 @伙伴名点名…':'给 '+roomName(view.channel)+' 发消息…'}
              onChange={event=>changeDraft({text:event.target.value})}
              onKeyDown={event=>{if(event.key==='Enter'&&!event.shiftKey&&!event.nativeEvent.isComposing){event.preventDefault();event.currentTarget.form?.requestSubmit();}}}/>
            {isWork&&chat&&<fieldset className="wd-chat-handoff" disabled={blocked}>
              <legend>{draft.handoff?'交给 Work':'工作委托'}</legend>
              <WorkOptions works={work.tasks} channel={view.channel} value={openTask?.id||''} onChange={id=>selectFollowup(work.tasks.find(item=>item.id===id))}/>
              <MarkdownTarget key={currentDraftKey+':'+(openTask?.id||'new')} projectId={chat.project_id} file={file} fixed={!!openTask}
                onFile={value=>changeDraft({file:value})} onVersion={hash=>setBaseline({key:currentDraftKey,file,sha256:hash})}/>
              {openTask?<p>执行伙伴 · {roomName(openTask.partner_id)}</p>:<label>执行伙伴
                <select aria-label="执行伙伴" value={connection?.connection.id||''} onChange={event=>changeDraft({connection:event.target.value})} required>
                  <option value="">选择执行伙伴</option>
                  {allChoices.map(choice=><option key={choice.connection.id} value={choice.connection.id}>{partnerName(choice.member.provider)} · {choice.label}</option>)}
                </select>
              </label>}
              <label><input type="checkbox" checked={draft.deliver} onChange={event=>changeDraft({deliver:event.target.checked})}/>完成本轮后交付任务</label>
              {!allChoices.length&&!openTask&&<a href="#settings/accounts">配置工作端连接</a>}
            </fieldset>}
            <div className="wd-chat-composer-actions">
              {!isWork&&<details className="wd-chat-mention-picker">
                <summary><AtSign size={15}/>{view.channel==='group'?'点名伙伴':'回复连接'}</summary>
                {partnerIds.filter(provider=>view.channel==='group'||provider===view.channel).map(provider=><label key={provider}>{partnerName(provider)}
                  <select aria-label={'点名 '+partnerName(provider)} disabled={!members(provider).length||blocked}
                    value={draft.mentions[provider]||(view.channel!=='group'&&members(provider).length===1?members(provider)[0].connection.id:'')}
                    onChange={event=>changeDraft({mentions:{...draft.mentions,[provider]:event.target.value}})}>
                    {view.channel==='group'&&<option value="">{members(provider).length?'不点名':'无可用连接'}</option>}
                    {view.channel!=='group'&&members(provider).length!==1&&<option value="">{members(provider).length?'选择回复连接':'无可用连接'}</option>}
                    {members(provider).map(choice=><option key={choice.connection.id} value={choice.connection.id}>{choice.label}</option>)}
                  </select></label>)}
                <a href="#settings/accounts">查看连接</a>
              </details>}
              {!isWork&&mentions.map(member=>member&&<span className="wd-chat-mention-chip" key={member.connection_id}>@{partnerName(member.provider)}</span>)}
              {view.side==='chat'&&<Button type="button" size="sm" variant="outline" onClick={()=>changeDraft({handoff:!draft.handoff,followup:''})}>{draft.handoff?'返回 Chat 发言':'交给 Work'}</Button>}
              <Button className="wd-chat-send" type="submit" disabled={blocked||!room||!draft.text.trim()||(isWork?
                !sha256||!openTask&&!connection:!!room.pending||!!missingMention||privateNeedsConnection)}>
                <ArrowUp/>{isWork?openTask?'发送后续指令':'发送委托':'发送消息'}
              </Button>
            </div>
            {!isWork&&missingMention&&<p role="status">{members(missingMention).length?'请选择 '+partnerName(missingMention)+' 的回复连接。':partnerName(missingMention)+' 当前无可用连接。'}</p>}
          </form>
        </div>
      </div>
      {view.taskId&&<WorkInspector key={view.taskId} id={view.taskId} view={view} refreshKey={String(workRevision)+':'+revision} onRefresh={reload}
        onClose={()=>{location.hash=workspaceHref(chat.id,view.channel,view.side);}} onFollowup={task=>{
          selectFollowup(task);
          location.hash=workspaceHref(chat.id,view.channel,view.side);
        }}/>}
    </>}
  </section>;
}
