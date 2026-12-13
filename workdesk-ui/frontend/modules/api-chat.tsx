import { useContext, useMemo, createContext } from 'react';
import { AssistantRuntimeProvider, useExternalStoreRuntime, useAuiState, ThreadPrimitive, MessagePrimitive, type ThreadMessageLike, type TextMessagePartProps } from '@assistant-ui/react';
import { ArrowLeft, Square, Sparkles, Copy } from 'lucide-react';
import { Button } from '../components/ui/button';
import { Template } from '../components/template';
import { ChatFrame, chatDisplayNames } from './chat';
import './api-chat.css';
import { ConversationScroll } from './conversation-scroll';
import { HandoffMessageContext } from './chat-work-handoff';
import {MaintenanceReferral} from './maintenance-handoff';

const active=new Set(['RESERVED','SEND_INTENT','RUNNING','STOP_REQUESTED']);
const ApiDisplayNames=createContext({user:'User',assistant:'AI'});
const emptyMessages:any[]=[];
const ApiMessages=createContext<any[]>(emptyMessages);
const threadMessage=(m:ThreadMessageLike)=>m;
const messageComponents={UserMessage,AssistantMessage};
function SafeText({text}:TextMessagePartProps){return <Template html={window.WorkdeskLegacy.markdown(text)}/>;}
function MessageWorkButton(){
  const open=useContext(HandoffMessageContext),id=useAuiState(state=>state.message.id);
  return open?<button type="button" className="wd-message-work" onClick={()=>open(id)}>用这条消息开始工作</button>:null;
}
function UserMessage(){const {user}=useContext(ApiDisplayNames);return <MessagePrimitive.Root className="wd-api-user"><span className="wd-chat-byline">{user}</span><div><MessagePrimitive.Parts components={{Text:SafeText}}/></div><MessageWorkButton/></MessagePrimitive.Root>;}
function AssistantMessage(){
  const {assistant}=useContext(ApiDisplayNames),rows=useContext(ApiMessages);
  const id=useAuiState(state=>state.message.id),turn=rows.find(row=>row.id===id);
  const question=turn?.turn_id?rows.find(row=>row.role==='human'&&row.turn_id===turn.turn_id):null;
  const hasBody=!!turn?.content?.trim(),waiting=active.has(turn?.state);
  const stopped=turn?.state==='INTERRUPTED';
  const unknown=['SEND_UNKNOWN','ORPHANED_UNKNOWN','STOP_UNKNOWN'].includes(turn?.state);
  const failed=['FAILED','FAILED_NO_SEND'].includes(turn?.state);
  const status=waiting?(turn.state==='STOP_REQUESTED'?'正在停止接收回复':turn.search_state==='REQUEST_INTENT'?'正在联网搜索':turn.reasoning?'正在思考':'正在回复'):
    stopped?'已停止接收':unknown?'本回合状态待核对':failed?(turn.state==='FAILED_NO_SEND'?'本回合未发送':'本回合请求失败'):!hasBody?'本回合没有回复正文':'';
  return <MessagePrimitive.Root className={'wd-api-answer'+(!hasBody?' wd-api-answer-status':'')}>
    {hasBody&&<Sparkles aria-hidden="true"/>}
    <div>
      {hasBody&&<><span className="wd-chat-byline">{assistant}</span><div className="markdown"><MessagePrimitive.Parts components={{Text:SafeText}}/></div><MessageWorkButton/></>}
      {turn?.state==='COMPLETED'&&<MaintenanceReferral id={turn.maintenance_request_id}/>}
      {(status||turn?.error)&&<section className="wd-api-turn-status" data-api-turn-state={turn?.state} role={failed||unknown?'alert':'status'}>
        {status&&<strong>{status}</strong>}
        {turn?.error&&<p>{turn.error}</p>}
        {(failed||unknown||stopped)&&question?.content&&<div className="wd-api-retry">
          <Button type="button" variant="outline" size="sm" onClick={()=>void window.WorkdeskWorkbench.copyMessage(question.content)}><Copy/>复制原问题</Button>
        </div>}
      </section>}
    </div>
  </MessagePrimitive.Root>;
}

type TokenReceipt = {
  prompt_tokens?: number; completion_tokens?: number; total_tokens?: number;
  prompt_cache_hit_tokens?: number; prompt_cache_miss_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
};
const tokenNumber = new Intl.NumberFormat('zh-CN');
function tokenTotal(usage?: TokenReceipt) {
  return usage?.total_tokens ?? (usage?.prompt_tokens != null && usage.completion_tokens != null
    ? usage.prompt_tokens + usage.completion_tokens : undefined);
}
function ChatTokenUsage({ replies }: { replies: { usage?: TokenReceipt; state: string }[] }) {
  const last = replies.at(-1);
  if (!last) return null;
  const receipt = last.usage;
  const totals = replies.map(reply => tokenTotal(reply.usage)).filter((n): n is number => n != null);
  const total = tokenTotal(receipt);
  const fields = [
    ['输入合计', receipt?.prompt_tokens], ['其中缓存命中', receipt?.prompt_cache_hit_tokens ?? receipt?.prompt_tokens_details?.cached_tokens],
    ['其中缓存未命中', receipt?.prompt_cache_miss_tokens], ['输出', receipt?.completion_tokens],
  ] as const;
  return <details className="wd-api-usage">
    <summary>本轮 Token 用量 · {total != null ? tokenNumber.format(total) : active.has(last.state) ? '等待官方回执' : '未取得完整回执'}
      {totals.length > 0 && <span>会话累计{totals.length < replies.length ? '（已知）' : ''} {tokenNumber.format(totals.reduce((a,b)=>a+b,0))}</span>}
    </summary>
    <dl>{fields.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value == null ? '未提供' : tokenNumber.format(value)}</dd></div>)}</dl>
    <small>累计按各轮回执相加，包含重复发送的历史内容。</small>
  </details>;
}

export function ChatHistory({v}:any){
  const c=v.chats.find((row:any)=>row.id===v.activeChat),rows=c?.messages||emptyMessages;
  const pending=!!c?.pending;
  const display=chatDisplayNames(c?.config?.model||c?.provider,c?.provider);
  const messages=useMemo<ThreadMessageLike[]>(()=>rows.map((m:any)=>({id:m.id,role:m.role==='human'?'user':'assistant',
    content:(m.content||'')+(m.attachments?.length?'\n\n附件：'+m.attachments.map((f:any)=>f.name).join('、'):'')})),[rows]);
  const runtime=useExternalStoreRuntime({messages,isRunning:pending,convertMessage:threadMessage,
    onNew:async()=>{location.hash='#workspace';}});
  const replies=rows.filter((m:any)=>m.role==='assistant'),last=replies.at(-1);
  return <ApiDisplayNames.Provider value={display}><ApiMessages.Provider value={rows}><AssistantRuntimeProvider runtime={runtime}>
    <ThreadPrimitive.Root className="wd-chat wd-api" data-chat-surface data-chat-history>
    <ChatFrame record={c} records={v.chats}>
    <div className="wd-chat-toolbar">
      <a className="wd-api-back" href="#workspace" aria-label="返回工作区"><ArrowLeft size={16}/>工作区</a>
      <span>历史记录 · 只读</span>
      {pending&&<Button type="button" variant="ghost" data-wb={c.route==='api'?'chat-api-stop':'chat-stop'}><Square/>停止接收</Button>}
    </div>
    <ThreadPrimitive.Viewport className="wd-api-viewport" data-reading-viewport scrollToBottomOnRunStart={false}>
      {!rows.length&&<div className="wd-api-thread">{c?.prompt||'没有已保存的聊天正文。'}</div>}
      {rows.length>0&&<div className="wd-api-thread"><ThreadPrimitive.Messages components={messageComponents}/>{last?.sources?.length>0&&<details className="wd-api-sources"><summary>本回合联网来源 · {last.sources.length}</summary>{last.sources.map((s:any,i:number)=><a key={i} href={s.url} target="_blank" rel="noopener noreferrer">{i+1}. {s.title||s.url}</a>)}</details>}{last?.search_state==='EMPTY'&&<p className="wd-api-status">本回合联网搜索没有返回结果。</p>}{last?.reasoning&&<details className="wd-api-reasoning"><summary>查看本回合思考过程</summary><div><Template html={window.WorkdeskLegacy.markdown(last.reasoning)}/></div></details>}</div>}
      <div className="wd-api-receipts"><ChatTokenUsage key={v.activeChat} replies={replies}/></div>
      <ConversationScroll conversationKey={'api:'+(c?.id||'new')}/>
    </ThreadPrimitive.Viewport>
    </ChatFrame>
  </ThreadPrimitive.Root></AssistantRuntimeProvider></ApiMessages.Provider></ApiDisplayNames.Provider>;
}
