import {coreClient} from './client';

export type PlanRow={id:string;title:string;project_id:string|null;updated:number;revision:number};
export type TaskPlan=PlanRow&{body:string};
export type PlanCatalog={
  drafts:PlanRow[];
  projects:{id:string;name:string;archived?:boolean}[];
  chats?:{id:string;title:string;project_id:string|null}[];
};
export async function planCatalog(destinations=false,signal?:AbortSignal){
  // A direct #drafts launch can precede the workspace's first identity read.
  // Bind both unsaved input and its transfer to the current library.
  if(destinations&&!coreClient.identity())await coreClient.loadIdentity(signal);
  return coreClient.request<PlanCatalog>('v1/task-plans'+(destinations?'?destinations=1':''),{signal});
}
export const readTaskPlan=async(id:string,signal?:AbortSignal)=>
  (await coreClient.request<{draft:TaskPlan}>('v1/task-plans?id='+encodeURIComponent(id),{signal})).draft;
export const planStamp=(row:PlanRow)=>new Date(row.updated*1000).toLocaleString('zh-CN',{hour12:false});
export const planProject=(catalog:PlanCatalog,id:string|null)=>id?
  catalog.projects.find(project=>project.id===id)?.name||'原项目不可用':'未归项目';
export function planScope(){
  const owner=coreClient.identity();
  return owner&&JSON.stringify([owner.instance_id,owner.data_root,owner.process_instance]);
}

// Only pass a selection to this window's next matching editor. Never put text
// into a route, the system clipboard, or another window's persistent storage.
type Transfer={row:PlanRow;project:string|null;href:string;scope:string|null};
let pending:Transfer|undefined;
export function discussPlan(row:PlanRow,project:string|null,chatId:string,side:'chat'|'work'){
  const href='#workspace/'+encodeURIComponent(chatId)+'/group/'+side;
  pending={row,project,href,scope:planScope()};
  location.hash=href;
}
export function takePlan(){
  const transfer=pending;
  pending=undefined;
  if(transfer&&transfer.scope===planScope()&&location.hash===transfer.href)return transfer;
}
