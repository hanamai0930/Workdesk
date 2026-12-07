import {useEffect,useMemo,useState} from 'react';
import {Button} from '../components/ui/button';
import {coreClient} from '../core/client';
import {partnerName} from '../lib/partner-labels';
import {messageAuthor,quoteHref,roomName,workspaceHref,workState,type View,type WorkDetail} from './workspace-chat-data';
import {objectReferenceLabel} from './workspace-file-sidebar';
import './workspace-full-record.css';

type VersionTab='before'|'after'|'diff';
type Category='委托'|'分工'|'工作端事件'|'工具调用'|'审批'|'失败与重试'|'文件版本'|'交付与验收';
type Entry={
  id:string;at?:number;round?:number;actor:string;type:Category;title:string;body?:string;
  links?:{label:string;href:string}[];version?:{attempt:string;tab:VersionTab};
};
type Payload=Record<string,unknown>;
type TaskEvent={seq:number;at:number;attempt_id?:string;kind:string;payload:Payload};
type NativeEvent={seq:number;at:number;event:Payload};

const object=(value:unknown):Payload=>value&&typeof value==='object'&&!Array.isArray(value)?value as Payload:{};
const string=(value:unknown)=>typeof value==='string'?value:'';
const rows=(value:unknown):Payload[]=>Array.isArray(value)?value.map(object):[];
const dateTime=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',dateStyle:'short',timeStyle:'medium',hourCycle:'h23'});
const states:Record<string,string>={running:'执行中',in_progress:'执行中',pending:'待执行',completed:'已完成',failed:'失败',cancelled:'已取消'};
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
    case 'work_result_capture_pending':return {...base,type:'失败与重试',title:'成果快照待保存',body:label};
    case 'attachment_read_failed':
    case 'restart_requires_reconciliation':
    case 'model_request_http_error':
    case 'model_request_unknown':
      return {...base,type:'失败与重试',title:'运行需要核对',body:label||body(p.status||p.class)};
    case 'work_result_captured':return {...base,type:'文件版本',title:'成果快照已保存',body:body(p.files||p.snapshot_hash),
      version:event.attempt_id?{attempt:event.attempt_id,tab:'after'}:undefined};
    case 'workspace_work_undone':return {...base,actor:'你',type:'文件版本',title:'撤销本轮文件修改',
      body:body({'文件':p.file,'撤销前':p.before_undo,'恢复为':p.after_undo}),
      version:event.attempt_id?{attempt:event.attempt_id,tab:'before'}:undefined};
    case 'work_result_human_decision':return {...base,actor:'你',type:'交付与验收',title:p.value==='accept'?'已验收交付版本':'已退回交付版本',body:body(p.note)};
    default:return undefined;
  }
}

function observedNative(row:NativeEvent,round:number,actor:string):Entry[] {
  const payload=object(row.event);
  const native=object(payload.native), params=object(native.params), item=object(params.item);
  const result:Entry[]=[];
  const add=(type:Category,title:string,detail?:unknown)=>result.push({
    id:'native/'+row.seq+'/'+result.length,at:row.at,round,actor,type,title,body:body(detail),
  });
  const tool=(name:unknown,status:unknown,input?:unknown,output?:unknown)=>{
    const label=string(name)||'工作端工具';
    const state=string(status);
    add('工具调用',label+(state?' · '+(states[state]||state):''),{
      ...(input!=null?{'输入':input}:{}),...(output!=null?{'输出':output}:{}),
    });
  };
  if(payload.kind==='native_process_started')add('工作端事件','工作端已启动');
  if(payload.kind==='native_turn_bound')add('工作端事件','工作端已接收任务');
  if(payload.type==='approval')add('审批','工作端请求审批',payload.message||payload.request_id);
  if(payload.type==='error')add('失败与重试','工作端错误',payload.message||payload.error);
  if(payload.type==='stopped')add('工作端事件','工作端已停止',payload.message);
  const method=string(native.method);
  if(method==='item/started'||method==='item/completed'){
    if(item.type==='agentMessage'&&method==='item/completed'&&item.text)add('工作端事件','工作端消息',item.text);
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
    if(kind==='agent_message_chunk')add('工作端事件','工作端消息',object(update.content).text);
  }
  for(const part of rows(object(native.message).content)){
    if(part.type==='tool_use')tool(part.name,'running',part.input);
    if(part.type==='tool_result')tool(part.tool_use_id,part.is_error?'failed':'completed',undefined,part.content);
    if(native.type==='assistant'&&part.type==='text')add('工作端事件','工作端消息',part.text);
  }
  if(method==='session.event'){
    const event=object(params.event), data=object(event.data), message=object(data.message);
    if(event.type==='tool/call'){
      const call=object(data.call||data);tool(call.name||call.toolName,'running',call.arguments||call.input);
    }
    if(event.type==='tool/result')tool(message.toolCallId,message.isError?'failed':'completed',undefined,message.content);
    if(event.type==='assistant/message')for(const part of rows(message.content))if(part.type==='text')add('工作端事件','工作端消息',part.text);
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
      'v2/partner-runs/'+encodeURIComponent(run)+'/events?after='+after,{signal});
    entries.push(...page.events);
    if(page.events.length<200||page.cursor<=after)return entries;
    after=page.cursor;
  }
}

export function WorkspaceFullRecord({work,view,onVersion}:{
  work:WorkDetail;view:View;
  onVersion:(attempt:string,tab:VersionTab)=>void;
}) {
  const [query,setQuery]=useState(''),[kind,setKind]=useState(''),[filterRound,setFilterRound]=useState(''),[filterActor,setFilterActor]=useState('');
  const [page,setPage]=useState(1),[refresh,setRefresh]=useState(0);
  const [logs,setLogs]=useState<Entry[]>([]),[loading,setLoading]=useState(true),[unavailable,setUnavailable]=useState(0);
  const runIds=work.rounds.map(round=>round.run_id||'').join('|');
  const attemptIds=work.rounds.map(round=>round.attempt_id).join('|');
  const roundStates=work.rounds.map(round=>round.state).join('|');
  const {task_id:taskId,partner_id:partnerId}=work;
  useEffect(()=>{
    const ctl=new AbortController(),runs=runIds.split('|'),attempts=attemptIds.split('|');
    const index=new Map(attempts.map((value,i)=>[value,i+1]));
    const actor=partnerName(partnerId);
    setLoading(true);
    const sources=[
      loadTaskEvents(taskId,ctl.signal).then(events=>events.flatMap(event=>stage(event,index,actor)||[])),
      ...runs.flatMap((run,i)=>run?[loadNativeEvents(run,ctl.signal).then(events=>events.flatMap(event=>observedNative(event,i+1,actor)))]:[]),
    ];
    void Promise.allSettled(sources).then(results=>{
      if(ctl.signal.aborted)return;
      setLogs(results.flatMap(result=>result.status==='fulfilled'?result.value:[]));
      setUnavailable(results.filter(result=>result.status==='rejected').length);
      setLoading(false);
    });
    return ()=>ctl.abort();
  },[taskId,partnerId,runIds,attemptIds,roundStates,refresh]);

  const entries=useMemo(()=>{
    const timeline:Entry[]=work.instructions.map((item,i)=>({
      id:item.id,round:i+1,at:item.at,actor:'你',type:'委托',title:i?'补充任务要求':'原始委托',body:[item.text,...(item.references||[]).map(quote=>quote.text),
        ...(item.object_references||[]).map(object=>[objectReferenceLabel(object),object.text].filter(Boolean).join('\n'))].join('\n\n'),
      links:[{label:'打开'+roomName(item.origin.channel)+' '+(item.origin.side==='chat'?'Chat':'Work'),href:workspaceHref(item.origin.chat_id,item.origin.channel,item.origin.side)},
        ...(item.references||[]).map(quote=>({label:'打开引用原文',href:quoteHref({...view,chatId:item.origin.chat_id,channel:item.origin.channel},quote)})),
        ...(item.context_sources||[]).map(source=>({label:'查看本轮参考原文',href:source.href}))],
      version:{attempt:item.attempt_id,tab:'before'},
    }));
    for(const [i,round] of work.rounds.entries()){
      const actor=partnerName(work.partner_id);
      const links=round.run_id?[{label:'打开原生运行',href:'#work/partners/run/'+encodeURIComponent(round.run_id)}]:undefined;
      if(round.answer)timeline.push({id:round.attempt_id+'/answer',round:i+1,at:round.version?.at,actor,type:'工作端事件',title:'本轮回复',body:round.answer,links});
      if(round.problem)timeline.push({id:round.attempt_id+'/problem',round:i+1,actor,type:'失败与重试',title:workState(round.state),body:round.problem,links});
      if(round.version){
        const files=round.version.manifest?Object.entries(round.version.manifest):[[work.file,{sha256:round.version.sha256}]] as const;
        if(files.length)timeline.push({
          id:round.attempt_id+'/version',round:i+1,at:round.version.at,actor,type:round.delivery?'交付与验收':'文件版本',
          title:round.delivery?`交付 ${files.length} 个文件`:'保存本轮文件版本',
          body:files.map(([file,version])=>file+' · SHA-256 '+version.sha256).join('\n'),links,version:{attempt:round.attempt_id,tab:'after'},
        });
      }
    }
    for(const message of work.source_messages||[])timeline.push({id:message.id,at:message.at,actor:messageAuthor(message),type:'委托',title:'引用来源消息',body:message.text,
      links:message.href?.startsWith('#workspace/')?[{label:'打开原文',href:message.href}]:undefined});
    return [...timeline,...logs].sort((a,b)=>(a.at??Infinity)-(b.at??Infinity));
  },[work,logs,view]);

  const search=query.trim().toLocaleLowerCase();
  const result=entries.filter(entry=>(!kind||entry.type===kind)&&(!filterRound||String(entry.round)===filterRound)&&
    (!filterActor||entry.actor===filterActor)&&(!search||[entry.title,entry.actor,entry.body].join(' ').toLocaleLowerCase().includes(search)));
  const limit=12, pages=Math.max(1,Math.ceil(result.length/limit)), current=Math.min(page,pages);
  return <section className="detailbox wd-work-full-record" aria-label="完整记录">
    <div className="row"><h4>完整记录</h4><Button type="button" size="xs" variant="outline" disabled={loading} onClick={()=>setRefresh(n=>n+1)}>刷新记录</Button></div>
    <div className="wd-full-record-filters">
      <label>搜索正文或文件名<input type="search" value={query} onChange={e=>{setQuery(e.currentTarget.value);setPage(1);}}/></label>
      <label>事件类型<select value={kind} onChange={e=>{setKind(e.currentTarget.value);setPage(1);}}><option value="">全部事件</option>{[...new Set(entries.map(e=>e.type))].map(value=><option key={value}>{value}</option>)}</select></label>
      <label>参与者<select value={filterActor} onChange={e=>{setFilterActor(e.currentTarget.value);setPage(1);}}><option value="">全部参与者</option>{[...new Set(entries.map(e=>e.actor))].map(value=><option key={value}>{value}</option>)}</select></label>
      <label>执行轮次<select value={filterRound} onChange={e=>{setFilterRound(e.currentTarget.value);setPage(1);}}><option value="">全部轮次</option>{work.rounds.map((round,i)=><option key={round.attempt_id} value={i+1}>第 {i+1} 轮</option>)}</select></label>
    </div>
    {loading&&<p role="status">正在读取执行记录…</p>}
    {unavailable>0&&<p role="alert">{unavailable} 个记录来源暂时无法读取。</p>}
    {!result.length&&!loading&&<p role="status">{entries.length?'未找到匹配记录。':'暂无工作记录。'}</p>}
    <div className="wd-record-events">{result.slice((current-1)*limit,current*limit).map(entry=><details key={entry.id}>
      <summary>
        <span className="wd-record-event-title"><strong>{entry.title}</strong><small>{entry.type} · {entry.actor}{entry.round&&' · 第 '+entry.round+' 轮'}</small></span>
        {entry.at!=null&&<time dateTime={new Date(entry.at*1000).toISOString()}>{dateTime.format(entry.at*1000)}</time>}
      </summary>
      {entry.body&&<pre>{entry.body}</pre>}
      {(entry.links||entry.version)&&<div className="tabline">
        {entry.links?.map((link,i)=><a className="chip" key={link.href+i} href={link.href}>{link.label}</a>)}
        {entry.version&&<button className="chip" type="button" onClick={()=>onVersion(entry.version!.attempt,entry.version!.tab)}>查看文件版本</button>}
      </div>}
      {!entry.body&&!entry.links&&!entry.version&&<p>此事件已记录状态和时间。</p>}
    </details>)}</div>
    {result.length>0&&<div className="wd-full-record-pagination">
      <span>共 {result.length} 条 · 第 {current} / {pages} 页</span>
      <Button type="button" size="xs" variant="outline" disabled={current<=1} onClick={()=>setPage(current-1)}>上一页</Button>
      <Button type="button" size="xs" variant="outline" disabled={current>=pages} onClick={()=>setPage(current+1)}>下一页</Button>
    </div>}
  </section>;
}
