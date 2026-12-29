import { lazy, Suspense, type ComponentProps } from 'react';
import { Shell } from './modules/shell';
import { Conversation } from './modules/conversation';
import { OfficialWebChat } from './modules/official-chat';
import { ChatHistory } from './modules/api-chat';
import { ChatRecords } from './modules/chat-records';
import { WorkRecords } from './modules/work-records';
import { TaskPlans } from './modules/task-plans';
import { QuickWorkspace, WorkspaceTool } from './modules/quick-workspace';
import { ConversationSummaryButton } from './modules/conversation-summary';
import { Template } from './components/template';
import { markdownTemplate, registerMarkdownElement } from './components/safe-markdown';
import { SettingsPage } from './modules/settings';
import { KitEditor } from './modules/workspace-kit';
import { SceneSharing } from './modules/scene-sharing';
import { PartnerWork } from './modules/partner-work';
import { TurnActivity } from './modules/turn-activity';
import { ManagementPage } from './modules/management';
import { ConnectionSetup } from './modules/connection-setup';
import { renderInto, renderTemplate, ownHost, release } from './lib/render';
import { coreClient } from './core/client';
import { initialPreferences, startupScripts } from './core/launch';
import { projectMemory } from './core/project-context';
import { partnerIds, partnerName, modelName, partnerModelLabel } from './lib/partner-labels';
import { loadLegacyModule, loadScript } from './core/legacy-loader';
import './styles.css';
import './modules/work-projects.css';
import './modules/work-files.css';
import './modules/settings.css';
import './modules/management.css';
import '../static/appearance.css';
import '../static/extensions.css';
import '../static/files-page.css';
import '../static/records-page.css';
import '../static/results-page.css';
import '../static/management-navigation.css';
import '../static/projects-page.css';
import '../static/work-items-page.css';
import '../static/conversation-detail.css';
import '../static/cooperation-toolbar.css';
import '../static/planning-page.css';
import '../static/libraries-page.css';
import '../static/control.css';
import '../static/collaboration-ledger.css';
import '../static/operations.css';
import '../static/conversation-detail.js';
import '../static/chat-detail-data.js';
import '../static/work-detail-data.js';

document.body.dataset.connectionRequired = 'checking';
window.WorkdeskCore = coreClient;
// Resolve a page's code before committing its navigation. Mounting a lazy
// page first would commit a fallback and throttle the real screen on first use.
let ResourceSpace: typeof import('./modules/resource-space').ResourceSpace;
let MaintenanceCenter: typeof import('./modules/maintenance-center').MaintenanceCenter;
let DiscussionRoom: typeof import('./modules/discussion-room').DiscussionRoom;
let WorkspaceChat: typeof import('./modules/workspace-chat').WorkspaceChatPage;
window.WorkdeskLegacyModules = async route => {
  switch(route) {
    case 'resources': ResourceSpace ??= (await import('./modules/resource-space')).ResourceSpace; break;
    case 'maintenance': MaintenanceCenter ??= (await import('./modules/maintenance-center')).MaintenanceCenter; break;
    case 'discussion': DiscussionRoom ??= (await import('./modules/discussion-room')).DiscussionRoom; break;
    case 'workspace': WorkspaceChat ??= (await import('./modules/workspace-chat')).WorkspaceChatPage; break;
    default: await loadLegacyModule(route);
  }
};
const WorkItemFilePreview = lazy(() => import('./modules/work-item-file-preview'));
const WorkspaceTeamRecord = lazy(async () => ({default:(await import('./modules/workspace-full-record')).WorkspaceTeamRecord}));
const DocumentTools = lazy(() => import('./core/document-tools'));
const ToolSchedules = lazy(() => import('./core/tool-schedules'));
const ProjectArchive = lazy(() => import('./core/project-archive'));
const ProjectCoordination = lazy(() => import('./core/project-coordination'));
const ComputerTools = lazy(() => import('./core/computer-tools'));
for (const [eventName, title, Panel] of [
  ['workdesk-document-tools','文档工具',DocumentTools],
  ['workdesk-tool-schedules','项目工具预约',ToolSchedules],
  ['workdesk-project-archive','项目版本归档',ProjectArchive],
  ['workdesk-project-coordination','项目统筹',ProjectCoordination],
  ['workdesk-computer-tools','电脑与开发工具',ComputerTools],
] as const) {
  window.addEventListener(eventName, event => {
    const context = (event as CustomEvent).detail;
    const resourceDocument=eventName==='workdesk-document-tools'&&context?.project_id===''&&
      (context.convert_file?.ref?.kind==='resource'||context.resource_merge?.source?.ref?.kind==='resource'||typeof context.focus_job==='string');
    if (typeof context?.project_id !== 'string' || (!context.project_id&&!resourceDocument) || document.querySelector('dialog[data-project-tool]')) return;
    if(context.project_id)void projectMemory(context.project_id);
    const dialog = document.createElement('dialog');
    dialog.id = eventName.slice('workdesk-'.length)+'-dialog';
    dialog.dataset.projectTool = '';
    dialog.dataset.uiModule = 'projects';
    dialog.setAttribute('aria-label',title);
    document.body.append(dialog);
    dialog.addEventListener('close', () => {
      release(dialog); dialog.remove();
      if(eventName==='workdesk-project-coordination'&&location.hash==='#projects/coordination/'+encodeURIComponent(context.project_id))
        history.replaceState(null,'','#projects');
    }, {once:true});
    renderInto(dialog,<Suspense fallback={<p role="status">正在读取工具…</p>}>
      <Panel context={context} onClose={()=>dialog.close()}/>
    </Suspense>);
    dialog.showModal();
  });
}
registerMarkdownElement();
const legacySurface=document.getElementById('root')!;
const workspaceStage=document.createElement('div');
workspaceStage.id='workspace-stage';
workspaceStage.dataset.uiModule='workspace-chat';
// Preload the workspace without overriding the user's launch preference.
const workspaceChrome=['development','release'].includes(document.documentElement.dataset.workdeskChannel||'');
const workspaceLaunch=(!location.hash&&workspaceChrome)||
  /^#(?:workspace|official-chat)(?:\/|$)/.test(location.hash);
// Start independent reads before mounting the shell. Classic scripts still
// evaluate in dependency order, after this synchronous module has finished.
const startup = Promise.all([
  initialPreferences,
  ...startupScripts.map(loadScript),
]);
const firstPage=location.hash.slice(1).split('/')[0]||'workspace';
if(['workspace','resources','discussion','maintenance'].includes(firstPage)){
  // The router still checks the current URL and reports import failures.
  void window.WorkdeskLegacyModules(firstPage).catch(()=>{});
}
workspaceStage.hidden=!workspaceLaunch;
legacySurface.inert=workspaceLaunch;
legacySurface.style.display=workspaceLaunch?'none':'';
legacySurface.after(workspaceStage);
// Select the frame once, before mounting any menu or sidebar. It must not
// depend on which detail URL was opened first.
document.body.toggleAttribute('data-v21-chrome',workspaceChrome);
renderInto(legacySurface,<Shell/>);
window.WorkdeskReact = {
  version: 'react19-assistant-ui-shadcn-v1',
  ownHost, renderTemplate, release,
  markdownTemplate,
  projectMemory,
  partnerIds, partnerName, modelName, partnerModelLabel,
  conversation(host:HTMLElement, props:any) {
    renderInto(host,<Conversation key={`${props.v.mode}:${props.v.activeChat||props.v.detail?.task.id||props.v.dialogue?.id||'home'}`} {...props}/>);
  },
  chat(host:HTMLElement, props:any) {renderInto(host,<ChatHistory key={props.v.activeChat||'history'} {...props}/>);},
  officialChat(host:HTMLElement, props:ComponentProps<typeof OfficialWebChat>) {
    renderInto(host,<OfficialWebChat key={props.provider} {...props}/>);
  },
  extensionTools(host:HTMLElement) { renderInto(host,<KitEditor section="tools" embedded/>); },
  extensionSharing(host:HTMLElement, props:ComponentProps<typeof SceneSharing>) { renderInto(host,<SceneSharing {...props}/>); },
  settings(host:HTMLElement, props:any) { renderInto(host,<SettingsPage {...props}/>); },
  partnerWork(host:HTMLElement, props:{runId?:string}) { renderInto(host,<PartnerWork key={props.runId||'new'} {...props}/>); },
  turnActivity(host:HTMLElement, props:ComponentProps<typeof TurnActivity>) {
    renderInto(host,<TurnActivity key={props.runId} {...props}/>);
  },
  management(host:HTMLElement, props:any) { renderInto(host,<ManagementPage {...props}/>); },
  resourceSpace(host:HTMLElement, props:{ routeKey:string }) {
    renderInto(host,<Suspense fallback={<p className="loading" role="status">正在打开资料空间…</p>}>
      <ResourceSpace {...props} onNewPresentation={() => {
        window.WorkdeskWorkbench?.openWorkspaceTool('presentation',(item:{id:string}) => {
          location.hash = '#resources/item/' + encodeURIComponent(item.id);
        });
      }}/>
    </Suspense>);
  },
  maintenanceCenter(host:HTMLElement, props:{section:"repair"|"updates"|"upgrades";recordId?:string;handoffId?:string}) {
    renderInto(host,<Suspense fallback={<p className="loading" role="status">正在打开维护中心…</p>}>
      <MaintenanceCenter key={props.recordId||props.handoffId||props.section} {...props}/>
    </Suspense>);
  },
  discussionRoom(host:HTMLElement, props:{roomId?:string}) {
    renderInto(host,<Suspense fallback={<p className="loading" role="status">正在打开讨论室…</p>}>
      <DiscussionRoom key={props.roomId||'new'} {...props}/>
    </Suspense>);
  },
  workspaceChat(host:HTMLElement, props:ComponentProps<typeof WorkspaceChat>) {
    renderInto(host,<Suspense fallback={<div className="workspace-frame"><p role="status">正在打开协作工作台…</p></div>}>
      <WorkspaceChat {...props}/>
    </Suspense>);
  },
  workspaceTeamRecord(host:HTMLElement, props:ComponentProps<typeof WorkspaceTeamRecord>) {
    renderInto(host,<Suspense fallback={<p role="status">正在打开完整记录…</p>}>
      <WorkspaceTeamRecord key={props.item.id} {...props}/>
    </Suspense>);
  },
  connectionSetup(host:HTMLElement, props:any) { renderInto(host,<ConnectionSetup key={props.routeKey} {...props}/>); },
  chatRecords(host:HTMLElement,props:any){renderInto(host,<ChatRecords {...props}/>);},
  workRecords(host:HTMLElement,props:any){renderInto(host,<WorkRecords {...props}/>);},
  taskPlans(host:HTMLElement,props:ComponentProps<typeof TaskPlans>){renderInto(host,<TaskPlans {...props}/>);},
  quickWorkspace(host:HTMLElement, {extra, ...props}:Omit<ComponentProps<typeof QuickWorkspace>,'children'>&{extra:string}) {
    renderInto(host,<QuickWorkspace {...props}><Template html={extra}/></QuickWorkspace>);
  },
  workspaceTool(host:HTMLElement, props:ComponentProps<typeof WorkspaceTool>) {
    renderInto(host,<WorkspaceTool {...props}/>);
  },
  conversationSummary(host:HTMLElement, props:ComponentProps<typeof ConversationSummaryButton>) {
    renderInto(host,<ConversationSummaryButton {...props}/>);
  },
  workItemFilePreview(host:HTMLElement, props:ComponentProps<typeof WorkItemFilePreview>){
    renderInto(host,<Suspense fallback={<p className="wi-file-preview-status" role="status">正在打开预览…</p>}>
      <WorkItemFilePreview {...props}/>
    </Suspense>);
  },
};
for(const id of ['wb-sidebar','wb-header-actions','wb-dialog','wb-overlays','search-results']){
  const host=document.getElementById(id);
  if(host)ownHost(host);
}

// Retain audited command/state controllers as classic scripts during the view
// migration. They cannot render before React and the module boundary exist.
async function boot() {
  const [preferences]=await startup;
  await window.WorkdeskLegacy.startPreferences(preferences);
  window.WorkdeskLegacy.start();
  document.documentElement.dataset.uiRuntime=window.WorkdeskReact.version;
}
boot().catch(e=>{const main=document.getElementById('main');if(main)main.textContent=e.message;});
