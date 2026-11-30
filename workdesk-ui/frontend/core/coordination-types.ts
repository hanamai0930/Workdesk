export type Version = {kind:string;source:string;entry:string;sha256:string};
export type Material = {name:string;version:Version;task_id:string;attempt_id:string;bytes?:number;snapshot_hash?:string;node_id?:string;reviewer_node_id?:string;review_version?:Version;criteria?:string};
export type Input = {task_id:string;attempt_id:string;snapshot_hash:string;version:Version};
export type Member = {provider:string;model:string;connection_id:string;connection_revision:string;effort:string;tier:string};
export type Connection = {id:string;revision:string;provider:string;partner_id:string;model:string;effort?:string;name:string;choice_label:string;available:boolean;reason?:string;permission_modes?:{id:string;name:string;supported:boolean;requires_computer_window?:boolean}[]};
export type Preset = Partial<Member> & {stages?:Record<string,Member>;coordinator?:Member;discussion_experts?:Member[];rounds?:number;max_work_rounds?:number;dispatch_hours?:number;access?:string;work_scene?:string;plan_only?:boolean;manual_handoff?:boolean;review_dependencies?:boolean;auto_rework_limit?:number;parallel_readonly?:boolean;deliverable_files?:string[]};
export type Review = {outcome?:string;note?:string;node_id?:string;source?:Material;versions?:Version[]};
export type Node = {id:string;title:string;goal:string;criteria:string;milestone:string;mode:string;depends:string[];write_paths:string[];inputs:Input[];preset:Preset;condition?:{key:string;value:string};role?:string;review_point?:string;recommendation?:string;state?:string;reason?:string;dispatch?:Record<string,unknown>;task_id?:string;attempt_id?:string;item_id?:string;outputs?:Material[];reviews?:Review[]};
export type Manifest = {manifest_id:string;state:string;entries:Material[];report_markdown?:string;note?:string};
export type Plan = {id:string;revision:number;state:string;goal:string;scope:string;criteria:string;participation:string;nodes:Node[];decisions?:{kind:string;key?:string;value?:string;note?:string;milestone?:string}[];gates?:Record<string,boolean>;delivery?:Manifest|null;planner_id?:string};
export type Planner = {id:string;state:string;task_id?:string;attempt_id?:string;error?:string;suggestions?:Partial<Node>[]};
export type View = {plan:Plan|null;planner?:Planner|null};
export type Mutate = (action:string, fields?:Record<string,unknown>, revision?:number)=>Promise<boolean>;
export const modeLabels:Record<string,string> = {independent:'独立 Work',fixed:'固定流程',leader:'负责人带队',host_experts:'主持人—专家'};
export const levelLabels:Record<string,string> = {more:'较多决策',necessary:'必要决策',least:'最少决策'};
export const states:Record<string,string> = {DRAFT:'草案',CONFIRMED:'已确认路线',ACTIVE:'推进中',PAUSED:'已暂停',DELIVERED:'待最终验收',ACCEPTED:'已接受',RETURNED:'已退回',PENDING:'等待派发',READY:'可派发',BLOCKED:'等待条件',DISPATCHING:'正在派发',RUNNING:'正在执行',DONE:'已交接',COMPLETED:'已完成',SKIPPED:'分支已跳过',FAILED:'执行失败',UNKNOWN:'待核实',WAITING:'等待中',WAITING_HANDOFF:'待登记成果'};
export const labelState=(s?:string)=>states[s||'']||s||'待安排';
Object.assign(states,{AWAITING_HANDOFF:'待选择交接版本',RECONCILE:'待核对原运行',STOPPED:'已停止',STOP_REQUESTED:'停止请求已登记',AWAITING_RECEIPT:'待核对回执',INVALID:'规划建议格式有误',REJECTED:'已拒绝',STOPPED_RUNTIME:'已停止',CANCELLED:'已取消',FAILED_NO_SEND:'发送失败'});
export function frozenNode(n?:Node){
  return !!n&&n.state!=='PENDING'&&n.state!=='SKIPPED'&&!(n.state==='BLOCKED'&&!n.task_id&&!n.item_id);
}
export function originalDefinition(n:Node){
  const {state,reason,dispatch,task_id,attempt_id,item_id,outputs,reviews,...fields}=n;
  return fields;
}
export const vkey=(v:Version)=>JSON.stringify([v.kind,v.source,v.entry,v.sha256]);
export const member=(c:Connection):Member=>({provider:c.provider||c.partner_id,model:c.model,connection_id:c.id,connection_revision:String(c.revision),effort:c.effort||'default',tier:'standard'});
export function freshNode():Node{
  return {id:'n-'+crypto.randomUUID().slice(0,8),title:'',goal:'',criteria:'',milestone:'',mode:'independent',depends:[],write_paths:[],inputs:[],preset:{access:'workspace',work_scene:'documents'}};
}
export function definition(n:Node):Node {
  const {id,title,goal,criteria,milestone,mode,depends,write_paths,inputs,preset,condition,role,review_point,recommendation}=n;
  return {id,title,goal,criteria,milestone,mode,depends:depends||[],write_paths:(write_paths||[]).map(p=>p.trim()).filter(Boolean),inputs:inputs||[],preset:preset||{},...(condition?.key?{condition}:{}),...(role?{role}:{}),...(review_point?{review_point,recommendation}:{})};
}
