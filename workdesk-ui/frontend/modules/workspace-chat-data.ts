import {modelName, partnerDisplayName as partnerName} from '../lib/partner-labels';
import {effortNames,reasoningLevels} from './work-model-picker';

export type Side = 'chat' | 'work';
type SpaceState = 'available'|'warning'|'blocked'|'unknown';
export type SpaceConfiguration = {warning_gib:number;limit_gib:number;volume_warning_gib:number;volume_reserve_gib:number};
export type WorkspaceSpaceRead = {configuration:SpaceConfiguration;used_bytes:number;state:SpaceState;
  projects:{id:string;name:string;kind:'temporary'|'pure';root:string;removed:boolean;bytes:number|null;folder_bytes:number|null;asset_bytes:number|null}[];
  volumes:{path:string;label:string;free_bytes:number|null;state:SpaceState}[];
  records_bytes:number|null; resources_bytes:number; trash_bytes:number; backups_bytes:number|null};
export type ProjectDirectoryEntry = {id:string;path:string;primary:boolean};
export type Project = {archived?:boolean;archived_by_parent?:boolean;directory_execution_only?:boolean;directories?:ProjectDirectoryEntry[];pinned?:boolean; revision?:string; id:string; name:string; root:string; kind?:'formal'|'temporary'|'pure'; parent_id?:string|null; local_bytes?:number|null; migration_problem?:string};
export const projectArchived=(project:Project)=>!!(project.archived||project.archived_by_parent);
export type WorkspaceChat = {workspace_owner_id?:string;section?:string;organize_revision?:number; pinned?:boolean; unread?:boolean; archived?:boolean; last_channel?:string; last_side?:Side; id:string; project_id:string|null; title:string; created:number; updated:number;
  initial_turn?:Member&{side:Side};
  handoff?:{chat_id:string;title:string;note:string;href:string;references:Original[];decision_refs?:DecisionProof[];pending_work?:ChapterTask[]}};
export type Member = {provider:string; model:string; effort:string; tier:string; connection_id:string; connection_revision:string; api_reason?:string};
export type ChatApiOptions = Record<string,{member:Member;key_label?:string;unavailable?:string|null;preferred?:string|null}>;
type Model = {id:string; name?:string; default_effort?:string; efforts?:string[]; tiers?:string[]};
type ConnectionRoute = 'account'|'api';
export type PermissionMode = {id:string; name:string; description?:string; supported?:boolean; requires_computer_window?:boolean};
export type Connection = {id:string; revision:string|number; provider:string; partner_id?:string; route?:ConnectionRoute; name:string; choice_label?:string; source_label?:string; account_label?:string; available:boolean; model?:string; effort?:string; turn_models?:Model[]; chat_defaults?:{model:string;effort:string}; work_access?:string; permission_modes?:PermissionMode[]};
export type Catalog = {connections:Connection[]; preferred_routes?:Record<string,ConnectionRoute>; endpoints:{id:string; model_catalog:{models:{model:string; display_name?:string; runnable?:boolean; selection_efforts?:string[]; efforts?:string[]; tiers?:string[]; default_effort?:string}[]}}[]};
export type Quote = {message_id:string; revision:number; text_sha256:string; start:number; end:number; chat_id?:string; channel?:string; side?:Side};
export type CapturedQuote = Quote & {text:string; author?:string; role?:string; member?:Member; href?:string; location?:Original['location']};
export type Original = {location:{chat_id:string;channel:string;side:Side};message_id:string;revision:number;text_sha256:string;href:string;at:number;author?:string;role:string;text?:string;layer?:number;on_demand?:boolean};
export type DecisionScope = 'project'|'chat'|'work';
export type DecisionSourceKey = {
  chat_id:string;channel:string;side:Side;message_id:string;revision:number;text_sha256:string;work_id?:string;
};
export type DecisionSource = DecisionSourceKey & {href:string;text:string;available?:boolean};
export type DecisionProof = {id:string;revision:number;title:string;text:string;scope:DecisionScope;scope_id:string;source:DecisionSource};
type DecisionVersion = DecisionProof & {project_id:string;state:'active'|'archived';updated:number};
export type WorkspaceDecision = DecisionVersion & {history:DecisionVersion[];effective?:boolean};
export type DecisionRead = {decisions:WorkspaceDecision[];no_dispatch:true};
export type ChapterTask = {id:string;title:string;state:string;href:string;requirement?:string};
export type HandoffReceipt = {id:string;href:string;title:string;side:Side;at:number;status:'created'|'started'|'linked';command_text:string;member?:Member;original_work_href?:string};
export type PartnerProfile={user?:string;self?:string;revision:number};
export type MessagePrivacy = {
  controls?:import('./workspace-controls').Control[];
  sent_by?:{partner:string;href:string};control_notice?:string;
  privacy_review?:'pending'|'resolved';privacy_floor?:{partner_id?:string;forbidden?:boolean};
  memory_privacy?:{partner_id?:string;forbidden?:boolean;pending?:boolean;spans?:{start:number;end:number;mode:'forbidden'|'private'}[]};
};
export const reviewPending=(message:MessagePrivacy)=>message.privacy_review==='pending'||!!message.memory_privacy?.pending;
export const restrictedMessage=(message:MessagePrivacy)=>reviewPending(message)||!!message.memory_privacy;

export type Message = MessagePrivacy & {public_forward?:boolean;flow?:{lead:string;work?:boolean};forward?:string;forwarded?:string;delegation?:import('./workspace-mentions').Delegation;
  task_plan?:boolean;task_plan_title?:string;
  boundary_warning?:string;receipt_recovered?:boolean;arrangement_retry?:'automatic'|'manual';
  chat_files_version?:string;
  handoff?:{stage:string;problem?:string;brief?:string;targets?:string[];status:'done'|'blocked'|'handoff'|'pending'|'cancelled';adopted?:boolean;directory?:string;count?:number;version?:string};
  id:string; revision:number; text_sha256:string; role:string; text:string; at:number; href?:string; command_id?:string; work_id?:string; member?:Member; mentions?:Member[]; location?:Origin; choice?:{question:string;options:{label:string;detail:string}[];answer_id?:string}; choice_reply?:string; quotes?:CapturedQuote[]; object_references?:import('./workspace-file-sidebar').FrozenWorkspaceObject[]; source?:{run_id?:string;has_subagents?:boolean;supplements?:{id:string;at:number;text:string}[];in_reply_to?:string;context_sources?:Original[];knowledge_references?:{href?:string}[];decision_refs?:DecisionProof[];discussion_round?:number}; output_images?:import('../components/output-images').OutputImage[]};
export type Compaction = {id:string;provider:string;at:number;number:number};
export type ReplyActivity = {member:Member;state?:string;approvals?:WorkspaceApproval[];source?:{run_id?:string;attempt_id?:string};
  sender?:string;boundary_warning?:string;recovery?:'correct'|'unsent';retried_by?:string;retry_of?:string;automatic_retry?:boolean};
export type DelegatedWork = {id:string;active_id?:string;origin:Origin;created:number;stage?:string;state:string;reply_ids:string[];result_id?:string|null};
export type Room = {work_delegations?:DelegatedWork[];id:string; revision:number; messages:Message[]; can_continue?:boolean; problem?:string; pending?:ReplyActivity & {run_id?:string}; chapters?:{id:string;title:string;at:number;previous_message_id:string;number:number;handoff?:Original[];handoff_note?:string;work_id?:string;
  decision_refs?:DecisionProof[];pending_work?:ChapterTask[]}[];
  handoff_receipts?:HandoffReceipt[]; compactions?:Compaction[];
  replies?:(ReplyActivity & {id:string;message_id:string;reply_id?:string;status:string;at:number;started_at?:number;problem?:string;partial?:string;can_steer?:boolean;round?:number;mode?:string;stage?:string;brief?:string;proposal?:{label:string;brief:string;people:{member:Member;access:string}[]};source?:{run_id?:string;attempt_id:string}})[]};
export type ChatRead = {working_chat_ids?:string[];directoryPartial?:boolean;partner_profiles?:Record<string,PartnerProfile>;chat_api?:ChatApiOptions;sections?:string[];projects:Project[]; chats:WorkspaceChat[]; connections:Catalog; records_bytes?:number|null;space?:WorkspaceSpaceRead; chat?:WorkspaceChat; room?:Room};
type Origin = {chat_id:string; channel:string; side:Side};
type FileFingerprint = {sha256:string; bytes:number};
export type DeliveryVerification = {state:'passed'|'failed'|'incomplete'; issues:string[]; checks:string[]};
type Delivery = {locations?:Record<string,string>;file_order?:string[]; at:number; result_id:string; snapshot_hash:string; attempt_id:string; sha256?:string; manifest?:Record<string,FileFingerprint>; verification?:DeliveryVerification};
type WorkspaceApproval = import('./workspace-collaboration').WorkspaceApproval;
export type Supplement = {id:string; text:string; attempt_id:string; origin:Origin};
export type CollaborationSource = {item_id:string; revision:string; title:string; href:string; attempt_ids:string[]; output?:string|null; candidate?:string|null};
export type WorkProgress = {label:string;at:number;steps?:{label:string;at:number}[];run_id?:string;attempt_id?:string};
type ImageReply = {output_images?:import('../components/output-images').OutputImage[];controls?:import('./workspace-controls').Control[]};
export type Work = ImageReply & MessagePrivacy & {unarchived_files?:string[]; outcome?:string[];progress?:WorkProgress|null;answer?:string; truncated?:boolean; answered_at?:number; source_collaboration?:CollaborationSource; supplements?:Supplement[]; queue_problem?:string; steer_state?:string; id:string; task_id:string; origin:Origin; display_side?:Side; title:string; requirement?:string; file:string; files?:string[]; partner_id:string; state:string; created:number; last_instruction_at?:number; delivery?:Delivery|null; approvals?:WorkspaceApproval[];run_id?:string;has_subagents?:boolean;active_attempt_id?:string;can_steer?:boolean};
export type WorkReceipt = ImageReply & {provider?:string;id:string; work_id:string; channel:string; at:number; text:string; href?:string; attempt_id?:string; version?:number};
export type TeamTurn = {partner_run_id?:string;outcome?:string[];progress?:WorkProgress;id:string; attempt_id:string; provider:string; step:string; at:number; state:string; answer:string; truncated:boolean; file?:string; sha256?:string};
export type TeamWork = {alternate_connection?:{id:string;revision:string|number}|null;quota_wait?:boolean;turns?:TeamTurn[]; output?:string|null; candidate?:string|null; reason?:string|null; handoff_revision?:string|null; id:string; origin:Origin; title:string; requirement:string; participants:string[]; state:string; created:number; href:string; strategy:string; approvals?:WorkspaceApproval[]};
export type WorkRead = {delegations?:DelegatedWork[];tasks:Work[]; followups?:Work[]; receipts:WorkReceipt[]; collaborations?:TeamWork[]};
export type WorkDetail = Work & {instructions:(MessagePrivacy & {sent_by?:Message['sent_by'];continuation?:'handoff';id:string; source_collaboration?:CollaborationSource; source_message_id?:string; origin:Origin; text:string; references:CapturedQuote[]; object_references?:import('./workspace-file-sidebar').FrozenWorkspaceObject[]; context_sources?:Original[]; decision_refs?:DecisionProof[]; at:number; attempt_id:string; baseline:FileFingerprint|null; baselines?:Record<string,FileFingerprint|null>; deliver:boolean; configuration?:{model:string;effort:string;tier?:string;work_access?:string;work_access_label?:string;source_label?:string}})[]; rounds:(ImageReply & {attempt_id:string; run_id?:string;has_subagents?:boolean; can_steer?:boolean; state:string; answer?:string; delivery?:Delivery|null; version?:Delivery|null; problem?:string; compactions?:Compaction[]; approvals?:WorkspaceApproval[]})[]; source_messages?:Message[]};
export type Version = import('./workspace-file-sidebar').WorkspaceFilePreview & {bytes:number};
export type VersionRead = {file:string; files:string[]; before:Version|null; after:Version|null; diff?:string};

export type View = {chatId:string; channel:string; side:Side; taskId?:string; taskFile?:boolean; workVersion?:string; workAttempt?:string; workInstruction?:string; messageId?:string; selection?:{revision:number;start:number;end:number;text_sha256?:string}};
export const draftHref=(channel:string)=>'#workspace//'+encodeURIComponent(channel)+'/chat';
export function workspaceHref(chatId:string, channel='group', side:Side='chat', item?:{kind:'task'|'message'; id:string; file?:boolean}) {
  return chatId?'#workspace/'+[chatId,channel,side,...(item?[item.kind,item.id]:[]),...(item?.kind==='task'&&item.file?['file']:[])].map(encodeURIComponent).join('/'):'#workspace';
}
export function quoteHref(view:View,quote:Quote) {
  const {location,href}=quote as CapturedQuote;
  if((quote.side==='work'||location?.side==='work')&&href&&(href.startsWith('#workspace/')||href.startsWith('#work-items/item/')))return href;
  return workspaceHref(quote.chat_id||location?.chat_id||view.chatId,quote.channel||location?.channel||view.channel,'chat',{kind:'message',id:quote.message_id})+'/'+[quote.revision,quote.start,quote.end].join('/');
}

export const stamp = new Intl.DateTimeFormat('zh-CN',{dateStyle:'short',timeStyle:'short'});
export const isMarkdownPath=(file:string)=>/\.(?:md|markdown)$/i.test(file);
export function roomName(channel:string) {return channel==='group'?'全员群聊':partnerName(channel);}
export function messageAuthor(message:Message) {return message.role==='user'?'你':message.member?partnerName(message.member.provider):'Workdesk';}
export function workState(state:string) {
  const labels:Record<string,string>={
    reserved:'等待启动', send_intent:'正在派发', running:'执行中', waiting_approval:'等待工作端审批',
    waiting_input:'等待补充输入', stop_requested:'已请求停止', completed:'已完成', failed:'执行失败',
    failed_no_send:'派发失败', interrupted:'执行中断', stopped_runtime:'工作端已停止', cancelled:'已取消',
    send_unknown:'派发回执待核对', stop_unknown:'停止结果待核对', orphaned_unknown:'执行状态待核对',
    delivery_pending:'交付文件未核实', round_complete:'本轮已完成', no_file_change:'目标文件尚无改动',
    delivered:'已交付', scheduled:'已预约', paused:'已暂停', blocked:'待处理', results_available:'成果已齐备',
    action_required:'待确认', accepted:'已结束', open:'待启动', abandoned:'已结束',
  };
  return labels[state.toLowerCase()]||state;
}

export function connectionModels(connection:Connection,catalog:Catalog):Model[] {
  return connection.turn_models||catalog.endpoints.find(item=>item.id===connection.provider)?.model_catalog.models
    .filter(item=>item.runnable!==false).map(item=>({id:item.model,name:item.display_name,efforts:item.selection_efforts||item.efforts,tiers:item.tiers,default_effort:item.default_effort}))||[];
}

export function choices(catalog?:Catalog) {
  return catalog?.connections.filter(connection=>connection.available).flatMap(connection=>{
    const models=connectionModels(connection,catalog);
    const model=models.find(item=>item.id===connection.model)||models[0];
    if(!model)return [];
    const member:Member={provider:connection.provider,model:model.id,effort:connection.effort||model.default_effort||model.efforts?.[0]||'default',tier:model.tiers?.includes('standard')||!model.tiers?.length?'standard':model.tiers[0],connection_id:connection.id,connection_revision:String(connection.revision)};
    const label=connection.choice_label||[connection.name,modelName(model.id,model.name)].filter(Boolean).join(' · ');
    const routeLabel=connection.route==='account'?'官方账号':connection.route==='api'?'API':'';
    const preferred=!!connection.route&&catalog.preferred_routes?.[connection.provider]===connection.route;
    return [{connection,member,models,label:[label,routeLabel,preferred?'默认':''].filter(Boolean).join(' · ')}];
  })||[];
}

export type Choice = ReturnType<typeof choices>[number];
// Persist only explicit access overrides. A model or effort selection must
// continue to follow the selected connection's current permission default.
export type TurnSelection = {id:string; revision:string; model?:string; effort?:string; tier?:'standard'|'fast'; access?:string; sessionFullAccess?:string; invitation?:'confirm'|'discuss'|'execute'|'off';retryOnce?:boolean};
export type AccessConfirmations = Record<string,string|undefined>;
export type TurnSelections = Record<string,TurnSelection|undefined>;
export const effortLevels=reasoningLevels;
export const availablePermissions=(choice:Choice)=>choice.connection.permission_modes?.filter(mode=>mode.supported===true&&!mode.requires_computer_window&&mode.id!=='computer_only')||[];
export const effortLabel=(value:string)=>effortNames[value]||value;

// A saved permission applies to this partner and connection in the current
// conversation. Older stored "full" choices had only a one-turn confirmation.
export const sessionAccessStamp=(choice:Choice)=>JSON.stringify([choice.member.provider,choice.connection.id,choice.member.connection_revision]);

export const supportsFast=(choice?:Choice,model?:string)=>!!choice&&choice.connection.route==='account'&&
  choice.member.provider==='codex'&&!!choice.connection.turn_models?.find(row=>row.id===model&&row.id!=='official-default')?.tiers?.includes('fast');

export function selectionFor(choice:Choice,side:Side,change?:Partial<TurnSelection>):TurnSelection {
  const preferred=side==='chat'?choice.connection.chat_defaults:undefined;
  const requested=change?.model||preferred?.model||choice.member.model;
  const model=choice.models.find(value=>value.id===requested)||choice.models[0];
  const effort=change?.effort||(side==='chat'&&preferred?.model===model.id?preferred.effort:undefined)||
    (model.id===choice.member.model?choice.member.effort:model.default_effort)||'default';
  return {id:choice.connection.id,revision:choice.member.connection_revision,model:model.id,
    effort:effortLevels(model.efforts).includes(effort)?effort:'default',
    ...(change?.tier?{tier:change.tier}:{}),
    ...(typeof change?.retryOnce==='boolean'?{retryOnce:change.retryOnce}:{}),
    ...(change?.access?{access:change.access}:{}),
    ...(change?.access==='full'&&change.sessionFullAccess===sessionAccessStamp(choice)?{sessionFullAccess:change.sessionFullAccess}:{}),
    ...(change?.invitation?{invitation:change.invitation}:{})};
}

// Prepared task details must preserve an existing restriction on the same connection.
export function selectedTurn(turn?:TurnSelection,session?:TurnSelection) {
  return session&&turn&&turn.id===session.id&&turn.revision===session.revision?
    {...session,...turn}:turn||session;
}

export function effectiveTurn(options:Choice[],side:Side,selection?:TurnSelection,fallback?:Choice) {
  const choice=selection?options.find(item=>item.connection.id===selection.id&&item.member.connection_revision===selection.revision):fallback;
  if(!choice)return undefined;
  const settings=selectionFor(choice,side,selection);
  const defaultAccess=choice.connection.work_access||'workspace';
  const value={...settings,access:settings.access||defaultAccess};
  if(selection?.model&&selection.model!==value.model||selection?.effort&&selection.effort!==value.effort)return undefined;
  if(value.access!=='workspace'&&!availablePermissions(choice).some(mode=>mode.id===value.access))return undefined;
  const model=choice.models.find(item=>item.id===value.model)!;
  if(value.tier==='fast'&&!supportsFast(choice,model.id))return undefined;
  const member={...choice.member,model:model.id,effort:value.effort!,tier:value.tier||'standard'};
  const fullOverride=value.access==='full'&&defaultAccess!=='full';
  const requiresConfirmation=fullOverride&&!settings.sessionFullAccess;
  return {...choice,value,settings,member,fullOverride,requiresConfirmation};
}

export const selectionStamp=(value:TurnSelection)=>JSON.stringify([value.id,value.revision,value.model,value.effort,value.access,value.tier||'standard']);

export type EffectiveTurn = NonNullable<ReturnType<typeof effectiveTurn>>;
export const confirmedAccess=(turn:EffectiveTurn,confirmed?:AccessConfirmations)=>
  !turn.requiresConfirmation||confirmed?.[turn.member.provider]===selectionStamp(turn.value);

// Pass the confirmed project lead only. An invitation cannot grant access,
// change a connection or select a metered route on either partner's behalf.
export function invitationScope(lead:EffectiveTurn|undefined,guest:EffectiveTurn) {
  if(guest.settings.invitation)return guest.settings.invitation;
  return lead?.value.access==='full'&&guest.value.access==='full'&&
    lead.connection.route==='account'&&guest.connection.route==='account'?'execute':'confirm';
}

export function partnerAccess(turns:EffectiveTurn[],confirmed?:AccessConfirmations) {
  return Object.fromEntries(turns.map(turn=>{
    if(!confirmedAccess(turn,confirmed))throw Error('请为 '+partnerName(turn.member.provider)+' 选择本轮操作权限。');
    return [turn.member.provider,{access:turn.value.access,
      ...(!turn.settings.access?{inherited:true}:{}),
      ...(turn.fullOverride?{confirm_full_access:true}:{})}];
  }));
}

export function readSessionTurn(key:string,source:'localStorage'|'sessionStorage'='localStorage'):TurnSelections {
  if(!key)return {};
  try {
    const entries=JSON.parse(globalThis[source].getItem(key)||'{}');
    return Object.fromEntries(Object.entries(entries||{}).flatMap(([id,item])=>{
      const value=item as Partial<TurnSelection>|null;
      if(!value||typeof value.id!=='string'||typeof value.revision!=='string'||typeof value.model!=='string'||typeof value.effort!=='string')return [];
      // Old Chat records cannot distinguish explicit workspace restrictions
      // from past implicit values. Keep them until the user restores inheritance.
      const savedFull=value.access==='full'&&typeof value.sessionFullAccess==='string';
      return [[id,{id:value.id,revision:value.revision,model:value.model,effort:value.effort,
        ...(typeof value.retryOnce==='boolean'?{retryOnce:value.retryOnce}:{}),
        ...(savedFull?{access:'full',sessionFullAccess:value.sessionFullAccess}:
          typeof value.access==='string'&&value.access!=='full'?{access:value.access}:{}),
        ...(value.invitation?{invitation:value.invitation}:{})}]];
    }));
  } catch {return {};}
}

export function quoteRange(message:Message,start=0,end=[...message.text].length):CapturedQuote {
  return {message_id:message.id,revision:message.revision,text_sha256:message.text_sha256,start,end,text:[...message.text].slice(start,end).join(''),author:messageAuthor(message)};
}

export function quoteFromSelection(element:HTMLElement,message:Message) {
  const selection=window.getSelection();
  if(!selection||selection.isCollapsed||!selection.rangeCount)return undefined;
  const range=selection.getRangeAt(0);
  if(!element.contains(range.startContainer)||!element.contains(range.endContainer))return undefined;
  const prefix=range.cloneRange();
  prefix.selectNodeContents(element);
  prefix.setEnd(range.startContainer,range.startOffset);
  const start=[...prefix.toString()].length;
  const quote=quoteRange(message,start,start+[...range.toString()].length);
  return quote.text.trim()&&quote.text===range.toString()?quote:undefined;
}

export function quoteKey(quote:Quote) {return [quote.message_id,quote.revision,quote.start,quote.end].join(':');}

export function quoteWire(quotes:CapturedQuote[]):Quote[] {
  return quotes.map(({message_id,revision,text_sha256,start,end,chat_id,channel,side})=>({message_id,revision,text_sha256,start,end,chat_id,channel,side}));
}
