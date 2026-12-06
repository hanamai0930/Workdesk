import {Fragment, useEffect, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type FormEvent, type ReactNode} from 'react';
import {ArrowUp, ArrowUpRight, AtSign, CheckSquare, ChevronDown, ChevronRight, ClipboardList, Columns2, Copy, Download, Ellipsis, FolderClosed, Globe2, HardDrive, LibraryBig, ListPlus, MessagesSquare, MessageSquare, PanelLeftClose, PanelRight, Plus, Quote as QuoteIcon, ScrollText, Settings2, Shield, Users, X} from 'lucide-react';
import {Button} from '../components/ui/button';
import {OutputImages} from '../components/output-images';
import {coreClient} from '../core/client';
import {modelName,partnerIds, partnerName} from '../lib/partner-labels';
import {TurnActivity} from './turn-activity';
import {availablePermissions, choices, effectiveTurn, effortLabel, messageAuthor, quoteFromSelection, quoteKey, quoteRange, quoteWire, readSessionTurn, roomName, selectionFor, selectionStamp, workspaceHref, type CapturedQuote, type ChatRead, type Message, type Side, type TurnSelections, type View, type Work, type WorkDetail, type WorkRead} from './workspace-chat-data';
import {MarkdownTarget, QuoteList, WorkCard, WorkInspector, WorkOptions} from './workspace-work-panel';
import {WorkspaceAvatar} from './workspace-avatar';
import {WorkspaceFrame,WorkspacePaneBoundary} from './workspace-frame';
import {WorkspaceFileSidebar} from './workspace-file-sidebar';
import {WorkspaceTurnConfig,TurnSettingsLabel,workSlot,type TurnScope} from './workspace-turn-config';
import './workspace-chat.css';

type Draft = {text:string; quotes:CapturedQuote[]; recipients:string[]; configurations:TurnSelections; file:string; fullConfirmation?:string; followup:string; deliver:boolean; handoff:boolean};
const emptyDraft:Draft={text:'',quotes:[],recipients:[],configurations:{},file:'',followup:'',deliver:true,handoff:false};
const noWork:WorkRead={tasks:[],receipts:[]};
const errText=(error:unknown)=>error instanceof Error?error.message:String(error);
const roomOwner=(view:View)=>'workspace-chat:'+view.chatId+':'+view.channel;
const workOwner=(view:View)=>'workspace-work:'+view.chatId;
const draftKey=(view:View)=>roomOwner(view)+':'+view.side;
const mentionPattern=(provider:string)=>new RegExp('@(?:'+[...new Set([provider,partnerName(provider)])].join('|')+')(?=$|[\\s，。！？、；：,.:!?])','ig');
const clock = new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false});
const day = new Intl.DateTimeFormat('zh-CN',{month:'long',day:'numeric',weekday:'long'});
const timeElement=(at:number)=><time dateTime={new Date(at*1000).toISOString()}>{clock.format(at*1000)}</time>;

function IconButton({label,children,className='',type='button',...props}:ButtonHTMLAttributes<HTMLButtonElement>&{label:string;children:ReactNode}) {
  return <button {...props} type={type} aria-label={label} title={label} className={'ico '+className}>{children}</button>;
}

function MessageCard({message,view,selected,focused,sourceSelection,onCompare,onQuote}:{message:Message;view:View;selected:boolean;focused:boolean;sourceSelection?:View['selection'];onCompare?:()=>void;onQuote:(quote:CapturedQuote)=>void}) {
  const content=useRef<HTMLParagraphElement>(null);
  const [selection,setSelection]=useState<CapturedQuote>();
  const [copyStatus,setCopyStatus]=useState('');
  function updateSelection(){if(content.current)setSelection(quoteFromSelection(content.current,message));}
  const author=messageAuthor(message);
  const mine=message.role==='user';
  let original:React.ReactNode=message.text;
  if(focused&&sourceSelection?.revision===message.revision){
    const {start,end}=sourceSelection;
    const points=[...message.text];
    if(start<end&&start>=0&&end<=points.length)original=<>{points.slice(0,start).join('')}<mark>{points.slice(start,end).join('')}</mark>{points.slice(end).join('')}</>;
  }
  return <article id={onCompare?'workspace-message-'+message.id:undefined} className={'msg'+(mine?' mine':'')+(selected?' sel':'')} data-role={message.role} data-focused={focused||undefined}>
    {!mine&&<WorkspaceAvatar provider={message.member?.provider||''}/>}
    <div className="body">
      <div className="meta"><b>{author}</b>{timeElement(message.at)}</div>
      {!!message.quotes?.length&&<QuoteList quotes={message.quotes} view={view}/>}
      {!!message.mentions?.length&&<div className="wd-chat-mentions" aria-label="本条点名">{message.mentions.map(member=><span key={member.connection_id}>@{partnerName(member.provider)} · {modelName(member.model)} · {effortLabel(member.effort)}</span>)}</div>}
      <p ref={content} className="wd-chat-message-text" tabIndex={0} aria-label={author+'的原文'} onPointerUp={updateSelection} onKeyUp={updateSelection}>{original}</p>
      <OutputImages images={message.output_images}/>
      <div className="actions">
        {!!message.text&&<>
          <IconButton label="复制消息" onClick={()=>{
            if(!navigator.clipboard){setCopyStatus('无法复制消息');return;}
            void navigator.clipboard.writeText(message.text).then(()=>setCopyStatus('已复制'),()=>setCopyStatus('无法复制消息'));
          }}><Copy/></IconButton>
          <IconButton label="引用整条消息" onClick={()=>onQuote(quoteRange(message))}><QuoteIcon/></IconButton>
        </>}
        {selection&&<button type="button" className="chip" onClick={()=>{onQuote(selection);setSelection(undefined);}}>引用选段</button>}
        {onCompare&&message.role==='assistant'&&!!message.text&&<IconButton label="选择消息以对比" className={selected?'on':''} aria-pressed={selected} onClick={onCompare}><CheckSquare/></IconButton>}
        {copyStatus&&<span role="status" className="trace">{copyStatus}</span>}
        {message.source?.run_id&&<TurnActivity runId={message.source.run_id} active={false} deferred/>}
      </div>
    </div>
  </article>;
}

function CandidateCompare({messages,view,onQuote,onClose}:{messages:Message[];view:View;onQuote:(quote:CapturedQuote)=>void;onClose:()=>void}) {
  return <section className="wd-chat-compare" aria-label="候选并排比较">
    <header><h2>候选比较</h2><Button variant="ghost" size="icon-sm" aria-label="关闭比较" onClick={onClose}><X/></Button></header>
    <div className="wd-chat-compare-grid">
      {messages.map(message=><MessageCard key={message.id} message={message} view={view} selected={false} focused={false} onQuote={onQuote}/>)}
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
    function open(event?:Event){
      const projectId=(event as CustomEvent<string>|undefined)?.detail;
      if(projectId)setProject(projectId);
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
  const [baselines,setBaselines]=useState<Record<string,{file:string;sha256:string}>>({});
  const [comparison,setComparison]=useState<{key:string;ids:string[];open:boolean}>();
  const [pending,setPending]=useState(coreClient.uncertainCommands);
  const [split,setSplit]=useState(false);
  const [focusedSide,setFocusedSide]=useState<Side>(view.side);
  const [showPeers,setShowPeers]=useState(true);
  const [showFiles,setShowFiles]=useState(false);
  const [collapsed,setCollapsed]=useState<string[]>([]);
  const [taskSetup,setTaskSetup]=useState<string>();
  const [configuration,setConfiguration]=useState<{side:Side;logical:Side;scope:TurnScope;focusPermission?:boolean;opener?:HTMLElement}>();
  const [sessionOverrides,setSessionOverrides]=useState<Record<string,TurnSelections>>({});
  const [projectName,setProjectName]=useState('');
  const [directory,setDirectory]=useState('');
  const [picking,setPicking]=useState(false);
  const register=useRef<HTMLDialogElement>(null);
  const summary=useRef<HTMLDialogElement>(null);
  const peerToggle=useRef<HTMLDivElement>(null);
  const alive=useRef(true);
  const lock=useRef(false);
  const route=useRef(view);
  route.current=view;
  const viewport=useRef<Partial<Record<Side,HTMLDivElement|null>>>({});
  const inputs=useRef<Partial<Record<Side,HTMLTextAreaElement|null>>>({});
  const scrollPositions=useRef<Record<string,{top:number;bottom:boolean}>>({});
  const key=roomOwner(view);
  const identity=coreClient.identity();
  const scopeKey=(side:Side)=>identity&&view.chatId?'workdesk.workspace.turn-config:'+JSON.stringify([identity.instance_id,identity.data_root,key,side]):'';
  function sessionFor(side:Side) {
    const id=scopeKey(side);
    return sessionOverrides[id]||readSessionTurn(id);
  }
  const currentDraftKey=draftKey(view);
  const draft=drafts[currentDraftKey]||emptyDraft;
  const sideKey=(side:Side)=>draftKey({...view,side});
  const room=roomData?.key===key?roomData.value.room:undefined;
  const chat=roomData?.key===key?roomData.value.chat:data?.chats.find(value=>value.id===view.chatId);
  const project=data?.projects.find(value=>value.id===chat?.project_id);
  const work=workData?.chatId===view.chatId?workData.value:noWork;
  const allChoices=choices(data?.connections);
  const members=(provider:string)=>allChoices.filter(choice=>choice.member.provider===provider);
  const preferredRoute=(provider:string)=>data?.connections.preferred_routes?.[provider];
  function defaultConnection(provider:string) {
    const route=preferredRoute(provider);
    const candidates=members(provider).filter(choice=>!route||choice.connection.route===route);
    return candidates.length===1?candidates[0]:undefined;
  }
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
  const chatDraft=drafts[sideKey('chat')]||emptyDraft;
  const typedMentionProviders=partnerIds.filter(provider=>mentionPattern(provider).test(chatDraft.text));
  const requestedPartners=view.channel==='group'?partnerIds.filter(provider=>
    chatDraft.recipients.includes(provider)||typedMentionProviders.includes(provider)):[view.channel];
  const mentions=requestedPartners.flatMap(provider=>{
    const selection=chatDraft.configurations[provider]||sessionFor('chat')[provider];
    const choice=effectiveTurn(members(provider),'chat',selection,defaultConnection(provider));
    return choice?[choice.member]:[];
  });
  const missingMention=requestedPartners.find(provider=>view.channel==='group'&&!mentions.some(member=>member.provider===provider));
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
  useEffect(()=>{
    if(!view.chatId&&data?.chats.length&&(!location.hash||location.hash==='#workspace')){
      location.replace(workspaceHref([...data.chats].sort((a,b)=>b.updated-a.updated)[0].id));
    }
  },[view.chatId,data?.chats]);
  useEffect(()=>{setActionError('');setConfiguration(undefined);setShowFiles(false);},[key,view.taskId]);
  useEffect(()=>setFocusedSide(view.side),[view.side]);
  useLayoutEffect(()=>{
    const node=view.messageId?document.getElementById('workspace-message-'+view.messageId):undefined;
    if(node){
      node.scrollIntoView({block:'nearest',behavior:'instant'});
      if(viewport.current.chat)scrollPositions.current[sideKey('chat')]={top:viewport.current.chat.scrollTop,bottom:false};
    }
    for(const side of ['chat','work'] as const){
      const element=viewport.current[side];
      if(!element)continue;
      const position=scrollPositions.current[sideKey(side)];
      element.scrollTo({top:position?.bottom===false?position.top:element.scrollHeight,behavior:'instant'});
    }
  },[key,view.side,view.taskId,view.messageId,split,showFiles,comparisonOpen,messages.length,receipts.length,work.tasks.length]);

  function changeDraft(update:Partial<Draft>|((previous:Draft)=>Partial<Draft>),side:Side=view.side) {
    const destination=sideKey(side);
    setDrafts(previous=>{const value=previous[destination]||emptyDraft;
      return {...previous,[destination]:{...value,...(typeof update==='function'?update(value):update)}};});
  }
  function openConfiguration(side:Side,logical:Side,scope:TurnScope,opener?:HTMLElement,focusPermission=false) {
    setConfiguration({side,logical,scope,opener,focusPermission});
  }
  function closeConfiguration() {
    setConfiguration(undefined);
    if(configuration?.opener)requestAnimationFrame(()=>configuration.opener?.focus());
  }
  function saveConfiguration(scope:TurnScope,changes:Record<string,TurnSelections[string]|null>,recipients:string[],confirmation?:string) {
    if(!configuration)return;
    const {side,logical}=configuration;
    function merge(current:TurnSelections) {
      const next={...current};
      for(const [id,value] of Object.entries(changes)){
        if(value)next[id]=value;
        else delete next[id];
      }
      return next;
    }
    if(scope==='session'){
      const storage=scopeKey(logical),next=merge(sessionFor(logical));
      if(storage){
        setSessionOverrides(previous=>({...previous,[storage]:next}));
        try {localStorage.setItem(storage,JSON.stringify(next));} catch {/* Keep this window's settings when storage is unavailable. */}
      }
    }
    changeDraft(previous=>({
      ...(scope==='turn'?{configurations:merge(previous.configurations)}:{}),
      ...(logical==='work'?{fullConfirmation:confirmation}:view.channel==='group'?{
        recipients,
        text:requestedPartners.filter(id=>!recipients.includes(id)).reduce((value,id)=>value.replace(mentionPattern(id),''),previous.text),
      }:{}),
    }),side);
    closeConfiguration();
  }
  function addQuote(quote:CapturedQuote) {
    changeDraft(value=>value.quotes.some(item=>quoteKey(item)===quoteKey(quote))?{}:{quotes:[...value.quotes,quote]},'chat');
    inputs.current.chat?.focus({preventScroll:true});
  }
  function toggleCompare(id:string) {
    setComparison({key,ids:selected.includes(id)?selected.filter(value=>value!==id):[...selected,id],open:!!comparisonOpen});
  }
  function openNew(projectId?:string){window.dispatchEvent(new CustomEvent('workdesk-new-workspace-chat',{detail:projectId}));}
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
  async function pickDirectory() {
    if(picking)return;
    setPicking(true);setActionError('');
    try{
      const response=await fetch('api/pick-directory',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
      const result=await response.json();
      if(!response.ok)throw Error(result.error||'目录选择未完成。');
      if(result.path){
        setDirectory(result.path);
        setProjectName(name=>name||result.path.split(/[\\/]/).filter(Boolean).at(-1)||'');
      }
    }catch(error){setActionError(errText(error));}finally{setPicking(false);}
  }
  function registerProject(event:FormEvent) {
    event.preventDefault();
    if(blocked||!directory.trim()||!projectName.trim())return;
    const source=location.hash;
    void act(async()=>{
      await coreClient.command('project.create',{root:directory.trim(),name:projectName.trim()},undefined,'workspace-chat:new');
      if(source===location.hash&&alive.current){register.current?.close();setDirectory('');setProjectName('');}
    });
  }
  function selectFollowup(task:Work|undefined,side:Side=view.side) {
    const destination=sideKey(side);
    const current=drafts[destination];
    if(current?.followup===(task?.id||'')&&(side==='work'||current.handoff))return;
    setBaselines(previous=>({...previous,[destination]:{file:'',sha256:''}}));
    changeDraft({followup:task?.id||'',handoff:side==='chat'},side);
  }
  useEffect(()=>{
    if(draft.followup&&!view.taskId)inputs.current[view.side]?.focus({preventScroll:true});
  },[draft.followup,view.side,view.taskId]);
  function stopReply() {
    if(!room||blocked)return;
    void act(async()=>{await coreClient.command('discussion.stop',{id:room.id,revision:room.revision},undefined,key);});
  }
  function workFields(side:Side) {
    const destination=sideKey(side);
    const entry=drafts[destination]||emptyDraft;
    const followup=work.tasks.find(task=>task.id===entry.followup&&!task.delivery);
    const file=followup?.file||entry.file;
    const hash=baselines[destination];
    const selection=entry.configurations[workSlot]||sessionFor('work')[workSlot];
    const connection=effectiveTurn(allChoices,'work',selection,view.channel==='group'?undefined:defaultConnection(view.channel));
    const confirmed=connection?.value.access!=='full'||entry.fullConfirmation===selectionStamp(connection.value);
    return {destination,entry,followup,file,sha256:hash?.file===file?hash.sha256:'',
      connection,confirmed,isWork:side==='work'||entry.handoff};
  }
  function submit(event:FormEvent,side:Side) {
    event.preventDefault();
    if(blocked||!chat||!room)return;
    const {destination,entry,followup,file,sha256,connection,confirmed,isWork}=workFields(side);
    const text=entry.text.trim();
    if(!text)return;
    const source=location.hash;
    void act(async()=>{
      const identity={chat_id:chat.id,channel:view.channel};
      const references=quoteWire(entry.quotes);
      let taskId:string|undefined;
      if(isWork){
        if(!sha256||!followup&&(!connection||!confirmed))return;
        const payload={...identity,side,text,sha256,references,deliver:entry.deliver};
        const result=followup?await coreClient.command<{id:string}>('workspace-work.follow-up',{...payload,id:followup.id},undefined,workOwner(view)):
          await coreClient.command<{id:string}>('workspace-work.send',{...payload,file,partner_id:connection!.member.provider,
            connection_id:connection!.connection.id,connection_revision:String(connection!.connection.revision),
            model:connection!.member.model,effort:connection!.member.effort,work_access:connection!.value.access,
            ...(connection!.value.access==='full'?{confirm_full_access:true}:{})},undefined,workOwner(view));
        taskId=result.receipt.id;
      }else{
        if(room.pending||missingMention||privateNeedsConnection)return;
        await coreClient.command('workspace-chat.message',{...identity,revision:room.revision,text,mentions,quotes:references},undefined,key);
      }
      if(!alive.current)return;
      setDrafts(previous=>previous[destination]===entry?{...previous,[destination]:emptyDraft}:previous);
      if(taskId&&source===location.hash&&roomOwner(route.current)===key)location.hash=workspaceHref(chat.id,followup?.origin.channel||view.channel,'work',{kind:'task',id:taskId});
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
      if(result.kind==='project.create'){
        register.current?.close();setDirectory('');setProjectName('');
      }
      if(result.kind==='workspace-chat.message'){
        const latest=await coreClient.request<ChatRead>('v1/workspace-chats?'+new URLSearchParams({id:view.chatId,channel:view.channel}));
        if(alive.current&&source===location.hash&&latest.room?.messages.some(message=>message.command_id===id&&message.text===chatDraft.text.trim())){
          changeDraft(current=>current===chatDraft?emptyDraft:{},'chat');
        }
      }
      if(receipt?.id&&String(result.kind).startsWith('workspace-work.')){
        const latest=await coreClient.request<{work:WorkDetail}>('v1/workspace-work?'+new URLSearchParams({id:receipt.id}));
        if(source!==location.hash||route.current!==view)return;
        const instruction=latest.work.instructions.find(item=>item.id===id);
        if(instruction&&instruction.origin.chat_id===view.chatId&&instruction.origin.channel===view.channel){
          changeDraft(current=>current.text.trim()===instruction.text&&current.handoff===(instruction.origin.side==='chat')?emptyDraft:{},instruction.origin.side);
        }
        location.hash=workspaceHref(latest.work.origin.chat_id,latest.work.origin.channel,'work',{kind:'task',id:receipt.id});
      }
    });
  }

  const navigation=data&&<>{data.projects.map(project=><section key={project.id}>
    <div className="wsrow"><button type="button" aria-expanded={!collapsed.includes(project.id)} title={project.root}
      onClick={()=>setCollapsed(previous=>previous.includes(project.id)?previous.filter(id=>id!==project.id):[...previous,project.id])}>
      {collapsed.includes(project.id)?<ChevronRight/>:<ChevronDown/>}<FolderClosed/><span className="cut">{project.name}</span>
    </button><details className="workspace-inline-menu">
      <summary className="ico" aria-label={project.name+'选项'} title={project.name+'选项'}><Ellipsis aria-hidden="true"/></summary>
      <div className="workspace-menu-items" onClick={event=>{event.currentTarget.closest('details')!.open=false;}}>
        <button type="button" onClick={()=>openNew(project.id)}>在这里新建聊天</button>
        <a href={'#work-items/project/'+encodeURIComponent(project.id)}>查看工作区</a>
        <a href={'#files/'+encodeURIComponent(project.id)}>文件与版本</a>
      </div>
    </details></div>
    {!collapsed.includes(project.id)&&data.chats.filter(item=>item.project_id===project.id).map(item=><a className={'chatrow'+(item.id===view.chatId?' active':'')}
      key={item.id} href={workspaceHref(item.id,'group',view.side)} aria-current={item.id===view.chatId?'page':undefined}><MessageSquare/><span className="cut">{item.title}</span></a>)}
  </section>)}<a className="workspace-resource-row" href="#resources"><LibraryBig aria-hidden="true"/>资料空间</a></>;
  const activity=room?.pending?.run_id||room?.pending?.source?.run_id;
  const channelTasks=work.tasks.filter(item=>item.origin.channel===view.channel);
  const visibleSides:Side[]=split&&!view.taskId&&!showFiles?['chat','work']:[showFiles?focusedSide:view.side];
  function newTask(side:Side) {
    if(side==='chat')changeDraft({handoff:true,followup:''},side);
    else setTaskSetup(sideKey(side));
    inputs.current[side]?.focus();
  }
  function chooseMode(next:'chat'|'work'|'split') {
    setShowFiles(false);
    if(next==='split'){setSplit(true);if(view.taskId)location.hash=workspaceHref(view.chatId,view.channel,view.side);return;}
    setSplit(false);setFocusedSide(next);
    location.hash=workspaceHref(view.chatId,view.channel,next);
  }
  function exportChat() {
    const onWork=focusedSide==='work';
    const label=onWork?'Work':'Chat';
    const text=onWork?channelTasks.map(task=>'## '+task.title+'\n\n'+partnerName(task.partner_id)+' · '+task.file).join('\n\n'):
      timeline.map(item=>'## '+stampMessage(item.at,item.message?messageAuthor(item.message):'Workdesk')+'\n\n'+
        (item.message?item.message.text:item.receipt!.text)).join('\n\n');
    const filename=(chat?.title||'聊天')+' · '+label;
    const url=URL.createObjectURL(new Blob(['# '+filename+'\n\n'+text],{type:'text/markdown;charset=utf-8'}));
    const link=document.createElement('a');link.href=url;link.download=filename+'.md';link.click();
    window.setTimeout(()=>URL.revokeObjectURL(url),1000);
  }
  function stampMessage(at:number,author:string){
    return new Date(at*1000).toLocaleDateString('zh-CN')+' '+clock.format(at*1000)+' · '+author;
  }
  function openSide() {
    if(!chat)return;
    if(view.taskId)location.hash=workspaceHref(chat.id,view.channel,view.side);
    else setShowFiles(value=>!value);
  }
  function openOfficial(provider:string) {
    void act(async()=>{
      const response=await fetch('api/open-chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({provider})});
      if(!response.ok)throw Error((await response.json()).error||'网页聊天打开失败。');
    });
  }

  function pane(side:Side) {
    if(!chat)return null;
    const onWork=side==='work';
    const {entry,destination,followup,file,sha256,connection,confirmed,isWork}=workFields(side);
    const issue=focusedSide===side&&(actionError||readError||workError||room?.problem);
    const activeModel=isWork?connection?.member:mentions.length===1?mentions[0]:undefined;
    const modelSummary=activeModel?[modelName(activeModel.model),effortLabel(activeModel.effort)].join(' · '):
      !isWork&&mentions.length>1?mentions.length+' 位伙伴 · 模型与思考':'模型与思考';
    return <section key={side} id={side==='chat'?'workspace-width-target-split':undefined} className="pane" data-pane={side} aria-label={onWork?'Work 显示区':'Chat 显示区'}
      onFocusCapture={()=>setFocusedSide(side)} onPointerDownCapture={()=>setFocusedSide(side)}>
      <header className="panehead">
        {onWork?<span className="av work-avatar" aria-hidden="true"><ClipboardList/></span>:<WorkspaceAvatar provider={view.channel}/>}
        <div><h3>{onWork?'工作记录':roomName(view.channel)}</h3><div className="sub">{onWork?'任务执行与修改记录':view.channel==='group'?'8 位伙伴':'伙伴私聊'}</div></div>
        <div className="tail"><button type="button" className="trace" aria-haspopup="dialog" disabled={blocked} onClick={event=>openConfiguration(side,side,'session',event.currentTarget)}><Settings2/>会话设置</button>{onWork?<button type="button" className="chip" onClick={()=>newTask('work')}><Plus/>新任务</button>:
          messages.filter(message=>message.role==='assistant').length>=2&&<button type="button" className="chip" disabled={selected.length<2}
            onClick={()=>setComparison({key,ids:selected,open:!comparisonOpen})}>并排比较{selected.length>0?' '+selected.length:''}</button>}</div>
      </header>
      <div ref={element=>{viewport.current[side]=element;}} className="stream" role="log" aria-label={onWork?'Work 时间线':'Chat 时间线'}
        onScroll={event=>{const element=event.currentTarget;scrollPositions.current[destination]={
          top:element.scrollTop,bottom:element.scrollHeight-element.scrollTop-element.clientHeight<100,
        };}}>
        <div className="thread">
          {onWork?<>{channelTasks.map(item=><WorkCard key={item.id} work={item} chatId={chat.id}/>)}
            {!channelTasks.length&&<div className="empty"><ClipboardList/><strong>从一项委托开始</strong>
              <button type="button" className="secondary" onClick={()=>newTask('work')}>新建委托</button></div>}</>:
            <>{!room&&!readError&&<p role="status">正在读取聊天…</p>}
              {room&&!timeline.length&&<div className="empty"><MessagesSquare/><strong>{view.channel==='group'?'开始全员群聊':'与 '+roomName(view.channel)+' 开始聊天'}</strong>
                {view.channel==='group'&&<button type="button" className="secondary" onClick={event=>openConfiguration('chat','chat','turn',event.currentTarget)}>选择伙伴</button>}</div>}
              {timeline.map((item,index)=>{
                const date=day.format(item.at*1000);
                return <Fragment key={item.id}>
                  {(index===0||date!==day.format(timeline[index-1].at*1000))&&<div className="date">{date}</div>}
                  {item.message?<MessageCard message={item.message} view={view} focused={view.messageId===item.id} sourceSelection={view.selection}
                    selected={selected.includes(item.id)} onCompare={()=>toggleCompare(item.id)} onQuote={addQuote}/>:
                    <article className="task-receipt" data-work-receipt={item.receipt!.work_id}>
                      {timeElement(item.at)}<span>{partnerName(work.tasks.find(task=>task.id===item.receipt!.work_id)?.partner_id||'')} {item.receipt!.text}</span>
                      <a className="receipt-link" href={workspaceHref(chat.id,view.channel,'work',{kind:'task',id:item.receipt!.work_id})}>去 Work 查看<ArrowUpRight/></a>
                    </article>}
                </Fragment>;
              })}
              {room?.pending&&<section className="wd-chat-pending"><p role="status">{partnerName(room.pending.member.provider)} 正在回复</p>
                {activity&&<TurnActivity key={activity} runId={activity} active deferred/>}
                <button className="chip" type="button" disabled={blocked} onClick={stopReply}>停止本轮回复</button></section>}
            </>}
        </div>
      </div>
      {issue&&<div className="wd-chat-error" role="alert">{issue}{(readError||workError)&&<button className="chip" onClick={reload}>重新读取记录</button>}</div>}
      {focusedSide===side&&uncertain.map(item=><button className="chip" key={item.id} disabled={busy} onClick={()=>void check(item.id)}>核对原操作 · {item.id.slice(0,8)}</button>)}
      <form className="composer" aria-label={onWork?'Work 消息':'Chat 消息'} onSubmit={event=>submit(event,side)}>
        {entry.quotes.map(quote=><div className="quotechip" key={quoteKey(quote)}><QuoteIcon/><span className="cut">{quote.text}</span>
          <IconButton label="移除引用" onClick={()=>changeDraft({quotes:entry.quotes.filter(item=>quoteKey(item)!==quoteKey(quote))},side)}><X/></IconButton></div>)}
        <textarea value={entry.text} ref={element=>{inputs.current[side]=element;}} maxLength={16000} aria-label={isWork?'委托指令':'聊天消息'}
          rows={2} spellCheck={false} disabled={blocked}
          placeholder={isWork?'交代任务，或补充本轮修改要求…':view.channel==='group'?'给群聊发消息，输入 @ 选择伙伴…':'给 '+roomName(view.channel)+' 发消息…'}
          onChange={event=>changeDraft({text:event.target.value},side)}
          onKeyDown={event=>{if(event.key==='Enter'&&!event.shiftKey&&!event.nativeEvent.isComposing){event.preventDefault();event.currentTarget.form?.requestSubmit();}}}/>
        {isWork&&(entry.handoff||entry.text.trim()||taskSetup===destination||followup)&&<fieldset className="wd-chat-handoff" disabled={blocked}>
          <legend>{entry.handoff?'交给 Work':'工作委托'}</legend>
          <WorkOptions works={work.tasks} channel={view.channel} value={followup?.id||''} onChange={id=>selectFollowup(work.tasks.find(item=>item.id===id),side)}/>
          <MarkdownTarget key={destination+':'+(followup?.id||'new')} projectId={chat.project_id} file={file} fixed={!!followup}
            onFile={value=>changeDraft({file:value},side)} onVersion={hash=>setBaselines(previous=>{
              const current=previous[destination];
              return current?.file===file&&current.sha256===hash?previous:{...previous,[destination]:{file,sha256:hash}};
            })}/>
          {followup?<p>执行伙伴 · {roomName(followup.partner_id)} · 沿用原委托配置</p>:<label>执行伙伴
            <select aria-label="执行伙伴" value={connection?.connection.id||''} onChange={event=>{
              const choice=allChoices.find(item=>item.connection.id===event.target.value);
              changeDraft({configurations:{...entry.configurations,[workSlot]:choice?selectionFor(choice,'work'):undefined},fullConfirmation:undefined},side);
            }} required>
              <option value="">选择执行伙伴</option>
              {allChoices.map(choice=><option key={choice.connection.id} value={choice.connection.id}>{partnerName(choice.member.provider)} · {choice.label}</option>)}
            </select>
          </label>}
          <label><input type="checkbox" checked={entry.deliver} onChange={event=>changeDraft({deliver:event.target.checked},side)}/>完成本轮后交付任务</label>
          {!allChoices.length&&!followup&&<a href="#settings/partners">配置工作端连接</a>}
        </fieldset>}
        <div className="composebar">
          {!onWork&&!isWork&&<IconButton label="点名伙伴" onClick={event=>openConfiguration(side,'chat','turn',event.currentTarget)} aria-haspopup="dialog"><AtSign/></IconButton>}
          {!onWork&&!isWork&&mentions.map(member=><span className="trace" key={member.connection_id} title={allChoices.find(choice=>choice.connection.id===member.connection_id)?.label}>@{partnerName(member.provider)}</span>)}
          {!onWork&&<button type="button" className="trace" onClick={()=>changeDraft({handoff:!entry.handoff,followup:''},side)}>{entry.handoff?<MessageSquare/>:<ListPlus/>}{entry.handoff?'返回 Chat 发言':'交给 Work'}</button>}
          {onWork&&<><button type="button" className="trace" onClick={()=>newTask('work')}><FolderClosed aria-hidden="true"/>选择工作区文件</button>
            <a className="trace" href={'#projects/coordination/'+encodeURIComponent(chat.project_id)}><Users aria-hidden="true"/>协作分工</a></>}
          {!followup&&<button type="button" className="trace wd-turn-chip" aria-label="模型与思考" title={modelSummary} aria-haspopup="dialog" disabled={blocked}
            onClick={event=>openConfiguration(side,isWork?'work':'chat','turn',event.currentTarget)}><TurnSettingsLabel>{modelSummary}</TurnSettingsLabel><ChevronDown aria-hidden="true"/></button>}
          {isWork&&!followup&&<button type="button" className="trace wd-turn-chip" aria-label="操作权限" aria-haspopup="dialog" disabled={blocked}
            onClick={event=>openConfiguration(side,'work','turn',event.currentTarget,true)}><Shield aria-hidden="true"/>
            <span>{(connection&&availablePermissions(connection).find(mode=>mode.id===connection.value.access)?.name)||'操作权限'}</span></button>}
          <span className="spacer"/>
          <IconButton className="send" type="submit" label={isWork?followup?'发送后续指令':'发送委托':'发送消息'}
            disabled={blocked||!room||!entry.text.trim()||(isWork?!sha256||!followup&&(!connection||!confirmed):!!room.pending||!!missingMention||privateNeedsConnection)}><ArrowUp/></IconButton>
        </div>
        {isWork&&!followup&&!confirmed&&<p className="sub" role="status">请打开操作权限，确认本轮的完全访问权限。</p>}
        {!isWork&&missingMention&&<p className="sub" role="status">{members(missingMention).length?'请选择 '+partnerName(missingMention)+' 的回复连接。':partnerName(missingMention)+' 当前无可用连接。'}</p>}
        {!isWork&&privateNeedsConnection&&!!members(view.channel).length&&<button type="button" className="trace" onClick={event=>openConfiguration(side,'chat','turn',event.currentTarget)}>选择回复连接</button>}
        {!isWork&&privateNeedsConnection&&!members(view.channel).length&&<a className="trace" href={'#settings/partners/'+encodeURIComponent(view.channel)}>连接 {roomName(view.channel)}</a>}
      </form>
      <div className="comp-foot"><HardDrive/>正式工作区　·　Enter 发送　Shift + Enter 换行</div>
    </section>;
  }

  return <WorkspaceFrame view={view} mode={split?'split':view.side} onModeChange={chooseMode} folder={project?.root} navigation={navigation} chats={data?.chats}
    projects={data?.projects} localRecordsBytes={data?.records_bytes}
    onNewChat={()=>openNew()} onRegisterWorkspace={()=>{setActionError('');register.current?.showModal();}}>
    {configuration&&<WorkspaceTurnConfig side={configuration.logical} grouped={view.channel==='group'}
      partners={view.channel==='group'?partnerIds:[view.channel]} initialScope={configuration.scope} focusPermission={configuration.focusPermission}
      current={configuration.logical==='work'?workFields(configuration.side).connection?.member.provider:undefined}
      recipients={configuration.logical==='chat'?requestedPartners:[]} choices={allChoices}
      turn={(drafts[sideKey(configuration.side)]||emptyDraft).configurations} session={sessionFor(configuration.logical)}
      confirmation={drafts[sideKey(configuration.side)]?.fullConfirmation} defaultChoice={defaultConnection}
      onCancel={closeConfiguration} onSave={saveConfiguration}/>}
    <InitialChat key={view.chatId} data={data} onCreate={create} busy={busy}
      pending={uncertain.filter(item=>item.kind==='workspace-chat.create').map(item=>item.id)} check={id=>void check(id)} error={actionError}/>
    <dialog className="wd-chat-new" ref={register} aria-label="新建工作区">
      <form onSubmit={registerProject}>
        <header><h2>新建工作区</h2><IconButton label="关闭新建工作区" onClick={()=>register.current?.close()}><X/></IconButton></header>
        <label>工作区名称<input value={projectName} onChange={event=>setProjectName(event.target.value)} maxLength={100} required/></label>
        <label>工作区目录<input value={directory} onChange={event=>setDirectory(event.target.value)} placeholder="本机已有文件夹的完整路径" required/></label>
        <button type="button" className="secondary" onClick={()=>void pickDirectory()} disabled={picking||blocked}>选择本机文件夹</button>
        {actionError&&<p role="alert">{actionError}</p>}
        {uncertain.filter(item=>item.kind==='project.create').map(item=><button key={item.id} type="button" className="chip" onClick={()=>void check(item.id)}>核对原操作</button>)}
        <button type="submit" className="primary" disabled={blocked||picking}>登记工作区</button>
      </form>
    </dialog>
    {!chat?<section className="wd-chat-home empty">
      <MessagesSquare aria-hidden="true" size={34}/><h1>协作工作台</h1>
      {readError?<p role="alert">{readError} <button className="chip" onClick={reload}>重新读取</button></p>:
        !data?<p role="status">正在读取工作区…</p>:view.chatId?<p role="status">正在读取聊天…</p>:<p>{data.projects.length?'选择工作区并创建聊天。':'先登记一个工作区。'}</p>}
      {data?.projects.length?<button className="primary" onClick={()=>openNew()}>新聊天</button>:
        data&&<button className="primary" onClick={()=>register.current?.showModal()}>新建工作区</button>}
    </section>:<>
      <header className="mainhead">
        <div className="crumb"><FolderClosed/><span className="cut">{project?.name}</span><ChevronRight/><h1 className="cut">{chat.title}</h1></div>
        <div className="tools" role="group" aria-label="工作台功能栏" ref={peerToggle}>
          <IconButton label="伙伴与群聊" className={showPeers?'on':''} aria-expanded={showPeers} onClick={()=>setShowPeers(value=>!value)}><Users/></IconButton>
          <IconButton label="整理需求并发送任务" onClick={()=>newTask(split?focusedSide:view.side)}><ListPlus/></IconButton>
          <IconButton label="会话摘要" className="extra" onClick={()=>summary.current?.showModal()}><ScrollText/></IconButton>
          <IconButton label="导出当前对话" className="extra" disabled={focusedSide==='work'?!channelTasks.length:!timeline.length} onClick={exportChat}><Download/></IconButton>
          <IconButton label="Chat 与 Work 左右分栏" className={split?'on':''} aria-pressed={split} onClick={()=>setSplit(value=>!value)}><Columns2/></IconButton>
          <IconButton label="展开或收起工作侧栏" className={view.taskId||showFiles?'on':''} aria-expanded={!!view.taskId||showFiles} onClick={openSide}><PanelRight/></IconButton>
          <details className="workspace-inline-menu">
            <summary className="ico" aria-label="当前聊天更多操作" title="当前聊天更多操作"><Ellipsis aria-hidden="true"/></summary>
            <div className="workspace-menu-items">
              <a href="#records">工作与记录</a>
              <a href={'#files/'+encodeURIComponent(chat.project_id)}>查看工作区文件</a>
              <a href="#settings/partners">伙伴连接</a>
            </div>
          </details>
        </div>
      </header>
      <dialog className="wd-chat-new" ref={summary} aria-label="会话摘要">
        <header><h2>会话摘要</h2><IconButton label="关闭会话摘要" onClick={()=>summary.current?.close()}><X/></IconButton></header>
        <div className="workspace-summary-body">
          <p>{roomName(view.channel)} · {messages.length} 条 Chat 消息 · {channelTasks.length} 条 Work 记录</p>
          {messages.filter(message=>message.role==='user').slice(-3).map(message=><div className="detailbox" key={message.id}><small>{stampMessage(message.at,'你')}</small><p>{message.text}</p></div>)}
          {channelTasks.map(task=><a className="chip" key={task.id} href={workspaceHref(chat.id,view.channel,'work',{kind:'task',id:task.id})}
            onClick={()=>summary.current?.close()}>{task.title}<ArrowUpRight aria-hidden="true"/></a>)}
        </div>
      </dialog>
      <div className="content">
        <nav id="workspace-width-target-partners" className={'partners'+(!showPeers?' hid':'')} aria-label="伙伴与群聊">
          <div className="head"><h2>伙伴与群聊</h2><IconButton label="收起伙伴栏" onClick={()=>{
            setShowPeers(false);peerToggle.current?.querySelector('button')?.focus();
          }}><PanelLeftClose/></IconButton></div>
          <div className="peers">
            {['group',...partnerIds].map(provider=>{
              const current=view.channel===provider;
              const name=roomName(provider);
              return <Fragment key={provider}>{provider===partnerIds[0]&&<div className="label">私聊</div>}
                <a className={'peer'+(current?' on':'')} href={workspaceHref(chat.id,provider,view.side)} aria-current={current?'page':undefined}
                  title={provider==='group'?name:'与 '+name+' 私聊 · '+(members(provider).length?'连接可用':'当前无可用连接')}>
                  <WorkspaceAvatar provider={provider}/><span className="nm">{name}</span>{provider==='group'&&<small>8 人</small>}
                </a></Fragment>;
            })}
          </div>
          <div className="partnerfoot"><details className="wd-chat-official"><summary><Globe2/><span>官方网页聊天</span></summary>
            {['codex','deepseek','qwen'].map(provider=><button type="button" className="chip" key={provider} onClick={()=>openOfficial(provider)}>{partnerName(provider)}</button>)}
          </details></div>
        </nav>
        <WorkspacePaneBoundary pane="partners"/>
        <div className={'panes'+(visibleSides.length===2?' split':'')+(view.taskId||showFiles?' with-inspector':'')}>
          {comparisonOpen&&selected.length>=2&&!view.taskId&&!showFiles&&(split||view.side==='chat')?
            <CandidateCompare messages={messages.filter(item=>selected.includes(item.id))} view={view}
              onQuote={quote=>{addQuote(quote);setComparison({key,ids:selected,open:false});}} onClose={()=>setComparison({key,ids:selected,open:false})}/>:
            visibleSides.map(side=><Fragment key={side}>{pane(side)}{side==='chat'&&visibleSides.length===2&&<WorkspacePaneBoundary pane="split"/>}</Fragment>)}
          {view.taskId&&<WorkInspector key={view.taskId} id={view.taskId} view={view} refreshKey={String(workRevision)+':'+revision} onRefresh={reload}
            onClose={openSide} onFollowup={task=>{selectFollowup(task,'work');location.hash=workspaceHref(chat.id,view.channel,'work');}}/>}
          {!view.taskId&&showFiles&&<WorkspaceFileSidebar key={chat.project_id} project={chat.project_id} onClose={()=>setShowFiles(false)}/>}
        </div>
      </div>
    </>}
  </WorkspaceFrame>;
}
