import {useEffect,useMemo,useState,type ReactNode} from 'react';
import {Button} from '../components/ui/button';
import {OutputImages, type OutputImage} from '../components/output-images';
import {coreClient} from '../core/client';
import {agentState,mergeAgent,type AgentStep} from './turn-activity';
import {partnerDisplayName as partnerName} from '../lib/partner-labels';
import {messageAuthor,restrictedMessage,workspaceHref,workState,type View,type WorkDetail} from './workspace-chat-data';
import {objectReferenceLabel} from './workspace-file-sidebar';
import {UnarchivedFiles} from './workspace-delivery-preview';
import './workspace-full-record.css';

type VersionTab='before'|'after'|'diff';
type Category='委托'|'分工'|'工作端事件'|'工具调用'|'审批'|'失败与重试'|'工作文件'|'交付记录';
type Entry={
  id:string;at?:number;round?:number;actor:string;type:Category;title:string;body?:string;
  content?:()=>ReactNode;anchor?:string;
  legacy?:{work:string;attempt:string};delivered?:boolean;images?:OutputImage[];
  links?:{label:string;href:string}[];version?:{attempt:string;tab:VersionTab};
};
type Payload=Record<string,unknown>;
type TaskEvent={seq:number;at:number;attempt_id?:string;kind:string;payload:Payload};
type NativeEvent={seq:number;at:number;event:Payload&{updates?:AgentStep[]}};

const object=(value:unknown):Payload=>value&&typeof value==='object'&&!Array.isArray(value)?value as Payload:{};
const string=(value:unknown)=>typeof value==='string'?value:'';
const rows=(value:unknown):Payload[]=>Array.isArray(value)?value.map(object):[];
const dateTime=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',dateStyle:'short',timeStyle:'medium',hourCycle:'h23'});
const states:Record<string,string>={inProgress:'执行中',running:'执行中',in_progress:'执行中',pending:'待执行',completed:'已完成',failed:'失败',cancelled:'已取消'};
const sensitiveKeys=/^(?:api[-_]?key|environment|env|authorization|access[-_]?token|refresh[-_]?token|secret|password|credentials?|private[-_]?key|reasoning|thinking|signature)$/i;
function body(value:unknown) {
  if(value==null)return '';
  if(typeof value==='string')return value;
  return JSON.stringify(value,(key,item)=>sensitiveKeys.test(key)?undefined:item,2);
}

function stage(event:TaskEvent,index:Map<string,number>,actor:string):Entry|undefined {
  const p=event.payload;
  const label=string(p.reason||p.error||p.message);
  const round=event.attempt_id?index.get(event.attempt_id):undefined;
  const base={id:'task/'+event.seq,at:event.at,round,actor:'Workdesk'};
  switch(event.kind){
    case 'execution_reserved':return {...base,type:'分工',title:'登记执行分工',body:actor};
    case 'partner_dispatch_intent':return {...base,type:'分工',title:'提交给伙伴工作端',body:actor};
    case 'partner_run_bound':return {...base,type:'工作端事件',title:'关联原生运行',body:workState(string(p.state))};
    case 'native_request_waiting':
    case 'approval_requested':
    case 'tool.authorized':
    case 'extension.authorized':
    case 'native_human_response_recorded':
      return {...base,actor:event.kind==='native_human_response_recorded'?'你':actor,type:'审批',
        title:({'native_request_waiting':'等待工作端审批',approval_requested:'收到审批请求','tool.authorized':'工具授权已登记','extension.authorized':'扩展授权已登记','native_human_response_recorded':'已登记审批回复'} as Record<string,string>)[event.kind],
        body:body(p.response||p.parameters||p.method||p.reason)};
    case 'work_result_capture_pending':return {...base,type:'失败与重试',title:'交付文件未核实',body:label};
    case 'attachment_read_failed':
    case 'restart_requires_reconciliation':
    case 'model_request_http_error':
    case 'model_request_unknown':
      return {...base,type:'失败与重试',title:'运行需要核对',body:label||body(p.status||p.class)};
    case 'work_result_captured':{
      const files=Object.keys(object(p.files));
      return {...base,type:files.length?'工作文件':'交付记录',title:files.length?'已记录交付文件':'已记录伙伴回复',
        body:body(files.length?p.files:p.snapshot_hash),
        version:event.attempt_id&&files.length?{attempt:event.attempt_id,tab:'after'}:undefined};
    }
    case 'workspace_work_undone':return {...base,actor:'你',type:'工作文件',title:'撤销本轮文件修改',
      body:body({'文件':p.file,'撤销前':p.before_undo,'恢复为':p.after_undo}),
      version:event.attempt_id?{attempt:event.attempt_id,tab:'before'}:undefined};
    case 'work_result_human_decision':return {...base,actor:'你',type:'交付记录',title:p.value==='accept'?'历史记录 · 已接受交付':'历史记录 · 已退回交付',body:body(p.note)};
    default:return undefined;
  }
}

// Apply only to partner replies. A user instruction, quote or tool result may
// contain a literal example of the same markup and must remain searchable.
function visibleReply(text='') {
  if(!text)return '';
  const tag='<workdesk-memory>',close='</workdesk-memory>';
  const start=text.lastIndexOf(tag);
  if(start>=0){
    const tail=text.slice(start+tag.length).trim();
    if(!tail||tail.startsWith('{')&&(!tail.includes(close)||tail.endsWith(close)))return text.slice(0,start).trimEnd();
  }
  const line=text.lastIndexOf('\n')+1,last=text.slice(line).trimStart();
  return last.startsWith('<work')&&tag.startsWith(last)?text.slice(0,line).trimEnd():text;
}

function nativeEntries(events:NativeEvent[],round:number,actor:string,state:string) {
  const active=['RESERVED','SEND_INTENT','RUNNING','STOP_REQUESTED','WAITING_APPROVAL','WAITING_INPUT'].includes(state);
  // Request IDs are local to a single run and may be reused after a reply.
  const open=new Map<string,Entry>(),byTool=new Map<string,Entry>();
  const inputs=new Map<string,unknown>();
  const agents=new Map<string,{entry:Entry;step:ReturnType<typeof mergeAgent>}>();
  const chunks:Entry[]=[];
  const timeline=events.flatMap(row=>{
    if(row.event?.kind==='agent_activity'){
      const inserted:Entry[]=[];
      for(const update of row.event.updates||[]){
        if(!update.agent)continue;
        const previous=agents.get(update.id);
        const step=mergeAgent(previous?.step,update);
        const details=step.agent;
        const entry:Entry=previous?.entry||{id:'agent/'+round+'/'+row.seq+'/'+inserted.length,
          at:row.at,round,actor,type:'分工',title:''};
        entry.title=['子代理',details.name,agentState(step,active)].filter(Boolean).join(' · ');
        entry.body=[details.model,details.task&&'分工 · '+details.task,...step.updates,
          details.result&&'结果 · '+details.result].filter(Boolean).join('\n');
        agents.set(step.id,{step,entry});
        if(!previous)inserted.push(entry);
      }
      return inserted;
    }
    const p=object(row.event),request=string(p.request_id);
    if(p.kind==='workspace_approval_recorded'&&request&&(p.decision==='allow'||p.decision==='deny')){
      const decision=p.decision==='allow'?'本次允许':'本次拒绝';
      const prior=open.get(request);
      const reply='你的决定 · '+decision+' · '+dateTime.format(row.at*1000);
      if(prior){
        prior.title=prior.title.replace('未记录决定',decision);
        prior.body=reply+'\n'+prior.body;
        open.delete(request);
        return [];
      }
      return [{id:'reply/'+row.seq,at:row.at,round,actor:'你',type:'审批' as const,title:decision,body:reply+'\n请求编号 '+request}];
    }
    const entries=observedNative(row,round,actor,chunks);
    const approval=entries.find(entry=>entry.type==='审批');
    const native=object(p.native),params=object(native.params),item=object(params.item),update=object(params.update);
    if(approval&&request){
      open.set(request,approval);
      const toolId=string(native.itemId||object(native.toolCall).toolCallId);
      if(toolId&&!p.sensitive){
        byTool.set(toolId,approval);
        if(inputs.has(toolId))approval.body+='\n工具输入\n'+body(inputs.get(toolId));
      }
    }
    const id=string(item.id||update.toolCallId);
    if(id&&entries.some(e=>e.type==='工具调用')){
      const input=item.changes??update.rawInput;
      if(input!=null)inputs.set(id,input);
      const related=byTool.get(id),status=string(item.status||update.status);
      if(related&&['failed','completed','cancelled','declined'].includes(status)){
        const outcome=states[status]||'已拒绝';
        related.title+=' · 工具'+outcome;
        related.body+='\n工具'+outcome+' · '+dateTime.format(row.at*1000);
        if(item.changes&&native.method==='item/completed')related.body+='\n文件变更\n'+body(item.changes);
        byTool.delete(id);
        inputs.delete(id);
      }
    }
    return entries;
  });
  // A single reply can span many chunks, even across event pages. Keep the
  // original sequence and timestamps of the visible text in the timeline.
  const reply=chunks.map(chunk=>chunk.body).join('');
  let remaining=visibleReply(reply).length;
  if(remaining===reply.length)return timeline;
  const omitted=new Set<Entry>();
  for(const entry of chunks){
    if(!remaining){omitted.add(entry);continue;}
    entry.body=(entry.body||'').slice(0,remaining);
    remaining-=entry.body.length;
  }
  return timeline.filter(entry=>!omitted.has(entry));
}

function observedNative(row:NativeEvent,round:number,actor:string,chunks:Entry[]):Entry[] {
  const payload=object(row.event);
  const native=object(payload.native), params=object(native.params), item=object(params.item);
  const result:Entry[]=[];
  const add=(type:Category,title:string,detail?:unknown)=>result.push({
    id:'native/'+round+'/'+row.seq+'/'+result.length,at:row.at,round,actor,type,title,body:body(detail),
  });
  const reply=(text:unknown)=>{
    add('工作端事件','工作端消息',text);
    chunks.push(result[result.length-1]);
  };
  const tool=(name:unknown,status:unknown,input?:unknown,output?:unknown)=>{
    const label=string(name)||'工作端工具';
    const state=string(status);
    add('工具调用',label+(state?' · '+(states[state]||state):''),{
      ...(input!=null?{'输入':input}:{}),...(output!=null?{'输出':output}:{}),
    });
  };
  if(payload.kind==='native_process_started')add('工作端事件','工作端已启动');
  if(payload.kind==='native_turn_bound')add('工作端事件','工作端已接收任务');
  if(payload.type==='approval'){
    const call=object(native.toolCall);
    const message=string(payload.message);
    const label=message==='session/request_permission'?'':message;
    const name=payload.sensitive?'敏感操作':string(call.title)||(native.command?'执行命令':native.grantRoot?'修改文件':label||'工作端请求');
    const details:Record<string,unknown>=payload.sensitive?{}:{
      '请求':label&&label!==name?label:undefined,'命令':native.command,'目录':native.cwd,'原因':native.reason,
      '文件':native.path??native.grantRoot,'参数':call.rawInput??native.arguments??native.input,
      '内容':call.content??native.changes,'工具编号':call.toolCallId??native.itemId,
    };
    const lines=Object.entries({...details,'请求编号':payload.request_id}).filter(([,value])=>value!=null)
      .map(([key,value])=>key+' · '+body(value));
    add('审批','未记录决定 · '+name.slice(0,80),lines.join('\n'));
  }
  if(payload.type==='error')add('失败与重试','工作端错误',payload.message||payload.error);
  if(payload.type==='stopped')add('工作端事件','工作端已停止',payload.message);
  const method=string(native.method);
  if(method==='item/started'||method==='item/completed'){
    if(item.type==='agentMessage'&&method==='item/completed'&&item.text)reply(item.text);
    const toolTypes=['commandExecution','fileChange','mcpToolCall','dynamicToolCall','collabAgentToolCall','webSearch'];
    if(toolTypes.includes(string(item.type)))tool(item.tool||item.type,item.status||(method==='item/started'?'running':'completed'),
      item.arguments??item.command??item.changes,item.aggregatedOutput??item.result??item.error);
  }
  if(method==='error')add('失败与重试',params.willRetry?'工作端正在重试':'工作端错误',object(params.error).message);
  if(method==='turn/started'||method==='turn/completed'){
    const status=string(object(params.turn).status);
    add(status==='failed'?'失败与重试':'工作端事件',method==='turn/started'?'原生轮次开始':'原生轮次结束',status&&workState(status));
  }
  if(method==='session/update'){
    const update=object(params.update), kind=string(update.sessionUpdate);
    if(kind==='tool_call'||kind==='tool_call_update')tool(update.title??update.kind,update.status,update.rawInput,update.rawOutput??update.content);
    if(kind==='agent_message_chunk')reply(object(update.content).text);
  }
  for(const part of rows(object(native.message).content)){
    if(part.type==='tool_use')tool(part.name,'running',part.input);
    if(part.type==='tool_result')tool(part.tool_use_id,part.is_error?'failed':'completed',undefined,part.content);
    if(native.type==='assistant'&&part.type==='text')reply(part.text);
  }
  if(method==='session.event'){
    const event=object(params.event), data=object(event.data), message=object(data.message);
    if(event.type==='tool/call'){
      const call=object(data.call||data);tool(call.name||call.toolName,'running',call.arguments||call.input);
    }
    if(event.type==='tool/result')tool(message.toolCallId,message.isError?'failed':'completed',undefined,message.content);
    if(event.type==='assistant/message')for(const part of rows(message.content))if(part.type==='text')reply(part.text);
  }
  if(method==='session/event'&&params.type==='tool.updated'){
    const value=object(params.payload);
    tool(value.toolName||value.toolCallId,value.kind==='result'?object(value.result).success===false?'failed':'completed':'running',
      value.arguments||value.input,value.result);
  }
  return result;
}

async function loadTaskEvents(task:string,signal:AbortSignal) {
  const entries:TaskEvent[]=[];
  let after=0;
  for(;;){
    const page=await coreClient.request<{events:TaskEvent[];cursor:number;has_more_events:boolean}>(
      'v1/task?'+new URLSearchParams({id:task,after:String(after)}),{signal});
    entries.push(...page.events);
    if(!page.has_more_events||page.cursor<=after)return entries;
    after=page.cursor;
  }
}

async function loadNativeEvents(run:string,signal:AbortSignal) {
  const entries:NativeEvent[]=[];
  let after=0;
  for(;;){
    const page=await coreClient.request<{events:NativeEvent[];cursor:number}>(
      'v2/partner-runs/'+encodeURIComponent(run)+'/events?view=record&after='+after,{signal});
    entries.push(...page.events);
    if(page.events.length<200||page.cursor<=after)return entries;
    after=page.cursor;
  }
}

export function ReplyAttachments({work,attempt}:{work:string;attempt:string}) {
  const [files,setFiles]=useState<string[]>();
  const [failed,setFailed]=useState(false);
  useEffect(()=>{
    const ctl=new AbortController();
    const query=new URLSearchParams({work_id:work,attempt_id:attempt});
    void coreClient.request<{preview:{current_files?:string[];unarchived?:boolean}|null}>('v1/workspace-delivery-receipt?'+query,{signal:ctl.signal})
      .then(({preview})=>{if(!ctl.signal.aborted&&preview?.unarchived)setFiles(preview.current_files||[]);})
      .catch(()=>{if(!ctl.signal.aborted)setFailed(true);});
    return ()=>ctl.abort();
  },[work,attempt]);
  if(failed)return <small>本轮附件暂时无法核对。</small>;
  return files?<UnarchivedFiles work={work} attempt={attempt} files={files}/>:null;
}

export function WorkspaceFullRecord({work,view,onVersion,renderInstruction,renderReply,onRefresh}:{
  work:WorkDetail;view:View;onRefresh:()=>void;
  renderInstruction:(instruction:WorkDetail['instructions'][number],index:number)=>ReactNode;
  renderReply:(round:WorkDetail['rounds'][number],index:number)=>ReactNode;
  onVersion:(attempt:string,tab:VersionTab)=>void;
}) {
  const [refresh,setRefresh]=useState(0);
  const [events,setEvents]=useState<number|'all'>();
  const [logs,setLogs]=useState<Entry[]>([]),[loading,setLoading]=useState(false),[unavailable,setUnavailable]=useState(0);
  const runIds=work.rounds.map(round=>round.run_id||'').join('|');
  const attemptIds=work.rounds.map(round=>round.attempt_id).join('|');
  const roundStates=work.rounds.map(round=>round.state).join('|');
  const {task_id:taskId,partner_id:partnerId}=work;
  useEffect(()=>{
    if(!events)return;
    const ctl=new AbortController(),runs=runIds.split('|'),attempts=attemptIds.split('|');
    const index=new Map(attempts.map((value,i)=>[value,i+1]));
    const actor=partnerName(partnerId);
    setLoading(true);
    setLogs([]);
    const sources=[
      loadTaskEvents(taskId,ctl.signal).then(events=>events.flatMap(event=>stage(event,index,actor)||[])),
      ...runs.flatMap((run,i)=>run&&(events==='all'||events===i+1)?[loadNativeEvents(run,ctl.signal).then(events=>nativeEntries(events,i+1,actor,work.rounds[i].state))]:[]),
    ];
    void Promise.allSettled(sources).then(results=>{
      if(ctl.signal.aborted)return;
      setLogs(results.flatMap(result=>result.status==='fulfilled'?result.value:[]));
      setUnavailable(results.filter(result=>result.status==='rejected').length);
      setLoading(false);
    });
    return ()=>ctl.abort();
  },[events,taskId,partnerId,runIds,attemptIds,roundStates,refresh]);

  const entries=useMemo(()=>{
    const byAttempt=new Map(work.rounds.map((round,index)=>[round.attempt_id,index+1]));
    const timeline:Entry[]=work.instructions.map((item,i)=>({
      content:()=>renderInstruction(item,i),anchor:'workspace-instruction-'+item.id,
      id:item.id,round:byAttempt.get(item.attempt_id)||i+1,at:item.at,
      actor:item.sent_by?(restrictedMessage(item)?'伙伴代发':partnerName(item.sent_by.partner)+' 代发'):'你',
      type:'委托',title:i?'补充任务要求':'原始委托',body:[item.text,...(item.references||[]).map(quote=>quote.text),
        ...(item.object_references||[]).map(object=>[objectReferenceLabel(object),object.text].filter(Boolean).join('\n'))].join('\n\n'),
    }));
    for(const [i,round] of work.rounds.entries()){
      const actor=partnerName(work.partner_id);
      const links=round.run_id?[{label:'打开原生运行',href:'#work/partners/run/'+encodeURIComponent(round.run_id)}]:undefined;
      timeline.push({id:round.attempt_id+'/answer',round:i+1,at:round.version?.at??round.delivery?.at,
        actor,type:round.problem?'失败与重试':'工作端事件',title:round.answer||round.output_images?.length?'本轮回复':workState(round.state),
        body:[visibleReply(round.answer),round.problem].filter(Boolean).join('\n'),delivered:!!round.delivery,
        content:()=>renderReply(round,i),anchor:'workspace-round-'+round.attempt_id});
      if(round.version){
        const files=round.version.manifest?Object.entries(round.version.manifest):work.file&&round.version.sha256?[[work.file,{sha256:round.version.sha256}]] as const:[];
        if(files.length)timeline.push({
          id:round.attempt_id+'/version',round:i+1,at:round.version.at,actor,type:round.delivery?'交付记录':'工作文件',
          title:(round.delivery?'交付 · ':'工作文件 · ')+files[0][0]+(files.length>1?` 等 ${files.length} 个文件`:''),
          body:files.map(([file,version])=>file+' · SHA-256 '+version.sha256).join('\n'),links,version:{attempt:round.attempt_id,tab:'after'},
        });
      }
    }
    for(const message of work.source_messages||[])timeline.push({id:message.id,at:message.at,actor:messageAuthor(message),type:'委托',title:'引用来源消息',body:message.text,
      links:message.href?.startsWith('#workspace/')?[{label:'打开原文',href:message.href}]:undefined});
    // A missing timestamp in an old response must not move it behind newer rounds.
    return [...timeline,...logs].sort((a,b)=>(a.round||0)-(b.round||0)||(a.at??Infinity)-(b.at??Infinity));
  },[work,logs,view,renderInstruction,renderReply]);

  const attempt=view.workAttempt||work.instructions.find(row=>row.id===view.workInstruction)?.attempt_id;
  const selected=work.rounds.findIndex(row=>row.attempt_id===attempt)+1||undefined;
  const anchor=view.workInstruction?'workspace-instruction-'+view.workInstruction:
    view.workAttempt?'workspace-round-'+view.workAttempt:undefined;
  return <RecordTimeline entries={entries} focus={selected} anchor={anchor} onEvents={setEvents} rounds={work.rounds.length} loading={loading} unavailable={unavailable}
    onRefresh={()=>{setRefresh(n=>n+1);onRefresh();}} onVersion={onVersion}/>;
}

type Scope='关键过程'|'本轮回复'|'审批'|'失败与重试'|'文件与交付'|'全部记录';
function inScope(entry:Entry,scope:Scope){
  switch(scope){
    case '全部记录':return true;
    case '本轮回复':return entry.title.endsWith('本轮回复');
    case '文件与交付':return !!entry.legacy||entry.type==='工作文件'||entry.type==='交付记录';
    case '审批':return entry.type===scope;
    case '失败与重试':return entry.type===scope||entry.type==='工具调用'&&entry.title.endsWith(' · 失败');
    case '关键过程':
      if(entry.type==='工具调用')return entry.title.endsWith(' · 失败');
      if(entry.type==='工作端事件')return entry.title.endsWith('本轮回复')||entry.title==='工作端已停止';
      return entry.type!=='分工'||entry.actor!=='Workdesk';
  }
}

// Summarise retry notices only in the overview. Keep the original entries for
// search and the problem log, including the individual error text and time.
function keyEvents(entries:Entry[]){
  const groups=new Map<number,Entry[]>();
  const delivered=new Set(entries.filter(e=>e.delivered).map(e=>e.round));
  for(const e of entries)if(e.round&&e.title==='工作端正在重试'){
    const rows=groups.get(e.round)||[];
    rows.push(e);
    groups.set(e.round,rows);
  }
  return entries.flatMap(e=>{
    if(e.round&&delivered.has(e.round)&&e.type==='工具调用'&&e.title.endsWith(' · 失败'))
      return [{...e,title:eventTitle(e)+' · 后续已交付'}];
    if(!e.round||e.title!=='工作端正在重试')return [e];
    const rows=groups.get(e.round)!;
    if(e!==rows[rows.length-1])return [];
    return [{...e,id:e.id+'/group',title:`工作端重试 ${rows.length} 次`+(delivered.has(e.round)?' · 本轮已交付':''),
      body:rows.map(row=>[row.at&&dateTime.format(row.at*1000),row.body].filter(Boolean).join(' · ')).join('\n')}];
  });
}

function searchRank(entry:Entry){
  return (entry.type==='交付记录'||entry.type==='工作文件'&&entry.version)?0:
    entry.title.endsWith('本轮回复')?1:entry.type==='工具调用'?3:2;
}

function eventTitle(entry:Entry){
  if(entry.type==='工具调用')return entry.title.replace(/^commandExecution(?= · |$)/,'命令')
    .replace(/^fileChange(?= · |$)/,'文件修改').replace(/^webSearch(?= · |$)/,'网页检索');
  return entry.title;
}

function RecordTimeline({entries,rounds,focus,anchor,loading,unavailable,onRefresh,onVersion,onEvents}:{
  anchor?:string;onEvents?:(round:number|'all')=>void;
  focus?:number;
  entries:Entry[];rounds:number;loading:boolean;unavailable:number;onRefresh:()=>void;
  onVersion?:(attempt:string,tab:VersionTab)=>void;
}) {
  const [query,setQuery]=useState(''),[kind,setKind]=useState(''),[filterRound,setFilterRound]=useState(focus?String(focus):''),[filterActor,setFilterActor]=useState('');
  const [page,setPage]=useState(1);
  const [showFilters,setShowFilters]=useState(false);
  const [expanded,setExpanded]=useState(()=>new Set(entries.filter(entry=>anchor&&entry.anchor===anchor).map(entry=>entry.id)));
  const search=query.trim().toLocaleLowerCase();
  const [eventsVisible,setEventsVisible]=useState(!onEvents);
  useEffect(()=>{
    if(eventsVisible)onEvents?.(Number(filterRound)||'all');
  },[eventsVisible,onEvents,filterRound]);
  const [scope,setScope]=useState<Scope>(onEvents?'全部记录':'关键过程');
  const scopes:Scope[]=['关键过程','本轮回复','审批','失败与重试','文件与交付','全部记录'];
  const visible=search||kind?'全部记录':scope;
  const filtered=useMemo(()=>entries.filter(entry=>(!filterRound||String(entry.round)===filterRound)&&
    (!filterActor||entry.actor===filterActor)),[entries,filterRound,filterActor]);
  const key=useMemo(()=>keyEvents(filtered.filter(e=>inScope(e,'关键过程'))),[filtered]);
  const result=(visible==='关键过程'?key:filtered).filter(entry=>(visible==='关键过程'||inScope(entry,visible))&&(!kind||entry.type===kind)&&
    (!search||[entry.title,eventTitle(entry),entry.type,entry.actor,entry.body].join(' ').toLocaleLowerCase().includes(search)));
  // All rounds remain available. Start at the selected round, preserving the
  // chronological order inside each one. Searches put actual results first.
  result.sort((a,b)=>(search?searchRank(a)-searchRank(b):0)||
    (anchor?Number(b.anchor===anchor)-Number(a.anchor===anchor):0));
  const limit=12, pages=Math.max(1,Math.ceil(result.length/limit)), current=Math.min(page,pages);
  return <section className="detailbox wd-work-full-record" aria-label="完整记录">
    <div className="row"><h4>完整记录{focus&&rounds>1&&!filterRound?' · 第 '+focus+' 轮优先':''}</h4><Button type="button" size="xs" variant="outline" disabled={loading} onClick={onRefresh}>刷新记录</Button></div>
    {!eventsVisible?<button className="chip" type="button" onClick={()=>setEventsVisible(true)}>查看原生事件与工具记录</button>:
    <div className="row" role="group" aria-label="快速定位记录">
      {scopes.map(value=><Button key={value} type="button" size="xs" variant={visible===value?'default':'outline'}
        aria-pressed={visible===value} onClick={()=>{setScope(value);setQuery('');setKind('');setPage(1);}}>
        {value} {value==='关键过程'?key.length:filtered.filter(entry=>inScope(entry,value)).length}
      </Button>)}
    </div>}
    <div className="wd-record-search">
      <input type="search" aria-label="搜索正文或文件名" placeholder="搜索正文或文件名" value={query} onChange={e=>{setQuery(e.currentTarget.value);setPage(1);}}/>
      <Button type="button" size="xs" variant="outline" aria-expanded={showFilters} onClick={()=>setShowFilters(open=>!open)}>
        {showFilters?'收起筛选':'筛选'}
      </Button>
    </div>
    {showFilters&&<div className="wd-full-record-filters">
      <label>执行轮次<select value={filterRound} onChange={e=>{setFilterRound(e.currentTarget.value);setPage(1);}}><option value="">全部轮次{focus&&rounds>1?' · 第 '+focus+' 轮优先':''}</option>{Array.from({length:rounds},(_,i)=><option key={i} value={i+1}>第 {i+1} 轮</option>)}</select></label>
      <label>参与者<select value={filterActor} onChange={e=>{setFilterActor(e.currentTarget.value);setPage(1);}}><option value="">全部参与者</option>{[...new Set(entries.map(e=>e.actor))].map(value=><option key={value}>{value}</option>)}</select></label>
      <label>事件类型<select value={kind} onChange={e=>{setKind(e.currentTarget.value);setPage(1);}}><option value="">全部事件</option>{[...new Set(entries.map(e=>e.type))].map(value=><option key={value}>{value}</option>)}</select></label>
    </div>}
    {(filterRound||filterActor||kind)&&<button type="button" className="chip" onClick={()=>{setKind('');setFilterActor('');setFilterRound('');setPage(1);}}>
      清除筛选 · {[filterRound&&'第 '+filterRound+' 轮',filterActor,kind].filter(Boolean).join(' · ')}
    </button>}
    {loading&&<p role="status">正在读取执行记录…</p>}
    {unavailable>0&&<p role="alert">{unavailable} 个记录来源暂时无法读取。</p>}
    {!result.length&&!loading&&<p role="status">{entries.length?'未找到匹配记录。':'暂无工作记录。'}</p>}
    <div className="wd-record-events">{result.slice((current-1)*limit,current*limit).map(entry=><details key={entry.id} id={entry.anchor} open={entry.content?expanded.has(entry.id):undefined} onToggle={event=>{
      if(!entry.content&&!entry.legacy&&!entry.images?.length)return;
      const open=event.currentTarget.open;
      setExpanded(previous=>{
        const next=new Set(previous);
        if(open)next.add(entry.id);else next.delete(entry.id);
        return next;
      });
    }}>
      <summary>
        <span className="wd-record-event-title"><strong>{eventTitle(entry)}</strong>
          <small>{entry.round&&'第 '+entry.round+' 轮 · '}{entry.actor}{entry.delivered&&' · 已交付'}
            {entry.at!=null&&<time dateTime={new Date(entry.at*1000).toISOString()}> · {dateTime.format(entry.at*1000)}</time>}</small>
        </span>
      </summary>
      {entry.legacy&&expanded.has(entry.id)&&<ReplyAttachments {...entry.legacy}/>}
      {entry.content?expanded.has(entry.id)&&entry.content():entry.body&&<pre>{entry.body}</pre>}
      {!eventsVisible&&entry.content&&entry.round&&<button className="chip" type="button" onClick={()=>{
        setFilterRound(String(entry.round));setFilterActor('');setKind('');setQuery('');setPage(1);setEventsVisible(true);
      }}>本轮原生事件</button>}
      {!!entry.images?.length&&expanded.has(entry.id)&&<OutputImages images={entry.images}/>}
      {(entry.links||entry.version)&&<div className="tabline">
        {entry.links?.map((link,i)=><a className="chip" key={link.href+i} href={link.href}>{link.label}</a>)}
        {entry.version&&onVersion&&<button className="chip" type="button" onClick={()=>onVersion(entry.version!.attempt,entry.version!.tab)}>查看工作文件</button>}
      </div>}
      {!entry.content&&!entry.body&&!entry.links&&!entry.version&&<p>此事件已记录状态和时间。</p>}
    </details>)}</div>
    {result.length>0&&<div className="wd-full-record-pagination">
      <span>共 {result.length} 条 · 第 {current} / {pages} 页</span>
      <Button type="button" size="xs" variant="outline" disabled={current<=1} onClick={()=>setPage(current-1)}>上一页</Button>
      <Button type="button" size="xs" variant="outline" disabled={current>=pages} onClick={()=>setPage(current+1)}>下一页</Button>
    </div>}
  </section>;
}

type TeamFile = {sha256:string};
type TeamRound = {
  id:string; task_id:string; attempt_id:string; created:number; retry_of?:string;
  input:{unit:{title:string;goal:string;member:{provider:string}};dependencies:{run_id:string;task_id:string;unit_key:string}[]};
  result:{state:string;exact_identity:boolean;answer?:string;partner_run_id?:string;ended_at?:number;
    file_artifacts?:{manifest:Record<string,TeamFile>;created?:number}};
};
export type TeamRecord = {
  id:string; workspace_collaboration:{created:number;origin:{chat_id:string;channel:string;side:'chat'|'work'};
    bindings:{provider:string;role:string;duty:string}[]; quotes:{text:string;href?:string}[]};
  workspace_record_revisions:{revision:number;updated:number;goal:string;constraints_text:string;acceptance:string;state:string}[];
  cooperation:{runs:TeamRound[];flow:{record?:{state:string;reason?:string;updated?:number}|null;delivery?:{recorded_at:number;units:{run_id:string;title:string;final:boolean;
    manifest:Record<string,TeamFile>}[]}|null}};
};

function teamEntries(item:TeamRecord) {
  const contract=item.workspace_collaboration, runs=item.cooperation.runs;
  const taskHref='#work-items/item/'+encodeURIComponent(item.id);
  const traceLink=(task:string)=>({label:'查看原执行',href:taskHref+'/trace/'+encodeURIComponent(task)});
  const entries:Entry[]=[];
  const add=(entry:Entry)=>entries.push(entry);
  const origin={label:'返回发起聊天',href:workspaceHref(contract.origin.chat_id,contract.origin.channel,contract.origin.side)};
  for(const [i,revision] of item.workspace_record_revisions.entries()){
    const prior=item.workspace_record_revisions[i-1];
    if(!prior||revision.goal!==prior.goal||revision.constraints_text!==prior.constraints_text||revision.acceptance!==prior.acceptance){
      add({id:'requirement/'+revision.revision,at:revision.updated,actor:'你',type:'委托',title:i?'更新任务要求':'原始委托',
        body:[revision.goal,revision.constraints_text,revision.acceptance].filter(Boolean).join('\n\n'),links:[origin]});
    }
    if(revision.state==='ACCEPTED'&&revision.state!==prior?.state)
      add({id:'accept/'+revision.revision,at:revision.updated,actor:'你',type:'交付记录',title:'历史记录 · 已接受交付',
        links:[{label:'查看交付记录',href:taskHref+'/delivery'}]});
  }
  for(const [i,quote] of contract.quotes.entries())
    add({id:'quote/'+i,at:contract.created,actor:'你',type:'委托',title:'引用来源消息',body:quote.text,
      links:quote.href?.startsWith('#workspace/')?[{label:'打开引用原文',href:quote.href}]:undefined});
  for(const [i,binding] of contract.bindings.entries())
    add({id:'role/'+i,at:contract.created,actor:partnerName(binding.provider),type:'分工',title:binding.role,body:binding.duty});

  const byId=new Map(runs.map(run=>[run.id,run]));
  for(const [i,run] of runs.entries()){
    const unit=run.input.unit, result=run.result;
    const links=[traceLink(run.task_id)];
    const prior=run.retry_of&&byId.get(run.retry_of);
    const trace={round:i+1,actor:partnerName(unit.member.provider)};
    add({id:run.id+'/dispatch',at:run.created,...trace,type:prior?'失败与重试':'分工',
      title:prior?unit.title+' · 重试':unit.title,body:unit.goal,links:prior?[...links,{...traceLink(prior.task_id),label:'查看被重试的执行'}]:links});
    const dependencies=run.input.dependencies.map(source=>({run:byId.get(source.run_id),source}));
    if(dependencies.length) add({id:run.id+'/handoff',at:run.created,...trace,type:'分工',title:unit.title+' · 上游交接',
      body:dependencies.map(({run:source,source:ref})=>source?.input.unit.title||ref.unit_key).join('\n'),
      links:dependencies.map(({run:source,source:ref})=>({...traceLink(ref.task_id),label:source?.input.unit.title||ref.unit_key}))});
    if(result.exact_identity&&result.answer)
      add({id:run.id+'/answer',at:result.ended_at,...trace,type:'工作端事件',title:unit.title+' · 本轮回复',body:visibleReply(result.answer),links});
    if(!result.exact_identity||/^(FAILED|INTERRUPTED|SEND_UNKNOWN|STOP_UNKNOWN|ORPHANED_UNKNOWN)/.test(result.state))
      add({id:run.id+'/problem',at:result.ended_at,...trace,type:'失败与重试',title:unit.title+' · '+workState(result.state),links});
    if(result.file_artifacts)
      add({id:run.id+'/version',at:result.file_artifacts.created,...trace,type:'工作文件',
        title:unit.title+' · 保存工作文件',body:Object.entries(result.file_artifacts.manifest).map(([file,value])=>file+' · SHA-256 '+value.sha256).join('\n'),links});
  }
  const flow=item.cooperation.flow.record;
  if(flow&&['PAUSED','BLOCKED'].includes(flow.state)){
    add({id:'flow/state',at:flow.updated,actor:'Workdesk',type:'失败与重试',title:'协作'+workState(flow.state),
      body:flow.reason,links:[{label:'查看协作任务',href:taskHref}]});
  }
  const delivery=item.cooperation.flow.delivery;
  if(delivery)for(const unit of delivery.units.filter(unit=>unit.final)){
    const run=byId.get(unit.run_id);
    const links=Object.keys(unit.manifest||{}).map(file=>({label:'打开 '+file,
      href:taskHref+'/delivery/'+encodeURIComponent(unit.run_id)+'/'+encodeURIComponent(file)}));
    add({id:unit.run_id+'/delivery',at:delivery.recorded_at,actor:run?partnerName(run.input.unit.member.provider):'Workdesk',
      type:'交付记录',title:'已交付 · '+unit.title,body:visibleReply(run?.result.answer),
      links:[...links,{label:'查看交付记录',href:taskHref+'/delivery'}]});
  }
  return entries;
}

export function WorkspaceTeamRecord({item,onRefresh}:{item:TeamRecord;onRefresh:()=>void}) {
  const [refresh,setRefresh]=useState(0),[sources,setSources]=useState<Entry[]>([]);
  const [loading,setLoading]=useState(true),[unavailable,setUnavailable]=useState(0);
  useEffect(()=>{
    const ctl=new AbortController();
    setLoading(true);
    const requests=item.cooperation.runs.flatMap((run,i)=>{
      if(!run.result.exact_identity)return [];
      const round=i+1, actor=partnerName(run.input.unit.member.provider);
      const link={label:'查看原执行',href:'#work-items/item/'+encodeURIComponent(item.id)+'/trace/'+encodeURIComponent(run.task_id)};
      const addIdentity=(entry:Entry):Entry=>({...entry,id:run.id+'/'+entry.id,links:[link]});
      const index=new Map([[run.attempt_id,round]]);
      const task=loadTaskEvents(run.task_id,ctl.signal).then(events=>events.flatMap(event=>{
        if(event.attempt_id&&event.attempt_id!==run.attempt_id)return [];
        const entry=stage(event,index,actor);
        return entry?[addIdentity({...entry,round})]:[];
      }));
      const native=run.result.partner_run_id;
      return [task,...(native?[loadNativeEvents(native,ctl.signal).then(events=>nativeEntries(events,round,actor,run.result.state).map(addIdentity))]:[])];
    });
    void Promise.allSettled(requests).then(results=>{
      if(ctl.signal.aborted)return;
      setSources(results.flatMap(result=>result.status==='fulfilled'?result.value:[]));
      setUnavailable(results.filter(result=>result.status==='rejected').length);
      setLoading(false);
    });
    return ()=>ctl.abort();
  },[item,refresh]);
  const entries=useMemo(()=>[...teamEntries(item),...sources].sort((a,b)=>(a.at??Infinity)-(b.at??Infinity)),[item,sources]);
  return <RecordTimeline entries={entries} rounds={item.cooperation.runs.length} loading={loading} unavailable={unavailable}
    onRefresh={()=>{setRefresh(n=>n+1);onRefresh();}}/>;
}
