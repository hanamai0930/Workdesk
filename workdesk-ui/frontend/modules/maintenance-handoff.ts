import {createElement} from 'react';
import {coreClient} from '../core/client';

type RequestType = 'repair'|'upgrade';
type MaintenanceHandoff = {request_type?:RequestType;request:string;source_route:string;source_label:string};
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const localRoute = /^#(?:chat(?:\/[\w-]+)?|work(?:\/(?:task|dialogue|draft)\/[\w-]+|\/partners(?:\/run\/[\w-]+)?)?|work-items\/(?:item|conversation)\/[\w-]+|discussion(?:\/[\w-]+)?)$/;
// A workspace request carries no transcript, partner, task, project or message IDs.
const workspaceRoute=/^#workspace(?:\/[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}\/group\/(?:chat|work))?$/;
const knownRoute=(route:string)=>localRoute.test(route)||workspaceRoute.test(route);
const politePrefix=/^(?:那就|麻烦|请你|请|我要|帮我|直接|现在|我想|帮忙|劳烦|再|先)+/;
const userCommand=/^(?:(?:(?:把|将).{1,80}?)?(?:交给|转给|送到|转至|转到|转交给?|移交给?|提交给?|反馈给?)(?:Workdesk\s*)?(?:维护中心|维修师傅)|(?:向|找|联系|呼叫|叫|让)(?:Workdesk\s*)?(?:维护中心|维修师傅)(?:来|帮忙|处理|报修|维修|诊断|检查|看看|修|跟进|解决|查|[：:\s]|$)|报修(?:[：:\s]|这(?:个|次)|Workdesk|工作台|$))/i;
const upgradeCommand=/^(?:(?:提交|登记|提出)(?:一个|一项)?(?:Workdesk\s*)?(?:功能)?升级需求(?:[：:\s]|$)|(?:把|将).{1,80}?(?:交给|转交|转到|提交给)(?:Workdesk\s*)?维护中心(?:作为升级需求|做(?:功能)?升级))/i;
const discussionAboutCommand = /[？?]|(?:如何|怎样|怎么|能否|是否|要不要|可不可以|如果|假如|假设|比如|例如|示例|举例|解释|这句话|这段话|说法|转述|不要|不必|不需要|先别|不用|暂缓|先不|别转|别提交|别报修)/;
const clipped=(s:string,max:number)=>Array.from(s).slice(0,max).join('');

function requestIntent(text:string):RequestType|undefined {
  if(!text||text.length>16000)return;
  // Match instructions in the user's own prose. An attached diagnostic or quoted
  // conversation may contain an old command, code, or an example of this feature.
  const own=text.replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[ \t]*$|(?![\s\S]))/gm,'')
    .replace(/^(?:[ \t]*>| {4}|\t).*$/gm,'').replace(/`[^`\n]*`|“[^”]*(?:”|$)|「[^」]*(?:」|$)|"[^"\n]*(?:"|$)|‘[^’]*(?:’|$)/g,'');
  const lines=own.split('\n');
  for(const [index,line] of lines.entries()){
    const clause=line.trim();
    if(index>0&&/(?:原文|引用|转述|示例|例如|例子|他(?:们)?说|她说|文档中写着)[^。！？!?]*[：:]\s*$/.test(lines[index-1]))continue;
    if(!clause||discussionAboutCommand.test(clause))continue;
    for(const part of clause.split(/[，,。！!；;]/)){
      const command=part.trim().replace(politePrefix,'');
      if(upgradeCommand.test(command))return 'upgrade';
      if(userCommand.test(command))return 'repair';
    }
  }
}
export function isMaintenanceRequest(text:string):boolean {
  return !!requestIntent(text);
}

// The main composer doubles as a writing surface. Only act on an explicit
// opening instruction, never a command quoted or mentioned later in the text.
export function workspaceMaintenanceIntent(text:string):RequestType|undefined {
  if(!text||!/(?:报修|维护中心|维修师傅|升级需求)/.test(text))return;
  const opening=text.split('\n',1)[0];
  if(/^(?: {4}|\t)/.test(opening))return;
  const first=opening.trim().replace(politePrefix,'').trimStart();
  if(!first||discussionAboutCommand.test(first)||/(?:吗|么|呢)[。！!]*$/.test(first))return;
  if(/^(?:提交|登记|提出)(?:一个|一项)?(?:Workdesk\s*)?(?:功能)?升级需求(?:[：:]|$)/i.test(first))return 'upgrade';
  if(/^报修(?:这(?:个|次)(?:问题|故障))?(?:[：:]|[。！!]*$)/.test(first))return 'repair';
  // “把标题改成转交维护中心” is a writing request, not a transfer.
  if(/^(把|将)/.test(first)&&!/^(把|将).{0,80}?(?:问题|故障|报错|错误|异常|需求|建议|情况|这件事|上次的|这个)(?:交给|转给|送到|转至|转到|转交|移交|提交|反馈)/.test(first))return;
  if(!/(?:维护中心|维修师傅)(?:作为升级需求|做(?:功能)?升级|处理|跟进|诊断|检查|报修)?(?:[。！!]|[：:].*)?$/.test(first))return;
  if(upgradeCommand.test(first))return 'upgrade';
  if(userCommand.test(first))return 'repair';
}

// This is a proposal from a completed assistant reply. Reading a transcript
// never creates a request or navigates away from the current work.
export function maintenanceDiagnosis(text?:string):string {
  const last=text?.trimEnd().split(/\r?\n/).at(-1)||'';
  const match=/^维护转交[：:]\s*(.{6,1200})\s*$/u.exec(last);
  if(!match)return '';
  let fence='';
  for(const line of text!.trimEnd().split(/\r?\n/).slice(0,-1)){
    const mark=/^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if(mark&&(!fence||mark[0]===fence[0]&&mark.length>=fence.length))fence=fence?'':mark;
  }
  return fence?'':match[1].trim();
}

function storagePrefix(){
  const identity=coreClient.identity();
  return 'workdesk.maintenance.handoff:'+JSON.stringify([identity?.instance_id||'',identity?.data_root||''])+':';
}

export function readMaintenanceHandoff(id:string):MaintenanceHandoff|null {
  if(!uuid.test(id))return null;
  try{
    const value=JSON.parse(sessionStorage.getItem(storagePrefix()+id)||'null');
    if(!value||typeof value.request!=='string'||!value.request.trim()||Array.from(value.request).length>4000||
       typeof value.source_route!=='string'||value.source_route.length>512||!knownRoute(value.source_route)||
       typeof value.source_label!=='string'||!value.source_label.trim()||Array.from(value.source_label).length>160)return null;
    return {request_type:value.request_type==='upgrade'?'upgrade':'repair',request:value.request,source_route:value.source_route,source_label:value.source_label};
  }catch{return null;}
}

function openMaintenanceHandoff(request:string,label:string,route:string,originId:string,type:RequestType){
  if(!knownRoute(route)||route.length>512)throw Error('无法识别报修来源，请在维护中心直接填写问题。');
  const source=clipped(label.trim()||'Workdesk',100)+(originId?' · '+clipped(originId,55):'');
  const value:MaintenanceHandoff={request_type:type,request:clipped(request.trim(),4000),source_route:route,source_label:source};
  const prefix=storagePrefix(),target=type==='upgrade'?'#maintenance/upgrades/new/':'#maintenance/new/';
  // The same source message always reopens the same editable draft in this tab.
  for(let i=0;i<sessionStorage.length;i++){
    const key=sessionStorage.key(i);
    if(!key?.startsWith(prefix))continue;
    const id=key.slice(prefix.length),prior=readMaintenanceHandoff(id);
    if(prior?.source_route===route&&prior.request_type===type&&prior.request===value.request&&JSON.parse(sessionStorage.getItem(key)!).origin_id===originId){
      location.hash=target+id;return;
    }
  }
  const id=crypto.randomUUID();
  sessionStorage.setItem(prefix+id,JSON.stringify({...value,origin_id:originId}));
  location.hash=target+id;
}

export function transferUserRequest(text:string,label:string,previous?:string,route=location.hash,originId='',recordId=''){
  const type=requestIntent(text);
  if(!type)return false;
  const referring=/^(?:(?:把|将)?(?:这(?:个|次|条)?|该|上述|上面(?:的)?|上(?:一条|个)(?:的)?|刚才(?:的)?|前面(?:的)?)?(?:这个|那条)?(?:问题|故障|报错|诊断|消息|情况|回复)?(?:交给|转给|转到|转交给?|提交给?)维护中心(?:处理|跟进)?|报修这个问题)[。！! ]*$/.test(text.trim().replace(politePrefix,''));
  if(type==='repair'&&referring&&uuid.test(recordId)){location.hash='#maintenance/'+recordId;return true;}
  const diagnosis=maintenanceDiagnosis(previous);
  let description=text.trim();
  if(referring&&diagnosis)description+='\n\n伙伴诊断\n'+diagnosis;
  else if((referring||(type==='upgrade'&&/(?:这个|上述|上面的)(?:想法|建议|需求)/.test(text)))&&previous?.trim())description+='\n\n上一条伙伴回复（摘录）\n'+clipped(previous.trim(),800);
  queueHandoff(description,label,route,originId,type);
  return true;
}

export function transferWorkspaceRequest(text:string,type:RequestType,side:'chat'|'work',route:string){
  queueHandoff(text,side==='chat'?'工作台 Chat':'工作台 Work',workspaceRoute.test(route)?route:'#workspace','',type);
}

function queueHandoff(description:string,label:string,route:string,originId:string,type:RequestType){
  const page=location.hash;
  const transfer=async()=>{
    if(!coreClient.identity())await coreClient.loadIdentity();
    if(location.hash===page)openMaintenanceHandoff(description,label,route,originId,type);
  }
  void transfer().catch(()=>window.alert('未能保存转交草稿。原消息仍在当前页面，可重新发送。'));
}

export function MaintenanceReferral({id}:{id?:string}){
  if(!id||!uuid.test(id))return null;
  return createElement('a',{href:'#maintenance/'+id},'查看维护记录');
}

const maintenanceHandoff={isMaintenanceRequest,transferUserRequest};
declare global {interface Window {WorkdeskMaintenanceHandoff:typeof maintenanceHandoff}}
window.WorkdeskMaintenanceHandoff=maintenanceHandoff;
