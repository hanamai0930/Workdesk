import { CreditIssueLinks } from '../core/api-credit-issue';
import {takePlan,type PlanRow} from '../core/task-plans';
import {discussionLead,PlanChooser,SelectedPlan,type PlanSelection} from './workspace-plan';
import {Handoff} from './workspace-handoff';
import {WorkspaceControls} from './workspace-controls';
import {TeamActions,TeamReply,TeamRequest} from './workspace-partner-stream';
import {useReceiptStyle} from './workspace-receipt-preference';
import {DeliveryReceipt} from './workspace-delivery-receipt';
import {DeliveryReader} from './workspace-delivery-preview';
import {Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type ButtonHTMLAttributes, type FormEvent, type ReactNode} from 'react';
import {ArrowUp, ArrowUpRight, AtSign, ChevronDown, ChevronRight, ClipboardList, CodeXml, Columns2, Download, Ellipsis, FileText, FolderClosed, Globe2, LibraryBig, ListPlus, MessagesSquare, MessageSquare, PanelLeftClose, PanelRight, Plus, Quote as QuoteIcon, ScrollText, Settings2, Shield, Text, TextQuote, Users, X} from 'lucide-react';
import {Button} from '../components/ui/button';
import {OutputImages} from '../components/output-images';
import {hasReplyMarkdown,replySelection,WorkspaceReplyMarkdown} from './workspace-reply-markdown';
import {coreClient,CoreRequestError} from '../core/client';
import {PlanNotices} from './plan-notices';
import {draftHref,invitationScope,projectArchived,reviewPending,restrictedMessage,type WorkspaceChat,type Room,type ReplyActivity} from './workspace-chat-data';
import {useWorkspaceQuota,PartnerQuota,QuotaHint} from './workspace-quota';
import {useInstalledPartners} from './installed-partners';
import {connectionName,modelName,partnerIds as supportedPartners,partnerName as officialName,partnerDisplayName as partnerName} from '../lib/partner-labels';
import {chatAddresses,continuingPartner,delegationLabel,parseWorkspaceMentions,retainWorkspaceMentions,stageLabel} from './workspace-mentions';
import {TurnActivity} from './turn-activity';
import {WorkActivity} from './workspace-progress';
import {availablePermissions, choices, confirmedAccess, effectiveTurn, effortLabel, messageAuthor, quoteFromSelection, quoteKey, quoteRange, quoteWire, readSessionTurn, roomName, selectedTurn, selectionFor, partnerAccess, workspaceHref, workState, type AccessConfirmations, type Choice, type CapturedQuote, type ChatRead, type DecisionProof, type DecisionRead, type DecisionScope, type DecisionSource, type Message, type Project, type Side, type TurnSelections, type View, type Work, type WorkDetail, type TeamWork, type WorkRead, type WorkspaceDecision} from './workspace-chat-data';
import {WorkspaceWorkTargets, QuoteList, MessageScope, WorkCard, WorkInspector, workSubject,type FileTarget} from './workspace-work-panel';
import {WorkspaceAvatar} from './workspace-avatar';
import {WorkspaceComposerInput,type ComposerHandle} from './workspace-completion';
import {composerUnits,type ComposerEdit,type ComposerUnit} from './workspace-units';
import {WorkspacePicker,attachmentBytes,chatFileDrop,checkAttachments,objectWire,prepareAttachments,projectCopy,streamAttachments,type AttachmentProgress,type LocalAttachment,type PickerAction} from './workspace-picker';
import {cancelUpload,fileSize} from '../components/file-transfer';
import {WorkspaceProjectPicker} from './workspace-project-picker';
import {WorkspaceNavigation} from './workspace-navigation';
import {hasOverview,WorkspaceProjectOverview} from './workspace-project-overview';
import {WorkspaceFrame,WorkspacePaneBoundary} from './workspace-frame';
import {WorkspaceLocationDialog,type ChatCreation,type LocationDialog,type LocationInput,type MigrationInput} from './workspace-location-dialogs';
import {WorkspaceFileSidebar,type WorkspaceObjectReference} from './workspace-file-sidebar';
import {ChatAttachments,DraftFileBadge,DraftFileName} from './workspace-attachments';
import {PriorDeliveries} from './workspace-prior-deliveries';
import {OptionalMethods,type WorkspaceMethod} from './workspace-methods';
import {WorkspaceOriginals} from './workspace-originals';
import {WorkspaceApprovals,WorkspaceCollaboration,autonomousRequest,type AutonomousChoice,type AutonomousContext,type CollaborationHandle} from './workspace-collaboration';
import {WorkspaceRunSupplement,SupplementQueue} from './workspace-run-supplement';
import {WorkspaceTurnConfig,TurnSettingsLabel,workSlot,type TurnPanel} from './workspace-turn-config';
import {ComputerWindowPicker,type ComputerWindow} from './computer-window-picker';
import {transferWorkspaceRequest} from './maintenance-handoff';
import {revisionForChatSend,useChatSend} from './workspace-chat-send';
import {useWorkspaceCatalog} from './workspace-catalog';
import './workspace-chat.css';

type ReplyMode='parallel'|'relay'|'discussion';
type Draft = {plan?:PlanSelection;deliverySource?:string;autonomous?:AutonomousChoice;discussionOnly?:boolean;memoryScope?:'pair'|'forbidden';localFiles:LocalAttachment[];units?:ComposerUnit[];noteOnly?:boolean;selectPrior?:number;team?:TeamWork; text:string; title?:string; quotes:CapturedQuote[]; objects:WorkspaceObjectReference[]; method?:WorkspaceMethod; mode:ReplyMode; discussionRounds?:number; recipients:string[]; configurations:TurnSelections; files:string[]; fullConfirmation?:AccessConfirmations; computerWindow?:ComputerWindow; windowOnly?:boolean; followup:string; basedOn?:string; currentBase?:FileTarget; deliver:boolean; handoff:boolean};
const emptyDraft:Draft={localFiles:[],text:'',quotes:[],objects:[],mode:'parallel',recipients:[],configurations:{},files:[],followup:'',deliver:true,handoff:false};
type AnswerDraft={id:string;text:string};
type ComposerState={
  scope:string; intendedProject:string|null; draftChannel:string; drafts:Record<string,Draft>;
  answerDrafts:Record<string,AnswerDraft|undefined>; baselines:Record<string,FileTarget[]>;
  sessionOverrides:Record<string,TurnSelections>;
};
// Leaving the workspace unmounts it. Keep unsent edits only in this window,
// without keeping polling alive or writing message/file contents to storage.
let parked:ComposerState|undefined;
function composerScope(){
  const owner=coreClient.identity();
  return owner&&JSON.stringify([owner.instance_id,owner.data_root,owner.process_instance]);
}
const teamInstruction='请接续完成原委托，核对已有成果和复核意见，补齐剩余工作。';
const teamTitle=(team:TeamWork)=>('接续 · '+team.title).slice(0,120);
const noWork:WorkRead={tasks:[],receipts:[]};

const errText=(error:unknown)=>error instanceof Error?error.message:String(error);
const roomOwner=(view:View)=>'workspace-chat:'+view.chatId+':'+view.channel;
const workOwner=(view:View)=>'workspace-work:'+view.chatId;
const decisionOwner=(view:View)=>'workspace-decisions:'+view.chatId;
const draftKey=(view:View)=>view.chatId?roomOwner(view)+':'+view.side:'workspace-chat:draft:'+view.side;
const literalName=(text:string)=>text.replace(/[.*+?^$()|[\]{}\\]/g,'\\$&');
const clock = new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false});
const day = new Intl.DateTimeFormat('zh-CN',{month:'long',day:'numeric',weekday:'long'});
const timeElement=(at:number)=><time dateTime={new Date(at*1000).toISOString()}>{clock.format(at*1000)}</time>;
const decisionScopes:Record<DecisionScope,string>={project:'整个工作区',chat:'当前聊天',work:'指定任务'};
type DecisionEditor = {source:DecisionSource;title:string;text:string;scope:DecisionScope;replacement?:WorkspaceDecision};

function DecisionSourceLink({source,onOpen}:{source:DecisionSource;onOpen?:()=>void}) {
  return source.available!==false&&source.href?.startsWith('#workspace/')?
    <a href={source.href} onClick={onOpen}>查看原文</a>:<small>原文当前不可访问</small>;
}

function TaskScopePicker({label,items,value,emptyLabel,disabled,onChange}:{
  label:string;items:Work[];value:string;emptyLabel:string;disabled?:boolean;onChange:(id:string)=>void;
}) {
  const [expanded,setExpanded]=useState(false);
  const trigger=useRef<HTMLButtonElement>(null);
  const selected=items.find(item=>item.id===value);
  function compact(title:string) {
    const chars=Array.from(title);
    return chars.length<=52?title:chars.slice(0,34).join('').trimEnd()+'…'+chars.slice(-14).join('').trimStart();
  }
  const choices=expanded?[{id:'',title:emptyLabel},...items].map(item=>({...item,short:compact(item.title)})):[];
  const counts=new Map<string,number>();
  for(const choice of choices)counts.set(choice.short,(counts.get(choice.short)||0)+1);
  useEffect(()=>{
    if(!expanded)return;
    const dialog=trigger.current?.closest('dialog');
    const reset=()=>setExpanded(false);
    dialog?.addEventListener('close',reset);
    return ()=>dialog?.removeEventListener('close',reset);
  },[expanded]);
  function close() {setExpanded(false);trigger.current?.focus();}
  return <div className="wd-task-picker" onKeyDown={event=>{
    if(expanded&&event.key==='Escape'){event.preventDefault();event.stopPropagation();close();}
  }}>
    <span>{label}</span>
    <button type="button" className="wd-task-choice" ref={trigger} disabled={disabled} aria-label={label}
      title={selected?.title} aria-expanded={expanded} onClick={()=>setExpanded(!expanded)}>
      <span>{selected?.title||(value?'当前任务':emptyLabel)}</span><ChevronDown size={15} aria-hidden="true"/>
    </button>
    {expanded&&<div className="wd-task-candidates" role="group" aria-label={label}>
      {choices.map(item=>{
        const suffix=item.id&&(counts.get(item.short)||0)>1?' · '+item.id.slice(-8):'';
        return <button type="button" key={item.id} disabled={disabled} title={item.title}
          aria-label={item.title+suffix} aria-pressed={item.id===value} onClick={()=>{onChange(item.id);close();}}>
          <span>{item.short}{suffix}</span>{item.id===value&&<span aria-hidden="true">✓</span>}
        </button>;
      })}
    </div>}
  </div>;
}

function DecisionSnapshot({decision,onOpen}:{decision:DecisionProof;onOpen:()=>void}) {
  return <>
    <p><strong>{decision.title}</strong> · {decisionScopes[decision.scope]} · 第 {decision.revision} 版</p>
    <p className="wd-chat-message-text">{decision.text}</p>
    <DecisionSourceLink source={decision.source} onOpen={onOpen}/>
  </>;
}

function IconButton({label,children,className='',type='button',...props}:ButtonHTMLAttributes<HTMLButtonElement>&{label:string;children:ReactNode}) {
  return <button {...props} type={type} aria-label={label} title={label} className={'ico '+className}>{children}</button>;
}

// Rounded outlines on the same 20-unit grid keep the small actions equally legible.
const messagePaths={
  copy:'M6.6 6.6V5.2A3 3 0 0 1 9.6 2.2h5.2a3 3 0 0 1 3 3v5.2a3 3 0 0 1-3 3h-1.4 M5.2 6.6h5.2a3 3 0 0 1 3 3v5.2a3 3 0 0 1-3 3H5.2a3 3 0 0 1-3-3V9.6a3 3 0 0 1 3-3Z',
  quote:'M5 15.5Q2.1 14.6 2.1 11V7.7Q2.1 3 7 3h6q4.9 0 4.9 4.7v3.1q0 4.7-4.9 4.7H9.7l-3.8 2.2q-.9.5-.9-.6Z M8.35 7.35q.3 2.1-1.3 3.5m5.6-3.5q.3 2.1-1.3 3.5',
  book:'M10 5.1Q6.9 3 3.3 3.7 2 4 2 5.3v9.2q0 1.4 1.4 1.2 3.6-.6 6.6 1.3 3-1.9 6.6-1.3 1.4.2 1.4-1.2V5.3q0-1.3-1.3-1.6Q13.1 3 10 5.1V17',
  decision:'M4.2 6q0-3.6 3.6-3.6h4.4q3.6 0 3.6 3.6v10.3q0 1.9-1.7.9l-3.3-2q-.8-.5-1.6 0l-3.3 2q-1.7 1-1.7-.9Z M7.6 8.5l1.7 1.7 3.3-3.4',
  compare:'M6 3h8q3.6 0 3.6 3.6v6.8Q17.6 17 14 17H6q-3.6 0-3.6-3.6V6.6Q2.4 3 6 3ZM10 3v14',
};
function MessageIcon({name}:{name:keyof typeof messagePaths}){
  return <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round"
    strokeLinejoin="round" aria-hidden="true"><path d={messagePaths[name]}/></svg>;
}

type SelectedAnswer = {option:number}|{text:string}|'compose';
function ReplyElapsed({since}:{since:number}) {
  const elapsed=()=>Math.max(0,Math.floor(Date.now()/1000-since));
  const [seconds,setSeconds]=useState(elapsed);
  useEffect(()=>{
    const timer=setInterval(()=>setSeconds(elapsed()),1000);
    return ()=>clearInterval(timer);
  },[since]);
  return <small aria-live="off"> · 已用 {seconds>=60?Math.floor(seconds/60)+' 分 ':''}{seconds%60} 秒</small>;
}

function replyCitations(message:Message,local?:ReadonlySet<string>){
  const links=new Map<string,string>();
  if(message.role!=='assistant'||!message.source)return links;
  const text=message.text;
  for(const {href} of message.source.knowledge_references||[]){
    if(href&&/^#resources\/item\/[a-zA-Z0-9_-]+$/.test(href)&&text.includes(href))links.set(href,'查看知识原文');
  }
  for(const item of message.source.context_sources||[]){
    if(item.message_id&&text.includes(item.message_id)&&item.href===workspaceHref(item.location.chat_id,item.location.channel,item.location.side,
      {kind:'message',id:item.message_id}))links.set(item.href,'查看引用原话');
  }
  if(local&&text.includes('#workspace/')){
    for(const [href] of text.matchAll(/#workspace\/[\w-]+\/[\w-]+\/chat\/message\/[\w-]+/g)){
      if(local.has(href))links.set(href,'查看原消息');
    }
  }
  return links;
}

function MessageCard({message,view,local,selected,focused,sourceSelection,onCompare,onQuote,onDecision,onChoose,detached,onFolder,onRefresh,disabled}:{onRefresh?:()=>void;disabled?:boolean;onFolder?:(folder:string)=>void;message:Message;view:View;local?:ReadonlySet<string>;selected:boolean;focused:boolean;sourceSelection?:View['selection'];onCompare?:()=>void;onQuote:(quote:CapturedQuote)=>void;onDecision?:(source:DecisionSource,prefill?:string)=>void;onChoose?:(answer:SelectedAnswer)=>void;detached?:boolean}) {
  const content=useRef<HTMLParagraphElement>(null);
  const issue=useRef<HTMLDivElement>(null);
  const [issueHidden,setIssueHidden]=useState(false);
  const [selection,setSelection]=useState<CapturedQuote>();
  const [showSource,setShowSource]=useState(false);
  const [showReferences,setShowReferences]=useState(false);
  const [invalidSelection,setInvalidSelection]=useState(false);
  const [copyStatus,setCopyStatus]=useState('');
  const [managing,setManaging]=useState(false);
  async function manage(){
    setManaging(true);setCopyStatus('');
    try{
      const {startManagementRequest}=await import('./management');
      await startManagementRequest(message.text);
    }catch(error){setCopyStatus(errText(error));}
    finally{setManaging(false);}
  }
  const messageSide=message.location?.side||'chat';
  const captureQuote=(quote:CapturedQuote)=>onQuote({...quote,chat_id:view.chatId,channel:view.channel,side:messageSide});
  function updateSelection(){if(content.current)setSelection(quoteFromSelection(content.current,message));}
  const author=message.sent_by?partnerName(message.sent_by.partner)+' 代发':messageAuthor(message);
  const mine=message.role==='user';
  const shareable=!restrictedMessage(message);
  const citations=useMemo(()=>shareable&&!detached?replyCitations(message,local):undefined,[message,shareable,detached,local]);
  const canManage=shareable&&mine&&!detached&&messageSide==='chat';
  const canSave=shareable&&!detached&&!!message.text_sha256&&['user','assistant'].includes(message.role);
  const canDecide=shareable&&!!onDecision&&messageSide==='chat'&&!!message.text_sha256&&['user','assistant'].includes(message.role);
  const spans=message.memory_privacy?.spans;
  const canQuoteSelection=selection&&(shareable||(!reviewPending(message)&&!!spans?.length&&
    !spans.some(span=>span.start<selection.end&&span.end>selection.start)));
  let original:React.ReactNode=message.text;
  if(focused&&sourceSelection?.revision===message.revision&&
    (!sourceSelection.text_sha256||sourceSelection.text_sha256===message.text_sha256)){
    const {start,end}=sourceSelection;
    const points=[...message.text];
    if(start<end&&start>=0&&end<=points.length)original=<>{points.slice(0,start).join('')}<mark>{points.slice(start,end).join('')}</mark>{points.slice(end).join('')}</>;
  }
  const fileVersion=message.chat_files_version||(message.handoff?.directory&&message.handoff.version);
  const linked=!!(fileVersion&&message.location?.chat_id);
  const receipts=<WorkspaceControls controls={message.controls} chatId={view.chatId} channel={view.channel} onRefresh={onRefresh} disabled={disabled}/>;
  const showReceiptsFirst=message.controls?.some(row=>['failed','expired','unsent'].includes(row.state));
  const hasIssue=!!(message.control_notice||showReceiptsFirst);
  // Long answers can land at the end of the thread, below the actual result.
  useEffect(()=>{
    if(!hasIssue||!issue.current)return;
    const observer=new IntersectionObserver(([entry])=>setIssueHidden(!entry.isIntersecting));
    observer.observe(issue.current);
    return ()=>observer.disconnect();
  },[hasIssue]);
  const formatted=message.role==='assistant'&&(linked||hasReplyMarkdown(message.text));
  const renderMarkdown=formatted&&!showSource&&original===message.text;
  function selectRendered(element:HTMLElement){
    const quote=replySelection(element,message);
    setSelection(quote);
    setInvalidSelection(!quote&&!!window.getSelection()?.toString().trim());
    setCopyStatus('');
  }
  const body=renderMarkdown?<div className="wd-chat-message-text wd-safe-markdown" data-safe-markdown tabIndex={0}
        aria-label={author+'的原文'} onPointerUp={event=>selectRendered(event.currentTarget)} onKeyUp={event=>selectRendered(event.currentTarget)}>
        <WorkspaceReplyMarkdown text={message.text} citations={citations}/>
      </div>:<p ref={content} className="wd-chat-message-text" tabIndex={0} aria-label={author+'的原文'} onPointerUp={updateSelection} onKeyUp={updateSelection}>{original}</p>;
  return <article id={detached?undefined:'workspace-message-'+message.id} className={'msg'+(mine?' mine':'')+(selected?' sel':'')} data-role={message.role} data-focused={focused||undefined}>
    {!mine&&<WorkspaceAvatar provider={message.member?.provider||''}/>}
    <div className="body">
      <div className="meta"><b>{author}</b>{timeElement(message.at)}{message.source?.discussion_round&&<small>讨论第 {message.source.discussion_round} 轮</small>}
        {message.sent_by?.href?.startsWith('#workspace/')&&<a className="receipt-link" href={message.sent_by.href}>原委托</a>}
        {mine&&<MessageScope message={message}/>}
      </div>
      {message.source?.run_id&&<TurnActivity runId={message.source.run_id} active={false} deferred hasAgents={message.source.has_subagents}/>}
      {!!message.quotes?.length&&<QuoteList quotes={message.quotes} view={view}/>}
      {!!message.object_references?.length&&<ChatAttachments objects={message.object_references}/>}
      {!!message.mentions?.length&&<div className="wd-chat-mentions" aria-label="本条点名">{message.mentions.map(member=><span key={member.connection_id}>@{partnerName(member.provider)} · {modelName(member.model)} · {member.api_reason?'API':effortLabel(member.effort)+(member.tier==='fast'?' · 快速':'')}</span>)}</div>}
      {message.delegation&&<small className="wd-delegation-history">{delegationLabel(message.delegation)}</small>}
      {message.handoff&&<small className="wd-delegation-history">
        {message.handoff.status==='done'&&message.handoff.stage==='assign'?'独立完成':stageLabel[message.handoff.stage]} · {
          message.handoff.adopted?'已按你的选择交接':({done:'已提交结果',blocked:'交接暂停',pending:'待交接',cancelled:'已取消',handoff:'已交接'})[message.handoff.status]}
        {message.handoff.problem&&<span>{message.handoff.problem}</span>}
        {message.handoff.targets&&<span> → {message.handoff.targets.map(partnerName).join('、')}</span>}
        {message.handoff.brief&&<details><summary>查看交接内容</summary>{message.handoff.brief}</details>}
        {message.handoff.directory&&<span title="本步工作目录">{message.handoff.count} 个文件 · {
          onFolder?<button type="button" className="receipt-link wd-open-handoff" title={message.handoff.directory}
            onClick={()=>onFolder(message.handoff!.directory!)}><FolderClosed/>{'查看工作目录'}</button>:'工作目录'}</span>}
      </small>}
      {message.receipt_recovered&&<small role="status">已找回原工作端的完成回执，未重复发送。</small>}
      {message.arrangement_retry&&<small role="status">{message.arrangement_retry==='automatic'?'按授权自动重试':'按你的要求重新安排'} · 仅一次</small>}
      {message.boundary_warning&&message.boundary_warning!==message.handoff?.problem&&
        <p className="wd-action-request" role="note">{message.boundary_warning}</p>}
      {!!message.source?.supplements?.length&&<details className="wd-action-request">
        <summary>本轮工作端已收到的补充 · {message.source.supplements.length}</summary>
        {message.source.supplements.map(item=><p key={item.id}>{timeElement(item.at)} {item.text}</p>)}
      </details>}
      {message.forwarded&&<small className="sub">{message.forwarded==='immediate'?'已请求立即转达，接收情况见原执行过程。':'已转达给群聊负责人。'}</small>}
      {message.member?.api_reason&&<small className="sub">{message.member.api_reason}，本轮由 {author} API 回复，按用量计费。</small>}
      {hasIssue&&<div ref={issue} tabIndex={-1}>
        {message.control_notice&&<div role="status" className="wd-control-notice">
          <strong>Workdesk · 有操作未办理</strong><span>{message.control_notice}</span>
        </div>}
        {showReceiptsFirst&&receipts}
      </div>}
      {linked?<Handoff key={message.id+fileVersion} message={message}>{body}</Handoff>:message.text&&body}
      {citations&&Array.from(citations,([href,label])=>!message.text.includes(']('+href+')')&&
        <a className="receipt-link" key={href} href={href}>{label}</a>)}
      {!showReceiptsFirst&&receipts}
      {message.choice&&<section className="detailbox" aria-label="需要你决定">
        {message.choice.question!==message.text&&<p><strong>{message.choice.question}</strong></p>}
        {message.choice.answer_id?<a href={workspaceHref(view.chatId,view.channel,messageSide,{kind:'message',id:message.choice.answer_id})}>查看已作出的选择</a>:
          <><ul>{message.choice.options.map((item,index)=><li key={item.label}>
            <button className="chip" type="button" disabled={!onChoose} onClick={()=>onChoose?.({option:index})}>{item.label}</button> {item.detail}
          </li>)}</ul><button type="button" className="trace" disabled={!onChoose} onClick={()=>onChoose?.('compose')}>在对话中回答</button></>}
      </section>}
      <OutputImages images={message.output_images} quote={message.text&&!detached&&shareable?()=>captureQuote(quoteRange(message)):undefined}/>
      <div className="actions">
        {hasIssue&&issueHidden&&<button type="button" className="receipt-link" onClick={()=>{
          issue.current?.focus({preventScroll:true});
          issue.current?.scrollIntoView({block:'center',behavior:'instant'});
        }}>查看未办理原因 ↑</button>}
        {!!message.text&&<>
          <IconButton label="复制消息" onClick={()=>{
            if(!navigator.clipboard){setCopyStatus('无法复制消息');return;}
            void navigator.clipboard.writeText(message.text).then(()=>setCopyStatus('已复制'),()=>setCopyStatus('无法复制消息'));
          }}><MessageIcon name="copy"/></IconButton>
          {formatted&&original===message.text&&<IconButton label={showSource?'查看排版':'查看 Markdown 原文'} onClick={()=>{
            setSelection(undefined);setInvalidSelection(false);setCopyStatus('');setShowSource(!showSource);
          }}>{showSource?<Text/>:<CodeXml/>}</IconButton>}
          {shareable&&<IconButton label="引用整条消息" onClick={()=>captureQuote(quoteRange(message))}><MessageIcon name="quote"/></IconButton>}
          {(canManage||canSave||canDecide)&&<details className="wd-message-more"
            onBlur={event=>{if(!event.currentTarget.contains(event.relatedTarget))event.currentTarget.open=false;}}
            onKeyDown={event=>{if(event.key==='Escape'){event.currentTarget.open=false;event.currentTarget.querySelector('summary')?.focus();}}}>
            <summary aria-label="更多消息操作" title="更多消息操作"><Ellipsis/></summary>
            <div onClick={event=>{event.currentTarget.closest('details')!.open=false;}}>
              {canManage&&<button type="button" disabled={managing} onClick={()=>void manage()}><Settings2/>作为管理请求</button>}
              {canSave&&<button type="button" disabled={renderMarkdown&&invalidSelection} onClick={()=>{
              location.hash='#resources/knowledge?'+new URLSearchParams({
                chat_id:view.chatId,channel:view.channel,message_id:message.id,revision:String(message.revision),
                ...(selection?{start:String(selection.start),end:String(selection.end),text_sha256:selection.text_sha256}:{}),
              });
              }}><MessageIcon name="book"/>{selection?'选段收录到知识库':'收录到知识库'}</button>}
              {canDecide&&onDecision&&message.text_sha256&&<button type="button" onClick={()=>onDecision({
            chat_id:view.chatId,channel:view.channel,side:'chat',message_id:message.id,revision:message.revision,text_sha256:message.text_sha256,
            href:workspaceHref(view.chatId,view.channel,'chat',{kind:'message',id:message.id}),text:message.text,
              },selection?.text)}><MessageIcon name="decision"/>设为约定</button>}
            </div>
          </details>}
        </>}
        {renderMarkdown&&invalidSelection&&<small role="status">请切换到原文后选取这一段。</small>}
        {selection&&canQuoteSelection&&<IconButton label="引用选段" onClick={()=>{captureQuote(selection);setSelection(undefined);}}><TextQuote/></IconButton>}
        {onCompare&&message.role==='assistant'&&!!message.text&&<IconButton label={selected?'取消选择此回复':'选作比较'} className="wd-compare-pick" aria-pressed={selected} onClick={onCompare}>
          <MessageIcon name="compare"/>{selected?'已选':'选作比较'}
        </IconButton>}
        {copyStatus&&<span role="status" className="trace">{copyStatus}</span>}
      </div>
      {!!(message.source?.context_sources?.length||message.source?.decision_refs?.length)&&<details
        onToggle={e=>setShowReferences(e.currentTarget.open)}><summary>本轮上下文来源</summary>{showReferences&&<ul>
        {message.source?.decision_refs?.map(decision=><li key={decision.id}>
          <strong>{decision.title}</strong> · 第 {decision.revision} 版 · <DecisionSourceLink source={decision.source}/>
        </li>)}
        {message.source?.context_sources?.map(item=><li key={item.message_id}>
          <a href={item.href}>{roomName(item.location.channel)} · {item.location.side==='work'?'Work':'Chat'} · {clock.format(item.at*1000)}</a>{item.on_demand&&' · 按需回读'}
      </li>)}</ul>}</details>}
    </div>
  </article>;
}

function CandidateCompare({messages,view,onQuote,onClose}:{messages:Message[];view:View;onQuote:(quote:CapturedQuote)=>void;onClose:()=>void}) {
  return <section className="wd-chat-compare" aria-label="候选并排比较">
    <header><h2>候选比较</h2><Button variant="ghost" size="icon-sm" aria-label="关闭比较" onClick={onClose}><X/></Button></header>
    <div className="wd-chat-compare-grid">
      {messages.map(message=><MessageCard key={message.id} message={message} view={view} selected={false} focused={false} onQuote={onQuote} detached/>)}
    </div>
  </section>;
}

export function WorkspaceChatPage({view,resumeRecent}:{view:View;resumeRecent?:boolean}) {
  const [preparedTeam,setPreparedTeam]=useState<{destination:string;label:string}>();
  useEffect(()=>setPreparedTeam(undefined),[view.chatId,view.channel,view.side,view.taskId]);
  const collaborations=useRef<Partial<Record<Side,CollaborationHandle|null>>>({});
  const methods=useRef<Partial<Record<Side,{show:()=>void}|null>>>({});
  const composers=useRef<Partial<Record<Side,ComposerHandle|null>>>({});
  const [steerNotice,setSteerNotice]=useState('');
  const [workData,setWorkData]=useState<{chatId:string;value:WorkRead}>();
  const [roomData,setRoomData]=useState<{key:string;value:Pick<ChatRead,'chat'|'room'>}>();
  const roomRead=useRef<{key:string;result:Promise<Pick<ChatRead,'chat'|'room'>>}|undefined>(undefined);
  const [roomError,setReadError]=useState('');
  const [workError,setWorkError]=useState('');
  const [actionError,setActionError]=useState('');
  const [busy,setBusy]=useState(false);
  const importing=useRef<AbortController|undefined>(undefined);
  const [transfer,setTransfer]=useState<AttachmentProgress & {destination:string}>();
  const [revision,refresh]=useState(0);
  const {data,setDirectory,optionsReady:catalogReady,error:catalogError}=useWorkspaceCatalog(revision);
  const installed=useInstalledPartners();
  const partnerIds=supportedPartners.filter(id=>installed?.includes(id));
  const rosterKey=installed===null?null:partnerIds.join('/');
  const lastRoster=useRef<string|null>(null);
  useEffect(()=>{
    if(rosterKey===null)return;
    if(lastRoster.current!==null&&lastRoster.current!==rosterKey)refresh(n=>n+1);
    lastRoster.current=rosterKey;
  },[rosterKey]);
  const [identityError,setIdentityError]=useState('');
  const readError=roomError||catalogError||identityError;
  const [workRevision,setWorkRevision]=useState(0);
  const [newChatVersion,setNewChatVersion]=useState(0);
  const [restored]=useState(()=>parked?.scope===composerScope()?parked:undefined);
  const [intendedProject,setIntendedProject]=useState<string|null>(restored?.intendedProject??null);
  const [resumedDraft,setResumedDraft]=useState(false);
  const draftChannel=useRef(restored?.draftChannel||'group');
  const [overviewId,setOverviewId]=useState('');
  const [drafts,setDrafts]=useState<Record<string,Draft>>(restored?.drafts??{});
  const [answerDrafts,setAnswerDrafts]=useState<ComposerState['answerDrafts']>(restored?.answerDrafts??{});
  const [baselines,setBaselines]=useState<Record<string,FileTarget[]>>(restored?.baselines??{});
  const [comparison,setComparison]=useState<{key:string;ids:string[];open:boolean;hint?:boolean}>();
  const [pending,setPending]=useState(coreClient.uncertainCommands);
  const [split,setSplit]=useState(false);
  const [focusedSide,setFocusedSide]=useState<Side>(view.side);
  const [singlePeers,setSinglePeers]=useState(true);
  const [temporaryPeers,setTemporaryPeers]=useState(false);
  const [readerOpen,setReaderOpen]=useState(false);
  const [showFiles,setShowFiles]=useState(false);
  const [fileFolder,setFileFolder]=useState('');
  function revealFolder(folder:string){
    setFileFolder(folder);
    setShowFiles(true);
  }
  const [optionsFor,setOptionsFor]=useState<string>();
  const [pickingFor,setPickingFor]=useState<string>();
  const [taskSetup,setTaskSetup]=useState<string>();
  const [toolsFor,setToolsFor]=useState<{destination:string;files?:boolean;quote?:{chat:WorkspaceChat;start:number;caret:number;text:string}}>();
  const [planPicker,setPlanPicker]=useState<{destination:string;term:string;initial?:PlanRow}>();
  const [switchProject,setSwitchProject]=useState<{id:string|null}>();
  const taskOptions=useRef<Partial<Record<Side,HTMLDetailsElement|null>>>({});
  const [configuration,setConfiguration]=useState<{side:Side;logical:Side;panel:TurnPanel;opener?:HTMLElement}>();
  const [sessionOverrides,setSessionOverrides]=useState<Record<string,TurnSelections>>(restored?.sessionOverrides??{});
  const editing=useRef<ComposerState|undefined>(undefined);
  const submitting=useRef<Draft|AnswerDraft|undefined>(undefined);
  useLayoutEffect(()=>{
    const scope=composerScope();
    if(!view.chatId&&view.side==='chat')draftChannel.current=view.channel;
    editing.current=scope?{scope,intendedProject,draftChannel:draftChannel.current,drafts,answerDrafts,baselines,sessionOverrides}:undefined;
  });
  useLayoutEffect(()=>{
    parked=undefined;
    return ()=>{
      const latest=editing.current, sent=submitting.current;
      if(!latest||latest.scope!==composerScope())return;
      // A command still awaiting a receipt must never return as an editable
      // unsent message. Preserve edits made after it and in other channels.
      parked=sent?{...latest,
        drafts:Object.fromEntries(Object.entries(latest.drafts).filter(([,v])=>v!==sent)),
        answerDrafts:Object.fromEntries(Object.entries(latest.answerDrafts).filter(([,v])=>v!==sent)),
      }:latest;
    };
  },[]);
  const [locationDialog,setLocationDialog]=useState<LocationDialog>();
  const summary=useRef<HTMLDialogElement>(null);
  const originals=useRef<HTMLDialogElement>(null);
  const continueDialog=useRef<HTMLDialogElement>(null);
  const followOnDialog=useRef<HTMLDialogElement>(null);
  const decisionsDialog=useRef<HTMLDialogElement>(null);
  const [followOn,setFollowOn]=useState<(ChatCreation & {title:string;handoff:NonNullable<ChatCreation['handoff']>})>();
  const [chapterTitle,setChapterTitle]=useState('');
  const [chapterNote,setChapterNote]=useState('');
  const [chapterWork,setChapterWork]=useState('');
  const [decisionsOpen,setDecisionsOpen]=useState(false);
  const [decisionWork,setDecisionWork]=useState('');
  const [decisionEditor,setDecisionEditor]=useState<DecisionEditor>();
  const [archiveDecision,setArchiveDecision]=useState<WorkspaceDecision>();
  const [decisionData,setDecisionData]=useState<{query:string;value:DecisionRead}>();
  const [decisionError,setDecisionError]=useState('');
  const [originalsOpen,setOriginalsOpen]=useState(false);
  const [showEarlier,setShowEarlier]=useState(false);
  const [historyRange,setHistoryRange]=useState<{owner:string;start:number;end?:number}>();
  const historyScroll=useRef<{owner:string;height:number;top:number}|undefined>(undefined);
  const peerToggle=useRef<HTMLDivElement>(null);
  const alive=useRef(true);
  const lock=useRef(false);
  const route=useRef(view);
  route.current=view;
  const viewport=useRef<Partial<Record<Side,HTMLDivElement|null>>>({});
  const focusNewChat=useRef<string|undefined>(undefined);
  const inputs=useRef<Partial<Record<Side,HTMLTextAreaElement|null>>>({});
  const reachedMessage=useRef<string|undefined>(undefined);
  const scrollPositions=useRef<Record<string,{top:number;bottom:boolean}>>({});
  const key=roomOwner(view);
  const identity=coreClient.identity();
  // The saved connection belongs to this instance and library. On a cold
  // reload the directory can arrive first. Keep reading and typing available.
  const optionsReady=catalogReady&&!!identity&&installed!==null;
  const [savedReceiptStyle,setReceiptStyle]=useReceiptStyle(JSON.stringify([identity?.instance_id,view.chatId]));
  // The timeline can arrive before the instance key. Don't read files on a guessed preference.
  const receiptStyle=identity?savedReceiptStyle:'message';
  const settingsKey=(owner:string,side:Side)=>identity?'workdesk.workspace.turn-config:'+JSON.stringify([identity.instance_id,identity.data_root,owner,side]):'';
  const scopeKey=(side:Side)=>starting?'draft:'+key+':'+side:view.chatId?settingsKey(key,side):'';
  function sessionFor(side:Side) {
    const id=scopeKey(side);
    const selected=sessionOverrides[id]||(starting?{}:readSessionTurn(id));
    if(starting)return selected;
    if(Object.prototype.hasOwnProperty.call(sessionOverrides,id))return selected;
    try{if(id&&localStorage.getItem(id)!==null)return selected;}catch{/* Initial settings also work without browser storage. */}
    const initial=chat?.initial_turn;
    if(!initial||initial.side!==side||initial.provider!==view.channel)return selected;
    const slot=side==='work'?workSlot:initial.provider;
    return {[slot]:{id:initial.connection_id,revision:initial.connection_revision,model:initial.model,effort:initial.effort},...selected};
  }
  const currentDraftKey=draftKey(view);
  const draft=drafts[currentDraftKey]||emptyDraft;
  const sideKey=(side:Side)=>draftKey({...view,side});
  useEffect(()=>()=>importing.current?.abort(),[key]);
  const uncertain=pending.filter(item=>[key,workOwner(view),decisionOwner(view),'workspace-collaboration:'+view.chatId+':'+view.channel,'workspace-chat:new'].includes(item.owner||''));
  const blocked=busy||!!uncertain.length;
  const archivedProjects=useMemo(()=>new Set(data?.projects.filter(projectArchived).map(p=>p.id)),[data?.projects]);
  const canResume=(item:WorkspaceChat)=>!item.archived&&!archivedProjects.has(item.workspace_owner_id||item.project_id||'');
  // Only an explicit draft or an empty workspace should show the new-chat composer.
  const recentTarget=resumeRecent&&!blocked&&data?data.chats.filter(item=>canResume(item)&&
    (view.side==='chat'||item.project_id&&data.projects.some(p=>p.id===item.project_id&&p.kind!=='pure')))
    .sort((a,b)=>b.updated-a.updated)[0]:undefined;
  const starting=!view.chatId&&view.side==='chat'&&!!data&&!recentTarget;
  // A draft has no persisted identity. Only the first successful message creates the conversation.
  const room:Room|undefined=starting?{id:'',revision:0,messages:[]}:
    roomData?.key===key?roomData.value.room:undefined;
  const chat:WorkspaceChat|undefined=!data?undefined:starting?{id:'',project_id:intendedProject,title:'新聊天',created:0,updated:0}:
    roomData?.key===key?roomData.value.chat:data?.chats.find(value=>value.id===view.chatId);
  useEffect(()=>{
    if(chat&&room&&(starting||!chat.project_id||workData?.chatId===view.chatId||workError||data?.projects.find(p=>p.id===chat.project_id)?.kind==='pure')&&focusNewChat.current===chat.id){
      inputs.current.chat?.focus();
      focusNewChat.current=undefined;
    }
  },[chat?.id,room?.id,workData?.chatId,workError]);
  const project=data?.projects.find(value=>value.id===chat?.project_id);
  const ownerProject=data?.projects.find(value=>value.id===chat?.workspace_owner_id)||project;
  const overview=data?.projects.find(value=>value.id===overviewId);
  const newDraft=drafts[draftKey({chatId:'',channel:'group',side:'chat'})];
  const draftOccupied=!!newDraft&&!!(newDraft.text||newDraft.plan||newDraft.deliverySource||newDraft.localFiles.length||newDraft.quotes.length||newDraft.objects.length||
    newDraft.files.some(Boolean)||newDraft.recipients.length||newDraft.followup||newDraft.title||newDraft.method||
    newDraft.handoff||newDraft.team||newDraft.windowOnly||newDraft.fullConfirmation||Object.values(newDraft.configurations).some(Boolean));
  const pure=chat?.project_id===null||project?.kind==='pure';
  const chatOnly=pure||starting;
  const work=workData?.chatId===view.chatId?workData.value:noWork;
  // The directory can resolve before the room and its work records. Read the
  // plan once they arrive, then follow state changes even when row counts stay put.
  const planReady=!!(room||roomError)&&(chatOnly||workData?.chatId===view.chatId||!!workError);
  const planVersion=useMemo(()=>JSON.stringify([room?.revision,
    work.tasks.filter(item=>item.origin.channel===view.channel).map(item=>[item.id,item.state,item.active_attempt_id,item.answered_at]),
    work.collaborations?.filter(item=>item.origin.channel===view.channel).map(team=>[team.id,team.state,team.turns?.map(turn=>[turn.id,turn.state])]),
    work.receipts.filter(item=>item.channel===view.channel).map(item=>item.id),
  ]),[room?.revision,view.channel,work]);
  const decisionWorks=[...work.tasks,...(work.followups||[])];
  const decisionQuery=new URLSearchParams({chat_id:view.chatId,...(decisionWork?{work_id:decisionWork}:{})}).toString();
  const decisions=decisionData?.query===decisionQuery?decisionData.value.decisions:undefined;
  const followupChoices=[...work.tasks,...(work.followups||[])];
  // Keep every old room and record readable. Only new calls use this roster.
  const installedCatalog=data?.connections&&{...data.connections,connections:data.connections.connections.filter(item=>partnerIds.includes(item.provider))};
  const allChoices=choices(installedCatalog);
  const members=(provider:string)=>allChoices.filter(choice=>choice.member.provider===provider);
  const preferredRoute=(provider:string)=>data?.connections.preferred_routes?.[provider];
  function defaultConnection(provider:string) {
    const route=preferredRoute(provider);
    const candidates=members(provider).filter(choice=>!route||choice.connection.route===route);
    return candidates.length===1?candidates[0]:undefined;
  }
  const quota=useWorkspaceQuota(partnerIds.flatMap(provider=>{const c=defaultConnection(provider);return c?[c.connection]:[]}));
  // The request, all handoffs and the result share the original room/run ids.
  // Keep old Chat deep links working even for handoffs predating the Work view.
  const delegated=room?.work_delegations||[];
  const records=new Map(delegated.map(item=>[item.id,item]));
  const handoffs=new Map(delegated.flatMap(item=>item.reply_ids.map(id=>[id,item] as const)));
  // Keep intermediate reports out of composer history, quotes and comparisons.
  // Only their handoff status belongs in Chat. A direct link still opens the full message.
  const completedSteps=new Map(room?.replies?.filter(r=>r.reply_id&&r.status==='completed').map(r=>[r.reply_id,r]));
  const messages:Message[]=[];
  const returns:{id:string;at:number;from:string;to?:string}[]=[];
  for(const message of room?.messages||[]){
    if(message.location?.side==='work')continue;
    const workRecord=handoffs.get(message.id),handoff=message.handoff;
    if(!workRecord||handoff?.targets||handoff?.stage==='ask'||workRecord.result_id===message.id||message.choice||
      handoff?.status==='pending'||handoff?.status==='blocked'||message.boundary_warning||
      (view.side==='chat'&&view.messageId===message.id)){
      messages.push(message);
    }else if(handoff?.status==='handoff'){
      const step=completedSteps.get(message.id);
      if(step&&step.message_id===workRecord.id)returns.push({id:message.id,at:message.at,from:step.member.provider,
        to:step.stage==='delegate'||step.stage==='rework'?step.sender:undefined});
    }
  }
  const latestWorkMessage=new Map(messages.filter(row=>row.work_id).map(row=>[row.work_id,row.id]));
  const workMessages=(room?.messages||[]).filter(message=>message.location?.side==='work'||records.has(message.id)||handoffs.has(message.id));
  const channelTeams=(work.collaborations||[]).filter(item=>item.origin.channel===view.channel);
  const receipts=work.receipts.filter(item=>item.channel===view.channel);
  const localMessages=useMemo(()=>new Set((room?.messages||[]).filter(m=>m.location?.side!=='work')
    .map(m=>workspaceHref(view.chatId,view.channel,'chat',{kind:'message',id:m.id}))),[room?.messages,view.chatId,view.channel]);
  const timeline=[
    ...channelTeams.filter(team=>team.origin.side==='chat').map(team=>({
      at:team.created,id:'request:'+team.id,message:undefined,receipt:undefined,compaction:undefined,team})),

    ...messages.map(item=>({at:item.at,id:item.id,message:item,receipt:undefined,compaction:undefined})),
    ...returns.map(returned=>({at:returned.at,id:returned.id,returned,message:undefined,receipt:undefined,compaction:undefined})),
    ...receipts.map(item=>({at:item.at,id:item.id,message:undefined,receipt:item,compaction:undefined})),
    ...(room?.compactions||[]).map(item=>({at:item.at,id:'compaction:'+item.id,message:undefined,receipt:undefined,compaction:item})),
  ].sort((a,b)=>a.at-b.at);
  const attentionKey=[room?.pending,...(room?.replies||[])].filter(item=>item&&waiting(item))
    .map(item=>[item?.state,item?.source?.run_id,...(item?.approvals||[]).map(a=>a.request_id)].join(':')).join('|');
  const chapter=room?.chapters?.at(-1);
  const earlierVisible=showEarlier||!!view.messageId&&messages.some(message=>message.id===view.messageId&&message.at<=(chapter?.at||0));
  const chapterTimeline=chapter&&!earlierVisible?timeline.filter(item=>item.at>chapter.at):timeline;
  const historyOwner=JSON.stringify([key,chapter?.id,earlierVisible,view.messageId]);
  const targetIndex=view.messageId?chapterTimeline.findIndex(item=>item.id===view.messageId):-1;
  const range=historyRange?.owner===historyOwner?historyRange:undefined;
  // A handful of formatted partner reports can cost more than dozens of
  // short lines. Bound the initial layout by both entry count and text size.
  let recentStart=chapterTimeline.length, recentChars=0;
  while(recentStart>0&&chapterTimeline.length-recentStart<28){
    if(chapterTimeline.length-recentStart>=8&&recentChars>=6000)break;
    recentChars+=chapterTimeline[--recentStart].message?.text.length||0;
  }
  const historyStart=Math.max(0,Math.min(recentStart,range?.start??(targetIndex<0?Infinity:targetIndex-6)));
  // Deep links need the match and its neighbours, plus the live end of the chat.
  const historyEnd=targetIndex<0?recentStart:Math.min(recentStart,range?.end??targetIndex+30);
  const gap=recentStart-historyEnd;
  const visibleTimeline=gap?chapterTimeline.slice(historyStart,historyEnd).concat(chapterTimeline.slice(recentStart))
    :chapterTimeline.slice(historyStart);
  function previousMessages(){
    const node=viewport.current.chat;
    if(!node||!historyStart)return;
    historyScroll.current={owner:historyOwner,height:node.scrollHeight,top:node.scrollTop};
    setHistoryRange({owner:historyOwner,start:Math.max(0,historyStart-48),end:range?.end});
  }
  useLayoutEffect(()=>{
    const before=historyScroll.current,node=viewport.current.chat;
    historyScroll.current=undefined;
    if(before?.owner!==historyOwner||!node)return;
    node.scrollTop=before.top+node.scrollHeight-before.height;
    scrollPositions.current[sideKey('chat')]={top:node.scrollTop,bottom:false};
  },[historyOwner,historyStart]);
  const chatSend=useChatSend(key,messages,drafts,setDrafts,emptyDraft);
  const selected=comparison?.key===key?comparison.ids:[];
  const comparisonOpen=comparison?.key===key&&comparison.open;
  const canCompare=messages.filter(message=>message.role==='assistant'&&message.text).length>=2;
  const compareHint=selected.length===1?'已选 1 条，请再选一条伙伴回复。':'点击两条或更多伙伴回复下方的「选作比较」，再点「并排比较」。';
  const showCompareHint=comparison?.key===key&&comparison.hint&&selected.length<2;
  const recentChannel=chat?.last_channel||'group';
  const recentSide=pure?'chat':chat?.last_side||'chat';
  const recentLink=chat&&!starting&&(view.channel!==recentChannel||view.side!==recentSide)&&
    <a className="chip" href={workspaceHref(chat.id,recentChannel,recentSide)}>返回 {roomName(recentChannel)} · {recentSide==='work'?'Work':'Chat'}</a>;
  const chatDraft=drafts[sideKey('chat')]||emptyDraft;
  const typedMentions=parseWorkspaceMentions(view.channel==='group'?chatDraft.text:'');
  const priorPartner=view.channel==='group'&&!starting&&!chatDraft.handoff&&!chatDraft.team&&!chatDraft.followup?continuingPartner(lastChatRequest()):undefined;
  const {explicit,inherited,requested}=chatAddresses(chatDraft.text,priorPartner,chatDraft.recipients,chatDraft.noteOnly);
  const requestedPartners=view.channel==='group'?requested:[view.channel];
  const chatSettings=sessionFor('chat');
  function chatTurn(entry:Draft,provider:string){
    const selection=selectedTurn(entry.configurations[provider],chatSettings[provider]);
    return effectiveTurn(members(provider),'chat',selection,defaultConnection(provider));
  }
  const chatChoices=requestedPartners.flatMap(provider=>{
    const choice=chatTurn(chatDraft,provider);
    return choice?[choice]:[];
  });
  // Keep native execution choices separate. A text-only fallback can never
  // appear in the Work picker or provide permissions for an assignment.
  const mentions=requestedPartners.flatMap(provider=>{
    if(!partnerIds.includes(provider))return [];
    const choice=chatChoices.find(c=>c.member.provider===provider);
    if(choice)return [choice.member];
    const api=data?.chat_api?.[provider];
    return api&&(api.unavailable||api.preferred)?[api.member]:[];
  });
  const metered=mentions.flatMap(member=>{
    const api=data?.chat_api?.[member.provider];
    if(!api)return [];
    const reason=member.connection_id.startsWith('chat-api:')?api.unavailable||api.preferred:
      quota[member.connection_id]?.state==='exhausted'?'工作端额度已用尽':api.preferred;
    return reason?[{...api.member,reason}]:[];
  });
  const apiReplies=metered.map(item=>item.provider);
  const connectionTurns=chatChoices.filter(item=>!item.member.connection_id.startsWith('chat-api:'));
  const nativeTurns=connectionTurns.filter(item=>!apiReplies.includes(item.member.provider));
  const candidates=mentions.length===1&&!metered.length?partnerIds.flatMap(id=>{
    if(id===mentions[0].provider)return [];
    const turn=chatTurn(chatDraft,id);
    return turn&&turn.settings.invitation!=='off'?[turn]:[];
  }):[];
  const awaitingConfirmation=[...nativeTurns,...candidates.filter(t=>!pure&&t.settings.invitation&&t.settings.invitation!=='confirm')].filter(item=>!confirmedAccess(item,chatDraft.fullConfirmation));
  const uninstalled=installed!==null&&requestedPartners.find(id=>!partnerIds.includes(id));
  const missingMention=requestedPartners.find(provider=>view.channel==='group'&&!mentions.some(member=>member.provider===provider));
  const privateNeedsConnection=view.channel!=='group'&&!mentions.length;

  useEffect(()=>{
    alive.current=true;
    return ()=>{alive.current=false;};
  },[]);
  useEffect(()=>{
    if(coreClient.identity()){setIdentityError('');return;}
    const ctl=new AbortController();
    void coreClient.loadIdentity(ctl.signal).then(()=>{
      if(!ctl.signal.aborted){setIdentityError('');setPending(coreClient.uncertainCommands());}
    }).catch(()=>{
      if(!ctl.signal.aborted&&!coreClient.identity())setIdentityError('暂时无法核对本机资料库和会话连接，请重新读取。');
    });
    return ()=>ctl.abort();
  },[revision]);
  useEffect(()=>{
    if(!view.chatId){setReadError('');return;}
    const ctl=new AbortController();
    let last='';
    let timer:number|undefined;
    async function load() {
      const params='?'+new URLSearchParams({id:view.chatId,channel:view.channel,scope:'room'});
      try {
        const result=coreClient.request<Pick<ChatRead,'chat'|'room'>>('v1/workspace-chats'+params,{signal:ctl.signal});
        roomRead.current={key,result};
        const response=await result;
        if(ctl.signal.aborted)return;
        const content=JSON.stringify(response);
        if(content!==last){setRoomData({key,value:response});last=content;}
        setReadError('');
      } catch(error) {if(!ctl.signal.aborted)setReadError(errText(error));}
      if(!ctl.signal.aborted){roomRead.current=undefined;timer=window.setTimeout(load,2300);}
    }
    void load();
    return ()=>{ctl.abort();roomRead.current=undefined;clearTimeout(timer);};
  },[key,revision,view.chatId,view.channel]);
  useEffect(()=>{
    if(!view.chatId||pure){setWorkError('');return;}
    const ctl=new AbortController();
    let last='';
    let timer:number|undefined;
    async function load() {
      try{
        const value=await coreClient.request<WorkRead>('v1/workspace-work?'+new URLSearchParams({chat_id:view.chatId}),{signal:ctl.signal});
        if(ctl.signal.aborted)return;
        const content=JSON.stringify(value);
        if(content!==last){setWorkData({chatId:view.chatId,value});last=content;}
        setWorkError('');
        if(route.current.taskId)setWorkRevision(previous=>previous+1);
      }catch(error){if(!ctl.signal.aborted)setWorkError(errText(error));}
      if(!ctl.signal.aborted)timer=window.setTimeout(load,2300);
    }
    void load();
    return ()=>{ctl.abort();clearTimeout(timer);};
  },[view.chatId,pure,revision]);
  useEffect(()=>{
    if(!recentTarget||!data||!/^#workspace(?:\/\/group\/work)?$/.test(location.hash))return;
    const side=!recentTarget.project_id||data.projects.find(item=>item.id===recentTarget.project_id)?.kind==='pure'?'chat':
      view.side==='work'?'work':history.state?.launchChat?'chat':recentTarget.last_side;
    location.replace(workspaceHref(recentTarget.id,recentTarget.last_channel||'group',side));
  },[recentTarget,view.side,data]);
  useEffect(()=>{setActionError('');setSteerNotice('');setSwitchProject(undefined);setOptionsFor(undefined);setPickingFor(undefined);setToolsFor(undefined);setConfiguration(undefined);setOverviewId('');setShowFiles(false);setShowEarlier(false);},[key,view.taskId]);
  useEffect(()=>{decisionsDialog.current?.close();continueDialog.current?.close();setChapterTitle('');setChapterNote('');},[key,view.taskId]);
  useEffect(()=>{
    if(!decisionsOpen||!view.chatId)return;
    const abort=new AbortController();
    setDecisionData(undefined);setDecisionError('');
    void coreClient.request<DecisionRead>('v1/workspace-decisions?'+decisionQuery,{signal:abort.signal})
      .then(value=>{if(!abort.signal.aborted)setDecisionData({query:decisionQuery,value});})
      .catch(error=>{if(!abort.signal.aborted)setDecisionError(errText(error));});
    return ()=>abort.abort();
  },[decisionsOpen,decisionQuery,revision,view.chatId]);
  useEffect(()=>setFocusedSide(view.side),[view.side]);
  useLayoutEffect(()=>{
    const anchor=view.messageId&&JSON.stringify([key,view.side,view.messageId,view.selection?.start,view.selection?.end]);
    if(!anchor)reachedMessage.current=undefined;
    const node=anchor&&anchor!==reachedMessage.current?document.getElementById((view.side==='work'?'workspace-work-message-':'workspace-message-')+view.messageId)
      ||document.getElementById('workspace-message-'+view.messageId):undefined;
    if(node){
      reachedMessage.current=anchor;
      (node.querySelector('.wd-chat-message-text mark')||node).scrollIntoView({block:'nearest',behavior:'instant'});
      const target=viewport.current[view.side];
      if(target)scrollPositions.current[sideKey(view.side)]={top:target.scrollTop,bottom:false};
    }
    for(const side of ['chat','work'] as const){
      const element=viewport.current[side];
      if(!element)continue;
      const position=scrollPositions.current[sideKey(side)];
      element.scrollTo({top:position?.bottom===false?position.top:element.scrollHeight,behavior:'instant'});
    }
  },[key,view.side,view.taskId,view.messageId,view.selection?.start,view.selection?.end,split,showFiles,comparisonOpen,attentionKey,chatSend.cards.length,messages.length,workMessages.length,receipts.length,work.tasks.length,
      channelTeams.map(team=>team.id+team.state+team.turns?.map(turn=>turn.id+turn.state).join()).join()]);

  // Nested activity panels grow independently of room updates. Respect someone
  // reading earlier messages, and follow only the pane already at its bottom.
  useLayoutEffect(()=>{
    const observer=new ResizeObserver(entries=>{
      for(const {target} of entries){
        const element=target.parentElement;
        if(!element)continue;
        const side=element===viewport.current.work?'work':'chat';
        if(element===viewport.current[side]&&scrollPositions.current[sideKey(side)]?.bottom!==false)
          element.scrollTop=element.scrollHeight;
      }
    });
    for(const element of Object.values(viewport.current)){
      const thread=element?.querySelector(':scope > .thread');
      if(thread)observer.observe(thread);
    }
    return ()=>observer.disconnect();
  },[key,view.side,view.taskId,split,showFiles,comparisonOpen,room?.id]);

  function changeDraft(update:Partial<Draft>|((previous:Draft)=>Partial<Draft>),side:Side=view.side,edit?:ComposerEdit) {
    const destination=sideKey(side);
    const position=edit||{caret:inputs.current[side]?.selectionStart};
    setDrafts(previous=>{const value=previous[destination]||emptyDraft;
      const next={...value,...(typeof update==='function'?update(value):update)};
      if(edit||next.text!==value.text||next.method!==value.method||next.quotes!==value.quotes)
        next.units=composerUnits(value,next,position);
      return {...previous,[destination]:next};});
  }
  function insertPlan(row:PlanRow,side:Side,projectId:string|null){
    if(row.project_id&&row.project_id!==projectId){setActionError('请在草稿所属项目的对话中引用。');return;}
    const current=drafts[sideKey(side)]||emptyDraft;
    if(current.followup||current.handoff||current.team||current.autonomous||current.deliverySource||current.windowOnly||
      preparedTeam?.destination===sideKey(side)||side==='work'&&(current.files.some(Boolean)||current.objects.length||current.localFiles.length)){
      setActionError('当前输入正在准备工作或附有编辑目标。原输入已保留，请另选仅讨论的对话。');return;
    }
    setPlanPicker(undefined);setActionError('');
    changeDraft(value=>({
      plan:{...row,destinationProject:projectId},
      text:!value.text.trim()||value.plan&&value.text===discussionLead(value.plan)?discussionLead(row):value.text,
      ...(side==='work'?{discussionOnly:true}:{}),
    }),side);
    requestAnimationFrame(()=>inputs.current[side]?.focus());
  }
  useEffect(()=>{
    if(!chat||!room||blocked)return;
    const transfer=takePlan();
    if(!transfer)return;
    if((!starting&&transfer.project!==chat.project_id)||(starting&&draftOccupied&&intendedProject!==transfer.project)){
      setActionError('现有输入属于另一个项目，已保留原输入。请在相同项目的对话中引用草稿。');return;
    }
    if(starting&&!draftOccupied)setIntendedProject(transfer.project);
    const current=drafts[sideKey(view.side)];
    if(current?.plan&&current.plan.id!==transfer.row.id){
      setActionError('输入框已引用另一条草稿。请先移除原引用，再从更多操作中选择。');return;
    }
    insertPlan(transfer.row,view.side,transfer.project);
  },[chat?.id,room?.id,blocked,key]);
  function openConfiguration(side:Side,logical:Side,opener?:HTMLElement,panel:TurnPanel='session') {
    setConfiguration({side,logical,opener,panel});
  }
  function closeConfiguration() {
    setConfiguration(undefined);
    if(configuration?.opener)requestAnimationFrame(()=>{
      // Do not take focus back if the user has already resumed typing.
      if(document.activeElement===document.body)configuration.opener?.focus();
    });
  }
  function storeSettings(storage:string,next:TurnSelections,initial=false) {
    if(!storage)return;
    if(!storage.startsWith('draft:')){
      try {
        // A late receipt must not replace edits made after the new chat became visible.
        if(initial&&localStorage.getItem(storage)!==null)return;
        localStorage.setItem(storage,JSON.stringify(next));
      } catch {/* Keep this window's settings when storage is unavailable. */}
    }
    if(alive.current)setSessionOverrides(previous=>initial&&previous[storage]?previous:{...previous,[storage]:next});
  }
  function saveConfiguration(changes:Record<string,TurnSelections[string]|null>,recipients:string[],confirmation?:AccessConfirmations) {
    if(!configuration)return;
    const {side,logical,panel}=configuration;
    const edits=Object.entries(changes);
    const perTurn=panel!=='session';
    if(edits.length&&!perTurn){
      const next={...sessionFor(logical)};
      for(const [id,value] of edits){
        if(value)next[id]=value;else delete next[id];
      }
      storeSettings(scopeKey(logical),next);
    }
    changeDraft(previous=>{
      // A prepared handoff can carry its own recipient. Never let it mask an edit.
      const configurations={...previous.configurations};
      for(const [id,value] of edits){
        if(value&&(perTurn||id===workSlot&&(previous.handoff||previous.team)))configurations[id]=value;
        else delete configurations[id];
      }
      const grants={...(panel==='people'?previous.fullConfirmation:confirmation)};
      if(panel==='people')for(const id of Object.keys(grants)){
        if(!recipients.includes(id)||changes[id]!==undefined)delete grants[id];
      }
      return {configurations,fullConfirmation:Object.values(grants).some(Boolean)?grants:undefined,
        ...(logical!=='work'&&panel==='people'&&view.channel==='group'?{
          recipients,noteOnly:!recipients.length,
          text:retainWorkspaceMentions(previous.text,recipients),
        }:{}),
      };
    },side);
    closeConfiguration();
  }
  function addQuote(quote:CapturedQuote,side:Side='chat') {
    changeDraft(value=>value.quotes.some(item=>quoteKey(item)===quoteKey(quote))?{}:{quotes:[...value.quotes,quote]},side);
    inputs.current[side]?.focus({preventScroll:true});
  }
  function toggleCompare(id:string) {
    const ids=selected.includes(id)?selected.filter(value=>value!==id):[...selected,id];
    setComparison({key,ids,open:!!comparisonOpen&&ids.length>=2,hint:ids.length===1});
  }
  function openNew(projectId:string|null=null,fromOverview?:{source:string}) {
    if(blocked||fromOverview&&(draftOccupied||chatSend.sending||chatSend.syncing))return;
    // Reopen the unsent draft in its own project and channel, even from another room.
    const resume=!fromOverview&&draftOccupied;
    setResumedDraft(resume&&!!projectId&&projectId!==intendedProject);
    const channel=resume?draftChannel.current:fromOverview?'group':view.channel;
    const initial=fromOverview?.source?{...emptyDraft,deliverySource:fromOverview.source}:emptyDraft;
    setOverviewId('');
    setNewChatVersion(value=>value+1);
    if(!resume){
      setIntendedProject(projectId);
      setDrafts(previous=>({...previous,[draftKey({chatId:'',channel,side:'chat'})]:initial}));
      setSessionOverrides(previous=>Object.fromEntries(Object.entries(previous).filter(([name])=>!name.startsWith('draft:'))));
    }
    setActionError('');setSplit(false);setShowFiles(false);setToolsFor(undefined);
    focusNewChat.current='';
    const next=draftHref(channel);
    if(location.hash!==next)location.hash=next;
    if(starting)inputs.current.chat?.focus();
  }
  useLayoutEffect(()=>{
    const input=inputs.current.chat;
    if(starting&&view.channel==='group'&&input&&!input.value){
      input.focus();input.setSelectionRange(0,0);
    }
  },[starting,newChatVersion,view.channel]);
  function bindChatSettings(chatId:string,channel:string,settings:TurnSelections){
    if(!chatId||!Object.keys(settings).length)return;
    storeSettings(settingsKey(roomOwner({chatId,channel,side:'chat'}),'chat'),settings,true);
  }
  function enteredChat(chatId:string,channel:string){
    const target={chatId,channel,side:'chat' as const};
    chatSend.transfer(sideKey('chat'),draftKey(target),roomOwner(target));
    setResumedDraft(false);
    setIntendedProject(null);
    focusNewChat.current=chatId;
    location.replace(workspaceHref(chatId,channel));
  }
  function reload(){refresh(value=>value+1);}
  async function act(action:()=>Promise<void>,sent?:Draft|AnswerDraft) {
    if(lock.current)return;
    submitting.current=sent;
    lock.current=true;setBusy(true);setActionError('');
    try{await action();}
    catch(error){if(alive.current&&roomOwner(route.current)===key)setActionError(errText(error));}
    finally{lock.current=false;submitting.current=undefined;if(alive.current){setBusy(false);setPending(coreClient.uncertainCommands());reload();}}
  }
  function currentDecisionWork() {
    const chapterTask=work.tasks.find(item=>item.id===chapter?.work_id);
    return view.taskId||drafts[sideKey(focusedSide)]?.followup||chapterTask?.id||'';
  }
  function openDecisions() {
    setActionError('');setDecisionWork(currentDecisionWork());
    setDecisionsOpen(true);decisionsDialog.current?.showModal();
  }
  function openDecision(source:DecisionSource,prefill=source.text) {
    if(blocked||!alive.current||route.current!==view)return;
    openDecisions();
    if(source.work_id)setDecisionWork(source.work_id);
    setDecisionEditor({source,title:'',text:[...prefill].length<=4000?prefill:'',scope:source.work_id?'work':'chat'});
  }
  async function openWorkDecision(item:Work,origin:Work['origin'],id:string,text:string,kind:'instruction'|'activity') {
    if(blocked)return;
    try {
      const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text));
      const text_sha256=Array.from(new Uint8Array(hash),byte=>byte.toString(16).padStart(2,'0')).join('');
      const href=workspaceHref(item.origin.chat_id,item.origin.channel,'work',{kind:'task',id:item.id})+'/'+kind+'/'+encodeURIComponent(id);
      openDecision({...origin,side:'work',message_id:id,revision:1,text_sha256,href,text,work_id:item.id});
    } catch(error) {if(alive.current&&route.current===view)setActionError(errText(error));}
  }
  function saveDecision(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if(!decisionEditor||blocked)return;
    const {scope,title,text,replacement}=decisionEditor;
    const {chat_id,channel,side,message_id,revision,text_sha256,work_id}=decisionEditor.source;
    const task=scope==='work'?(replacement?.scope_id||decisionWork):
      scope==='chat'&&replacement&&replacement.scope_id!==view.chatId?decisionWork:undefined;
    if(!title.trim()||!text.trim()||scope==='work'&&!task)return;
    void act(async()=>{
      await coreClient.command('workspace-decision.save',{
        chat_id:view.chatId,scope,title:title.trim(),text:text.trim(),
        source:{chat_id,channel,side,message_id,revision,text_sha256,...(work_id?{work_id}:{})},
        ...(task?{work_id:task}:{}),...(replacement?{id:replacement.id,revision:replacement.revision}:{}),
      },undefined,decisionOwner(view));
      if(alive.current&&route.current===view)setDecisionEditor(undefined);
    });
  }
  function confirmArchive() {
    if(!archiveDecision||blocked)return;
    void act(async()=>{
      await coreClient.command('workspace-decision.archive',{
        chat_id:view.chatId,id:archiveDecision.id,revision:archiveDecision.revision,
        ...(archiveDecision.scope==='work'?{work_id:archiveDecision.scope_id}:
          archiveDecision.scope==='chat'&&archiveDecision.scope_id!==view.chatId&&decisionWork?{work_id:decisionWork}:{}),
      },undefined,decisionOwner(view));
      if(alive.current&&route.current===view)setArchiveDecision(undefined);
    });
  }
  function create(request:ChatCreation) {
    const source=location.hash;
    void act(async()=>{
      const response=await coreClient.command<{id:string}>('workspace-chat.create',request,undefined,'workspace-chat:new');
      if(alive.current&&source===location.hash&&route.current===view){
        if(request.handoff)followOnDialog.current?.close();
        focusNewChat.current=response.receipt.id;
        location.hash=workspaceHref(response.receipt.id,request.channel||'group');
      }
    });
  }
  function openFollowOn() {
    if(!chat||!room||blocked)return;
    const side=view.taskId?'work':split?focusedSide:view.side;
    setActionError('');
    setFollowOn({project_id:chat.project_id,title:(chat.title+' · 后续').slice(0,160),
      handoff:{chat_id:chat.id,channel:view.channel,side,revision:room.revision,note:'',
        ...(side==='work'&&view.taskId?{work_id:view.taskId}:{})}});
    followOnDialog.current?.showModal();
  }
  function openLocation(action:LocationDialog) {
    setActionError('');setLocationDialog(action);
  }
  function chooseProject(id:string|null) {
    if(id!==intendedProject&&newDraft&&(newDraft.localFiles.length||newDraft.objects.length||newDraft.quotes.length||newDraft.plan)){
      setSwitchProject({id});return;
    }
    applyProject(id);
  }
  function applyProject(id:string|null){
    setSwitchProject(undefined);setToolsFor(undefined);
    setResumedDraft(false);
    setIntendedProject(id);
    changeDraft(current=>id!==intendedProject?{
      fullConfirmation:undefined,quotes:[],objects:[],localFiles:[],plan:undefined,
      text:current.plan&&current.text===discussionLead(current.plan)?'':current.text,
    }:{},'chat');
    requestAnimationFrame(()=>inputs.current.chat?.focus({preventScroll:true}));
  }
  function saveLocation(payload:LocationInput|MigrationInput) {
    if(blocked)return;
    const command='project_id' in payload?'workspace-location.migrate':'workspace-location.create';
    const source=location.hash;
    void act(async()=>{
      const result=await coreClient.command<{project_id:string}>(command,payload,undefined,'workspace-chat:new');
      if(source===location.hash&&alive.current){
        if(starting&&locationDialog?.kind==='create'&&locationDialog.forDraft)chooseProject(result.receipt.project_id);
        setLocationDialog(undefined);
      }
    });
  }
  function selectFollowup(task:Work|undefined,side:Side=view.side,basedOn?:string,currentBase?:FileTarget) {
    setPreparedTeam(undefined);
    const destination=sideKey(side);
    const current=drafts[destination];
    if(current?.followup===(task?.id||'')&&current.basedOn===basedOn&&current.currentBase===currentBase&&(side==='work'||current.handoff))return;
    setBaselines(previous=>({...previous,[destination]:[]}));
    if(task)setTaskSetup(undefined);
    changeDraft({autonomous:undefined,followup:task?.id||'',basedOn,currentBase,handoff:side==='chat'&&!!task},side);
  }
  useEffect(()=>{
    if(draft.followup&&!view.taskId)inputs.current[view.side]?.focus({preventScroll:true});
  },[draft.followup,view.side,view.taskId]);
  function stopReply(requestId?:string) {
    if(!room||blocked)return;
    void act(async()=>{await coreClient.command(requestId?'workspace-chat.stop':'discussion.stop',
      {id:room.id,revision:room.revision,...(requestId?{request_id:requestId}:{})},undefined,key);});
  }
  function continueChapter(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if(!chat||!room||blocked)return;
    void act(async()=>{
      await coreClient.command('workspace-chat.continue',{chat_id:chat.id,channel:view.channel,revision:room.revision,title:chapterTitle,
        ...(chapterNote.trim()?{handoff_note:chapterNote.trim()}:{}),...(chapterWork?{work_id:chapterWork}:{})},undefined,key);
      if(alive.current&&route.current===view){
        setShowEarlier(false);continueDialog.current?.close();setChapterTitle('');setChapterNote('');setChapterWork('');
      }
    });
  }
  function addObject(reference:WorkspaceObjectReference) {
    changeDraft(previous=>({objects:previous.objects.some(item=>JSON.stringify(item)===JSON.stringify(reference))?
      previous.objects:[...previous.objects,reference]}),split?focusedSide:view.side);
  }
  function selectTarget(file:string,sha256:string) {
    if((split?focusedSide:view.side)==='chat'&&chatDraft.handoff){
      setBaselines(previous=>({...previous,[sideKey('chat')]:[{file,sha256}]}));
      changeDraft({files:[file]},'chat');
      setShowFiles(false);
      return;
    }
    setBaselines(previous=>({...previous,[sideKey('work')]:[]}));
    changeDraft({files:[file],followup:'',handoff:false},'work');
    setShowFiles(false);setTaskSetup(sideKey('work'));
    location.hash=workspaceHref(view.chatId,view.channel,'work');
  }
  function handoffSelection(entry:Draft,choice:Choice) {
    const fromChat=chatTurn(entry,choice.member.provider);
    const fromWork=sessionFor('work')[workSlot];
    const saved=fromWork?.id===choice.connection.id&&fromWork.revision===choice.member.connection_revision?fromWork:undefined;
    if(fromChat?.connection.id!==choice.connection.id)return selectionFor(choice,'work',saved);
    return selectionFor(choice,'work',{...fromChat.settings,access:fromChat.settings.access||saved?.access,
      sessionFullAccess:fromChat.settings.access?fromChat.settings.sessionFullAccess:saved?.sessionFullAccess});
  }
  function workFields(side:Side,prepared?:Draft) {
    const destination=sideKey(side);
    const entry=prepared||drafts[destination]||emptyDraft;
    const discussion=!entry.team&&!entry.windowOnly&&side==='work'&&!entry.followup&&!entry.files.some(file=>file.trim())&&!entry.objects.length&&!!entry.discussionOnly;
    const withoutFiles=!entry.localFiles.length&&!entry.files.some(file=>file.trim())&&!entry.objects.length&&!entry.method&&!entry.currentBase&&!entry.basedOn&&!entry.windowOnly;
    const plain=withoutFiles&&!entry.quotes.length;
    const chosenTask=entry.team?undefined:entry.followup||(side==='work'&&!discussion&&taskSetup!==destination&&!entry.files.length?view.taskId:undefined);
    const followup=followupChoices.find(task=>task.id===chosenTask);
    const unavailableFollowup=!!entry.followup&&!followup||!!followup&&!partnerIds.includes(followup.partner_id);
    const files=followup?(followup.files||(followup.file?[followup.file]:[])):entry.files;
    const hashes=baselines[destination];
    const baseAttempt=entry.basedOn||(!entry.followup?view.workVersion:undefined);
    const delivered=followup?.delivery&&(!baseAttempt||baseAttempt===followup.delivery.attempt_id)?followup.delivery:undefined;
    const current=followup?entry.currentBase:undefined;
    const archivedTargets=(delivered||current)&&files.map(file=>{
      if(file===current?.file)return current;
      const source=Object.entries(delivered?.locations||{}).find(([,path])=>path===file)?.[0]||file;
      return {file,sha256:delivered?.manifest?.[source]?.sha256||(files.length===1?delivered?.sha256:undefined)};
    });
    const targets=current&&!files.includes(current.file)?undefined:
      archivedTargets?.every((target):target is FileTarget=>!!target.sha256)?archivedTargets:current?undefined:
      !files.length||(files.length===1&&!files[0].trim())?[]:
      hashes?.length===files.length&&hashes.every((target,index)=>target.file===files[index])?hashes:undefined;
    const handoffProviders=entry.handoff&&view.channel==='group'?[...new Set([...parseWorkspaceMentions(entry.text).providers,
      ...entry.recipients])]:requestedPartners;
    const chatProvider=entry.handoff&&handoffProviders.length===1?handoffProviders[0]:undefined;
    const chatChoice=chatProvider?chatTurn(entry,chatProvider):undefined;
    const discussionMention=discussion?parseWorkspaceMentions(entry.text).providers[0]:undefined;
    const forRecipient=(setting:TurnSelections[string])=>discussionMention&&setting&&
      allChoices.some(item=>item.connection.id===setting.id&&item.member.provider!==discussionMention)?undefined:setting;
    const workDefault=!entry.team?forRecipient(sessionFor('work')[workSlot]):undefined;
    const workTurn=forRecipient(entry.configurations[workSlot]);
    const handoff=chatChoice?handoffSelection(entry,chatChoice):undefined;
    const selection=selectedTurn(workTurn,handoff||workDefault);
    const needRecipient=entry.handoff&&!entry.configurations[workSlot]&&handoffProviders.length>0&&!chatChoice;
    const fallback=discussionMention||(view.channel!=='group'?view.channel:undefined);
    const connection=needRecipient||discussionMention&&!partnerIds.includes(discussionMention)?undefined:effectiveTurn(allChoices,'work',selection,!entry.team&&fallback?defaultConnection(fallback):undefined);
    const windowAvailable=!followup&&targets?.length===0&&!entry.localFiles.length&&!entry.objects.length&&connection?.connection.permission_modes?.some(mode=>mode.id==='computer_only'&&mode.supported&&mode.requires_computer_window);
    const windowOnly=!followup&&!!entry.windowOnly;
    const confirmed=windowOnly?!!(windowAvailable&&entry.computerWindow):!connection||confirmedAccess(connection,entry.fullConfirmation);
    const basedOn=baseAttempt||delivered?.attempt_id;
    const running=(followup?.active_attempt_id&&followup.origin.chat_id===view.chatId&&followup.origin.channel===view.channel?followup:undefined);
    const supplement=running&&plain&&!view.workVersion&&!discussion?running:undefined;
    return {destination,entry,supplement,followup,unavailableFollowup,files,targets,
      handoff,workTurn,workDefault,selection,discussionMention,connection,confirmed,windowAvailable,windowOnly,discussion,basedOn,isWork:side==='work'&&!discussion||entry.handoff||!!entry.followup};
  }
  function canAnswer(message:Message) {
    return !blocked&&optionsReady&&!!message.member&&partnerIds.includes(message.member.provider);
  }
  function chooseAnswer(message:Message,answer:SelectedAnswer) {
    if(!canAnswer(message)||!chat||!room)return;
    const side=message.location?.side||'chat', destination=sideKey(side);
    if(answer==='compose'){
      setFocusedSide(side);
      setAnswerDrafts(previous=>({...previous,[destination]:previous[destination]?.id===message.id?
        previous[destination]:{id:message.id,text:''}}));
      return;
    }
    void act(async()=>{
      await coreClient.command('workspace-chat.message',{chat_id:chat.id,channel:view.channel,revision:room.revision,
        side,text:'',mentions:[],choice:{id:message.id,...answer}},undefined,key);
      if(alive.current)setAnswerDrafts(previous=>previous[destination]?.id===message.id?{...previous,[destination]:undefined}:previous);
    },answerDrafts[destination]);
  }
  function autonomousContext({entry,connection,followup,discussion,windowOnly}:ReturnType<typeof workFields>):AutonomousContext {
    const reason=entry.team||followup||entry.followup?'当前正在接续任务。请先切换到新任务。':
      discussion?'本轮已选仅讨论。请先切回工作。':
      windowOnly?'本轮仅允许操作指定窗口，请先退出窗口模式。':
      entry.files.some(file=>file.trim())||entry.objects.length||entry.method||entry.localFiles.length?
        '本轮有单人任务的编辑目标、附件或技能。请先移除，或继续单人委托。':
      entry.memoryScope==='pair'?'仅两人可读的内容请单独发送。':undefined;
    const people=connection&&!reason?partnerIds.flatMap(id=>{
      if(id===connection.member.provider)return [];
      // Use saved invitations from this conversation only. Another unsent
      // draft's one-turn permission must never authorize this assignment.
      const turn=effectiveTurn(members(id),'chat',chatSettings[id],defaultConnection(id));
      return turn&&turn.settings.invitation!=='off'&&!turn.member.connection_id.startsWith('chat-api:')?[turn]:[];
    }):[];
    return {lead:connection,people,confirmation:entry.fullConfirmation,reason};
  }
  function transferMaintenance(side:Side,kind:'repair'|'upgrade') {
    if(!chat||blocked)return;
    const {entry}=workFields(side),text=entry.text.trim();
    if(!text||entry.memoryScope==='pair')return;
    if(entry.localFiles.length||entry.quotes.length||entry.objects.length||entry.files.some(file=>file.trim())){
      setActionError('维护草稿只接收本条文字。请先移除附件、引用和编辑目标。草稿已保留。');return;
    }
    if(Array.from(text).length>4000){
      setActionError('维护说明最多 4000 字。请精简后再转交，草稿已保留。');return;
    }
    const source=view.channel==='group'?workspaceHref(chat.id,'group',side):'#workspace';
    transferWorkspaceRequest(text,kind,side,source);
  }
  function submit(event:FormEvent,side:Side) {
    event.preventDefault();
    if(blocked||!optionsReady||!chat||!room||side==='chat'&&chatSend.syncing)return;
    const {destination,entry,supplement,followup,unavailableFollowup,targets,connection,confirmed,windowOnly,discussion,basedOn,isWork}=workFields(side);
    const text=entry.text.trim();
    if(!supplement&&(!isWork&&side==='chat'&&uninstalled||followup&&!partnerIds.includes(followup.partner_id))){
      setActionError('指定伙伴尚未安装，请安装后再发送或改选伙伴。草稿已保留。');return;
    }
    if(entry.plan){
      if(entry.plan.destinationProject!==chat.project_id){
        setActionError('草稿引用与当前项目不符，请移除后重新选择。');return;
      }
      if(isWork||supplement||entry.team||entry.autonomous||preparedTeam?.destination===destination||
         entry.deliverySource||discussion&&entry.localFiles.length){
        setActionError('草稿仅供讨论，请在 Chat 或 Work 的「仅讨论」中发送。需要执行工作时请先移除草稿引用。');return;
      }
      if(!discussion&&!mentions.length){setActionError('请先点名要阅读草稿的伙伴，再发送消息。');return;}
    }
    const planReference=entry.plan?{task_plan:{id:entry.plan.id,revision:entry.plan.revision,project_id:entry.plan.destinationProject}}:{};
    if(entry.deliverySource&&(isWork||discussion)){
      setActionError('请先把引用发给群聊中的原生伙伴，或取消本次引用。');return;
    }
    if(!text)return;
    const memory=entry.memoryScope?{memory_scope:entry.memoryScope}:{};
    if(entry.memoryScope&&(supplement||entry.team||entry.memoryScope==='pair'&&(entry.autonomous||preparedTeam?.destination===destination))){
      setActionError('当前入口无法单独设置记忆范围。请单独发送，草稿已保留。');return;
    }
    const recipient=isWork||discussion?followup?.partner_id||connection?.member.provider:view.channel;
    if(entry.memoryScope==='pair'&&(view.channel==='group'||recipient!==view.channel)){
      setActionError('仅两人可读的内容只能发给当前私聊伙伴。请核对执行伙伴，草稿已保留。');return;
    }
    if(entry.localFiles.length&&!isWork&&apiReplies.length){
      setActionError('纯文字 API 无法读取本机附件，请切换到可用的工作端或移除附件。');return;
    }
    if(discussion&&entry.localFiles.length){
      setActionError('本轮仅讨论，请先移除附件或切回工作。草稿已保留。');return;
    }
    if(starting&&intendedProject&&!project){setActionError('项目已不可用，请重新选择。');return;}
    if(entry.autonomous){
      const {approved,retry,stamp}=entry.autonomous;
      const request=autonomousRequest(autonomousContext(workFields(side,entry)),approved,retry);
      if(side!=='work'||pure||starting||!request||request.choice.stamp!==stamp){
        setActionError('分工、连接或权限已变化。请移除本轮分工并重新选择，草稿已保留。');return;
      }
      void act(async()=>{
        await coreClient.command('workspace-chat.message',{chat_id:chat.id,channel:view.channel,revision:room.revision,
          side:'work',text,quotes:quoteWire(entry.quotes),...request.payload,...memory},undefined,key);
        if(alive.current)setDrafts(previous=>previous[destination]===entry?{...previous,[destination]:emptyDraft}:previous);
      },entry);
      return;
    }
    if(preparedTeam?.destination===destination&&!entry.team&&!entry.followup){
      const team=collaborations.current[side];
      void act(async()=>{
        if(!team)throw Error('协作分工已变化，请重新选择伙伴。');
        await team.sendPrepared();
        if(alive.current){
          setPreparedTeam(current=>current===preparedTeam?undefined:current);
          setDrafts(previous=>previous[destination]===entry?{...previous,[destination]:emptyDraft}:previous);
        }
      },entry);
      return;
    }
    const source=location.hash;
    setSteerNotice('');
    void act(async()=>{
      const identity={chat_id:chat.id,channel:view.channel};
      // Freeze only the references shown in the draft. Removed quotes must stay removed.
      const quotes=entry.quotes;
      const objects=entry.objects;
      const references=quoteWire(quotes);
      let attachments;
      if(entry.localFiles.length){
        const controller=new AbortController();
        importing.current=controller;
        try{
          attachments=await prepareAttachments(entry.localFiles,objects,pure?null:chat.project_id,controller.signal,
            value=>{if(alive.current)setTransfer({...value,destination});});
        }finally{
          importing.current=undefined;
          if(alive.current)setTransfer(undefined);
        }
      }else attachments=objects.length?{object_references:objectWire(objects)}:{};
      const additions={...attachments,...(entry.method?{method:entry.method}:{})};
      let taskId:string|undefined;
      if(supplement){
        if(text.length>4000)throw Error('本轮补充最多 4000 字，草稿已保留。');
        // Recheck before the first dispatch. Never replay an uncertain steer or queue command.
        const {work:fresh}=await coreClient.request<{work:WorkDetail}>('v1/workspace-work?'+new URLSearchParams({id:supplement.id}));
        if(!alive.current||source!==location.hash)return;
        const attempt=supplement.active_attempt_id;
        if(!attempt||fresh.id!==supplement.id||fresh.instructions.at(-1)?.attempt_id!==attempt||
           fresh.origin.chat_id!==chat.id||fresh.origin.channel!==view.channel)throw Error('任务已有新一轮，请核对最新结果。草稿已保留。');
        if(fresh.state==='DELIVERED'&&fresh.delivery?.attempt_id===attempt){
          const version=fresh.delivery;
          const names=fresh.files||(fresh.file?[fresh.file]:[]);
          const frozen=names.map(file=>({file,sha256:version.manifest?.[file]?.sha256||(names.length===1?version.sha256:undefined)}));
          if(frozen.some(file=>!file.sha256))throw Error('请核对本轮交付文件。草稿已保留。');
          const result=await coreClient.command<{id:string}>('workspace-work.follow-up',{
            ...identity,side,text,id:fresh.id,targets:frozen,references:[],deliver:entry.deliver,
            based_on_attempt_id:attempt,...(side==='chat'?{chat_revision:room.revision}:{})
          },undefined,workOwner(view));
          taskId=result.receipt.id;
        }else if(supplement.can_steer&&supplement.run_id){
          await coreClient.command('partner.workspace-steer',{run_id:supplement.run_id,attempt_id:supplement.active_attempt_id,text},undefined,workOwner(view));
          if(source===location.hash)setSteerNotice('已提交本轮补充，接收情况见运行记录。');
        }else{
          await coreClient.command('workspace-work.queue',{...identity,id:supplement.id,attempt_id:supplement.active_attempt_id,side,text},undefined,workOwner(view));
        }
      }else if(isWork){
        if(chatOnly)return;
        if(unavailableFollowup||!targets||!followup&&(!connection||!confirmed))return;
        const payload={...identity,side,text,targets,references,deliver:entry.deliver,...additions,...memory,
          ...(side==='chat'?{chat_revision:room.revision}:{})};
        const result=followup?await coreClient.command<{id:string}>('workspace-work.follow-up',{...payload,id:followup.id,
          ...(entry.currentBase?{base_mode:'current'}:basedOn?{based_on_attempt_id:basedOn}:{})},undefined,workOwner(view)):
          await coreClient.command<{id:string}>('workspace-work.send',{...payload,partner_id:connection!.member.provider,
            ...(entry.team?{source_collaboration:{item_id:entry.team.id,revision:entry.team.handoff_revision}}:{}),
            connection_id:connection!.connection.id,connection_revision:String(connection!.connection.revision),
            model:connection!.member.model,effort:connection!.member.effort,tier:connection!.member.tier,
            ...(entry.title?.trim()?{title:entry.title.trim()}:{}),
            ...(windowOnly?{work_access:'computer_only',computer_window:entry.computerWindow}:
               {work_access:connection!.value.access,...(connection!.fullOverride?{confirm_full_access:true}:{})})},undefined,workOwner(view));
        taskId=result.receipt.id;
      }else if(discussion){
        const parsed=parseWorkspaceMentions(text);
        if(parsed.unknown.length&&!parsed.providers.length)throw Error('未识别点名的伙伴，请检查名称后再发送。');
        if(!connection){openConfiguration('work','work');return;}
        if(!confirmed)return;
        await coreClient.command('workspace-chat.message',{...identity,revision:room.revision,side:'work',text,...memory,...planReference,
          mentions:[connection.member],quotes:references,
          ...(entry.method?{method:entry.method}:{}),
          partner_access:partnerAccess([connection],entry.fullConfirmation)},undefined,key);
      }else{
        if(missingMention||privateNeedsConnection||awaitingConfirmation.length)return;
        const mode=mentions.length>1?entry.mode:'parallel';
        // An API-only reply has no execution permissions. If the server can
        // still route to a native connection, keep an explicit restriction.
        const access=partnerAccess(connectionTurns.filter(item=>!apiReplies.includes(item.member.provider)||
          !data?.chat_api?.[item.member.provider]?.preferred&&
          (item.settings.access==='workspace'||item.settings.access==='auto'&&item.connection.work_access==='full')),entry.fullConfirmation);
        if(mode==='discussion'&&!entry.discussionRounds)return;
        const address=starting?{project_id:intendedProject,channel:view.channel}:identity;
        const cooperation=!entry.plan&&mentions.length===1&&!metered.length?candidates.flatMap(turn=>{
          if(!pure&&!confirmedAccess(turn,entry.fullConfirmation))return [];
          const provider=turn.member.provider;
          return [{member:turn.member,scope:invitationScope(pure?undefined:nativeTurns[0],turn),
            permission:pure?{}:partnerAccess([turn],entry.fullConfirmation)[provider]}];
        }):undefined;
        const payload={...address,revision:room.revision,side:'chat',text,mentions,quotes:references,mode,...memory,...planReference,
          ...(Object.keys(access).length?{partner_access:access}:{}),...(cooperation?{cooperation}:{}),...(entry.deliverySource?{delivery_source:entry.deliverySource}:{}),
          ...(cooperation&&!pure&&chatChoices[0]?.settings.retryOnce?{retry_arrangement_once:true}:{}),
          ...(mode==='discussion'?{discussion_rounds:entry.discussionRounds}:{}),...additions};
        const commandId=chatSend.begin(destination,entry);
        scrollPositions.current[destination]={top:0,bottom:true};
        inputs.current.chat?.focus({preventScroll:true});
        let sent;
        try {
          // Join the existing refresh if a Work reply may just have landed.
          // Never retry a send or rebase over a different user instruction.
          const reading=roomRead.current;
          if(!starting&&reading?.key===key&&room.replies?.some(r=>r.status==='running'&&
            room.messages.some(m=>m.id===r.message_id&&m.location?.side==='work'))){
            payload.revision=revisionForChatSend(room,(await reading.result).room);
          }
          sent=await coreClient.command<{chat_id:string;channel:string;message_id:string}>(
            'workspace-chat.message',payload,commandId,starting?'workspace-chat:new':key);
          if('local_files' in attachments)for(const item of attachments.local_files||[]){
            if(item.upload_id)void cancelUpload(item.upload_id);
          }
        } catch(error) {
          // Reconciliation must use the submitted settings, even after a reload.
          if(starting&&error instanceof CoreRequestError&&error.unknown&&Object.keys(chatSettings).length){
            const pendingKey=settingsKey('pending:'+commandId,'chat');
            try{if(pendingKey)sessionStorage.setItem(pendingKey,JSON.stringify(chatSettings));}catch{/* The draft remains available in memory. */}
          }
          if(alive.current)chatSend.reject(commandId,error,destination,entry,!starting||roomOwner(route.current)===key);
          throw error;
        }
        if(starting)bindChatSettings(sent.receipt.chat_id,sent.receipt.channel,chatSettings);
        if(!alive.current)return;
        const target={...view,chatId:sent.receipt.chat_id,channel:sent.receipt.channel};
        chatSend.recorded(commandId,sent.receipt.message_id,roomOwner(target));
        if(starting&&source===location.hash&&roomOwner(route.current)===key)enteredChat(sent.receipt.chat_id,view.channel);
        return;
      }
      if(!alive.current)return;
      setDrafts(previous=>previous[destination]===entry?{...previous,[destination]:emptyDraft}:previous);
      if(taskId)setPickingFor(undefined);
      if(taskId)setTaskSetup(previous=>previous===destination?undefined:previous);
      if(taskId&&(side==='work'||entry.handoff&&!followup)&&source===location.hash&&roomOwner(route.current)===key)location.hash=workspaceHref(followup?.origin.chat_id||chat.id,followup?.origin.channel||view.channel,'work',{kind:'task',id:taskId});
    },entry);
  }
  async function check(id:string) {
    const source=location.hash;
    await act(async()=>{
      const result=await coreClient.receipt(id);
      if(result.state!=='RECORDED')throw Error('原操作仍待核对，请保留当前草稿。');
      const receipt=result.receipt;
      const first=result.kind==='workspace-chat.message'&&pending.some(item=>item.id===id&&item.owner==='workspace-chat:new');
      if(first&&receipt?.chat_id&&receipt.channel){
        const pendingKey=settingsKey('pending:'+id,'chat');
        bindChatSettings(receipt.chat_id,receipt.channel,readSessionTurn(pendingKey,'sessionStorage'));
        try{if(pendingKey)sessionStorage.removeItem(pendingKey);}catch{/* Storage is optional. */}
      }
      if(!alive.current)return;
      if(result.kind==='workspace-chat.message'){
        const chatId=receipt.chat_id||view.chatId,channel=receipt.channel||view.channel;
        chatSend.recorded(id,receipt.message_id,roomOwner({...view,chatId,channel}));
        if(first&&starting&&source===location.hash&&route.current===view&&channel===view.channel)enteredChat(chatId,channel);
        return;
      }
      if(source!==location.hash||route.current!==view)return;
      if(receipt?.id&&result.kind==='workspace-chat.create'){
        followOnDialog.current?.close();
        focusNewChat.current=receipt.id;
        location.hash=workspaceHref(receipt.id,typeof receipt.channel==='string'?receipt.channel:'group');
      }
      if(result.kind==='workspace-chat.handoff'&&typeof receipt?.href==='string'&&receipt.href.startsWith('#workspace/')){
        for(const side of ['chat','work'] as const){
          changeDraft(current=>current.text.trim()===receipt.command_text?emptyDraft:{},side);
        }
        location.hash=receipt.href;
      }
      if(String(result.kind).startsWith('workspace-location.')){
        if(starting&&locationDialog?.kind==='create'&&locationDialog.forDraft&&receipt.project_id)chooseProject(receipt.project_id);
        setLocationDialog(undefined);
      }
      if(result.kind==='workspace-decision.save')setDecisionEditor(undefined);
      if(result.kind==='workspace-decision.archive')setArchiveDecision(undefined);
      if(result.kind==='workspace-chat.continue'){
        continueDialog.current?.close();setChapterTitle('');setChapterNote('');setChapterWork('');setShowEarlier(false);
      }
      if(result.kind==='workspace-work.queue'&&receipt?.queued){
        const item=receipt.queued as import('./workspace-chat-data').Supplement;
        if(item.origin.chat_id===view.chatId&&item.origin.channel===view.channel)
          changeDraft(current=>current.text.trim()===item.text?emptyDraft:{},item.origin.side);
        return;
      }
      if(result.kind==='partner.workspace-steer')setSteerNotice('已找到原补充回执，请查看运行记录，勿重复发送。');
      if(receipt?.id&&String(result.kind).startsWith('workspace-work.')){
        const latest=await coreClient.request<{work:WorkDetail}>('v1/workspace-work?'+new URLSearchParams({id:receipt.id}));
        if(source!==location.hash||route.current!==view)return;
        const instruction=latest.work.instructions.find(item=>item.id===id);
        if(instruction&&instruction.origin.chat_id===view.chatId&&instruction.origin.channel===view.channel){
          changeDraft(current=>current.text.trim()===instruction.text&&current.handoff===(instruction.origin.side==='chat')?emptyDraft:{},instruction.origin.side);
        }
        if(instruction?.origin.side==='work'||result.kind==='workspace-work.send')location.hash=workspaceHref(latest.work.origin.chat_id,latest.work.origin.channel,'work',{kind:'task',id:receipt.id});
      }
    });
  }

  const projectRows=data?.projects||[];
  const navigation=data&&<WorkspaceNavigation data={data} view={view} busy={blocked} onNew={openNew}
    onOverview={setOverviewId} draftProject={draftOccupied?intendedProject:null}
    onProjectRemoved={id=>{
      if(id===intendedProject&&!draftOccupied)setIntendedProject(null);
      if(id===overviewId)setOverviewId('');
    }}
    onOrganized={row=>setDirectory(current=>{
      if(!current)return current;
      const chats=current.chats.map(item=>item.id===row.id&&(item.organize_revision??0)<=(row.organize_revision??0)
        ?{...item,...row,section:row.section,workspace_owner_id:row.workspace_owner_id}:item);
      const sections=row.section?[...new Set([...(current.sections||[]),row.section])]:current.sections;
      return {...current,chats,sections};
    })}
    onDeleted={id=>{
      setDirectory(current=>current&&({...current,chats:current.chats.filter(item=>item.id!==id)}));
      if(location.hash.split('/')[1]===encodeURIComponent(id)){
        const next=data.chats.find(item=>item.id!==id&&canResume(item));
        location.hash=next?workspaceHref(next.id,next.last_channel,next.last_side):'#workspace';
      }
    }}
    onLocation={openLocation} refresh={reload} onRelease={project=>void act(async()=>{
      await coreClient.command('workspace-location.release',{project_id:project.id},undefined,'workspace-chat:new');
    })}/>;
  const activity=room?.pending?.run_id||room?.pending?.source?.run_id;
  const channelTasks=work.tasks.filter(item=>item.origin.channel===view.channel);

  const workTimeline=[...channelTasks,...channelTeams].sort((first,second)=>first.created-second.created);
  const visibleWork=chapter&&!showEarlier?workTimeline.filter(item=>item.created>chapter.at||
    ('task_id' in item&&Math.max(item.last_instruction_at||0,item.delivery?.at||0)>chapter.at)):workTimeline;
  const displayedWork=[
    ...visibleWork.map(task=>({at:task.created,task,message:undefined,turn:undefined})),
    ...channelTeams.flatMap(task=>(task.turns||[]).filter(turn=>!chapter||showEarlier||turn.at>chapter.at)
      .map(turn=>({at:turn.at,task,message:undefined,turn}))),
    ...workMessages.filter(message=>!chapter||showEarlier||message.at>chapter.at||message.id===view.messageId)
      .map(message=>({at:message.at,task:undefined,message,turn:undefined}))].sort((left,right)=>left.at-right.at);
  const visibleSides:Side[]=chatOnly?['chat']:split&&!view.taskId?['chat','work']:[showFiles?focusedSide:view.side];
  const comparing=comparisonOpen&&selected.length>=2&&!view.taskId&&!showFiles&&(split||view.side==='chat');
  const withInspector=!chatOnly&&(!!view.taskId||showFiles);
  // Reopening the rail while panes share space only applies to this layout.
  // The user's single-pane choice survives changes between nested panels.
  const divided=visibleSides.length===2||comparing||withInspector||readerOpen;
  const showPeers=divided?temporaryPeers:singlePeers;
  const setShowPeers=divided?setTemporaryPeers:setSinglePeers;
  useLayoutEffect(()=>setTemporaryPeers(false),[key,visibleSides.length,comparing,view.taskId,showFiles,readerOpen]);
  function continueTeam(team:TeamWork) {
    setPreparedTeam(undefined);
    const destination=sideKey('work');
    const current=drafts[destination]||emptyDraft;
    if(current.text.trim()||current.quotes.length||current.objects.length||current.files.some(file=>file.trim())||
       current.followup||current.method||current.team||current.autonomous||current.title||current.windowOnly){
      setActionError('Work 中还有未发送的草稿，请先发送或清空草稿再接续。');
      return;
    }
    setActionError('');
    setTaskSetup(destination);
    setBaselines(previous=>({...previous,[destination]:[]}));
    const preferred=team.alternate_connection;
    const recipient=preferred&&allChoices.find(option=>option.connection.id===preferred.id&&
      String(option.connection.revision)===String(preferred.revision)&&quota[preferred.id]?.state!=='exhausted');
    changeDraft({...emptyDraft,fullConfirmation:undefined,computerWindow:undefined,currentBase:undefined,basedOn:undefined,
      configurations:{...current.configurations,[workSlot]:recipient?selectionFor(recipient,'work'):undefined},team,title:teamTitle(team),
      files:team.output?[team.output]:[],text:teamInstruction},'work');
    inputs.current.work?.focus();
  }
  function cancelTeam(current:Draft,side:Side) {
    if(!current.team)return;
    changeDraft({team:undefined,text:current.text===teamInstruction?'':current.text,
      title:current.title===teamTitle(current.team)?undefined:current.title,
      files:current.files.length===1&&current.files[0]===current.team.output?[]:current.files},side);
    setTaskSetup(undefined);
    setActionError('');
  }
  function lastChatRequest(){
    return [...messages].reverse().find(message=>message.role==='user'&&message.at>(chapter?.at||0));
  }
  function transferableRequest(){
    const request=lastChatRequest();
    if(!request||restrictedMessage(request))return;
    // A handoff pre-fills plain text, a title and attachments as well as quotes.
    if(messages.some(m=>m.source?.in_reply_to===request.id&&restrictedMessage(m)))return;
    return request;
  }
  function turnQuotes(request:Message){
    const replies=messages.filter(message=>message.role==='assistant'&&message.source?.in_reply_to===request.id);
    return [request,...replies].filter(message=>message.text.trim()).map(message=>quoteRange(message));
  }
  function newTask(side:Side,prepare=false) {
    setPreparedTeam(undefined);
    if(side==='chat'){
      if(blocked||lock.current||!room||pure)return;
      const source=!chatDraft.text.trim()&&!chatDraft.quotes.length&&!chatDraft.localFiles.length&&!chatDraft.objects.length?
        transferableRequest():undefined;
      const original=source&&!source.work_id?source:undefined;
      const originalMember=original?.mentions?.length===1?original.mentions[0]:undefined;
      // The frozen draft and partner reply are already quoted. Reusing the
      // discussion prompt as a work instruction would reopen the draft picker.
      const draftTitle=original?.task_plan?Array.from(original.task_plan_title||'草稿讨论').slice(0,80).join(''):undefined;
      const prepared:Draft={...chatDraft,handoff:true,
        title:chatDraft.title||draftTitle||(original&&!chatDraft.text.trim()?Array.from(original.text.trim().replace(/\s+/g,' ')).slice(0,80).join(''):undefined),
        followup:'',text:chatDraft.text.trim()?chatDraft.text:draftTitle?'请按刚才讨论的草稿要求开始工作。':original?.text||'',
        ...(originalMember&&!chatDraft.recipients.length?{recipients:[originalMember.provider],configurations:originalMember.api_reason?chatDraft.configurations:{
          [originalMember.provider]:{id:originalMember.connection_id,revision:originalMember.connection_revision,
            model:originalMember.model,effort:originalMember.effort},...chatDraft.configurations}}:{}),
        quotes:original?[...turnQuotes(original),...(original.quotes||[]).map(quote=>({...quote,...quote.location}))]:chatDraft.quotes,
        objects:original?.object_references?.map(({text,snapshot_id,...reference})=>reference)||chatDraft.objects};
      setDrafts(previous=>({...previous,[sideKey(side)]:prepared}));
      inputs.current[side]?.focus();
      return;
    }
    changeDraft({handoff:false,followup:'',autonomous:undefined},side);
    setTaskSetup(sideKey(side));
    if(prepare)changeDraft(previous=>({followup:'',
      text:previous.text.trim()?previous.text:previous.quotes.map(quote=>quote.text).join('\n\n').slice(0,16000)||
        transferableRequest()?.text||'',
      title:previous.title||`${chat?.title||'当前会话'} · 补充任务`.slice(0,120),
    }),side);
    inputs.current[side]?.focus();
  }
  function openTaskTool(kind:'document'|'computer',taskId?:string) {
    if(!project||pure)return;
    const original=location.hash;
    const task=work.tasks.find(item=>item.task_id===taskId&&item.id===view.taskId&&item.origin.channel===view.channel);
    const compose=task&&!blocked&&!task.active_attempt_id&&task.state==='DELIVERED'&&task.delivery&&!view.workVersion?
      (instruction:string)=>{
        if(!alive.current||original!==location.hash||lock.current)return;
        const pending=drafts[sideKey(view.side)];
        if(pending&&(pending.text.trim()||pending.team||pending.autonomous||pending.files.length||pending.localFiles.length||pending.objects.length||pending.quotes.length||
          pending.method||pending.windowOnly||pending.followup||pending.title||Object.keys(pending.configurations).length)){
          setActionError('已保留当前草稿。请先处理草稿，再从任务详情选择工具。');return;
        }
        selectFollowup(task,view.side,task.delivery!.attempt_id);
        changeDraft({text:instruction},view.side);
        location.hash=workspaceHref(view.chatId,view.channel,view.side);
      }:undefined;
    window.dispatchEvent(new CustomEvent(`workdesk-${kind}-tools`,{detail:{project_id:project.id,project_root:project.root,
      compose,subject:task&&(task.file||workSubject(task)),...(taskId?{task_id:taskId}:{})}}));
  }
  function chooseMode(next:'chat'|'work'|'split') {
    if(chatOnly&&next!=='chat')return;
    if(starting){inputs.current.chat?.focus();return;}
    setShowFiles(false);
    if(next==='split'){setSplit(true);if(view.taskId)location.hash=workspaceHref(view.chatId,view.channel,view.side);return;}
    setSplit(false);setFocusedSide(next);
    location.hash=workspaceHref(view.chatId,view.channel,next);
  }
  async function exportChat() {
    const onWork=focusedSide==='work';
    const label=onWork?'Work':'Chat';
    let text:string;
    if(onWork){
      type Round={attempt_id:string;text:string;at:number;state:string;answer:string;problem?:string;files:string[];continuation?:string;
        source?:{item_id:string;title:string;reason?:string;revision:string}};
      type Task={id:string;title:string;created:number;partner_id:string;files:string[];rounds:Round[]};
      const saved=await coreClient.request<{tasks:Task[];collaborations:TeamWork[]}>(
        'v1/workspace-work-export?'+new URLSearchParams({chat_id:view.chatId,channel:view.channel}));
      const files=(names:string[],title:string)=>names.filter(Boolean).length?title+' · '+names.filter(Boolean).join('、'):'';
      const records=[...saved.tasks,...saved.collaborations,...workMessages.map(message=>({created:message.at,message}))]
        .sort((a,b)=>a.created-b.created);
      text=records.map(task=>{
        if('message' in task)return '## '+stampMessage(task.created,messageAuthor(task.message))+'\n\n'+task.message.text;
        if('participants' in task){
          return ['## '+task.title,'执行伙伴 · '+task.participants.map(partnerName).join('、')+'  \n状态 · '+workState(task.state),
            '### 任务要求\n\n'+task.requirement,task.reason&&'状态说明 · '+task.reason,task.output&&'指定文件 · '+task.output,
            ...(task.turns||[]).flatMap((turn,i)=>['### 第 '+(i+1)+' 回合 · '+stampMessage(turn.at,partnerName(turn.provider)),
              workState(turn.state),turn.answer,turn.file&&'交付文件 · '+turn.file,'回合记录 · '+turn.attempt_id]),
            '协作记录 · '+task.id].filter(Boolean).join('\n\n');
        }
        return ['## '+task.title,'执行伙伴 · '+partnerName(task.partner_id)+'  \n状态 · '+workState(task.rounds.at(-1)?.state||''),
          files(task.files,'指定文件'),...task.rounds.flatMap((round,i)=>{
            const source=round.source;
            const origin=source&&saved.collaborations.find(team=>team.id===source.item_id);
            return ['### 第 '+(i+1)+' 回合 · '+stampMessage(round.at,partnerName(task.partner_id)),
              round.text,source&&'接手来源 · '+source.title+'（'+source.item_id+'）',
              source?.reason?'接手原因 · '+source.reason:origin?.reason&&'来源协作状态说明 · '+origin.reason,
              round.continuation==='handoff'&&'在新会话接续原任务',workState(round.state),
              round.answer&&'#### 本轮回复\n\n'+round.answer,round.problem&&'执行说明 · '+round.problem,
              files(round.files,'交付文件'),'回合记录 · '+round.attempt_id];
          }),'任务记录 · '+task.id].filter(Boolean).join('\n\n');
      }).join('\n\n');
    }else{
      text=timeline.flatMap(item=>'returned' in item?[]:'## '+stampMessage(item.at,item.message?messageAuthor(item.message):'Workdesk')+'\n\n'+
        ('team' in item?item.team.requirement:item.message?item.message.text:item.compaction?'完成会话压缩':item.receipt.text)).join('\n\n');
    }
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
    if(view.taskId){reload();location.hash=workspaceHref(chat.id,view.channel,view.side);}
    else {setFileFolder('');setShowFiles(value=>!value);}
  }
  function replyStatus(reply:ReplyActivity) {
    if(reply.state==='WAITING_ACCOUNT')return '等待同一账号的其他运行结束或核对 · 尚未派发';
    if(reply.state==='WAITING_APPROVAL')return '等待审批';
    if(reply.state==='WAITING_INPUT')return '等待补充信息';
    if(reply.state==='STOP_REQUESTED')return '正在停止';
    return '正在回复';
  }
  function waiting(reply:ReplyActivity) {
    return reply.state==='WAITING_APPROVAL'||reply.state==='WAITING_INPUT';
  }
  function approvalEntry(reply:ReplyActivity) {
    if(!waiting(reply))return null;
    const run=reply.source?.run_id;
    const approvals=reply.approvals?.filter(item=>run&&item.run_id===run&&item.attempt_id===reply.source?.attempt_id&&item.provider===reply.member.provider);
    if(approvals?.length)return <WorkspaceApprovals inline approvals={approvals} disabled={blocked} onRefresh={reload}/>;
    if(run)return <a className="chip" href={'#work/partners/run/'+encodeURIComponent(run)}>
      {reply.state==='WAITING_INPUT'?'补充信息':'查看审批请求'}<ArrowUpRight/></a>;
    return <p>暂未匹配到这次运行。<a href="#settings/operations">查看待处理请求</a></p>;
  }
  function shownReply(id?:string) {
    if(!id)return;
    return (visibleSides.includes('work')?displayedWork.find(row=>row.message?.id===id)?.message:undefined)||
      (visibleSides.includes('chat')?visibleTimeline.find(row=>row.message?.id===id)?.message:undefined);
  }
  function paneReplies(side:Side) {
    // One live control surface per run. When both panes are open, Work owns the
    // activity reader and Chat keeps its link to the exact task.
    return room?.replies?.filter(reply=>!reply.retried_by&&reply.status!=='completed'&&reply.status!=='skipped'&&
      !(!reply.recovery&&reply.mode==='action'&&reply.reply_id&&(reply.status==='paused'||reply.status==='stopped')&&
        (!reply.boundary_warning||shownReply(reply.reply_id)?.boundary_warning===reply.boundary_warning)&&
        room.messages.some(m=>m.id===reply.reply_id&&m.handoff))&&
      (records.has(reply.message_id)?(visibleSides.includes('work')?'work':'chat'):
        room.messages.find(message=>message.id===reply.message_id)?.location?.side||'chat')===side)||[];
  }
  const [forwardTarget,setForwardTarget]=useState<{id:string;group:Room}>();
  function forwardControls(message:Message){
    if(!message.forward||message.forwarded||!chat||view.channel==='group')return null;
    if(reviewPending(message)||message.memory_privacy&&!message.public_forward)return null;
    const group=forwardTarget?.id===message.id?forwardTarget.group:undefined;
    const question=group?.messages.slice().reverse().find(m=>m.role==='user'&&m.flow&&m.at>(group.chapters?.at(-1)?.at||0));
    const leader=question?.flow?.lead;
    const active=group?.replies?.filter(r=>r.message_id===question?.id&&r.status==='running'&&r.can_steer&&r.source?.run_id);
    const text='用户授权 '+partnerName(message.member!.provider)+' 转达：'+message.forward;
    return <section className="wd-action-request"><p>待转达 · {message.forward}</p>
      {!group?<button className="chip" type="button" disabled={blocked} onClick={()=>void act(async()=>{
        const target=await coreClient.request<ChatRead>('v1/workspace-chats?'+new URLSearchParams({id:chat.id,channel:'group',scope:'room'}));
        if(target.room)setForwardTarget({id:message.id,group:target.room});
      })}>选择转达方式</button>:<>
        {active?.map(r=><button className="chip" type="button" key={r.id} disabled={blocked} onClick={()=>void act(async()=>{
          await coreClient.command('partner.workspace-steer',{run_id:r.source!.run_id,attempt_id:r.source!.attempt_id,text},
            message.id,key);
          setSteerNotice('已提交到群聊当前回合，采用情况以工作端回执为准。');setForwardTarget(undefined);
        })}>立即补充给 {partnerName(r.member.provider)}</button>)}
        {leader&&question?<button className="chip" type="button" disabled={blocked} onClick={()=>void act(async()=>{
          await coreClient.command('workspace-chat.forward',{id:group.id,revision:group.revision,origin:room!.id,
            source:message.id,target:question.id},message.id,key);
          setForwardTarget(undefined);setSteerNotice('已转达，交给群聊负责人下一轮处理。');
        })}>下一轮交给 {partnerName(leader)}</button>:<small>群聊还没有可接续的任务。</small>}
        <button type="button" className="chip" onClick={()=>setForwardTarget(undefined)}>取消</button>
      </>}
    </section>;
  }
  function delegationStatus(message:Message) {
    const record=records.get(message.id);
    if(!record)return null;
    const active=room?.replies?.find(r=>r.id===record.active_id);
    const state=record.state==='completed'?'已交付':record.state==='running'&&active&&waiting(active)?replyStatus(active):
      ({running:'执行中',queued:'排队中',paused:'已暂停',stopped:'已停止',failed:'执行失败',
        action_pending:'等待授权',handoff_pending:'原交接已归档',unknown:'回执待核对'} as Record<string,string>)[record.state]||'等待进度';
    return <section className="task-receipt wd-delegated-work" aria-label="已交给 Work">
      <span>已交给 Work · {active&&record.state!=='completed'?partnerName(active.member.provider)+' '+stageLabel[active.stage!]+' · ':''}{state}</span>
      <a className="receipt-link" href={workspaceHref(view.chatId,view.channel,'work',{kind:'message',id:record.id})}
        onClick={()=>{setShowFiles(false);setFocusedSide('work');}}>查看协作进展<ArrowUpRight/></a>
    </section>;
  }
  function replyCards(replies:NonNullable<Room['replies']>,side:Side,historical=false) {
    // The request already shows the full route. Keep the active step and a single cancellation for its queue.
    const shownQueues=new Set<string>();
    return replies.map(reply=>{
      if(reply.stage&&reply.status==='queued'){
        if(shownQueues.has(reply.message_id))return null;
        shownQueues.add(reply.message_id);
      }
      const name=partnerName(reply.member.provider);
      const shown=shownReply(reply.reply_id);
      const pending=reply.status==='running'||reply.status==='queued';
      // A returning partner receives the original brief again. Only collapse that
      // exact reference in the live card. Any distinct instructions stay visible.
      const repeatsRequest=pending&&reply.stage==='resume'&&reply.brief&&
        room?.messages.some(m=>m.id===reply.message_id&&m.role==='user'&&m.text===reply.brief);
      const brief=repeatsRequest?(side==='work'&&(
        reply.sender&&reply.sender!=='讨论汇总'?'已收到 '+partnerName(reply.sender)+' 交回的成果。':'已收到伙伴的回复。'
      )):reply.brief;
      const label=reply.status==='queued'?(reply.stage?'等待前一步':'排队中'):reply.status==='running'?
        (reply.stage&&replyStatus(reply)==='正在回复'?'执行中':replyStatus(reply)):
        reply.status==='action_pending'?'等待授权':reply.status==='handoff_pending'?'原交接已归档':reply.status==='unknown'?'回执待核对':reply.status==='stopped'?'已停止':reply.status==='paused'?'等待重新安排':'回复失败';
      const needsAction=reply.status==='running'&&waiting(reply);
      const stop=pending&&<button className="chip" type="button" disabled={blocked} onClick={()=>stopReply(reply.id)}>{reply.status==='queued'?reply.stage?'取消后续协作':'取消排队':'停止回复'} · {name}</button>;
      return <section className={historical?'wd-chat-history':'wd-chat-pending'} data-waiting={needsAction}
        id={'workspace-reply-'+reply.id} tabIndex={-1} key={reply.id}>
        <div className="wd-reply-heading"><p role={historical?'note':'status'}>{name} · {reply.stage?stageLabel[reply.stage]+' · ':''}{reply.mode==='discussion'?'第 '+reply.round+' 轮 · ':''}{historical?'当次':''}{label} {timeElement(reply.started_at||reply.at)}
          {reply.status==='running'&&<ReplyElapsed since={reply.started_at||reply.at}/>}</p>{needsAction&&stop}</div>
        {reply.problem&&reply.problem!==shown?.handoff?.problem&&reply.problem!==shown?.boundary_warning&&<p>{reply.problem}</p>}
        {reply.retry_of&&<p>{reply.automatic_retry?'按授权自动重试':'已重新提交安排'} · 仅一次</p>}
        {reply.boundary_warning&&reply.boundary_warning!==reply.problem&&reply.boundary_warning!==shown?.boundary_warning&&
          reply.boundary_warning!==shown?.handoff?.problem&&
          <p role="note">{reply.boundary_warning}</p>}
        {reply.status==='unknown'&&!reply.recovery&&<p>请先核对原运行，避免重复提交。
          {reply.source?.run_id&&<a className="chip" href={'#work/partners/run/'+encodeURIComponent(reply.source.run_id)}>查看原运行</a>}
        </p>}
        {room&&(reply.recovery==='correct'||reply.recovery==='unsent')&&<div className="wd-action-request">
          <p>会向 {name} 发起新一轮调用，可能消耗用量。仅可重试一次。</p>
          <button className="chip" type="button" disabled={blocked} onClick={()=>void act(async()=>{
            await coreClient.command('workspace-chat.retry-arrangement',{id:room.id,revision:room.revision,request_id:reply.id},undefined,key);
          })}>{reply.recovery==='correct'?'请原伙伴纠正一次':'重新提交未发请求'}</button>
        </div>}
        {pending&&brief&&<p className="sub">{brief}</p>}
        {reply.status==='action_pending'&&reply.proposal&&room&&<div className="wd-action-request">
          <b>{reply.proposal.label} · {reply.proposal.people.map(({member,access})=>
            partnerName(member.provider)+' '+modelName(member.model)+' · '+effortLabel(member.effort)+' · '+
            (access==='full'?'完全访问':access==='auto'?'自动审批':'工作区权限')).join('、')}</b>
          <p>{reply.proposal.brief}</p>
          {[true,false].map(approve=><button type="button" key={String(approve)} className="chip" disabled={blocked}
            onClick={()=>void act(async()=>{await coreClient.command('workspace-chat.decide-action',
              {id:room.id,revision:room.revision,request_id:reply.id,approve},undefined,key);})}>
            {approve?'允许本任务邀请':'取消邀请'}
          </button>)}
        </div>}
        {reply.member.api_reason&&pending&&<small>{reply.member.api_reason}，本轮使用 {name} API，按用量计费。</small>}
        {reply.status==='running'&&approvalEntry(reply)}
        {reply.source?.run_id&&(pending||reply.source.run_id!==shown?.source?.run_id)&&
          <TurnActivity runId={reply.source.run_id} active={reply.status==='running'} deferred/>}
        {reply.partial&&<p className="wd-chat-message-text">{reply.partial}</p>}
        {reply.source?.run_id&&<WorkspaceRunSupplement key={reply.source.run_id} runId={reply.source.run_id} attemptId={reply.source.attempt_id}
          enabled={reply.can_steer} label={'补充当前回复 · '+name} disabled={blocked} onRefresh={reload}/>}
        {!needsAction&&stop}
      </section>;
    });
  }

  function pane(side:Side) {
    if(!chat)return null;
    const onWork=side==='work';
    // Anchor resolved runs to their own request, including any file warnings.
    // Use the full pane history so paging an old request out also pages out its notes.
    const requestsInPane=(onWork?workMessages:messages).filter(m=>m.role==='user');
    const earlierRequests=new Set(requestsInPane.slice(0,-1).map(m=>m.id));
    const history=new Map<string,NonNullable<Room['replies']>>();
    const replies=paneReplies(side).filter(reply=>{
      if((reply.status!=='stopped'&&reply.status!=='failed')||reply.recovery||!earlierRequests.has(reply.message_id))return true;
      const prior=history.get(reply.message_id)||[];
      prior.push(reply);
      history.set(reply.message_id,prior);
      return false;
    });
    const pastReplies=(id:string)=>history.has(id)&&replyCards(history.get(id)!,side,true);
    function workMessage(message:Message){
      const focused=view.side==='work'&&view.messageId===message.id;
      const fromChat=message.location?.side!=='work';
      const card=<MessageCard message={message} view={view} detached={fromChat} onFolder={revealFolder} onRefresh={reload} disabled={blocked}
        selected={false} focused={focused} sourceSelection={view.selection} onQuote={quote=>addQuote(quote,'work')}
        onChoose={canAnswer(message)?answer=>chooseAnswer(message,answer):undefined}/>;
      return <div key={message.id} className="wd-work-message" id={'workspace-work-message-'+message.id}>
        {fromChat&&records.has(message.id)?<details className="wd-work-origin" open={focused&&!!view.selection||undefined}>
          <summary>来自 Chat · 查看原始委托 {timeElement(message.at)}</summary>
          {card}
          <a className="receipt-link" href={workspaceHref(view.chatId,view.channel,'chat',{kind:'message',id:message.id})}>回到 Chat<ArrowUpRight/></a>
        </details>:card}
        {pastReplies(message.id)}
      </div>;
    }
    const requests:{id:string;reply:ReplyActivity}[]=replies.filter(reply=>reply.status==='running'&&waiting(reply))
      .map(reply=>({id:reply.id,reply}));
    if(!onWork&&room?.pending&&waiting(room.pending))requests.push({id:'current',reply:room.pending});
    const inFlight=!onWork&&mentions.length===1&&room?.replies?.find(r=>r.status==='running'&&r.member.provider===mentions[0].provider);
    const workContext=workFields(side);
    const {entry,destination,supplement,followup,unavailableFollowup,files,targets,connection,confirmed,windowAvailable,windowOnly,discussion,isWork}=workContext;
    const teamChoice=entry.autonomous||(preparedTeam?.destination===destination&&!entry.team&&!entry.followup?preparedTeam:undefined);
    const usesTeam=!!teamChoice;
    const discussionMentions=discussion?parseWorkspaceMentions(entry.text):undefined;
    const toolsOpen=toolsFor?.destination===destination&&!blocked;
    const allowReferences=!usesTeam&&!supplement&&!entry.team&&!windowOnly;
    const allowSkills=allowReferences&&!followup;
    const pickerActions:PickerAction[]=[];
    if(!usesTeam&&!isWork&&!onWork)pickerActions.push({icon:AtSign,label:'正文提及伙伴',shortcut:'@',
      hint:view.channel==='group'?'插入 @，句首提及会请伙伴回复':'在正文中插入 @',run:()=>composers.current[side]?.mention()});
    if(allowReferences&&!entry.handoff&&!entry.deliverySource&&!entry.followup)pickerActions.push({
      icon:FileText,label:'引用任务草稿',hint:'选择一条，先与伙伴讨论',
      run:()=>setPlanPicker({destination,term:'',initial:entry.plan})});
    if(allowSkills)pickerActions.push({icon:ScrollText,label:'提示词与预设',shortcut:'~',hint:isWork?'配置提示词、技能和工具':'配置提示词和技能',
      run:()=>methods.current[side]?.show()});
    if(!onWork&&!chatOnly)pickerActions.push({icon:entry.handoff?MessageSquare:ListPlus,label:entry.handoff?'返回 Chat 发言':'带到 Work',hint:entry.handoff?undefined:'保留当前草稿，空白时填入可共享的上一轮',run:()=>{
      if(entry.handoff){changeDraft({handoff:false,followup:'',files:[],title:undefined},side);inputs.current[side]?.focus();}
      else newTask(side);
    }});
    if(!onWork&&entry.handoff&&!entry.quotes.length){
      const last=transferableRequest();
      if(last&&!last.work_id)pickerActions.push({icon:MessageSquare,label:'引用上一轮',run:()=>{
        changeDraft({quotes:turnQuotes(last)},side);
        inputs.current[side]?.focus();
      }});
    }
    if(data&&!pure&&!entry.team&&!entry.memoryScope&&onWork)pickerActions.push({icon:Users,label:'协作分工',run:()=>{
      if(entry.objects.length||entry.method?.preset||entry.method?.capabilities?.length){
        setActionError('协作分工不会携带单人任务的文件引用或技能。请移除后再选择分工。');return;
      }
      collaborations.current[side]?.show();
    }});
    if(chat&&!starting&&!usesTeam&&!supplement&&entry.text.trim()&&entry.memoryScope!=='pair'){
      pickerActions.push({icon:FileText,label:'填写报修草稿',hint:'将本条文字带到维护中心',run:()=>transferMaintenance(side,'repair')},
        {icon:ListPlus,label:'填写升级需求',hint:'将本条文字带到维护中心',run:()=>transferMaintenance(side,'upgrade')});
    }
    if(onWork&&!usesTeam&&!supplement&&!followup){
      if(!entry.team&&!entry.windowOnly&&!entry.objects.length&&!entry.localFiles.length&&!entry.files.some(Boolean))pickerActions.push({
        icon:MessageSquare,label:discussion?'切回工作':'仅讨论',hint:'本轮只交流，不执行工作',
        run:()=>changeDraft({discussionOnly:!discussion},side)});
      if(!entry.text.trim()&&(entry.quotes.length||transferableRequest()))
        pickerActions.push({icon:MessageSquare,label:'从聊天填入需求',run:()=>newTask(side,true)});
      if(!windowOnly)pickerActions.push({icon:FolderClosed,label:'选择工作区文件',hint:'指定 Work 编辑目标',run:()=>{
        setPickingFor(destination);
        requestAnimationFrame(()=>{const options=taskOptions.current[side];if(options){
          options.open=true;
          options.querySelector<HTMLElement>('summary')?.focus();
        }});
      }});
    }
    const picking=pickingFor===destination&&!followup;
    function closeOptions(){
      setOptionsFor(undefined);setPickingFor(undefined);
      const panel=taskOptions.current[side];
      if(panel){panel.open=false;panel.querySelectorAll('details').forEach(item=>{item.open=false;});}
      setToolsFor(undefined);
      inputs.current[side]?.focus();
    }
    const answerDraft=answerDrafts[destination];
    const question=answerDraft&&room?.messages.find(message=>message.id===answerDraft.id&&message.choice&&!message.choice.answer_id);
    const inputDisabled=blocked&&(onWork||!chatSend.sending)||!room||(!chatOnly&&workData?.chatId!==view.chatId&&!workError);
    const progress=transfer?.destination===destination?transfer:undefined;
    const addLocalFiles=discussion||!allowReferences||inputDisabled||question?undefined:(selected:File[],folders:string[]=[])=>{
      setToolsFor(undefined);
      const project=pure?null:chat.project_id;
      const valid=selected.filter(file=>Number.isSafeInteger(file.size)&&file.size>0);
      const localFiles=[...entry.localFiles,...valid.map(file=>({file,project}))];
      const error=selected.length?checkAttachments(localFiles,entry.objects.length,project):'请拖入文件，文件夹不能直接添加。';
      const skipped=[...folders,...selected.filter(file=>!valid.includes(file)).map(file=>file.name)];
      setActionError(error||(skipped.length?'已跳过文件夹、空文件或不可用的文件 · '+skipped.join('、'):''));
      if(error||!valid.length)return;
      changeDraft({localFiles},side);
      inputs.current[side]?.focus({preventScroll:true});
    };
    const inlinePartner=!usesTeam&&isWork&&!followup&&!supplement&&(entry.team||!connection);
    const partnerField=followup?<p>执行伙伴 · {roomName(followup.partner_id)} · 沿用原委托配置{entry.currentBase&&' · 以已核对的当前版为准'}</p>:<label className={inlinePartner?'wd-recipient':undefined}>
            {inlinePartner?<><AtSign aria-hidden="true"/><span>{connection?partnerName(connection.member.provider):'选择伙伴'}</span><ChevronDown aria-hidden="true"/></>:'执行伙伴'}
            <select aria-label="执行伙伴" disabled={blocked} title={connection?.label||'选择执行伙伴'} value={connection?.connection.id||''} onChange={event=>{
              const choice=allChoices.find(item=>item.connection.id===event.target.value);
              if(inlinePartner)inputs.current[side]?.focus();
              changeDraft({configurations:{...entry.configurations,[workSlot]:choice?selectionFor(choice,'work'):undefined},fullConfirmation:undefined,windowOnly:false,computerWindow:undefined},side);
            }} required>
              <option value="">选择执行伙伴</option>
              {allChoices.map(choice=>{
                const name=partnerName(choice.member.provider);
                const multiple=allChoices.some(other=>other!==choice&&other.member.provider===choice.member.provider);
                const compact=(value:typeof choice)=>{
                  const parts=connectionName(value.connection).split(' · ').filter(part=>part.toLowerCase()!==name.toLowerCase());
                  const route=parts.join(' · ').replace(new RegExp('^'+literalName(officialName(value.member.provider))+'(?:\\s+|[·/])','i'),'').trim()||value.connection.route||'默认连接';
                  return route.length>16?route.slice(0,9)+'…'+route.slice(-5):route;
                };
                const label=compact(choice);
                const duplicate=allChoices.some(other=>other!==choice&&other.member.provider===choice.member.provider&&compact(other)===label);
                return <option key={choice.connection.id} value={choice.connection.id} title={choice.label}>{name}{multiple?' · '+label:''}{duplicate?' · '+choice.connection.id.slice(-6):''}</option>;
              })}
            </select>
          </label>;
    const issue=focusedSide===side&&(actionError||readError||workError||room?.problem);
    const permissionChoice=isWork||onWork?connection:!onWork&&nativeTurns.length===1?nativeTurns[0]:undefined;
    const multiplePermissions=!onWork&&!isWork&&nativeTurns.length>1;
    const permissionName=multiplePermissions?nativeTurns.length+' 位伙伴权限':permissionChoice&&confirmedAccess(permissionChoice,entry.fullConfirmation)&&
      availablePermissions(permissionChoice).find(mode=>mode.id===permissionChoice.value.access)?.name||'操作权限';
    const activeModel=isWork||onWork?connection?.member:mentions.length===1?metered[0]||mentions[0]:undefined;
    const modelSummary=activeModel?[modelName(activeModel.model),activeModel.connection_id.startsWith('chat-api:')?'API':effortLabel(activeModel.effort)+(activeModel.tier==='fast'?' · 快速':'')].join(' · '):
      !isWork&&!onWork&&mentions.length>1?mentions.length+' 位伙伴 · 模型与思考':'模型与思考';
    return <section key={side} id={side==='chat'?'workspace-width-target-split':undefined} className="pane" data-pane={side} aria-label={onWork?'Work 显示区':'Chat 显示区'}
      {...chatFileDrop(addLocalFiles)}
      onFocusCapture={()=>setFocusedSide(side)} onPointerDownCapture={()=>setFocusedSide(side)}>
      <header className="panehead">
        {onWork?<span className="av work-avatar" aria-hidden="true"><ClipboardList/></span>:<WorkspaceAvatar provider={view.channel}/>}
        <div><h3>{onWork?'工作记录':roomName(view.channel)}</h3><div className="sub">{onWork?'任务执行与修改记录':view.channel==='group'?(installed===null?'正在读取伙伴…':partnerIds.length+' 位伙伴'):'伙伴私聊'}</div></div>
        <div className="tail">{!onWork&&receipts.length>0&&<select className="trace wd-receipt-style" aria-label="交付回执样式" value={receiptStyle} disabled={!identity}
          onChange={event=>setReceiptStyle(event.currentTarget.value==='message'?'message':'preview')}>
          <option value="message">消息型回执</option><option value="preview">预览型回执</option>
        </select>}
          <button type="button" className="trace wd-session-options" aria-label={split?(onWork?'Work 设置':'Chat 设置'):'会话设置'} title={split?(onWork?'Work 设置':'Chat 设置'):'会话设置'} aria-haspopup="dialog"
            disabled={blocked||!optionsReady} onClick={event=>openConfiguration(side,side,event.currentTarget)}><Settings2/><span>{split?(onWork?'Work 设置':'Chat 设置'):'会话设置'}</span></button>
          {onWork?displayedWork.length>0&&<button type="button" className="chip" onClick={()=>newTask('work')}><Plus/>新任务</button>:
          canCompare&&<button type="button" className="chip" title={selected.length<2?compareHint:undefined}
            aria-expanded={selected.length<2?!!showCompareHint:!!comparisonOpen}
            onClick={()=>setComparison({key,ids:selected,open:selected.length>=2&&!comparisonOpen,hint:selected.length<2&&!showCompareHint})}>并排比较{selected.length>0?' '+selected.length:''}</button>}</div>
      </header>
      {!onWork&&canCompare&&showCompareHint&&<div className="wd-compare-hint" role="status">{compareHint}</div>}
      <div ref={element=>{viewport.current[side]=element;}} className="stream" role="log" aria-label={onWork?'Work 时间线':'Chat 时间线'}
        onScroll={event=>{const element=event.currentTarget;
        if(!onWork&&historyStart>0&&element.scrollTop<=32&&(scrollPositions.current[destination]?.top||0)>32)previousMessages();
        scrollPositions.current[destination]={
          top:element.scrollTop,bottom:element.scrollHeight-element.scrollTop-element.clientHeight<100,
        };}}>
        <div className="thread">
          {room?.handoff_receipts?.filter(receipt=>receipt.side===side).map(receipt=><article className="task-receipt" key={receipt.id}>
            {timeElement(receipt.at)}<a className="receipt-link" href={receipt.href}>{receipt.title}<ArrowUpRight/></a>
            <span>{receipt.status==='started'?'已创建并登记首轮':receipt.status==='linked'?'已创建 · 已关联原任务':'已创建'}
              {receipt.member?' · '+modelName(receipt.member.model)+' · '+effortLabel(receipt.member.effort)+(receipt.member.tier==='fast'?' · 快速':''):''}</span>
            {receipt.original_work_href&&<a href={receipt.original_work_href}>查看原任务</a>}
          </article>)}
          {onWork?<>{chapter&&<p className="date">第 {chapter.number} 篇 · {chapter.title}　<button className="chip" type="button" onClick={()=>setShowEarlier(value=>!value)}>{showEarlier?'收起前篇':'查看前篇'}</button></p>}
            {displayedWork.map(({task:item,message,turn})=>message?workMessage(message):item&&('href' in item?<Fragment key={turn?.id||item.id}>
              {turn?<TeamReply team={item} turn={turn}/>:<TeamRequest team={item}/>}
              {turn===item.turns?.at(-1)&&<TeamActions team={item} tasks={channelTasks} disabled={blocked}
                onContinue={()=>continueTeam(item)} onRefresh={reload}/>}
            </Fragment>:<WorkCard key={item.id} work={item} inspected={view.taskId===item.id} chatId={chat.id} disabled={blocked} onRefresh={reload}/>))}
            {replyCards(replies,side)}
            {!displayedWork.length&&<div className="empty"><ClipboardList/><strong>从一项委托开始</strong>{recentLink}
              <button type="button" className="secondary" onClick={()=>newTask('work')}>新建委托</button></div>}</>:
            <>{!room&&!readError&&<p role="status">正在读取聊天…</p>}
              {room&&!timeline.length&&!chatSend.cards.length&&<div className="empty"><MessagesSquare/><strong>{view.channel==='group'?'开始全员群聊':'与 '+roomName(view.channel)+' 开始聊天'}</strong>{recentLink}
                {view.channel==='group'&&<button type="button" className="secondary" disabled={!optionsReady} onClick={event=>openConfiguration('chat','chat',event.currentTarget,'people')}>选择伙伴</button>}</div>}
              {chapter&&<p className="date"><button className="chip" type="button" onClick={()=>setShowEarlier(value=>!value)}>{earlierVisible?'收起前篇':'查看前篇'}</button></p>}
              {historyStart>0&&<p className="date"><button className="chip" type="button" onClick={previousMessages}>查看更早的消息（还有 {historyStart} 条）</button></p>}
              {visibleTimeline.map((item,index)=>{
                const date=day.format(item.at*1000);
                const linked=item.message?.work_id&&channelTasks.find(task=>task.id===item.message?.work_id);
                const delivered=item.receipt&&channelTasks.find(task=>task.id===item.receipt?.work_id);
                const teamReceipt=item.receipt&&channelTeams.find(team=>team.id===item.receipt?.work_id);
                const finalTurn=teamReceipt?.turns?.find(turn=>turn.step==='deliver'&&turn.attempt_id===item.receipt?.attempt_id);
                const receiptHref=item.receipt&&(item.receipt.href||workspaceHref(chat.id,view.channel,'work',{kind:'task',id:item.receipt.work_id})+
                  (item.receipt.attempt_id?((delivered?.files?.length||delivered?.file)?'/file/':'/activity/')+encodeURIComponent(item.receipt.attempt_id):''));
                return <Fragment key={item.id}>
                  {gap>0&&index===historyEnd-historyStart&&<p className="date"><button className="chip" type="button"
                    onClick={()=>setHistoryRange({owner:historyOwner,start:historyStart,end:historyEnd+48})}>
                    查看中间的消息（还有 {gap} 条）</button></p>}
                  {room?.chapters?.filter(value=>value.at<item.at&&(!index||value.at>=visibleTimeline[index-1].at)).map(value=><div className="date" key={value.id}>第 {value.number} 篇 · {value.title}</div>)}
                  {(index===0||date!==day.format(visibleTimeline[index-1].at*1000))&&<div className="date">{date}</div>}
                  {'returned' in item?<article className="task-receipt wd-return-receipt">
                    {timeElement(item.at)}
                    <span>{partnerName(item.returned.from)} 已完成分工，成果已交回{item.returned.to?' '+partnerName(item.returned.to):''}</span>
                    <a className="receipt-link" href={workspaceHref(chat.id,view.channel,'work',{kind:'message',id:item.id})}
                      onClick={()=>{setShowFiles(false);setFocusedSide('work');}}>查看详情<ArrowUpRight/></a>
                  </article>:'team' in item?<><TeamRequest team={item.team}/>
                    {!visibleSides.includes('work')&&item.team.turns?.filter(turn=>turn.partner_run_id&&turn.state!=='COMPLETED')
                      .map(turn=><WorkActivity key={turn.id} runId={turn.partner_run_id} state={turn.state}/>)}
                    {!receipts.some(receipt=>receipt.work_id===item.team.id)&&
                      <div className="wd-team-actions"><span className="sub">{workState(item.team.state)}</span>{' '}
                        <a className="trace" href={workspaceHref(chat.id,view.channel,'work')}>查看工作进展</a></div>}</>:
                  item.message?<MessageCard message={item.message} view={view} local={localMessages} onFolder={revealFolder} onRefresh={reload} disabled={blocked} focused={view.side==='chat'&&view.messageId===item.id} sourceSelection={view.selection}
                    selected={selected.includes(item.id)} onCompare={canCompare?()=>toggleCompare(item.id):undefined} onQuote={addQuote}
                    onDecision={blocked?undefined:openDecision} onChoose={canAnswer(item.message)?answer=>chooseAnswer(item.message!,answer):undefined}/>:item.compaction?
                    <article className="task-receipt">{timeElement(item.at)}
                      <span>{partnerName(item.compaction.provider)} 完成第 {item.compaction.number} 次压缩</span>
                    </article>:
                    <DeliveryReceipt mode={receiptStyle} receipt={item.receipt!} provider={item.receipt?.provider||delivered?.partner_id||finalTurn?.provider}
                      href={receiptHref!}/>}
                  {item.message&&forwardControls(item.message)}
                  {item.message&&pastReplies(item.message.id)}
                  {item.message&&delegationStatus(item.message)}
                  {linked&&item.message?.id===latestWorkMessage.get(linked.id)&&<section className="task-receipt" aria-label="已关联工作">
                    <span>{linked.display_side==='chat'?'在 Chat 处理':'已交给 Work'} · {workState(linked.state)}</span>
                    <a className="receipt-link" href={workspaceHref(chat.id,view.channel,linked.display_side||'work',{kind:'task',id:linked.id})}>查看任务<ArrowUpRight/></a>
                    <button className="chip" type="button" disabled={blocked} onClick={()=>{selectFollowup(linked,'chat');inputs.current.chat?.focus();}}>在这里继续</button>
                    {!visibleSides.includes('work')&&view.taskId!==linked.id&&<WorkActivity runId={linked.run_id} state={linked.state}/>}
                    {!visibleSides.includes('work')&&<WorkspaceControls controls={linked.controls} chatId={chat.id} channel={view.channel} disabled={blocked} onRefresh={reload}/>}
                    <SupplementQueue work={linked} disabled={blocked} onRefresh={reload}/>
                    <WorkspaceApprovals approvals={linked.approvals} disabled={blocked} onRefresh={reload}/>
                    {linked.run_id&&linked.active_attempt_id&&<WorkspaceRunSupplement runId={linked.run_id} attemptId={linked.active_attempt_id}
                      enabled={linked.can_steer} label="补充当前执行" disabled={blocked} onRefresh={reload}/>}
                  </section>}
                </Fragment>;
              })}
              {chatSend.cards}
              {room?.pending&&<section id="workspace-reply-current" className="wd-chat-pending" data-waiting={waiting(room.pending)} tabIndex={-1}>
                <p role="status">{partnerName(room.pending.member.provider)} · {replyStatus(room.pending)}</p>
                {room.pending.boundary_warning&&<p role="note">{room.pending.boundary_warning}</p>}
                {approvalEntry(room.pending)}
                {activity&&<TurnActivity key={activity} runId={activity} active deferred/>}
                <button className="chip" type="button" disabled={blocked} onClick={()=>stopReply()}>停止本轮回复</button></section>}
              {chapter&&!visibleTimeline.some(item=>item.at>chapter.at)&&<p className="date">第 {chapter.number} 篇 · {chapter.title}</p>}
              {channelTeams.filter(item=>item.approvals?.length).map(item=><section className="task-receipt" key={item.id}>
                <a className="receipt-link" href={item.href}>{item.title}</a>
                <WorkspaceApprovals approvals={item.approvals} disabled={blocked} onRefresh={reload}/>
              </section>)}
              {replyCards(replies,side)}
            </>}
          {chat?.id&&planReady&&<PlanNotices key={destination} chat={chat.id} channel={view.channel} side={side}
            version={planVersion} disabled={blocked}/>}
        </div>
      </div>
      {requests.length>0&&<div className="wd-reply-attention" role="group" aria-label="需要你处理的回复">
        {requests.map(({id,reply})=><button key={id} type="button" className="chip" aria-controls={'workspace-reply-'+id}
          onClick={()=>{
            const target=document.getElementById('workspace-reply-'+id);
            target?.focus({preventScroll:true});
            target?.scrollIntoView({block:'center',behavior:'instant'});
          }}><Shield/>{partnerName(reply.member.provider)} · {replyStatus(reply)}</button>)}
      </div>}
      {issue&&<div className="wd-chat-error" role="alert">{issue}<CreditIssueLinks message={issue}/>{(readError||workError)&&<button className="chip" onClick={reload}>重新读取记录</button>}</div>}
      {focusedSide===side&&uncertain.map(item=><button className="chip" key={item.id} disabled={busy} onClick={()=>void check(item.id)}>核对原操作 · {item.id.slice(0,8)}</button>)}
      {question&&answerDraft?<form className="composer" aria-label={onWork?'Work 消息':'Chat 消息'} onSubmit={event=>{
        event.preventDefault();
        if(answerDraft.text.trim())chooseAnswer(question,{text:answerDraft.text.trim()});
      }}>
        <div className="quotechip"><QuoteIcon aria-hidden="true"/><span className="cut">{question.choice!.question}</span>
          <IconButton label="取消回答" onClick={()=>setAnswerDrafts(previous=>({...previous,[destination]:undefined}))}><X/></IconButton></div>
        <textarea autoFocus aria-label="回复伙伴的问题" placeholder="说说你的想法…" rows={2} maxLength={2000} disabled={blocked}
          value={answerDraft.text} onChange={event=>{const text=event.target.value;setAnswerDrafts(previous=>({...previous,[destination]:{id:question.id,text}}));}}
          onKeyDown={event=>{if(event.key==='Enter'&&!event.shiftKey&&!event.nativeEvent.isComposing){event.preventDefault();event.currentTarget.form?.requestSubmit();}}}/>
        <div className="composebar">{installed!==null&&question.member&&!partnerIds.includes(question.member.provider)&&
          <a href="#settings/partners/add">{partnerName(question.member.provider)} 未安装，重新安装后可回答</a>}
          <span className="spacer"/><IconButton className="send" type="submit" label="发送回答" disabled={!canAnswer(question)||!answerDraft.text.trim()}><ArrowUp/></IconButton></div>
      </form>:<form className="composer" aria-label={onWork?'Work 消息':'Chat 消息'} onSubmit={event=>{setToolsFor(undefined);submit(event,side);}}
        onPasteCapture={event=>{
          if(!addLocalFiles||event.target!==inputs.current[side]||!event.clipboardData.files.length)return;
          event.preventDefault();
          addLocalFiles(Array.from(event.clipboardData.files));
        }}
        onKeyDown={event=>{
          if(event.key==='Escape'&&!event.defaultPrevented&&(toolsOpen||taskOptions.current[side]?.open)){event.preventDefault();closeOptions();}
          if(event.target===inputs.current[side]&&event.ctrlKey&&!event.altKey&&!event.shiftKey&&event.key.toLowerCase()==='u'&&allowReferences&&!blocked){
            event.preventDefault();setToolsFor({destination,files:true});
          }
        }}>
        {teamChoice&&<div className="quotechip"><Users aria-hidden="true"/><span className="cut">{teamChoice.label}</span>
          <IconButton label="移除本轮分工" disabled={blocked} onClick={()=>{
            if(entry.autonomous)changeDraft({autonomous:undefined},side);
            setPreparedTeam(undefined);
          }}><X/></IconButton></div>}
        {entry.team&&<div className="quotechip wd-team-reference"><QuoteIcon aria-hidden="true"/>
          <a className="cut" href={entry.team.href} title={entry.team.title}>原协作 · {entry.team.title}</a>
          <IconButton label="取消接续" onClick={()=>cancelTeam(entry,side)}><X/></IconButton></div>}
        {(entry.quotes.length>0||entry.objects.length>0||entry.localFiles.length>0)&&<div className="wd-draft-references">
          {entry.localFiles.map(({file,project},index)=><div className="quotechip" key={'local:'+index+':'+file.name}>
            <DraftFileBadge name={file.name} local={file}/>
            <DraftFileName name={file.name} local={projectCopy(entry.localFiles[index])?'已复制到项目 · '+projectCopy(entry.localFiles[index])!.file:
              project?'本机文件 · 发送时复制到项目':'本机文件 · 随本条消息发送'}/><small>{fileSize(file.size)}</small>
            <IconButton label="移除文件引用" disabled={!!progress} onClick={()=>{setActionError('');changeDraft({localFiles:entry.localFiles.filter((_,i)=>index!==i)},side);}}><X/></IconButton>
          </div>)}
          {entry.quotes.map(quote=>{
            const origin=quote.chat_id&&data?.chats.find(item=>item.id===quote.chat_id)?.title;
            const label=origin&&origin!==quote.text?origin+' · '+quote.text:quote.text;
            return <div className="quotechip" key={quoteKey(quote)}><span className="cut" title={label}>#{label}</span>
              <IconButton label="移除引用" onClick={()=>changeDraft({quotes:entry.quotes.filter(item=>quoteKey(item)!==quoteKey(quote))},side)}><X/></IconButton></div>;
          })}
          {entry.objects.map((item,index)=><div className="quotechip" key={JSON.stringify(item)}>{onWork?<FileText/>:<DraftFileBadge name={item.file}/>}
            <DraftFileName object={item} name={entry.objects.some(other=>other.file!==item.file&&other.file.split('/').pop()===item.file.split('/').pop())?
              item.file:item.file.split('/').pop()||item.file}/>
            {item.kind!=='file'?<small className="wd-draft-version">{item.sha256.slice(0,8)}</small>:
              item.bytes!=null&&<small>{fileSize(item.bytes)}{item.storage==='project'?' · 引用原件':''}</small>}
            <IconButton label="移除文件引用" disabled={!!progress} onClick={()=>changeDraft({objects:entry.objects.filter((_,i)=>index!==i)},side)}><X/></IconButton></div>)}
        </div>}
        {progress?<div className="wd-attachment-transfer" role="status">
          <span className="cut" title={progress.name}>{progress.loaded===progress.total?'正在确认文件':'正在导入'} {progress.index+1}/{entry.localFiles.length} · {progress.name}</span>
          <span>{fileSize(progress.loaded)} / {fileSize(progress.total)}</span>
          <button type="button" className="chip" onClick={()=>importing.current?.abort()}>取消发送</button>
          <progress aria-label="附件导入进度" value={progress.loaded} max={progress.total}/>
        </div>:streamAttachments(entry.localFiles,pure?null:chat.project_id)&&<small className="wd-attachment-space">
          本机文件 · {pure?'发送时保留此版':'发送时复制到项目'} · 共 {fileSize(attachmentBytes(entry.localFiles))}，导入时需额外临时空间
        </small>}
        {entry.handoff&&entry.files.map(file=><div className="quotechip" key={file}><FolderClosed/><span className="cut">编辑 {file}</span>
          <IconButton label="移除编辑目标" onClick={()=>changeDraft({files:entry.files.filter(item=>item!==file)},side)}><X/></IconButton></div>)}
        {starting&&<WorkspaceProjectPicker projects={projectRows.filter(p=>p.id===intendedProject||!projectArchived(p))} intended={intendedProject} disabled={blocked}
          select={chooseProject} create={()=>openLocation({kind:'create',forDraft:true})}/>}
        {starting&&resumedDraft&&draftOccupied&&!switchProject&&<p className="sub" role="status">已保留未发送的草稿和原归属。可在上方选择其他项目。</p>}
        {starting&&switchProject&&<div className="tabline" role="alert">切换到{projectRows.find(p=>p.id===switchProject.id)?.name||'独立聊天'}会移除当前输入中的文件、聊天和任务草稿引用。
          <button type="button" className="chip" onClick={()=>setSwitchProject(undefined)}>取消</button>
          <button type="button" className="chip" onClick={()=>applyProject(switchProject.id)}>移除引用并切换</button></div>}
        {entry.plan&&<SelectedPlan row={entry.plan} disabled={inputDisabled}
          open={()=>setPlanPicker({destination,term:'',initial:entry.plan})}
          remove={()=>changeDraft({plan:undefined,text:entry.text===discussionLead(entry.plan!)?'':entry.text},side)}/>}
        {planPicker?.destination===destination&&<PlanChooser project={chat.project_id} term={planPicker.term} initial={planPicker.initial}
          onPick={row=>insertPlan(row,side,chat.project_id)}
          onClose={()=>{setPlanPicker(undefined);inputs.current[side]?.focus();}}/>}
        <WorkspaceComposerInput installed={installed??[]} destination={destination} ref={node=>{composers.current[side]=node;}} units={entry.units} work={isWork}
          quotes={entry.quotes} project={chat.project_id} chats={data?.chats||[]} allowChat={allowReferences}
          chooseChat={(source,start,caret)=>setToolsFor({destination,quote:{chat:source,start,caret,text:entry.text}})}
          text={entry.text} inputRef={element=>{inputs.current[side]=element;}} label={onWork||entry.handoff?'委托指令':'聊天消息'}
          group={view.channel==='group'&&!onWork&&!isWork} method={entry.method}
          allowSkills={allowSkills}
          disabled={inputDisabled}
          placeholder={isWork?'交代任务，或补充本轮修改要求…':entry.localFiles.length?'写一句说明后发送'+(inherited?'给 '+partnerName(inherited):view.channel==='group'?'，句首 @ 可点名伙伴':'')+'…':inherited?'继续与 '+partnerName(inherited)+' 交流，句首 @ 可换人…':
            view.channel==='group'?'句首 @伙伴请其回复，直接发送可记在群里…':'给 '+roomName(view.channel)+' 发消息…'}
          update={(patch,edit)=>changeDraft(patch,side,edit)}/>
        {entry.handoff&&<p className="sub" role="status">Work 委托草稿 · 发送后开始工作</p>}

        {inFlight&&!isWork&&entry.text.trim()&&<div className="sub" role="status">
          {partnerName(inFlight.member.provider)} 正在回复，发送将排到下一轮。
          {inFlight.can_steer&&inFlight.source?.run_id&&!entry.plan&&!entry.memoryScope&&!entry.quotes.length&&!entry.localFiles.length&&!entry.objects.length&&
            <button className="chip" type="button" disabled={blocked} onClick={()=>void act(async()=>{
              await coreClient.command('partner.workspace-steer',{run_id:inFlight.source!.run_id,
                attempt_id:inFlight.source!.attempt_id,text:entry.text.trim()},undefined,key);
              setDrafts(previous=>previous[destination]===entry?{...previous,[destination]:emptyDraft}:previous);
              setSteerNotice('已提交本轮补充，请查看执行过程中的回执。');
            })}>补充当前回复</button>}
        </div>}
        {steerNotice&&focusedSide===side&&<p className="sub" role="status">{steerNotice}</p>}
        {!usesTeam&&supplement&&entry.text.trim()&&<p className="sub" role="status">{supplement.can_steer?'补充本轮':'排到下一轮'} · {partnerName(supplement.partner_id)} · {supplement.title}</p>}
        {!usesTeam&&!supplement&&isWork&&!windowOnly&&chat&&
          entry.handoff&&
          <PriorDeliveries key={chat.id+destination} chat={chat.id} chosen={entry.objects} reveal={entry.selectPrior||0} onChange={objects=>changeDraft({objects},side)} onUseCurrent={event=>submit(event,side)}/>}
        {side==='chat'&&followup&&!supplement&&<div className="sub">继续 · {partnerName(followup.partner_id)} · {workSubject(followup)}
          {!!files.length&&!entry.currentBase&&chat.project_id&&<WorkspaceWorkTargets key={destination+followup.id} projectId={chat.project_id} targets={files} fixed quiet
            onTargets={()=>{}} onVersions={value=>setBaselines(previous=>
              JSON.stringify(previous[destination]||[])===JSON.stringify(value)?previous:{...previous,[destination]:value})}/>}
        </div>}
        {!usesTeam&&!supplement&&isWork&&!entry.handoff&&(side==='work'||!followup)&&(entry.text.trim()||taskSetup===destination||toolsOpen||optionsFor===destination||picking||files.length>0||followup)&&
          <details className="wd-task-options" data-browsing={picking} data-quiet={!toolsOpen&&!files.length&&!entry.team&&!followup&&
            !unavailableFollowup&&!windowOnly} key={destination+(entry.team?.id||followup?.id||'')}
            ref={node=>{taskOptions.current[side]=node;}}>
          <summary className="sub" title={files.join('、')||entry.title} onClick={event=>{
            if(taskOptions.current[side]?.open){event.preventDefault();closeOptions();}
            else {setOptionsFor(destination);setToolsFor(undefined);}
          }}><span className="wd-options-caption">{unavailableFollowup?'重新选择任务':followup?'继续 · '+partnerName(followup.partner_id)+' · '+workSubject(followup):
            (files.filter(Boolean).join('、')||(entry.team?'文字交付':entry.handoff?'交给 Work':connection?partnerName(connection.member.provider):''))+
            (files.some(Boolean)||entry.team||entry.handoff||connection?' · ':'')+'任务选项'}
            {files.some(Boolean)&&(!targets?' · 核对文件':targets.some(file=>file.sha256)?' · 修改已有文件':'')}</span><span className="wd-options-collapse">{picking?'关闭文件选择':'收起任务选项'}</span><ChevronDown aria-hidden="true"/></summary>
          <fieldset className="wd-chat-handoff" disabled={blocked}>
          <legend className="sr-only">工作委托</legend>
          {!windowOnly&&chat&&<PriorDeliveries chat={chat.id} chosen={entry.objects} reveal={0}
            onChange={objects=>changeDraft({objects},side)} onUseCurrent={event=>submit(event,side)}/>}

          {!entry.team&&(followupChoices.length>0||unavailableFollowup)&&<TaskScopePicker label="任务归属" emptyLabel="发起新任务"
            items={followupChoices.filter(item=>partnerIds.includes(item.partner_id)).map(item=>{
              const source=item.origin.chat_id===chat.id?'':data?.chats.find(row=>row.id===item.origin.chat_id)?.title||'其他聊天';
              return {...item,title:[source,roomName(item.origin.channel),item.file||workSubject(item)].filter(Boolean).join(' · ')};
            })} value={followup?.id||entry.followup} onChange={id=>{if(!id)setTaskSetup(destination);
              selectFollowup(followupChoices.find(item=>item.id===id),side);}}/>}
          {unavailableFollowup&&<p role="status">所选任务已无法继续。请重新选择任务。</p>}
          {chat.project_id&&<WorkspaceWorkTargets key={destination+':'+(followup?.id||'new')} projectId={chat.project_id} targets={files} fixed={!!followup} picking={picking} onPicked={closeOptions}
            onTargets={value=>changeDraft({files:value},side)} onVersions={value=>setBaselines(previous=>
              JSON.stringify(previous[destination]||[])===JSON.stringify(value)?previous:{...previous,[destination]:value})}/>}
          <details className="wd-task-settings"><summary>更多委托设置</summary>
          {!followup&&!windowOnly&&!files.length&&<button type="button" className="chip" onClick={event=>{
            event.currentTarget.closest('details')!.open=false;
            changeDraft({files:['']},side);
            requestAnimationFrame(()=>taskOptions.current[side]?.querySelector<HTMLInputElement>('.wd-chat-target input')?.focus());
          }}>指定新文件路径</button>}
          {!followup&&<label>任务名称<input aria-label="任务名称" value={entry.title||''} maxLength={120} placeholder="按委托内容生成"
            onChange={event=>changeDraft({title:event.target.value},side)}/></label>}
          {!inlinePartner&&partnerField}
          {(windowAvailable||windowOnly)&&<><label><input type="checkbox" checked={windowOnly} onChange={event=>changeDraft({windowOnly:event.target.checked,computerWindow:undefined},side)}/>仅操作选定窗口</label>
            {windowOnly&&(windowAvailable?<ComputerWindowPicker value={entry.computerWindow} onChange={computerWindow=>changeDraft({computerWindow},side)} disabled={blocked}/>:
              <p role="status">窗口权限需要支持此模式的连接，并且委托不带交付文件或文件对象。</p>)}</>}
          <label><input type="checkbox" checked={entry.deliver} onChange={event=>changeDraft({deliver:event.target.checked},side)}/>完成本轮后交付任务</label>
          </details>
          {!allChoices.length&&!followup&&<a href="#settings/partners">配置工作端连接</a>}
        </fieldset></details>}
        <div className="composebar">
          {!usesTeam&&(allowReferences||pickerActions.length>0)&&<IconButton className="wd-picker-trigger" label="更多操作" aria-expanded={toolsOpen} aria-haspopup="dialog" disabled={blocked}
            onClick={()=>setToolsFor(toolsOpen?undefined:{destination})}>{toolsOpen?<X/>:<Plus/>}</IconButton>}
          {inlinePartner&&(!entry.handoff?partnerField:<div className="tabline" aria-label="选择执行伙伴">
            <span>由谁执行？</span>{allChoices.filter(choice=>(!requestedPartners.length||requestedPartners.includes(choice.member.provider))&&
              (!chatTurn(entry,choice.member.provider)||chatTurn(entry,choice.member.provider)?.connection.id===choice.connection.id)).map(choice=>
              <button type="button" className="chip" key={choice.connection.id} onClick={()=>{
                const prepared={...entry,configurations:{...entry.configurations,[workSlot]:handoffSelection(entry,choice)}};
                setDrafts(previous=>({...previous,[destination]:prepared}));
                inputs.current[side]?.focus();
              }}>{defaultConnection(choice.member.provider)?partnerName(choice.member.provider):choice.label}</button>)}
            {!allChoices.some(choice=>!requestedPartners.length||requestedPartners.includes(choice.member.provider))&&<a href="#settings/partners">配置工作端连接</a>}
          </div>)}
          {!usesTeam&&isWork&&connection&&<QuotaHint name={partnerName(connection.member.provider)} quota={quota[connection.connection.id]}/> }
          {!onWork&&!isWork&&view.channel==='group'&&<IconButton label="点名伙伴" disabled={!optionsReady} onClick={event=>openConfiguration(side,'chat',event.currentTarget,'people')} aria-haspopup="dialog"><AtSign/></IconButton>}
          {!onWork&&!isWork&&inherited&&<button type="button" className="trace wd-carried-recipient"
          title="取消接话，本条仅记在群里" aria-label={'取消 '+partnerName(inherited)+' 接话，仅记在群里'}
          onClick={()=>changeDraft({noteOnly:true,fullConfirmation:undefined},side)}>续聊 @{partnerName(inherited)} <X/></button>}
        {!onWork&&!isWork&&entry.noteOnly&&!explicit.length&&priorPartner&&
          <button type="button" className="trace" onClick={()=>changeDraft({noteOnly:false},side)}>仅记在群里 · 恢复接话</button>}
        {!onWork&&!isWork&&!inherited&&mentions.map(member=><span className="trace" key={member.connection_id} title={allChoices.find(choice=>choice.connection.id===member.connection_id)?.label}>@{partnerName(member.provider)}</span>)}
          {!onWork&&!isWork&&view.channel==='group'&&mentions.length>1&&<>
            <select className="trace" aria-label="伙伴接话方式" value={entry.mode}
              onChange={event=>changeDraft({mode:event.target.value as ReplyMode},side)}>
              <option value="parallel">分别回复</option><option value="relay">按点名顺序接力</option><option value="discussion">相互讨论</option>
            </select>
            {entry.mode==='discussion'&&<select className="trace" aria-label="讨论轮数" value={entry.discussionRounds??''}
              onChange={event=>changeDraft({discussionRounds:Number(event.target.value)||undefined},side)}>
              <option value="">选择轮数</option><option value="1">1 轮</option><option value="2">2 轮</option><option value="3">3 轮</option>
            </select>}
          </>}
          {toolsOpen&&!usesTeam&&<WorkspacePicker key={destination+':'+chat.project_id} startFiles={!!toolsFor.files} startChat={toolsFor.quote?.chat}
            project={chat.project_id} projectName={project?.name} chats={data?.chats||[]} chatId={chat.id} channel={view.channel}
            method={entry.method} objects={entry.objects} quotes={entry.quotes} allowSkills={allowSkills} allowReferences={allowReferences}
            localFiles={addLocalFiles&&{count:entry.localFiles.length,independent:pure,add:addLocalFiles}}
            actions={pickerActions} chooseProject={starting?()=>inputs.current[side]?.form?.querySelector<HTMLButtonElement>('.wd-draft-project')?.click():undefined}
            update={patch=>{
              const source=toolsFor.quote;
              if(!source){changeDraft(patch,side);return;}
              if(entry.text===source.text&&patch.quotes)composers.current[side]?.replace(source.start,source.caret,patch.quotes);
              else setActionError('草稿内容已变化，请重新选择引用。');
            }} dismiss={focus=>{setToolsFor(undefined);if(focus)inputs.current[side]?.focus({preventScroll:true});}}/>}
            {data&&!pure&&!entry.team&&onWork&&<WorkspaceCollaboration ref={node=>{collaborations.current[side]=node;}}
              autonomous={autonomousContext(workContext)}
              onConfigure={()=>{setToolsFor(undefined);openConfiguration(side,'work');}}
              onAutonomous={autonomous=>{setPreparedTeam(undefined);changeDraft({autonomous},side);setToolsFor(undefined);}}
              selectedFiles={files} currentConnection={onWork?connection?.value:undefined} currentProvider={onWork?connection?.member.provider:mentions.length===1?mentions[0].provider:undefined} key={destination} view={{...view,side}} catalog={installedCatalog!} quotes={entry.quotes} instruction={entry.text}
              onPrepared={label=>{changeDraft({autonomous:undefined},side);setPreparedTeam({destination,label});setToolsFor(undefined);}}
              onStarted={source=>{setPreparedTeam(undefined);changeDraft(current=>current.text===source?{text:'',autonomous:undefined}:{},side);}} disabled={blocked||!optionsReady||!!entry.memoryScope}/>}
          {!usesTeam&&!followup&&<button type="button" className="trace wd-turn-chip" aria-label="模型与思考" title={optionsReady?modelSummary:'正在读取会话设置'} aria-haspopup="dialog" disabled={blocked||!optionsReady}
            onClick={event=>openConfiguration(side,isWork||onWork?'work':'chat',event.currentTarget,'model')}><TurnSettingsLabel>{optionsReady?modelSummary:'正在读取会话设置'}</TurnSettingsLabel><ChevronDown aria-hidden="true"/></button>}
          {optionsReady&&!usesTeam&&!followup&&(permissionChoice||multiplePermissions)&&<button type="button" className="trace wd-turn-chip" aria-label="操作权限" data-access={permissionChoice?.value.access}
            title={permissionName} aria-haspopup="dialog" disabled={blocked}
            onClick={event=>openConfiguration(side,isWork||onWork?'work':'chat',event.currentTarget,'permission')}><Shield aria-hidden="true"/>
            <span>{permissionName}</span></button>}
          {((!usesTeam&&!supplement&&!entry.team)||entry.memoryScope)&&<select className="trace wd-memory-scope" aria-label="本条消息的记忆范围"
            data-restricted={entry.memoryScope||undefined} value={entry.memoryScope||'auto'} disabled={blocked}
            title={entry.memoryScope==='pair'?'本条和回复仅限你与这位伙伴读取':entry.memoryScope==='forbidden'?'本条及回复不写入记忆，不影响你委托的操作':'由伙伴结合上下文判断是否写入记忆和共享范围。'}
            onChange={event=>changeDraft({memoryScope:event.target.value==='auto'?undefined:event.target.value as Draft['memoryScope']},side)}>
            <option value="auto">默认共享</option>
            <option value="pair" disabled={view.channel==='group'}>{view.channel==='group'?'仅两人可读（请先私聊）':'仅两人可读'}</option>
            <option value="forbidden">本条禁记</option>
          </select>}
          {!usesTeam&&<OptionalMethods ref={node=>{methods.current[side]=node;}} value={entry.method}
            onChange={(method,presetName)=>changeDraft({method:method.preset||method.capabilities?.length?method:undefined},side,{presetName,caret:inputs.current[side]?.selectionStart})}
            work={isWork} disabled={blocked||!!followup}/>}
          <span className="spacer"/>

          <IconButton className="send" type="submit" label={usesTeam?'发送协作委托':isWork?followup?'发送后续指令':'发送委托':'发送消息'}
            disabled={!optionsReady||blocked||!onWork&&chatSend.syncing||!room||!entry.text.trim()||!isWork&&!onWork&&!!uninstalled||discussion&&!usesTeam&&!confirmed||(!usesTeam&&!supplement&&!discussion&&(isWork?unavailableFollowup||!targets||!followup&&(!connection||!confirmed):!!missingMention||privateNeedsConnection||!!awaitingConfirmation.length||
              mentions.length>1&&entry.mode==='discussion'&&!entry.discussionRounds))}><ArrowUp/></IconButton>
        </div>
        {<>
        {!usesTeam&&!isWork&&!onWork&&!supplement&&!!awaitingConfirmation.length&&
          <p className="sub" role="status">请为 {awaitingConfirmation.map(item=>partnerName(item.member.provider)).join('、')} 选择本轮操作权限。</p>}
        {(isWork||discussion)&&!followup&&!confirmed&&<p className="sub" role="status">{windowOnly?'请先选择本轮允许操作的窗口。':'请选择本轮操作权限。'}</p>}
        {!usesTeam&&!isWork&&!onWork&&!supplement&&!!metered.length&&<small className="wd-chat-metered" role="status"
          title={metered.map(m=>partnerName(m.provider)+' · '+m.reason).join('，')}>{metered.map(m=>partnerName(m.provider)).join('、')} 使用 API 回复，按用量计费。</small>}
        {!usesTeam&&!supplement&&!isWork&&!onWork&&!!typedMentions.unknown.length&&
          <p className="sub wd-unknown-mention" role="status">有未识别的点名。{requestedPartners.length?'仅已选中的伙伴会回复。':'直接发送只会记在群里。'}可点「@」选择伙伴。</p>}
        {starting&&!onWork&&view.channel==='group'&&entry.deliverySource&&
          <p className="sub" role="status">已引用项目总览中的交付 <button type="button" className="chip" onClick={()=>changeDraft({deliverySource:undefined},side)}>取消引用</button></p>}
        {!usesTeam&&discussionMentions&&(discussionMentions.unknown.length>0||discussionMentions.providers.length>1)&&
          <p className="sub wd-unknown-mention" role="status">{discussionMentions.unknown.length?'有未识别的点名。':''}
            {discussionMentions.providers.length?'Work 讨论仅请 '+partnerName(discussionMentions.providers[0])+' 回复。':'请检查伙伴名称后再发送。'}</p>}
        {installed===null&&<p className="sub" role="status">正在核对已安装伙伴… <button type="button" className="trace"
          onClick={()=>window.dispatchEvent(new Event('workdesk:installed-partners'))}>重新读取</button></p>}
        {!isWork&&!onWork&&uninstalled&&<p className="sub" role="status">
          {partnerName(uninstalled)} 未安装。可查看历史对话。<a href="#settings/partners/add">重新安装</a></p>}
        {optionsReady&&!isWork&&!onWork&&!uninstalled&&missingMention&&<p className="sub" role="status">{members(missingMention).length?'请选择 '+partnerName(missingMention)+' 的回复连接。':partnerName(missingMention)+' 当前无可用连接。'}</p>}
        {optionsReady&&!onWork&&!isWork&&privateNeedsConnection&&!!members(view.channel).length&&<button type="button" className="trace" onClick={event=>openConfiguration(side,'chat',event.currentTarget)}>选择回复连接</button>}
           {!onWork&&!isWork&&!uninstalled&&privateNeedsConnection&&!members(view.channel).length&&<a className="trace" href={'#settings/partners/'+encodeURIComponent(view.channel)}>连接 {roomName(view.channel)}</a>}
        </>}
      </form>}

    </section>;
  }

  const configuringWork=configuration?.logical==='work'?workFields(configuration.side):undefined;
  const configPartners=view.channel==='group'||configuration?.logical==='chat'?partnerIds:partnerIds.filter(id=>id===view.channel);
  const currentPartners=configuration?.logical==='work'?configuringWork?.connection?[configuringWork.connection.member.provider]:[]:
    configuration?.panel==='permission'||configuration?.panel==='model'?[...new Set([...requestedPartners,...awaitingConfirmation.map(item=>item.member.provider)])]:requestedPartners;
  const activePartners=currentPartners.filter(id=>partnerIds.includes(id));
  const dialogPartners=(configuration?.panel==='model'||configuration?.panel==='permission')&&currentPartners.length?activePartners:configPartners;
  return <WorkspaceFrame view={view} draftChannel={draftOccupied?draftChannel.current:undefined} mode={chatOnly?'chat':split?'split':view.side} chatOnly={chatOnly} onModeChange={chooseMode} folder={project?.kind==='pure'?'资料空间':project?.name} navigation={navigation} chats={data?.chats}
    projects={data?.projects} localRecordsBytes={data?.records_bytes} space={data?.space}
    onNewChat={()=>openNew()} newChatVersion={newChatVersion} onRegisterWorkspace={()=>openLocation({kind:'create'})}>
    {hasOverview(overview)&&<WorkspaceProjectOverview key={overview.id} project={overview}
      busy={blocked||chatSend.sending||chatSend.syncing} draftOccupied={draftOccupied}
      onClose={()=>setOverviewId('')} onStart={source=>openNew(overview.id,{source})}/>}
    {configuration&&<WorkspaceTurnConfig key={configuration.panel+':'+rosterKey} apiReplies={apiReplies} pureChat={pure} side={configuration.logical} grouped={view.channel==='group'} profiles={data?.partner_profiles} onProfile={reload}
      partners={dialogPartners}
      panel={configuration.panel} onSetup={()=>setConfiguration({...configuration,panel:'session'})}
      current={configuringWork?configuringWork.connection?.member.provider||configuringWork.discussionMention:configuration.panel==='permission'?(awaitingConfirmation[0]||nativeTurns[0])?.member.provider:undefined}
      recipients={configuration.logical==='chat'?requestedPartners:[]} choices={allChoices} chatApi={configuration.logical==='chat'?data?.chat_api:undefined}
      handoff={configuration.panel==='session'?undefined:configuringWork?.handoff}
      prepared={configuration.panel==='session'?{}:configuringWork?.discussion?{[workSlot]:configuringWork.workTurn||
        (!configuringWork.workDefault?configuringWork.connection?.settings:undefined)}:(drafts[sideKey(configuration.side)]||emptyDraft).configurations}
      session={configuringWork?.discussion?{[workSlot]:configuringWork.workDefault}:sessionFor(configuration.logical)}
      confirmation={drafts[sideKey(configuration.side)]?.fullConfirmation} defaultChoice={defaultConnection}
      onCancel={closeConfiguration} onSave={saveConfiguration}/>}
    {locationDialog&&<WorkspaceLocationDialog action={locationDialog} projects={projectRows.filter(p=>!projectArchived(p))} busy={busy}
      pending={uncertain.filter(item=>String(item.kind).startsWith('workspace-location.')).map(item=>item.id)}
      check={id=>void check(id)} error={actionError} onClose={()=>setLocationDialog(undefined)} onSubmit={saveLocation}/>}
    {!chat&&!readError&&!actionError&&!uncertain.length&&(!data||view.chatId||recentTarget)?
      <section className="wd-chat-home empty" role="status">{view.chatId||recentTarget?'正在读取聊天…':'正在读取工作区…'}</section>:
    !chat?<section className="wd-chat-home empty">
      <MessagesSquare aria-hidden="true" size={34}/><h1>协作工作台</h1>
      {readError?<p role="alert">{readError} <button className="chip" onClick={reload}>重新读取</button></p>:
        !data?<p role="status">正在读取工作区…</p>:view.chatId?<p role="status">正在读取聊天…</p>:view.side==='work'?
          <p>暂无可打开的项目聊天。新建聊天时选择项目，发送首条消息后即可进入 Work。</p>:<p>选择工作区或开始一条新聊天。</p>}
      {actionError&&<p role="alert">{actionError}</p>}
      {uncertain.filter(item=>item.kind==='workspace-chat.create').map(item=><button key={item.id} type="button"
        disabled={busy} onClick={()=>void check(item.id)}>核对新聊天创建结果</button>)}
      {data&&<button className="primary" disabled={blocked} onClick={()=>openNew()}>新聊天</button>}
    </section>:<>
      <header className="mainhead">
        <div className="crumb">{chat.project_id?<>{pure?<LibraryBig/>:<FolderClosed/>}<span className="cut">{pure?'资料空间':data?.projects.find(item=>item.id===chat.workspace_owner_id)?.name||project?.name}</span><ChevronRight/></>:<MessageSquare/>}<h1 className="cut">{chat.title}</h1></div>
        <div className="tools" role="group" aria-label="工作台功能栏" ref={peerToggle}>
          <IconButton label="伙伴与群聊" className={showPeers?'on':''} aria-expanded={showPeers} onClick={()=>setShowPeers(value=>!value)}><Users/></IconButton>
          {!starting&&<>
          {pure&&project&&<IconButton label="转为正式工作区" onClick={()=>openLocation({kind:'migrate',project})}><FolderClosed/></IconButton>}
          <IconButton label="会话摘要" className="extra" onClick={()=>summary.current?.showModal()}><ScrollText/></IconButton>
           <IconButton label="导出当前对话" className="extra" disabled={busy||(focusedSide==='work'?!workTimeline.length&&!workMessages.length:!timeline.length)} onClick={()=>void act(exportChat)}><Download/></IconButton>
          {!pure&&<><span className="sep" aria-hidden="true"/><IconButton label="Chat 与 Work 左右分栏" className={split?'on':''} aria-pressed={split} onClick={()=>setSplit(value=>!value)}><Columns2/></IconButton>
            <IconButton label="展开或收起工作侧栏" className={view.taskId||showFiles?'on':''} aria-expanded={!!view.taskId||showFiles} onClick={openSide}><PanelRight/></IconButton></>}
          <details className="workspace-inline-menu" onKeyDown={event=>{
            if(event.key==='Escape'&&event.currentTarget.open){
              event.stopPropagation();event.preventDefault();event.currentTarget.open=false;
              event.currentTarget.querySelector('summary')?.focus();
            }
          }}>
            <summary className="ico" aria-label="当前聊天更多操作" title="当前聊天更多操作"><Ellipsis aria-hidden="true"/></summary>
            <div className="workspace-menu-items" onClick={event=>{event.currentTarget.closest('details')!.open=false;}}>
              <button type="button" className="chip" onClick={()=>{setOriginalsOpen(true);originals.current?.showModal();}}>查找聊天与工作原文</button>
              <button type="button" className="chip" onClick={openDecisions}>生效约定</button>
              <button type="button" className="chip" disabled={blocked||!room?.can_continue} onClick={()=>{
                const candidate=currentDecisionWork();
                setChapterTitle(current=>current||Array.from(chat.title).slice(0,64).join('').trimEnd()+' · 第 '+((room?.chapters?.length||0)+2)+' 篇');
                setActionError('');setChapterWork(work.tasks.some(item=>item.id===candidate)?candidate:'');continueDialog.current?.showModal();
              }}>开启续篇</button>
              <button type="button" className="chip" disabled={blocked||!room} onClick={openFollowOn}>交接到新聊天</button>
              {hasOverview(ownerProject)&&<button type="button" className="chip" onClick={()=>setOverviewId(ownerProject.id)}>项目总览</button>}
              <a href="#records">工作与记录</a>
              {!pure&&chat.project_id&&<a href={'#files/'+encodeURIComponent(chat.project_id)}>查看工作区文件</a>}
              {project?.kind==='temporary'&&<button type="button" onClick={()=>openLocation({kind:'migrate',project,chat})}>将当前聊天转入正式工作区</button>}
              <a href="#settings/partners">伙伴连接</a>
            </div>
          </details>
          </>}
        </div>
      </header>
      <dialog className="wd-chat-new workspace-reading-dialog" ref={originals} aria-label="查找聊天与工作原文" onClose={()=>setOriginalsOpen(false)}>
        <header><h2>查找聊天与工作原文</h2><IconButton label="关闭查找原文" onClick={()=>originals.current?.close()}><X/></IconButton></header>
        {originalsOpen&&<WorkspaceOriginals view={view} onClose={()=>originals.current?.close()} onQuote={quote=>{
          changeDraft(previous=>({quotes:previous.quotes.some(item=>quoteKey(item)===quoteKey(quote))?previous.quotes:[...previous.quotes,quote]}),focusedSide);
        }}/>}
      </dialog>
      <dialog className="wd-chat-new wd-chat-decisions" ref={decisionsDialog} aria-label={decisionEditor?'确认约定':'生效约定'} onClose={()=>{
        setDecisionsOpen(false);setDecisionEditor(undefined);setArchiveDecision(undefined);
      }}>
        <header><h2>{decisionEditor?'确认约定':'生效约定'}</h2><IconButton label="关闭约定" onClick={()=>decisionsDialog.current?.close()}><X/></IconButton></header>
        {decisionEditor?<form onSubmit={saveDecision}>
          <label>更新方式<select value={decisionEditor.replacement?.id||''} disabled={blocked||!decisions} onChange={event=>{
            const replacement=decisions?.find(decision=>decision.id===event.target.value);
            setDecisionEditor({...decisionEditor,title:replacement?.title||'',scope:replacement?.scope||(decisionEditor.source.work_id?'work':'chat'),replacement});
          }}>
            <option value="">新建约定</option>
            {decisions?.filter(decision=>decision.state==='active').map(decision=><option key={decision.id} value={decision.id}>
              {decision.title} · {decision.scope==='chat'&&decision.scope_id!==chat.id?'任务所属聊天':decisionScopes[decision.scope]}
            </option>)}
          </select></label>
          <label>约定标题<input value={decisionEditor.title} disabled={blocked} readOnly={!!decisionEditor.replacement} autoFocus
            onChange={event=>setDecisionEditor({...decisionEditor,title:event.target.value})} maxLength={160} required/></label>
          <label>适用范围<select value={decisionEditor.scope} disabled={blocked||!!decisionEditor.replacement}
            onChange={event=>setDecisionEditor({...decisionEditor,scope:event.target.value as DecisionScope})}>
            {chat.project_id&&<option value="project">整个工作区</option>}<option value="chat">当前聊天</option>
            {chat.project_id&&<option value="work" disabled={!decisionWorks.length&&!decisionWork}>指定任务</option>}
          </select></label>
          {decisionEditor.scope==='work'&&<TaskScopePicker label="适用任务" emptyLabel="选择任务" items={decisionWorks}
            value={decisionEditor.replacement?.scope_id||decisionWork} disabled={blocked||!!decisionEditor.replacement} onChange={setDecisionWork}/>}
          <label>约定内容<textarea value={decisionEditor.text} rows={4} maxLength={4000} required disabled={blocked}
            onChange={event=>setDecisionEditor({...decisionEditor,text:event.target.value})}/></label>
          <section className="detailbox">
            <p>来源 · {roomName(decisionEditor.source.channel)} · {decisionEditor.source.side==='chat'?'Chat':'Work'}</p>
            <p className="wd-chat-message-text">{[...decisionEditor.source.text].length>260?[...decisionEditor.source.text].slice(0,260).join('')+'…':decisionEditor.source.text}</p>
            <DecisionSourceLink source={decisionEditor.source} onOpen={()=>decisionsDialog.current?.close()}/>
          </section>
          {decisionError&&<p role="status">读取现有约定失败。{decisionError}</p>}
          {actionError&&<p role="alert">{actionError}</p>}
          {uncertain.filter(item=>item.owner===decisionOwner(view)).map(item=><button key={item.id} type="button" className="chip"
            disabled={busy} onClick={()=>void check(item.id)}>核对原操作 · {item.id.slice(0,8)}</button>)}
          <button className="primary" type="submit" disabled={blocked||!decisionEditor.title.trim()||!decisionEditor.text.trim()||
            decisionEditor.scope==='work'&&!decisionWork&&!decisionEditor.replacement}>保存约定</button>
        </form>:<div className="workspace-summary-body">
          {!!decisionWorks.length&&<TaskScopePicker label="查看任务约定" emptyLabel="工作区和聊天约定" items={decisionWorks}
            value={decisionWork} disabled={blocked} onChange={id=>{setArchiveDecision(undefined);setDecisionWork(id);}}/>}
          {decisionError?<p role="alert">{decisionError} <button className="chip" type="button" onClick={reload}>重新读取约定</button></p>:
            !decisions?<p role="status">正在读取约定…</p>:
            !decisions.length?<p>还没有约定。可从 Chat 消息或 Work 任务详情点「设为约定」。</p>:null}
          {actionError&&<p role="alert">{actionError}</p>}
          {uncertain.filter(item=>item.owner===decisionOwner(view)).map(item=><button key={item.id} type="button" className="chip"
            disabled={busy} onClick={()=>void check(item.id)}>核对原操作 · {item.id.slice(0,8)}</button>)}
          {decisions?.map(decision=><section key={decision.id} className="detailbox">
            <small>{decision.state==='archived'?'已停用':decision.effective===false?'此处有更具体的约定':'生效中'}</small>
            <DecisionSnapshot decision={decision} onOpen={()=>decisionsDialog.current?.close()}/>
            {decision.state==='active'&&
              (archiveDecision?.id===decision.id?<div className="tabline">
                <span>停用「{decision.title}」？</span>
                <button type="button" className="chip" disabled={blocked} onClick={confirmArchive}>确认停用</button>
                <button type="button" className="chip" disabled={blocked} onClick={()=>setArchiveDecision(undefined)}>取消</button>
              </div>:<button className="chip" type="button" disabled={blocked} onClick={()=>setArchiveDecision(decision)}>停用约定</button>)}
            {!!decision.history?.length&&<details><summary>历史版本</summary>
              <ul>{decision.history.map(previous=><li key={previous.revision}>
                <DecisionSnapshot decision={previous} onOpen={()=>decisionsDialog.current?.close()}/>
              </li>)}</ul>
            </details>}
          </section>)}
        </div>}
      </dialog>
      <dialog className="wd-chat-new wd-chapter-dialog" ref={continueDialog} aria-label="开启续篇" onClose={event=>{
        event.currentTarget.querySelector('details')?.removeAttribute('open');
      }}>
        <form onSubmit={continueChapter}>
          <header><h2>开启续篇</h2><IconButton label="关闭开启续篇" onClick={()=>continueDialog.current?.close()}><X/></IconButton></header>
          <p className="wd-chapter-name">{chapterTitle||'未命名续篇'}</p>
          {!!work.tasks.length&&<TaskScopePicker label="随续篇交接的任务" items={work.tasks} value={chapterWork}
            emptyLabel="沿用当前聊天的约定" onChange={setChapterWork}/>}
          <details><summary>调整标题或交接说明</summary>
            <label>续篇标题<input value={chapterTitle} onChange={event=>setChapterTitle(event.target.value)} maxLength={160} required/></label>
            <label>交接说明（可选）<textarea rows={3} value={chapterNote} onChange={event=>setChapterNote(event.target.value)} maxLength={4000}/></label>
          </details>
          {actionError&&<p role="alert">{actionError}</p>}
          <button className="primary" type="submit" disabled={blocked||!chapterTitle.trim()}>开启续篇</button>
        </form>
      </dialog>
      <dialog className="wd-chat-new" ref={followOnDialog} aria-label="交接到新聊天" onClose={()=>setFollowOn(undefined)}>
        {followOn&&<form onSubmit={event=>{
          event.preventDefault();
          if(!blocked&&followOn.title.trim()&&followOn.handoff.note.trim()&&followOn.handoff.chat_id===view.chatId
             &&followOn.handoff.channel===view.channel)create(followOn);
        }}>
          <header><h2>交接到新聊天</h2><IconButton label="关闭交接到新聊天" onClick={()=>followOnDialog.current?.close()}><X/></IconButton></header>
          <label>聊天标题<input autoFocus value={followOn.title} onChange={event=>setFollowOn({...followOn,title:event.target.value})} maxLength={160} required/></label>
          <p>来源：{chat.title} · {roomName(followOn.handoff.channel)} · {followOn.handoff.side==='work'?'Work':'Chat'}</p>
          <label>交接说明<textarea rows={4} value={followOn.handoff.note} onChange={event=>setFollowOn({...followOn,
            handoff:{...followOn.handoff,note:event.target.value}})} maxLength={4000} required/></label>
          {actionError&&<p role="alert">{actionError}</p>}
          {uncertain.filter(item=>item.kind==='workspace-chat.create').map(item=><button key={item.id} type="button"
            className="chip" disabled={busy} onClick={()=>void check(item.id)}>核对原操作 · {item.id.slice(0,8)}</button>)}
          <button className="primary" type="submit" disabled={blocked||!followOn.title.trim()||!followOn.handoff.note.trim()}>创建后续聊天</button>
        </form>}
      </dialog>
      <dialog className="wd-chat-new workspace-reading-dialog" ref={summary} aria-label="会话摘要">
        <header><h2>会话摘要</h2><IconButton label="关闭会话摘要" onClick={()=>summary.current?.close()}><X/></IconButton></header>
        <div className="workspace-summary-body">
           <p className="workspace-reading-meta">{[roomName(view.channel),messages.length?`${messages.length} 条 Chat 消息`:'',workTimeline.length+delegated.length?`${workTimeline.length+delegated.length} 条 Work 记录`:''].filter(Boolean).join(' · ')}</p>
          {!messages.length&&!workTimeline.length&&!chat.handoff&&!room?.chapters?.length&&<p>此频道还没有聊天或工作记录。</p>}
          {chat.handoff&&<section className="detailbox"><h3>交接来源</h3>
            {data?.chats.some(item=>item.id===chat.handoff?.chat_id)?
              <a href={chat.handoff.href} onClick={()=>summary.current?.close()}>{chat.handoff.title}</a>:
              <span>{chat.handoff.title} · 原聊天已不可用</span>}
            <p className="wd-chat-message-text">{chat.handoff.note}</p>
            {chat.handoff.references.map(source=><p key={source.message_id}><a href={source.href} onClick={()=>summary.current?.close()}>
              {roomName(source.location.channel)} · {source.location.side==='work'?'Work':'Chat'} · {clock.format(source.at*1000)}
            </a></p>)}
          </section>}
          {room?.chapters?.slice().reverse().map(entry=><details key={entry.id} className="detailbox"><summary>续篇交接 · {entry.title}</summary>
            {entry.handoff_note&&<p className="wd-chat-message-text">{entry.handoff_note}</p>}
            {!!entry.decision_refs?.length&&<section aria-label="交接时的约定">
              <h4>交接时的约定</h4>
              <ul>{entry.decision_refs.map(decision=><li key={decision.id}>
                <DecisionSnapshot decision={decision} onOpen={()=>summary.current?.close()}/>
              </li>)}</ul>
            </section>}
            {!!entry.pending_work?.length&&<section aria-label="交接时未完的任务">
              <h4>交接时未完的任务</h4>
              <ul>{entry.pending_work.map(task=><li key={task.id}>
                <a href={task.href} onClick={()=>summary.current?.close()}>{task.title}</a> · {workState(task.state)}
              </li>)}</ul>
            </section>}
            {entry.handoff?.map(source=><p key={source.message_id}><a href={source.href} onClick={()=>summary.current?.close()}>
              {roomName(source.location.channel)} · {source.location.side==='work'?'Work':'Chat'} · {clock.format(source.at*1000)}
            </a></p>)}
          </details>)}
          {messages.filter(message=>message.role==='user').slice(-3).reverse().map(message=><article className="workspace-summary-row" key={message.id}>
            <small>{stampMessage(message.at,'你')}</small><a href={workspaceHref(chat.id,view.channel,'chat',{kind:'message',id:message.id})} onClick={()=>summary.current?.close()}>
              <span className="workspace-reading-excerpt">{message.text}</span><ArrowUpRight aria-hidden="true"/>
            </a></article>)}
          {delegated.slice().reverse().map(record=><article className="workspace-summary-row" key={record.id}>
            <small>分工协作 · {stampMessage(record.created,'发起')}</small>
            <a href={workspaceHref(chat.id,view.channel,'work',{kind:'message',id:record.id})} onClick={()=>summary.current?.close()}>
              <span className="workspace-reading-excerpt">{messages.find(m=>m.id===record.id)?.text}</span><ArrowUpRight/></a>
          </article>)}
          {workTimeline.slice().reverse().map(task=><article className="workspace-summary-row" key={task.id}>
            <small>{workState(task.state)} · {'participants' in task
              ?stampMessage(task.turns?.at(-1)?.at||task.created,task.turns?.length?'最近回复':'创建')
              :task.delivery?.at&&task.state==='DELIVERED'?clock.format(task.delivery.at*1000)
              :task.answered_at?stampMessage(task.answered_at,'回复'):stampMessage(task.created,'创建')}</small>
            <a href={'href' in task?task.href:workspaceHref(chat.id,view.channel,'work',{kind:'task',id:task.id})} onClick={()=>summary.current?.close()}>
              <span className="workspace-reading-excerpt">{task.requirement||task.title}</span><ArrowUpRight aria-hidden="true"/>
            </a>{'outcome' in task&&task.outcome?.[0]&&<p className="workspace-reading-excerpt">{task.outcome[0]}</p>}
          </article>)}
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
                <PartnerQuota name={name} quota={quota[defaultConnection(provider)?.connection.id||'']}><a className={'peer'+(current?' on':'')} href={starting?draftHref(provider):workspaceHref(chat.id,provider,chatOnly?'chat':view.side)} aria-current={current?'page':undefined}
                  aria-label={name} title={provider==='group'?name:'与 '+name+' 私聊 · '+(members(provider).length?'连接可用':data?.chat_api?.[provider]?.unavailable?'API 可回复':'当前无可用连接')}>
                  <WorkspaceAvatar provider={provider}/><span className="nm">{name}</span>{provider==='group'&&installed!==null&&<small>{partnerIds.length} 人</small>}
                </a></PartnerQuota></Fragment>;
            })}
            {installed!==null&&!partnerIds.length&&<a href="#settings/partners/add" className="peer">新增伙伴</a>}
          </div>
          <div className="partnerfoot"><a href="#official-chat" title="官方网页聊天" aria-label="官方网页聊天"
            onClick={()=>{try{sessionStorage.setItem('workdesk.official.return',location.hash);}catch{/* 默认返回工作区 */}}}>
            <Globe2 aria-hidden="true"/><span>官方网页聊天</span></a></div>
        </nav>
        <WorkspacePaneBoundary pane="partners"/>
        <div data-focus={focusedSide} className={'panes'+(visibleSides.length===2?' split':'')+(withInspector?' with-inspector':'')}>
          {comparing?
            <CandidateCompare messages={messages.filter(item=>selected.includes(item.id))} view={view}
              onQuote={quote=>{addQuote(quote);setComparison({key,ids:selected,open:false});}} onClose={()=>setComparison({key,ids:selected,open:false})}/>:
            visibleSides.map(side=><Fragment key={side}>{pane(side)}{side==='chat'&&visibleSides.length===2&&<WorkspacePaneBoundary pane="split"/>}</Fragment>)}
          {withInspector&&<WorkspacePaneBoundary pane="inspector"/>}
          {!chatOnly&&view.taskId&&<WorkInspector key={view.taskId+(view.taskFile?':file':'')+':'+(view.workVersion||'')} id={view.taskId} view={view} disabled={blocked}
             onStop={runId=>{if(!blocked)void act(async()=>{await coreClient.command('partner.stop',{run_id:runId},undefined,workOwner(view));});}}
             refreshKey={String(workRevision)+':'+revision} onRefresh={reload}
             onDelivered={detail=>{
               setWorkData(previous=>{
                 if(previous?.chatId!==detail.origin.chat_id||!previous.value.tasks.some(t=>t.id===detail.id&&t.active_attempt_id===detail.delivery?.attempt_id))return previous;
                 return {...previous,value:{...previous.value,tasks:previous.value.tasks.map(t=>t.id!==detail.id?t:
                   {...t,state:detail.state,active_attempt_id:undefined,can_steer:false,delivery:detail.delivery,
                    approvals:[],answer:detail.rounds.at(-1)?.answer,progress:detail.progress})}};
               });
             }} onClose={openSide} onReference={addObject} onTool={openTaskTool}
             onDecisionSource={blocked?undefined:(...source)=>void openWorkDecision(...source)}
             onFollowup={(task,basedOn,currentBase)=>{selectFollowup(task,view.side,basedOn,currentBase);location.hash=workspaceHref(chat.id,view.channel,view.side);}}/>}
          {!chatOnly&&chat.project_id&&!view.taskId&&showFiles&&<WorkspaceFileSidebar key={chat.project_id+':'+fileFolder} project={chat.project_id} initialFolder={fileFolder} onReference={addObject} onTarget={selectTarget} onClose={()=>setShowFiles(false)}/>}
          <DeliveryReader key={JSON.stringify([chat.id,view.channel,view.side,view.taskId,showFiles,receiptStyle])} onOpenChange={setReaderOpen}/>
        </div>
      </div>
    </>}
  </WorkspaceFrame>;
}
