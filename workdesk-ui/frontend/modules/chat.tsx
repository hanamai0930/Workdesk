import { ChatWorkHandoff, HandoffMessageContext, type HandoffHandle, type HandoffChat } from './chat-work-handoff';
import { Button } from '../components/ui/button';
import { NativeSelect } from '../components/ui/native-select';
import { useCallback, useRef, type ReactNode } from 'react';
import { MessageSquare, PanelRight, MoreHorizontal, Share2, Plus, History, Info } from 'lucide-react';
import { QuickWorkspace, useQuickWorkspaceView } from './quick-workspace';
import { apiSummary, ConversationSummaryButton } from './conversation-summary';
import './chat.css';

export function chatDisplayNames(model:string,provider:string){
  const preferences=(window as Window & {WorkdeskSettingsPreferences?: {get:()=>{userNickname?:string};partnerNickname:(id:string)=>string}}).WorkdeskSettingsPreferences;
  return {user:preferences?.get().userNickname?.trim()||'User',assistant:preferences?.partnerNickname?.(provider)||model||'AI'};
}

type ChatRecord=NonNullable<Parameters<typeof apiSummary>[0]>&HandoffChat & {archived?:boolean};

export function ChatFrame({record,records,actions,children}:{
  record?:ChatRecord;records:ChatRecord[];actions?:ReactNode;children:ReactNode;
}){
  const workspaceKey=`chat:${record?.id||'new'}`;
  const handoff=useRef<HandoffHandle>(null);
  const openHandoff=useCallback((id:string)=>handoff.current?.open(id),[]);
  const workspace=useQuickWorkspaceView(true,workspaceKey);
  const title=record?.title||'新聊天';
  return <>
    <header className="wd-chat-header">
      <h1 title={title}><MessageSquare aria-hidden="true"/><span>{title}</span></h1>
      <div className="wd-chat-tools">
        {actions}
        {record?<><ChatWorkHandoff key={record.id} source={record} handle={handoff}/>
          <Button asChild variant="ghost" size="icon-sm"><a href={'#work-items/view-chat/'+encodeURIComponent(record.id)}
            aria-label="对话详情" title="对话详情" data-chat-detail><Info aria-hidden="true"/></a></Button>
          <Button type="button" variant="ghost" size="icon-sm" data-wb-menu="conversation" aria-label="对话操作" title="对话操作" aria-expanded={false}><MoreHorizontal/></Button>
          <Button type="button" variant="ghost" size="icon-sm" data-wb="share" aria-label="分享 / 导出" title="分享 / 导出"><Share2/></Button>
          <ConversationSummaryButton {...apiSummary(record)} onOpenTab={(tool,entry)=>workspace.openTool(tool,entry?.file)}/>
        </>:<Button type="button" variant="ghost" size="icon-sm" data-wb="new" aria-label="新建对话" title="新建对话"><Plus/></Button>}
        <Button ref={workspace.toggleRef} type="button" variant="ghost" size="icon-sm" data-chat-panel-toggle
          aria-label={workspace.open?'关闭右侧边栏':'打开右侧边栏'} aria-keyshortcuts="Control+Shift+B"
          title={workspace.open?'收起标签页（Ctrl+Shift+B）':'显示标签页（Ctrl+Shift+B）'}
          aria-controls="wd-chat-side-panel" aria-expanded={workspace.open} onClick={workspace.toggle}><PanelRight/></Button>
      </div>
    </header>
    <div className="wd-chat-layout" data-workspace-expanded={workspace.expanded}>
      <div className="wd-chat-main"><HandoffMessageContext.Provider value={record&&!record.pending?openHandoff:null}>{children}</HandoffMessageContext.Provider></div>
      <aside ref={workspace.panelRef} id="wd-chat-side-panel" className="wd-chat-side" data-chat-panel hidden={!workspace.open} aria-label="聊天侧栏">
        <QuickWorkspace stateKey={workspaceKey} projectId={record?.list_project} records={records} currentChat={record?.id} onClose={workspace.close}
          expanded={workspace.expanded} onToggleExpanded={workspace.toggleExpanded} requestedTool={workspace.requestedTool}>
          <div className="wd-chat-side-actions">
            <a href="#records"><History aria-hidden="true"/>查看记录</a>
          </div>
        </QuickWorkspace>
      </aside>
    </div>
  </>;
}

export function ChatModels({v,names,chat}:any){
  const models=chat?.service?.models||[];
  return <><NativeSelect key={v.chatProvider} id="wb-chat-provider" aria-label="Chat 大模型" className="wk-model-select" defaultValue={v.chatProvider}>{Object.entries(names).map(([id,n]:any)=><option key={id} value={id}>{n}</option>)}</NativeSelect><NativeSelect key={v.chatProvider+':'+v.chatModel} id="wb-chat-model" aria-label="Chat 工作模型" className="wk-model-select" defaultValue={v.chatModel}>{models.map((m:any)=><option key={m.model} value={m.model}>{m.model}</option>)}</NativeSelect></>;
}
export function ChatContext({chat,selected}:any){
  return <div className="wk-hint" data-chat-service><span>{chat?.changesConversation?'此选择会新建聊天 · 原聊天配置保留':selected?'使用本地保存正文建立上下文':'使用已配置的官方服务进行文本聊天'} · 不授予工具权限</span><div><Button type="button" variant="ghost" data-wb="chat-service">聊天服务与上下文</Button></div>{chat?.service&&!chat.service.runtime_present&&<p className="wk-error">本地运行服务不可用，可检查配置或使用官方网页。</p>}</div>;
}
const stopped=new Set(['INTERRUPTED','STOPPED_RUNTIME','CANCELLED']);
export function chatFallback(state:string){
  if(stopped.has(state))return '本回合已停止，没有回复正文。';
  if(['SEND_UNKNOWN','STOP_UNKNOWN','ORPHANED_UNKNOWN'].includes(state))return '本回合状态待核对，请查看运行记录。';
  return '';
}
export function ChatTurnDetails({messages}:any){
  return <>{messages.map((m:any,i:number)=><div key={m.id||i}>{m.errors?.length>0&&!stopped.has(m.state)&&<p className="wk-error">{m.errors.map((e:any)=>e.message||JSON.stringify(e)).join('；')}</p>}{m.task_id&&<a className="wk-faint" href={'#control/task/'+m.task_id}>查看本回合运行记录</a>}</div>)}</>;
}
