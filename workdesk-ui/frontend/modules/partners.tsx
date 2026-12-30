import { CreditIssueLinks } from '../core/api-credit-issue';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowLeft, ChevronRight, ExternalLink, KeyRound, RefreshCw, Plus, Settings2, Shield, UserRound } from 'lucide-react';
import { Button } from '../components/ui/button';
import { Card } from '../components/ui/card';
import { Input } from '../components/ui/input';
import { NativeSelect } from '../components/ui/native-select';
import {connectionName} from '../lib/partner-labels';
import {apiVendors} from '../lib/api-credit';
import {PartnerModelSelect} from '../components/partner-model-select';
import { coreClient } from '../core/client';
import { partnerRunning, type PartnerRun } from '../core/partner-runtime';
import {effortNames,modelEffort,reasoningLevels} from './work-model-picker';
import type {TurnConnection} from './task-model-picker';
import {WorkspaceAvatar} from './workspace-avatar';
import { ApiKeyPicker, changeApiKey, keyRef, type ApiKeyInfo } from './api-key-manager';
import {installedPartnerIds} from './installed-partners';
import './partners.css';

type Support = boolean | string | {state?:string;supported?:boolean;reason?:string};
export type Partner = {id:string;name:string;endpoint?:string;account_support?:Support;api_support?:Support;sources?:string[]};
export type APIProvider = {id:string;name:string;default_model:string;models:{id:string;name:string}[];compatibility:Record<string,{state:'supported'|'isolated';reason?:string;validation?:string}>};
export type PartnerRelease = {id:string;component_id:string;partner_id?:string;version:string;path:string;state:string;managed?:boolean;work_endpoint?:string;api_provider_allowlist?:string[];removal_connections?:Record<string,number>|null};
export type PartnerAccount = {id:string;partner_id:string;label:string;kind:string;state:string;revision:number;work_endpoint?:string;api_provider?:string;auth_state?:'AUTHENTICATED'|'UNAUTHENTICATED'|'UNKNOWN';auth_options?:Record<string,string>;key_ready?:boolean;login_run_id?:string;login_state?:string;login_release_id?:string;login_url?:string;user_code?:string;instructions?:string};
export type PartnerConnection = {id:string;partner_id:string;release_id:string;route:'account'|'api';account_id:string;api_provider?:string;driver_provider?:string;model:string;options?:Record<string,unknown>;state:string;revision:number;superseded_by?:string};
type Operation = {id:string;kind:string;partner_id?:string;state:string;error?:string;created?:number;updated?:number;result?:{id?:string};progress?:{phase:string;done:number;total:number}};
type Removal = {target:PartnerRelease;connections:Record<string,number>};
type LoginRun = PartnerRun & {release_id?:string;account_id?:string;login_url?:string;user_code?:string;instructions?:string};
export type PartnersSnapshot = {installed?:string[];partners:Partner[];api_providers?:APIProvider[];components:PartnerRelease[];accounts:PartnerAccount[];connections:PartnerConnection[];operations:Operation[];runs:LoginRun[];preferred_routes?:Partial<Record<string,ConnectionMethod>>};
type Receipt = {account_id?:string;connection_id?:string;run_id?:string;operation_id?:string};
const empty:PartnersSnapshot={partners:[],components:[],accounts:[],connections:[],operations:[],runs:[]};
const usable=(release:PartnerRelease)=>['AVAILABLE','READY','INSTALLED','VERIFIED'].includes(release.state);
function endpointLabel(partner:Partner|undefined, release?:PartnerRelease) {
 if(!release)return partner?.endpoint||partner?.name;
 if(partner?.id==='gemini')return release.work_endpoint?'Antigravity CLI':'Gemini CLI';
 if(partner?.id==='grok')return release.work_endpoint?'Grok Build 2':'Grok Build 1';
 return partner?.endpoint||partner?.name;
}
const allowsApi=(release:PartnerRelease|undefined,provider:string)=>release?.api_provider_allowlist?.includes(provider)??true;
const unknown=(state?:string)=>!!state&&(state==='UNKNOWN'||state.endsWith('_UNKNOWN'));
const terminal=(state?:string)=>!!state&&['COMPLETED','FAILED','FAILED_NO_SEND','CANCELLED','STOPPED_RUNTIME','STOPPED','SUCCEEDED','ERROR'].includes(state);
const activeOperation=(state:string)=>['QUEUED','RUNNING','PREPARING','DOWNLOADING','INSTALLING','BUILDING','VERIFYING'].includes(state);
const installing=(op:Operation)=>op.kind==='component.prepare'||op.kind==='component.update';
const installSucceeded=(op:Operation)=>installing(op)&&['COMPLETED','SUCCEEDED'].includes(op.state);
const installFailed=(op:Operation)=>installing(op)&&['FAILED','FAILED_NO_SEND','ERROR'].includes(op.state);
const progressPhases:Record<string,string>={download:'正在下载',verify_bundle:'正在校验补充包',extract:'正在解包',verify_files:'正在校验组件',prepare:'正在准备工作端',publish:'正在登记工作端'};
function choosePartnerBundle():Promise<{path:string|null}>{
 const desktop=window as Window & {WorkdeskDesktop?:{partnerBundlePicker?:boolean};chrome?:{webview?:EventTarget & {postMessage:(request:object)=>void}}};
 const bridge=desktop.WorkdeskDesktop?.partnerBundlePicker&&desktop.chrome?.webview;
 if(!bridge)return coreClient.request('pick-partner-bundle',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
 return new Promise((resolve,reject)=>{
  const requestId=crypto.randomUUID(),channel='workdesk.partner.bundle';
  // A missing desktop reply must not hold both installation buttons for the whole selection time.
  let timer=setTimeout(()=>fail('未能打开文件选择窗口，请重启 Workdesk 后重试。'),8000);
  const cleanup=()=>{
   clearTimeout(timer);
   bridge.removeEventListener('message',receive);
   window.removeEventListener('hashchange',cancel);
  };
  function cancel(){cleanup();resolve({path:null});}
  function fail(message:string){cleanup();reject(new Error(message));}
  function receive(event:Event){
   const result=(event as MessageEvent).data;
   if(result?.requestId!==requestId)return;
   if(result.channel===channel+'.opening'){
    clearTimeout(timer);
    timer=setTimeout(()=>fail('补充包选择超时，请关闭选择窗口后重试。'),300000);
    return;
   }
   if(result.channel!==channel)return;
   if(result.error){fail(result.error);return;}
   cleanup();resolve({path:result.path});
  }
  bridge.addEventListener('message',receive);
  window.addEventListener('hashchange',cancel);
  try{bridge.postMessage({channel,requestId});}catch(error){cleanup();reject(error);}
 });
}
function operationTime(op:Operation){return op.created??op.updated??0;}
function visibleOperations(operations:Operation[]){
 const ordered=[...operations].sort((left,right)=>operationTime(right)-operationTime(left)||(right.updated??0)-(left.updated??0));
 const newestSuccess=ordered.find(installSucceeded);
 const visible=ordered.filter(op=>op.kind!=='component.remove'&&!installSucceeded(op)&&!(newestSuccess&&installFailed(op)&&operationTime(op)<=operationTime(newestSuccess)));
 const removal=ordered.filter(op=>op.kind==='component.remove'&&!terminal(op.state));
 return [...removal,...visible.filter(op=>!terminal(op.state)),...visible.filter(op=>terminal(op.state)).slice(0,3)];
}
function InstallProgress({op,name}:{op:Operation;name:string}){
 const progress=op.progress;
 const percent=progress&&progress.total>0&&Number.isFinite(progress.done)?Math.max(0,Math.min(100,Math.floor(progress.done/progress.total*100))):undefined;
 const phase=op.state==='QUEUED'?'等待开始':progressPhases[progress?.phase||'']||'正在准备工作端';
 return <div className="wd-partners-install-progress"><div><span>{name} · {phase}</span>{percent!==undefined&&<span>{percent}%</span>}</div><progress aria-label={name+' '+phase} max={100} value={percent}/></div>;
}
const unsupported=(value?:Support)=>value===false||(typeof value==='string'&&['UNSUPPORTED','OFFICIALLY_UNSUPPORTED','NOT_SUPPORTED'].includes(value))||(typeof value==='object'&&(value.supported===false||['UNSUPPORTED','OFFICIALLY_UNSUPPORTED','NOT_SUPPORTED'].includes(value.state||'')));
const labels:Record<string,string>={AVAILABLE:'已安装',READY:'已安装',INSTALLED:'已安装',VERIFIED:'已连接',AUTHENTICATED:'已登录',UNAUTHENTICATED:'未登录',UNKNOWN:'待核对',DISABLED:'已停用',REMOVED:'已卸载',QUARANTINED:'已隔离',QUEUED:'等待开始',RUNNING:'进行中',WAITING_INPUT:'等待授权',WAITING_USER:'等待授权',WAITING_LOGIN:'等待授权',RESULT_RECEIVED:'正在确认',ERROR_RECEIVED:'正在确认',STOP_RESULT_RECEIVED:'正在确认',STOP_REQUESTED:'正在取消',COMPLETED:'已完成',FAILED:'失败',STOPPED_RUNTIME:'已取消',ORPHANED_UNKNOWN:'进程中断，结果未知',STOP_UNKNOWN:'取消结果未知',SAVED_UNVERIFIED:'已保存',KEY_SAVED_UNVERIFIED:'已保存'};
const stateLabel=(state?:string)=>state?labels[state]||state:'未设置';
function loginErrorText(partner:string,message=''){
 if(partner==='gemini'&&/\b(?:exchange\s+authorization\s+code\s+for\s+tokens?|OAuth(?:2(?:\.0)?)?\s+(?:token\s+)?exchange)\b/i.test(message)&&/\bETIMEDOUT\b/i.test(message))
  return 'Gemini 换取登录令牌时网络超时（ETIMEDOUT）。请检查网络或代理后重试。';
 const line=message?.split(/[\r\n]/,1)[0].replace(/https?:\/\/\S+/gi,'官方授权页面');
 if(!line||/\bbearer\s+|\b(?:(?:access|refresh|id)[_-]?)?token["']?\s*[:=]|\b(?:client_secret|code)=/i.test(line))
  return '登录未完成，请重新登录或核对状态。';
 return line.slice(0,240);
}
type ConnectionMethod='account'|'api';
const connectionMethods=['account','api'] as const;
const connectionMethodLabels={account:'官方账号',api:'API'};
const directoryOrder=['codex','deepseek','claude','qwen','kimi','gemini','glm','grok'];
const partnerRoute=(id?:string,method?:ConnectionMethod)=>'#settings/partners'+(id?'/'+encodeURIComponent(id)+(method?'/'+method:''):'');
const providerDefaults:Record<string,string>={codex:'openai',claude:'anthropic',grok:'xai'};
const accountProvider=(a:PartnerAccount)=>a.api_provider||(a.kind==='deepseek_api'?'deepseek':'');
const connectionProvider=(connection?:PartnerConnection)=>connection?.api_provider||connection?.driver_provider||'deepseek';
function link(value?:string){try{const url=new URL(value||'');return !url.username&&!url.password&&(url.protocol==='https:'||(url.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(url.hostname)))?url.href:undefined;}catch{return undefined;}}
function Panel({title,children,plain=false}:{title:string;children:ReactNode;plain?:boolean}){if(plain)return <div className="wd-partners-panel-body">{children}</div>;return <Card className="wd-settings-card wd-partners-panel gap-0 py-0 shadow-none"><div className="wd-partners-panel-heading"><h3>{title}</h3></div><div className="wd-partners-panel-body">{children}</div></Card>;}
function Status({state,text}:{state?:string;text?:string}){return <span className="wd-partners-state" data-state={state}>{text||stateLabel(state)}</span>;}

function partnerSummary(id:string,data:PartnersSnapshot,catalog:TurnConnection[]) {
 const accounts=data.accounts.filter(a=>a.partner_id===id&&a.state!=='DISCONNECTED');
 const local=new Set(data.components.filter(r=>!['REMOVED','MISSING'].includes(r.state)).map(r=>r.id));
 const connections=data.connections.filter(c=>c.partner_id===id&&!c.superseded_by&&local.has(c.release_id));
 const available=new Set(catalog.filter(model=>model.available&&model.partner_id===id).map(model=>model.id));
 const preferred=data.preferred_routes?.[id];
 const routes=connectionMethods.map(method=>{
  const routeAccounts=accounts.filter(a=>method==='account'?a.kind==='official_login':!!accountProvider(a));
  const routeConnections=connections.filter(c=>c.route===method);
  const connection=routeConnections.find(c=>available.has(c.id)&&!['DISABLED','DISCONNECTED','REMOVED'].includes(c.state));
  const disabled=routeConnections.length>0&&routeConnections.every(c=>['DISABLED','DISCONNECTED','REMOVED'].includes(c.state));
  const pending=routeAccounts.some(a=>a.login_state&&unknown(a.login_state));
  const signingIn=routeAccounts.some(a=>a.login_state&&partnerRunning(a.login_state));
  const authenticated=routeAccounts.some(a=>a.auth_state==='AUTHENTICATED'||a.key_ready);
  const expired=routeAccounts.some(a=>a.auth_state==='UNAUTHENTICATED'&&a.login_state==='COMPLETED');
  const status=connection?(method==='api'&&connection.state!=='VERIFIED'?'已配置':'已连接'):
   disabled?'已停用':pending?'待核对':signingIn?'登录中':expired?'需要重连':routeConnections.length?'暂不可用':authenticated?'待启用':'未连接';
  const apiConnection=connection||routeConnections.find(c=>!['DISABLED','DISCONNECTED','REMOVED'].includes(c.state))||routeConnections[0];
  const provider=apiConnection?connectionProvider(apiConnection):routeAccounts[0]&&accountProvider(routeAccounts[0]);
  const source=method==='api'&&provider?(data.api_providers?.find(p=>p.id===provider)?.name||provider)+' API':connectionMethodLabels[method];
  return {method,status,source,connection,configured:status!=='未连接',available:!!connection,preferred:preferred===method};
 });
 const connection=routes.find(route=>route.connection)?.connection;
 const savedApi=connections.some(c=>c.route==='api'&&c.state!=='DISABLED')||accounts.some(a=>a.key_ready&&accountProvider(a));
 const method=connection?.route??(savedApi&&!connections.some(c=>c.route==='account'&&c.state!=='DISABLED')?'api':'account');
 return {routes,preferred,method,connected:!!connection};
}

function PartnerDirectory({data,catalog,loaded,refresh,feedback,missing,failed,adding}:{adding:boolean;data:PartnersSnapshot;catalog:TurnConnection[];loaded:boolean;refresh:()=>void;feedback:ReactNode;missing?:boolean;failed:boolean}){
 const [filter,setFilter]=useState<'all'|'connected'|'pending'>('all');
 const installed=new Set(installedPartnerIds(data));
 const ordered=[...data.partners].sort((a,b)=>directoryOrder.indexOf(a.id)-directoryOrder.indexOf(b.id));
 const candidates=ordered.filter(p=>!installed.has(p.id));
 const rows=ordered.filter(p=>installed.has(p.id)).map(partner=>({partner,...partnerSummary(partner.id,data,catalog)}))
  .filter(row=>filter==='all'||row.connected===(filter==='connected'));
 if(adding)return <div className="wd-partners wd-partners-directory" data-partners-panel>
  <header className="wd-partners-heading"><div><h1>新增伙伴</h1><p>选择伙伴后，可以联网安装或导入本地补充包。</p></div>
   <a className="wd-partners-back" href={partnerRoute()}><ArrowLeft size={15}/>返回伙伴连接</a></header>
  {feedback}
  {failed&&!loaded&&<Button variant="outline" onClick={refresh}>重新读取伙伴</Button>}
  {loaded&&<Card className="wd-settings-card wd-partners-sheet gap-0 py-0 shadow-none" aria-label="可安装的伙伴">
   {candidates.map(p=><a className="wd-partners-list-row wd-partners-add-row" key={p.id} href={partnerRoute(p.id)+'/versions'}>
    <span className="wd-partners-person"><span className="wd-partners-avatar"><WorkspaceAvatar provider={p.id}/></span><strong>{p.name}</strong></span>
    <span className="wd-partners-row-next">安装或导入<ChevronRight size={14}/></span></a>)}
   {!candidates.length&&<p className="wd-partners-list-empty">已安装全部伙伴。添加其他版本请进入对应伙伴的「安装与本地版本」。</p>}
  </Card>}
 </div>;
 return <div className="wd-partners wd-partners-directory" data-partners-panel>
  <header className="wd-partners-heading"><div><h1>伙伴连接</h1><p>{loaded?`已安装 ${installed.size} 位伙伴`:'正在读取安装信息…'}</p></div><a className="wd-partners-back" href="#settings/partners/keys/deepseek"><KeyRound size={15}/>管理 API 密钥</a></header>
  {feedback}
  {missing&&<p role="status" className="wd-partners-note">找不到此伙伴，请从列表选择。</p>}
  <Card className="wd-settings-card wd-partners-sheet gap-0 py-0 shadow-none" aria-label="伙伴连接列表">
   <div className="wd-partners-list-bar">
    <div className="wd-partners-filter" role="group" aria-label="连接筛选">{([['all','全部伙伴'],['connected','已连接'],['pending','待连接']] as const).map(([key,label])=>
     <button key={key} type="button" aria-pressed={filter===key} onClick={()=>setFilter(key)}>{label}</button>)}</div>
    <a className="wd-partners-back wd-partners-add" href={partnerRoute('add')}><Plus size={15}/>新增伙伴</a>
   </div>
   {!loaded&&failed&&<div className="wd-partners-list-empty"><Button variant="outline" onClick={refresh}><RefreshCw size={14}/>重新读取伙伴</Button></div>}
   {loaded&&!rows.length&&<p className="wd-partners-list-empty">{installed.size?'没有符合筛选条件的伙伴。':'还没有安装伙伴，点击「新增伙伴」开始安装。'}</p>}
   {rows.map(({partner,routes,connected})=>{
    const visible=routes.filter(route=>route.configured||route.preferred);
    const action=connected?'管理':visible.some(route=>route.status==='需要重连')?'重连':'连接';
    return <a className="wd-partners-list-row" key={partner.id} href={partnerRoute(partner.id)} aria-label={`${action} ${partner.name}`} aria-description={visible.map(route=>`${route.source} ${route.status}${route.preferred?'，默认连接':''}`).join('。')||'未连接'}>
     <span className="wd-partners-person"><span className="wd-partners-avatar"><WorkspaceAvatar provider={partner.id}/></span><strong>{partner.name}</strong></span>
     <span className="wd-partners-row-routes">{visible.length?visible.map(route=><span key={route.method} className="wd-partners-row-route" data-route={route.method}>
      <Status state={route.available?'CONNECTED':route.status==='待核对'?'UNKNOWN':undefined} text={route.status}/>
      <span className="wd-partners-source"><span title={route.source}>{route.source}</span><span className="wd-partners-source-compact">{connectionMethodLabels[route.method]}</span>{route.preferred&&<span className="wd-partners-route-default">默认</span>}</span>
     </span>):<span className="wd-partners-row-route"><Status text="未连接"/><span className="wd-partners-source">—</span></span>}</span>
     <span className="wd-partners-row-next">{action}<ChevronRight size={14}/></span>
    </a>;
   })}
  </Card>
 </div>;
}

type ModelScope='chat'|'work';
function readPermissionDefault(connection?:TurnConnection){
 const previous=(window as Window & {WorkdeskSettingsPreferences?:{get:()=>{workAccess?:Record<string,string>;recovery?:unknown}}}).WorkdeskSettingsPreferences?.get();
 if(!connection||previous?.recovery)return;
 const global=previous?.workAccess?.[connection.partner_id];
 return connection.permission_modes?.find(mode=>mode.id===global&&mode.supported)||
   (global?connection.permission_modes?.find(mode=>mode.id==='workspace'&&mode.supported):undefined);
}

function ModelDefaults({connection,scope='work',disabled,save}:{connection?:TurnConnection;scope?:ModelScope;disabled:boolean;save:(model:string,effort:string,access:string,confirm:boolean)=>void}) {
 const values=scope==='chat'?connection?.chat_defaults||connection:connection;
 const options=connection?.turn_models||[];
 const initialModel=values?.model||'',initialEffort=modelEffort(options.find(item=>item.id===initialModel),values?.effort);
 const initialAccess=connection?.saved_work_access||'';
 const [model,setModel]=useState(initialModel),[effort,setEffort]=useState(initialEffort),[access,setAccess]=useState(initialAccess),[confirmed,setConfirmed]=useState(false);
 const current=options.find(item=>item.id===model),levels=reasoningLevels(current?.efforts);
 const modes=connection?.permission_modes?.filter(mode=>mode.supported&&!mode.requires_computer_window)||[];
 const inherited=scope==='work'?readPermissionDefault(connection):undefined;
 const effective=modes.find(mode=>mode.id===connection?.work_access);
 const needsConfirmation=scope==='work'&&(access==='full'||(!access&&!!initialAccess&&inherited?.id==='full'));
 const ready=!!connection?.available;
 useEffect(()=>{setModel(initialModel);setEffort(initialEffort);setAccess(initialAccess);setConfirmed(false);},[connection?.id,connection?.revision,scope,initialModel,initialEffort,initialAccess,inherited?.id]);
 return <div className="wd-partners-model-defaults"><div className="wd-partners-fields">
  <div className="wd-model-field">默认模型<PartnerModelSelect key={connection?.id} variant="settings" label="默认模型" models={options} value={model} empty="连接后读取型号"
    disabled={disabled||!ready||!options.length} onChange={id=>{setModel(id);setEffort(modelEffort(options.find(item=>item.id===id)));}}/></div>
  <label>默认思考强度<NativeSelect aria-label="默认思考强度" value={effort} disabled={disabled||!ready||!current||(!levels.length&&effort==='default')} onChange={e=>setEffort(e.currentTarget.value)}>
   <option value="default">{ready&&!levels.length?'由工作端管理':'工作端默认'}</option>{effort&&effort!=='default'&&!levels.includes(effort)&&<option value={effort} disabled>{effortNames[effort]||effort}（当前目录不可用）</option>}{levels.map(level=><option key={level} value={level}>{effortNames[level]||level}</option>)}</NativeSelect></label>
  {scope==='work'&&modes.length>0&&<label>默认操作权限<NativeSelect aria-label="默认操作权限" value={access} disabled={disabled||!ready} onChange={e=>{setAccess(e.currentTarget.value);setConfirmed(false);}}>
    <option value="" disabled={!!initialAccess&&!inherited}>沿用执行与权限设置{inherited?' · '+inherited.name:''}</option>{modes.map(mode=><option key={mode.id} value={mode.id}>{mode.name}</option>)}
  </NativeSelect></label>}
  {scope==='work'&&ready&&modes.length>0&&<p className="wd-partners-note wd-partners-permission">
   当前生效权限为{effective?.name||'待核对'}，{initialAccess?'此连接单独设置':'沿用执行与权限设置'}。单独设置优先于工作端默认值，仅影响此连接的新任务。
   {initialAccess&&!inherited&&'尚未读取工作端默认值，请刷新后再切换为沿用。'}
  </p>}
  {needsConfirmation&&<label className="wd-partners-checkbox"><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.currentTarget.checked)}/>确认将完全访问设为默认</label>}
 </div><Button variant="outline" disabled={disabled||!ready||!current||(needsConfirmation&&!confirmed)||(model===initialModel&&effort===initialEffort&&access===initialAccess)} onClick={()=>save(model,effort,access,confirmed)}>保存{scope==='chat'?' Chat ':' Work '}默认配置</Button></div>;
}

function ConnectionHistory({id,name,data}:{id:string;name:string;data:PartnersSnapshot}){
 const titles:Record<string,string>={'component.prepare':'安装工作端','component.update':'更新工作端','component.remove':'卸载工作端','connection.check':'检查连接'};
 const events=[
  ...data.operations.filter(row=>row.partner_id===id).map(row=>({id:row.id,at:operationTime(row),label:titles[row.kind]||'连接操作',state:row.state})),
  ...data.runs.filter(row=>row.partner_id===id&&row.mode==='login').map(row=>({id:row.id,at:row.created||0,label:'登录官方账号',state:row.state}))
 ].sort((a,b)=>b.at-a.at).slice(0,10);
 return <section className="wd-partners-history wd-settings-card"><h2>{name} 连接记录</h2>
  {events.length?<ul>{events.map(event=><li key={event.id}><span>{event.label}</span><Status state={event.state}/>
   {event.at>0&&<time>{new Date(event.at*1000).toLocaleString('zh-CN',{hour12:false})}</time>}</li>)}</ul>
   :<p className="wd-partners-note">当前没有此伙伴的登录或工作端操作记录。</p>}
  <a className="wd-partners-back" href="#control/receipts">查看全部操作回执</a>
 </section>;
}

function connectionFromRoute(route?:string){
 const id=route?.split('~').slice(1).join('~')||'';
 try{return decodeURIComponent(id);}catch{return '';}
}

function OfficialLoginLink({provider,identity,url}:{provider:string;identity:string;url:string}){
 const [state,setState]=useState<'IDLE'|'OPENING'|'OPENED'|'FAILED'|'REQUESTED'>('IDLE');
 const pending=useRef<string|null>(null),timer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined);
 const desktop=(window as Window&{WorkdeskDesktop?:{workLoginLinks?:boolean};chrome?:{webview?:{postMessage(value:object):void;addEventListener(name:string,listener:(event:MessageEvent)=>void):void;removeEventListener(name:string,listener:(event:MessageEvent)=>void):void}}});
 const bridge=desktop.WorkdeskDesktop?.workLoginLinks?desktop.chrome?.webview:undefined;
 useEffect(()=>{
  pending.current=null;setState('IDLE');
  const receive=(event:MessageEvent)=>{const value=event.data;if(value?.channel!=='workdesk.work.login'||!pending.current||value.requestId!==pending.current)return;
   if(value.state!=='OPENED'&&value.state!=='FAILED')return;
   pending.current=null;if(timer.current)clearTimeout(timer.current);setState(value.state);
  };
  bridge?.addEventListener('message',receive);
  return()=>{pending.current=null;if(timer.current)clearTimeout(timer.current);bridge?.removeEventListener('message',receive);};
 },[identity,url,bridge]);
 const feedback=state==='OPENING'?'正在请求打开浏览器…':state==='OPENED'?'登录页已在浏览器打开。请在浏览器完成授权。':state==='FAILED'?'未能确认浏览器已打开，请重试。':state==='REQUESTED'?'请在浏览器中继续登录。若页面未打开，可重试。':'';
 return <div className="wd-partners-login-open"><a className="wd-partners-login-link" href={url} target="_blank" rel="noopener noreferrer"
  data-work-login-provider={provider} data-work-login-managed={bridge?'true':undefined} onClick={event=>{
   if(!bridge){setState('REQUESTED');return;}
   event.preventDefault();if(pending.current){setState('OPENING');return;}
   const requestId=crypto.randomUUID();pending.current=requestId;setState('OPENING');
   timer.current=setTimeout(()=>{if(pending.current===requestId){pending.current=null;setState('FAILED');}},10000);
   try{bridge.postMessage({channel:'workdesk.work.login',action:'open',requestId,provider,url});}catch{pending.current=null;if(timer.current)clearTimeout(timer.current);setState('FAILED');}
  }}>{state==='FAILED'?'重试打开官方登录页面':state==='OPENED'||state==='REQUESTED'?'再次打开官方登录页面':'打开官方登录页面'} <ExternalLink size={14}/></a>
  {feedback&&<p className={state==='FAILED'?'wd-partners-error':'wd-partners-note'} role={state==='FAILED'?'alert':'status'}>{feedback}</p>}
 </div>;
}

// Show the most recent catalog observation only where that exact connection is selected.
export function ConnectionCatalogStatus({connection,chatProvider}:{connection?:PartnerConnection;chatProvider?:string}){
 const [result,setResult]=useState<{connection_id:string;route:string;state:string;count:number;message?:string;checked_at?:number}>();
 const connectionId=chatProvider?'chat:'+chatProvider:connection?.id,route=chatProvider?'chat_api':connection?.route;
 useEffect(()=>{
  if(!connectionId||!route)return;
  const controller=new AbortController(),{signal}=controller;
  const query=new URLSearchParams({catalog:connectionId,route});
  coreClient.request<{catalog?:NonNullable<typeof result>|null}>('v2/official-updates?'+query,{signal}).then(view=>{
   if(!signal.aborted)setResult(view.catalog??undefined);
  }).catch(()=>{if(!signal.aborted)setResult(undefined);});
  return ()=>controller.abort();
 },[connectionId,route]);
 if(!result||result.connection_id!==connectionId||result.route!==route)return null;
 const ok=['REFRESHED','OBSERVED'].includes(result.state);
 return <p className="wd-partners-note" role={ok?undefined:'status'}>
  {ok?'共 '+result.count+' 个型号':result.message||'上次未能读取型号目录'}
  {result.checked_at?' · '+new Date(result.checked_at*1000).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})+(ok?' 更新':' 检查'):''}</p>;
}

export function SettingsPartners({initialPartner,initialDefaults,initialMethod,section,mode='all',onReady,refreshRevision=0,onApiChange,onApiBusy}:{initialPartner?:string;initialDefaults?:string;initialMethod?:ConnectionMethod;section?:string;mode?:'all'|'work'|'api'|'defaults';onReady?:(ready:boolean)=>void;refreshRevision?:number;onApiChange?:()=>void|Promise<void>;onApiBusy?:(value:boolean)=>void}){
 const [data,setData]=useState<PartnersSnapshot>(empty),[partnerId,setPartnerId]=useState(initialPartner||'codex'),[accountId,setAccountId]=useState(''),[releaseId,setReleaseId]=useState('');
 const [modelConnections,setModelConnections]=useState<TurnConnection[]>([]);
 const [defaultsConnectionId,setDefaultsConnectionId]=useState(()=>connectionFromRoute(initialDefaults));
 const [modelScope,setModelScope]=useState<ModelScope>(mode==='defaults'&&initialDefaults?.split('~')[0]!=='chat'?'work':'chat');
 const [catalogUnavailable,setCatalogUnavailable]=useState(false),[readError,setReadError]=useState('');
 const settingsPage=mode==='all'||mode==='defaults';
 const [apiProviderId,setApiProviderId]=useState(''),[apiModel,setApiModel]=useState(''),[apiLabel,setApiLabel]=useState('');
 const installed=new Set(installedPartnerIds(data));
 const panel=section==='history'?'history':section==='versions'||(mode==='all'&&!installed.has(partnerId))?'versions':'connection';
 const [versionMethod,setVersionMethod]=useState<ConnectionMethod>();
 const [versionConnectionId,setVersionConnectionId]=useState('');
 const [apiAccountId,setApiAccountId]=useState('');
 const [editing,setEditing]=useState('');
 function showVersions(){setVersionMethod(initialMethod);setVersionConnectionId('');window.location.hash=partnerRoute(partnerId)+'/versions';}
 useEffect(()=>{setNotice('');setError('');setRemove(null);setEditing('');},[section]);
 const [keyRefresh,setKeyRefresh]=useState(0);
 const [newLabel,setNewLabel]=useState(''),[site,setSite]=useState(''),[reply,setReply]=useState<Record<string,string>>({});
 const [busy,setBusy]=useState(false),[loaded,setLoaded]=useState(false),[notice,setNotice]=useState(''),[error,setError]=useState(''),[remove,setRemove]=useState<Removal|null>(null);
 const [removeRequest,setRemoveRequest]=useState<string|null>(null);
 const [installRequest,setInstallRequest]=useState<string|null>(null),[pickingBundle,setPickingBundle]=useState(false);
 const pickInFlight=useRef(false);
 const [closingLogin,setClosingLogin]=useState<string|null>(null);
 const [startingLogin,setStartingLogin]=useState(false),[savingApi,setSavingApi]=useState(false);
 const loginSequence=useRef(false);
 const apiBusy=useCallback((value:boolean)=>{setSavingApi(value);onApiBusy?.(value);},[onApiBusy]);
 const pendingPartnerCommands=()=>coreClient.uncertainCommands().filter(entry=>/^(?:component\.|connection\.|partner\.|account\.|resource\.partner-defaults$)/.test(entry.kind));
 const [uncertain,setUncertain]=useState(pendingPartnerCommands);const mounted=useRef(false),lock=useRef(false),reads=useRef(coreClient.createReadScope());
 const pendingRead=useRef<AbortSignal|null>(null);
 // Focus, visibility and the poll timer can fire together. Explicit refresh
 // and post-command reads must still supersede an older snapshot.
 const refresh=useCallback(async(background=false)=>{
  if(!mounted.current||(background&&pendingRead.current&&!pendingRead.current.aborted))return;
  const read=reads.current.begin();
  pendingRead.current=read.signal;
  try{
   if(!coreClient.identity()){
    await coreClient.loadIdentity(read.signal);
    if(!read.isCurrent())return;
    setUncertain(pendingPartnerCommands());
   }
   const [value,workspace]=await Promise.all([coreClient.request<PartnersSnapshot>('v2/partners?view=settings',{signal:read.signal}),
    coreClient.request<{partner_connections?:{connections:TurnConnection[]}}>('v1/workspace?view=connections',{signal:read.signal}).catch(()=>null)]);
   if(mounted.current&&read.isCurrent()){
    if(![value?.partners,value?.components,value?.accounts,value?.connections,value?.operations,value?.runs].every(Array.isArray))
     throw new Error('伙伴信息不完整。');
    const catalog=workspace?.partner_connections?.connections;
    setData(value);setLoaded(true);setReadError('');
    setCatalogUnavailable(!Array.isArray(catalog));
    // The catalog and installation snapshot are separate reads. A late result
    // must not make a disabled or superseded binding look ready for new work.
    setModelConnections(old=>(Array.isArray(catalog)?catalog:old).filter(row=>
     value.connections.some(c=>c.id===row.id&&!c.superseded_by&&String(c.revision)===String(row.revision))));
   }
  }catch(e){if(mounted.current&&read.isCurrent())setReadError(e instanceof Error?e.message:'暂时无法读取账号状态。');}
  finally{if(pendingRead.current===read.signal)pendingRead.current=null;}
 },[]);
 useEffect(()=>{
  const controller=new AbortController();
  mounted.current=true;pendingRead.current=controller.signal;
  void coreClient.loadIdentity(controller.signal).then(()=>{
   if(!controller.signal.aborted){setUncertain(pendingPartnerCommands());void refresh();}
  }).catch(e=>{if(!controller.signal.aborted){pendingRead.current=null;setReadError(e instanceof Error?e.message:'暂时无法连接本地服务。');}});
  return()=>{controller.abort();mounted.current=false;reads.current.cancel();};
 },[refresh]);
 const previousRoster=useRef<string|null>(null);
 useEffect(()=>{
  if(!loaded)return;
  const next=installedPartnerIds(data).join(',');
  if(previousRoster.current!==null&&previousRoster.current!==next)window.dispatchEvent(new Event('workdesk:installed-partners'));
  previousRoster.current=next;
 },[data,loaded]);
 const previousRefresh=useRef(refreshRevision);
 useEffect(()=>{if(previousRefresh.current!==refreshRevision){previousRefresh.current=refreshRevision;if(mounted.current)void refresh();}},[refreshRevision,refresh]);
 const ongoing=!!installRequest||!!removeRequest||data.runs.some(run=>partnerRunning(run.state))||data.operations.some(op=>activeOperation(op.state));
 useEffect(()=>{
  let timer:ReturnType<typeof setTimeout>|undefined,disposed=false,polling=false;
  const schedule=()=>{if(!disposed&&ongoing&&!document.hidden)timer=setTimeout(tick,1500);};
  async function tick(){if(polling)return;polling=true;try{await refresh(true);}finally{polling=false;schedule();}}
  const visible=()=>{if(timer)clearTimeout(timer);if(document.hidden)reads.current.cancel();else void tick();};
  schedule();document.addEventListener('visibilitychange',visible);
  return()=>{disposed=true;if(timer)clearTimeout(timer);document.removeEventListener('visibilitychange',visible);};
 },[ongoing,refresh]);
 useEffect(()=>{if(!settingsPage)return;const focus=()=>{if(!document.hidden)void refresh(true);};window.addEventListener('focus',focus);return()=>window.removeEventListener('focus',focus);},[settingsPage,refresh]);
 const dedicated=mode==='all';
 const selectable=dedicated?data.partners:data.partners.filter(p=>installed.has(p.id));
 const matchingPartner=selectable.find(p=>p.id===partnerId);
 const partner=matchingPartner||(dedicated||mode==='defaults'&&!!initialPartner?undefined:selectable[0]),id=partner?.id||partnerId;
 const summary=partnerSummary(id,data,modelConnections);
 const [officialRoute,apiRoute]=summary.routes;
 const detailRoutes=summary.routes.filter(route=>route.configured||route.preferred);
 const method=initialMethod||(panel==='versions'&&versionMethod)||summary.preferred||summary.method;
 const savedApiAccount=data.accounts.find(a=>a.partner_id===id&&a.key_ready&&a.state!=='DISCONNECTED'&&accountProvider(a));
 const suggestedProvider=dedicated||mode==='api'?(apiRoute.connection?connectionProvider(apiRoute.connection):
  savedApiAccount?accountProvider(savedApiAccount):providerDefaults[id]||id):'deepseek';
 const apiProviders=data.api_providers||[];
 const requestedProvider=apiProviders.find(provider=>provider.id===(apiProviderId||suggestedProvider));
 const apiProvider=requestedProvider?.compatibility[id]?.state==='supported'?requestedProvider:
  apiProviders.find(provider=>provider.compatibility[id]?.state==='supported')||requestedProvider||apiProviders[0];
 const selectedApiProvider=apiProvider?.id||'',compatibility=apiProvider?.compatibility[id];
 const allOfficial=data.accounts.filter(a=>a.partner_id===id&&a.kind==='official_login'&&a.state!=='DISCONNECTED');
 const apiAccounts=data.accounts.filter(a=>a.partner_id===id&&a.state!=='DISCONNECTED'&&accountProvider(a)===selectedApiProvider);
 const api=apiAccounts.find(a=>a.id===apiAccountId)||apiAccounts.find(a=>a.id===apiRoute.connection?.account_id)||apiAccounts[0];
 const currentAccount=allOfficial.find(a=>a.id===accountId)||allOfficial.find(a=>a.id===officialRoute.connection?.account_id)||
  allOfficial.find(a=>a.login_state&&!terminal(a.login_state))||allOfficial.find(a=>a.auth_state==='AUTHENTICATED')||allOfficial[0];
 const releases=data.components.filter(r=>(r.partner_id||r.component_id)===id&&!['MISSING','REMOVED'].includes(r.state)),ready=releases.filter(usable);
 const releaseMethod=dedicated?method:mode==='api'?'api':'account';
 const connections=data.connections.filter(c=>c.partner_id===id&&!c.superseded_by),bound=connections.filter(c=>!['DISABLED','DISCONNECTED','REMOVED'].includes(c.state)&&c.route===releaseMethod&&
  c.account_id===(releaseMethod==='api'?api?.id:currentAccount?.id)).map(c=>c.release_id);
 const componentOperations=data.operations.filter(op=>op.partner_id===id&&op.kind.startsWith('component.'));
 const pendingRuns=data.runs.filter(run=>run.partner_id===id&&!terminal(run.state));
 function removalReason(target:PartnerRelease){
  const run=pendingRuns.find(r=>!r.release_id||r.release_id===target.id);
  if(!run)return '';
  if(unknown(run.state))return '有运行记录待核对，暂时无法卸载。';
  return run.mode==='login'?'正在登录，请完成或取消登录后再卸载。':'任务运行或退出中，请结束后再卸载。';
 }
 const activeVersion=bound.length===1?bound[0]:'';
 useEffect(()=>{if(activeVersion)setReleaseId('');},[id,releaseMethod,activeVersion]);
 const release=ready.find(r=>r.id===releaseId)||ready.find(r=>r.id===currentAccount?.login_release_id&&!!currentAccount?.login_state&&!terminal(currentAccount.login_state))||
  (new Set(bound.filter(value=>ready.some(r=>r.id===value))).size===1?ready.find(r=>bound.includes(r.id)):undefined)||
  ready.find(r=>r.work_endpoint&&(releaseMethod!=='api'||allowsApi(r,selectedApiProvider)))||(ready.length===1?ready[0]:undefined);
 const official=release?allOfficial.filter(a=>a.work_endpoint===release.work_endpoint):allOfficial;
 const account=official.find(a=>a.id===currentAccount?.id)||official.find(a=>a.auth_state==='AUTHENTICATED')||official[0];
 const apiSupported=compatibility?.state==='supported'&&allowsApi(release,selectedApiProvider);
 const permittedApiNames=release?.api_provider_allowlist?.map(provider=>apiVendors[provider]||apiProviders.find(entry=>entry.id===provider)?.name||provider);
 const familyConnections=connections.filter(c=>!release||c.release_id===release.id||
  releases.some(r=>r.id===c.release_id&&r.work_endpoint===release.work_endpoint));
 const apiConnection=familyConnections.find(c=>c.route==='api'&&c.account_id===api?.id);
 const loginRun=data.runs.find(run=>run.id===account?.login_run_id)||[...data.runs].filter(run=>run.account_id===account?.id&&run.mode==='login').sort((a,b)=>(b.created||0)-(a.created||0))[0];
 const loginState=account?.login_state||loginRun?.state,active=!!loginState&&!terminal(loginState)&&!unknown(loginState),auth=account?.auth_state||(account?.state==='AUTHENTICATED'?'AUTHENTICATED':'UNKNOWN');
 const blocked=busy||savingApi||pickingBundle||!loaded||!!readError||uncertain.length>0,authOptions=id==='glm'?{provider:site||account?.auth_options?.provider||'bigmodel'}:id==='kimi'?{region:site||account?.auth_options?.region||'global'}:{};
 const installationNotices=visibleOperations(componentOperations);
 const installBlocked=blocked||componentOperations.some(op=>!terminal(op.state));
 useEffect(()=>{setAccountId('');setReleaseId('');setNewLabel('');setReply({});setSite('');setRemove(null);setNotice('');setError('');},[partnerId]);
 useEffect(()=>{setSite('');setReply({});setClosingLogin(null);},[account?.id]);
 useEffect(()=>{setApiLabel('');},[id,selectedApiProvider,initialMethod]);
 async function perform(kind:string,payload:Record<string,unknown>,message:string):Promise<Receipt|undefined>{if(lock.current||busy||!loaded||(uncertain.length&&!kind.endsWith('.reconcile')))return;lock.current=true;setBusy(true);setNotice('');setError('');try{const response=await coreClient.command<Receipt>(kind,payload);if(!mounted.current)return;setNotice(message);await refresh();return response.receipt;}catch(e){
  const detail=e instanceof Error?e.message:'操作尚未完成，请核对状态。';
  if(mounted.current)setError(kind==='account.login'?loginErrorText(id,detail):detail);
 }finally{lock.current=false;if(mounted.current){setBusy(false);setUncertain(pendingPartnerCommands());}}}
 async function receipt(id:string){if(lock.current)return;lock.current=true;setBusy(true);setError('');try{const value=await coreClient.receipt(id);if(mounted.current){setNotice(value.state==='RECORDED'?'已找到操作记录。':'尚无结果，请稍后再次查询原操作。');setUncertain(pendingPartnerCommands());await refresh();}}catch(e){if(mounted.current)setError(e instanceof Error?e.message:'无法查询操作记录。');}finally{lock.current=false;if(mounted.current)setBusy(false);}}
 async function saveConnection(accountId:string,route:ConnectionMethod,target:PartnerRelease,model?:string){
  const current=connections.find(c=>c.account_id===accountId&&c.route===route&&
   (c.release_id===target.id||releases.some(r=>r.id===c.release_id&&r.work_endpoint===target.work_endpoint)));
  return perform('connection.save',{...(current?{id:current.id,revision:current.revision}:{}),partner_id:id,release_id:target.id,route,account_id:accountId,
   ...(route==='api'?{api_provider:selectedApiProvider,driver_provider:selectedApiProvider}:{}),
   model:route==='api'?(model||current?.model||apiProvider?.default_model||''):(current?.model||''),options:current?.options||{}},'连接配置已保存。');
 }
 async function startLogin(){
  if(blocked||loginSequence.current||unsupported(partner?.account_support))return;
  if(unknown(loginState)){if(loginRun)await perform('partner.reconcile',{run_id:loginRun.id},'已更新本次登录状态。');else setNotice('原登录状态待核对，请刷新连接状态。');return;}
  if(active){await refresh();return;}
  if(!release)return;
  loginSequence.current=true;setStartingLogin(true);
  try{let target:string|undefined=account?.id;if(!target){const value=await perform('account.create',{partner_id:id,label:`${release.work_endpoint?endpointLabel(partner,release):partner?.name} 账号`,kind:'official_login',release_id:release.id,auth_options:authOptions},'账号已添加。');target=value?.account_id;if(!target)return;setAccountId(target);}const current=familyConnections.find(c=>c.account_id===target&&c.route==='account');if(!current||current.release_id!==release.id||current.state==='DISABLED'){if(!await saveConnection(target,'account',release))return;}await perform('account.login',{account_id:target,release_id:release.id,auth_options:authOptions},'');}
  finally{loginSequence.current=false;if(mounted.current)setStartingLogin(false);}
 }
 async function refreshApi(){
  setUncertain(pendingPartnerCommands());
  await refresh();
  if(mounted.current)await onApiChange?.();
 }
 async function bindApiKey(row:ApiKeyInfo,alreadyBound:boolean){
  if(blocked||!apiProvider||!apiSupported||row.provider!==selectedApiProvider)return false;
  setError('');setNotice('');
  let target:string|undefined=api?.id;
  if(!target){
   const value=await perform('account.create',{partner_id:id,label:apiLabel.trim()||`${partner?.name} · ${apiProvider.name}`,kind:'api',api_provider:selectedApiProvider},'API 账号已添加。');
   target=value?.account_id;
   if(!target||!mounted.current)return false;
  }
  if(!alreadyBound)await changeApiKey({...keyRef(row),action:'bind-work',account_id:target});
  if(!mounted.current)return false;
  const current=familyConnections.find(c=>c.account_id===target&&c.route==='api');
  if(release&&(!current||current.state==='DISABLED')){
   if(!await saveConnection(target,'api',release))return false;
  }
  return true;
 }
 async function installComponent(local:boolean){
  if(installBlocked||pickInFlight.current)return;
  let bundlePath:string|undefined;
  if(local){
   const originPage=window.location.href;
   pickInFlight.current=true;setPickingBundle(true);setNotice('');setError('');
   try{
    const selected=await choosePartnerBundle();
    if(!mounted.current||window.location.href!==originPage||!selected.path)return;
    bundlePath=selected.path;
   }catch(e){if(mounted.current)setError(e instanceof Error?e.message:'未能选择伙伴补充包。');return;}
   finally{pickInFlight.current=false;if(mounted.current)setPickingBundle(false);}
  }
  const receipt=await perform('component.prepare',{partner_id:id,version:'latest',...(bundlePath?{bundle_path:bundlePath}:{})},'');
  if(mounted.current&&receipt?.operation_id)setInstallRequest(receipt.operation_id);
 }
 function confirmRemoval(target:PartnerRelease){
  setNotice('');setError('');
  setRemove({target,connections:target.removal_connections??{}});
 }
 async function removeRelease(plan:Removal){
  if(removalReason(plan.target)||installBlocked)return;
  const result=await perform('component.remove',{release_id:plan.target.id,disable_connections:plan.connections,allow_restore_download:true},'');
  if(!mounted.current)return;
  setRemove(null);
  if(result?.operation_id)setRemoveRequest(result.operation_id);
  else if(!result)await refresh();
 }
 useEffect(()=>{
  if(!removeRequest||busy||!loaded)return;
  const op=componentOperations.find(item=>item.id===removeRequest);
  if(!op||!terminal(op.state))return;
  setRemoveRequest(null);
  if(op.state==='COMPLETED')setNotice(installed.has(id)?'已卸载所选版本。':'已卸载，可从「新增伙伴」重新安装。');
  else setError(op.error||'卸载未完成，请刷新后再试。');
 },[removeRequest,data,busy,loaded,id]);
 useEffect(()=>{
  if(!installRequest||busy||!loaded||uncertain.length)return;
  const operation=componentOperations.find(op=>op.id===installRequest);
  if(!operation||!terminal(operation.state))return;
  setInstallRequest(null);
  if(!installSucceeded(operation)){
   if(!operation.error)setError(operation.state==='CANCELLED'?'已取消安装。':'安装未完成，请重新核对安装状态。');
   return;
  }
  const target=ready.find(r=>r.id===operation.result?.id);
  if(!target){setError('安装已结束，尚未找到可用版本。请刷新安装状态。');return;}
  setReleaseId(target.id);setNotice('已安装，可在连接管理中设置连接。');
 },[installRequest,data,busy,loaded,uncertain.length,id]);
 const cancellingLogin=loginState==='STOP_REQUESTED'||loginState==='STOP_RESULT_RECEIVED';
 const confirmingLogin=loginState==='RESULT_RECEIVED'||loginState==='ERROR_RECEIVED';
 const canContinueLogin=active&&!cancellingLogin&&!confirmingLogin;
 const loginUrl=canContinueLogin?link(account?.login_url||loginRun?.login_url):undefined,code=canContinueLogin?(account?.user_code||loginRun?.user_code):undefined,requests=canContinueLogin?loginRun?.pending_requests||[]:[];
 const loginInstructions=(account?.instructions||loginRun?.instructions)?.replace(/https?:\/\/\S+/g,'官方登录页面').slice(0,300);
 const loginProgress=cancellingLogin?'正在取消本次登录，等待确认。':confirmingLogin?'正在确认登录结果。':
  loginState==='QUEUED'?'登录已排队。':loginUrl?'登录页面已准备，请打开继续授权。':
  requests.some(request=>Array.isArray(request.options)&&request.options.length>0)?'请选择下方官方登录方式。':
  requests.length?'请填写授权信息。':code?'设备码已准备，请完成官方授权。':
  active?'登录中。若浏览器已打开授权页，请在该页完成授权。':
  loginState==='COMPLETED'?(auth==='AUTHENTICATED'?'':'登录流程已结束，请刷新账号状态。'):
  loginState?'最近登录：'+(loginState==='CANCELLED'?'已取消':stateLabel(loginState)):'';
 const accountConnection=connections.find(c=>c.route==='account'&&c.account_id===account?.id&&c.release_id===release?.id);
 const managed=connections.filter(c=>releases.some(r=>r.id===c.release_id)&&!['REMOVED','DISCONNECTED'].includes(c.state))
  .sort((a,b)=>connectionMethods.indexOf(a.route)-connectionMethods.indexOf(b.route));
 const rowsForPartner=modelConnections.filter(c=>c.partner_id===id&&managed.some(m=>m.id===c.id));
 // Select one concrete connection. Several accounts, providers or endpoint
 // generations can share the same route. Only this binding may be switched.
 const versionCandidates=managed.filter(c=>c.route===method&&c.account_id===(method==='api'?api?.id:currentAccount?.id));
 const versionConnection=managed.find(c=>c.id===versionConnectionId)||
  versionCandidates.find(c=>c.state!=='DISABLED'&&c.release_id===release?.id)||
  versionCandidates.find(c=>c.state!=='DISABLED')||versionCandidates[0]||
  (!versionMethod?(managed.find(c=>c.state!=='DISABLED')||managed[0]):undefined);
 const versionRow=rowsForPartner.find(row=>row.id===versionConnection?.id);
 const versionAccount=data.accounts.find(a=>a.id===versionConnection?.account_id);
 const versionSource=releases.find(r=>r.id===versionConnection?.release_id);
 function versionLabel(c:PartnerConnection){
  const account=rowsForPartner.find(row=>row.id===c.id)?.account_label||data.accounts.find(a=>a.id===c.account_id)?.label;
  const provider=c.route==='account'?'官方账号':(apiVendors[connectionProvider(c)]||connectionProvider(c))+' API';
  const endpoint=releases.find(r=>r.id===c.release_id);
  return [provider,account,endpoint?.work_endpoint?endpointLabel(partner,endpoint):'',c.state==='DISABLED'?'已停用':''].filter(Boolean).join(' · ');
 }
 function selectVersionConnection(c?:PartnerConnection){
  setReleaseId('');setNotice('');setError('');setVersionConnectionId(c?.id||'');
  if(!c)return;
  setVersionMethod(c.route);
  if(c.route==='api'){setApiProviderId(connectionProvider(c));setApiAccountId(c.account_id);}
  else setAccountId(c.account_id);
 }
 async function useRelease(target:PartnerRelease){
  const c=versionConnection;
  if(installBlocked||pendingRuns.length||!c||c.state==='DISABLED'||c.release_id===target.id||
   versionSource?.work_endpoint!==target.work_endpoint||!usable(target)||
   (c.route==='api'&&!allowsApi(target,connectionProvider(c))))return;
  const saved=await updateSaved(c,c.model,target.id);
  if(saved&&mounted.current){setReleaseId('');setVersionConnectionId(saved.connection_id||c.id);}
 }
 function configureRelease(target:PartnerRelease){
  setReleaseId(target.id);
  const route=versionConnection?.route||method;
  if(route==='api'&&!allowsApi(target,selectedApiProvider)&&target.api_provider_allowlist?.length)setApiProviderId(target.api_provider_allowlist[0]);
  window.location.hash=partnerRoute(id,route==='api'&&target.api_provider_allowlist?.length===0?'account':route);
 }
 const defaultsConnection=rowsForPartner.find(c=>c.id===defaultsConnectionId)||rowsForPartner.find(c=>c.available)||rowsForPartner[0];
 const modelDefaults=(row?:Pick<TurnConnection,'id'>,scope:ModelScope='work')=><ModelDefaults connection={modelConnections.find(c=>c.id===row?.id)} scope={scope} disabled={blocked} save={(model,effort,work_access,confirm_full_access)=>{const current=modelConnections.find(c=>c.id===row?.id);if(current)void perform('resource.partner-defaults',{connection_id:current.id,connection_revision:String(current.revision),scope,model,effort,...(scope==='work'?{work_access,confirm_full_access}:{})},'默认配置已保存。');}}/>;
 const readyForWork=!readError&&!catalogUnavailable&&modelConnections.some(row=>row.available&&installed.has(row.partner_id));
 useEffect(()=>{onReady?.(readyForWork);},[readyForWork,onReady]);
  const setupControl=(!release&&!unsupported(partner?.account_support))&&
   <div className="wd-partners-install-callout">
    <p className="wd-partners-note">{ready.length?'请选择此伙伴的工作端版本。':`请先安装 ${endpointLabel(partner)}。`}</p>
    <Button type="button" variant="outline" onClick={showVersions}>选择版本</Button>
   </div>;
  const accountAvailable=rowsForPartner.some(row=>row.id===accountConnection?.id&&row.available);
  const apiAvailable=rowsForPartner.some(row=>row.id===apiConnection?.id&&row.available);
  const officialPanel=()=>(<Panel title="官方账号" plain>
     {dedicated&&<div className="wd-partners-method-heading"><div><h2>登录官方账号</h2><p>在 {partner?.name} 的官方页面完成授权，返回 Workdesk 查看状态。</p></div>{accountAvailable&&<Status state="CONNECTED" text="已连接"/>}</div>}
    <div className="wd-partners-fields">{official.length>0&&<label>账号<NativeSelect aria-label="官方账号" value={account?.id||''} disabled={blocked} onChange={event=>setAccountId(event.currentTarget.value)}>{official.map(a=><option key={a.id} value={a.id}>{a.label}</option>)}</NativeSelect></label>}
    {id==='glm'&&<label>站点<NativeSelect aria-label="官方账号站点" value={authOptions.provider} disabled={blocked||active} onChange={event=>setSite(event.currentTarget.value)}><option value="bigmodel">智谱</option><option value="zai">Z.AI</option></NativeSelect></label>}
    {id==='kimi'&&<label>站点<NativeSelect aria-label="官方账号站点" value={authOptions.region} disabled={blocked||active} onChange={event=>setSite(event.currentTarget.value)}><option value="global">Kimi 国际</option><option value="mainland-cn">Kimi 中国</option></NativeSelect></label>}</div>
    <div className="wd-partners-account-status">{account&&<Status state={auth} text={auth==='UNKNOWN'?'无登录状态记录':undefined}/>}{loginProgress&&<span className="wd-partners-note" role="status">{loginProgress}</span>}</div>
    {['FAILED','FAILED_NO_SEND','ERROR'].includes(loginState||'')&&<p className="wd-partners-error" role="alert">{loginErrorText(id,loginRun?.error)}</p>}
     {unsupported(partner?.account_support)?<p className="wd-partners-note">官方暂不支持此登录方式。</p>:<div className="wd-partners-actions">{(unknown(loginState)||!loginUrl||terminal(loginState))&&<Button variant={!active?'default':'outline'} disabled={blocked||startingLogin||(!release&&!active&&!unknown(loginState))} onClick={()=>void startLogin()}>{startingLogin?'正在准备登录…':unknown(loginState)?'核对原登录':active?'查看登录进度':mode==='work'?(auth==='AUTHENTICATED'?'重新登录 Work 账号':'前往官方登录'):(auth==='AUTHENTICATED'?'重新登录':'登录官方账号')}</Button>}{account&&<Button variant="outline" disabled={blocked||!release} onClick={()=>void perform('account.inspect',{account_id:account.id,release_id:release?.id},'已提交官方状态核对。')}>{id==='deepseek'?'核对状态与模型目录':'核对状态'}</Button>}{active&&loginRun&&<Button variant="outline" disabled={blocked||cancellingLogin||confirmingLogin} onClick={()=>void perform('partner.stop',{run_id:loginRun.id},'')}>取消登录</Button>}</div>}
     {dedicated?setupControl:!release&&!unsupported(partner?.account_support)&&<p className="wd-partners-note">{ready.length?'请在工作端管理中选择使用版本。':'请先安装工作端。'}</p>}
    {unknown(loginState)&&loginRun?.local_exit_confirmed===true&&<div className="wd-partners-login-close">{closingLogin===loginRun.id?<div role="group" aria-label="确认结束本次登录"><p className="wd-partners-note">结束本机登录追踪后，账号和登录记录仍保留。请在官方账号中核对本次授权结果。</p><div className="wd-partners-actions"><Button variant="outline" disabled={busy} onClick={()=>setClosingLogin(null)}>继续保留</Button><Button variant="outline" disabled={busy} onClick={()=>void perform('partner.reconcile',{run_id:loginRun.id,resolution:'close_local_tracking'},'本次登录追踪已结束。').then(value=>{if(value)setClosingLogin(null);})}>确认结束登录</Button></div></div>:<Button variant="outline" disabled={busy} onClick={()=>setClosingLogin(loginRun.id)}>结束本次登录</Button>}</div>}
    {loginUrl&&!terminal(loginState)&&<OfficialLoginLink key={account?.id+':'+loginRun?.id} provider={id} identity={account?.id+':'+loginRun?.id} url={loginUrl}/>}
    {code&&!terminal(loginState)&&<p className="wd-partners-device-code">设备码：<strong>{code}</strong></p>}
    {canContinueLogin&&loginInstructions&&<p className="wd-partners-note">{loginInstructions}</p>}
    {requests.map(request=>{const sensitive=request.sensitive===true||request.input_type==='password',choices=Array.isArray(request.options)?request.options.filter((v):v is {value:string;label:string}=>!!v&&typeof v==='object'&&typeof v.value==='string'&&typeof v.label==='string'):[];return <form key={request.id} className="wd-partners-auth-input" onSubmit={event=>{event.preventDefault();const value=reply[request.id]?.trim();if(!value||!loginRun)return;setReply(prior=>({...prior,[request.id]:''}));void perform(sensitive?'account.login-input':'partner.input',{run_id:loginRun.id,request_id:request.id,text:value},'授权信息已发送。');}}><label>{sensitive?'官方授权码':choices.length?'登录方式':'官方要求的补充信息'}{choices.length?<NativeSelect aria-label="官方登录方式" value={reply[request.id]||''} disabled={blocked} onChange={event=>{const value=event.currentTarget.value;setReply(prior=>({...prior,[request.id]:value}));}}><option value="">请选择</option>{choices.map(choice=><option value={choice.value} key={choice.value}>{choice.label}</option>)}</NativeSelect>:<Input aria-label={sensitive?'官方授权码':'官方补充信息'} type={sensitive?'password':'text'} autoComplete="off" spellCheck={false} value={reply[request.id]||''} disabled={blocked} onChange={event=>{const value=event.currentTarget.value;setReply(prior=>({...prior,[request.id]:value}));}}/>}</label><Button type="submit" variant="outline" disabled={blocked||!reply[request.id]?.trim()}>提交</Button></form>;})}
     {!active&&!unsupported(partner?.account_support)&&<details className="wd-partners-secondary"><summary>添加账号</summary><form className="wd-partners-add-account" onSubmit={event=>{event.preventDefault();if(newLabel.trim())void perform('account.create',{partner_id:id,label:newLabel.trim(),kind:'official_login',...(release?{release_id:release.id}:{}),auth_options:authOptions},'账号已添加。').then(value=>{if(value?.account_id){setAccountId(value.account_id);setNewLabel('');}});}}><label>账号名称<Input aria-label="新账号名称" value={newLabel} onChange={event=>setNewLabel(event.currentTarget.value)} disabled={blocked}/></label><Button type="submit" variant="outline" disabled={blocked||!newLabel.trim()}>添加</Button></form></details>}
    {mode==='work'&&modelDefaults(accountConnection)}
   </Panel>);
  const feedback=<>
  {(readError||catalogUnavailable)&&<div role="alert" className="wd-partners-uncertain">
   {readError||'连接目录读取失败。'}{loaded&&' 请核对状态，部分信息可能仍是上次的结果。'}
   <Button variant="outline" disabled={busy} onClick={()=>void refresh()}>重新读取伙伴</Button>
  </div>}
  {busy&&!notice&&!error&&<p role="status" className="wd-partners-note">正在处理，请稍候…</p>}
  {notice&&<p role="status" className="wd-partners-feedback">{notice}</p>}{error&&<p role="alert" className="wd-partners-error">{error}<CreditIssueLinks message={error}/></p>}
  {uncertain.length>0&&<div className="wd-partners-uncertain" role="alert"><p>有操作回执待核对。</p>{uncertain.map(item=><Button key={item.id} variant="outline" disabled={busy} onClick={()=>void receipt(item.id)}>核对原操作 · {item.id.slice(0,8)}</Button>)}</div>}
   {!loaded&&!error&&!readError&&<p role="status">正在读取账号…</p>}
  </>;
  const apiStep=apiSupported&&!release?'可先设置密钥，选好工作端版本后即可启用连接。':'';
  const apiPanel=()=> <Panel title="Work API" plain>
   {dedicated&&<div className="wd-partners-method-heading"><div><h2>连接 API</h2>{release&&<p>{endpointLabel(partner,release)} · {release.version}</p>}</div>{apiAvailable&&<Status state={apiConnection?.state} text={apiConnection?.state==='VERIFIED'?'已连接':'已配置'}/>}</div>}
   {dedicated&&!release&&<div className="wd-partners-install-callout">
    <p className="wd-partners-note">{ready.length?'尚未选择工作端版本。':'尚无可用的工作端版本。'}</p>
    <Button type="button" variant="outline" onClick={showVersions}>{ready.length?'选择版本':'安装与版本管理'}</Button>
   </div>}
   <div className="wd-partners-api-form">
    <label>{dedicated?'API 服务':'大模型 API'}<NativeSelect aria-label={dedicated?'API 服务':'大模型 API'} value={selectedApiProvider} disabled={blocked||!apiProviders.length} onChange={event=>{setNotice('');setError('');setApiProviderId(event.currentTarget.value);}}>{!apiProviders.length&&<option value="">API 列表暂不可用</option>}{apiProviders.map(provider=><option key={provider.id} value={provider.id} disabled={provider.compatibility[id]?.state!=='supported'||!allowsApi(release,provider.id)}>{apiVendors[provider.id]||provider.name}</option>)}</NativeSelect></label>
    {!apiSupported&&<p className="wd-partners-note">{permittedApiNames?.length===0?`${endpointLabel(partner,release)} 使用官方账号连接。`:permittedApiNames?.length?`${endpointLabel(partner,release)} 支持 ${permittedApiNames.join('、')}。`:compatibility?.reason||'当前工作端不支持所选 API。'}</p>}
    {apiSupported&&<ApiKeyPicker key={id+':'+selectedApiProvider} accountId={api?.id} provider={selectedApiProvider}
     disabled={blocked} canSaveCurrent={!!release&&(!apiConnection||apiConnection.state==='DISABLED')}
     onBind={bindApiKey} onBusy={apiBusy} onRefresh={refreshApi} refreshRevision={keyRefresh+refreshRevision}/>}
    {dedicated&&apiSupported&&!api&&<label>连接名称（选填）<Input aria-label="连接名称" value={apiLabel} maxLength={100} placeholder={`${partner?.name} · ${apiProvider?.name}`} disabled={blocked} onChange={event=>setApiLabel(event.currentTarget.value)}/></label>}
    {dedicated&&apiStep&&<p className="wd-partners-note" role="status">{apiStep}</p>}
    <div className="wd-partners-api-footer"><Status state={apiConnection?.state==='VERIFIED'&&apiAvailable?'VERIFIED':api?.key_ready?'SAVED_UNVERIFIED':'UNKNOWN'} text={apiConnection?.state==='VERIFIED'&&apiAvailable?'已连接':api?.key_ready?'Key 已保存':'未设置 Key'}/>
     {dedicated&&<Button type="button" variant="outline" disabled={blocked} onClick={()=>{setKeyRefresh(value=>value+1);void refresh();}}><RefreshCw size={14}/>刷新状态</Button>}
    </div>
   </div>

   {mode==='api'&&modelDefaults(apiConnection)}
  </Panel>;
  // Restore this exact saved route. The provider chosen on the API form may be different.
  function updateSaved(c:PartnerConnection,model=c.model,release_id=c.release_id){
   const {id,revision,partner_id,account_id,route,options}=c;
   const provider=connectionProvider(c);
   return perform('connection.save',{id,revision,partner_id,release_id,account_id,route,model,options:options||{},
    ...(route==='api'?{api_provider:provider,driver_provider:provider}:{})},c.state==='DISABLED'?'已启用连接。':release_id!==c.release_id?'已切换工作端版本。':'连接型号已保存。');
  }
  function management(){
   return <div className="wd-partners-panel-body wd-partners-manage">
    {(detailRoutes.length>1||summary.preferred)&&<div className="wd-partners-preference">
     <label className="wd-partners-preferred-label"><strong>默认连接</strong><NativeSelect size="sm" aria-label="默认连接" value={summary.preferred||''} disabled={blocked||catalogUnavailable}
      onChange={event=>void perform('connection.preferred-route',{partner_id:id,route:event.currentTarget.value},'默认连接已保存。')}>
      <option value="">自动选择</option>
      {summary.routes.map(route=><option key={route.method} value={route.method} disabled={!route.available&&!route.preferred}>{connectionMethodLabels[route.method]}{!route.available?' · 暂不可用':''}</option>)}
     </NativeSelect></label>
     {summary.routes.some(route=>route.preferred&&!route.available)&&<p className="wd-partners-note" role="status">默认连接暂不可用，请恢复连接或选择其他方式。</p>}
    </div>}
    {!managed.length&&<p className="wd-partners-note">尚未配置连接。请前往「官方账号」登录，或在「API」中绑定密钥。</p>}
    {managed.map(c=>{
     const row=rowsForPartner.find(r=>r.id===c.id);
     const candidate=data.accounts.find(a=>a.id===c.account_id);
     const version=releases.find(r=>r.id===c.release_id);
     const disabled=c.state==='DISABLED',open=editing===c.id;
     const label=c.route==='account'?'官方账号':(apiProviders.find(p=>p.id===connectionProvider(c))?.name||connectionProvider(c))+' API';
     const status=disabled?'已停用':row?.available?(c.route==='api'&&c.state!=='VERIFIED'?'已配置':'已连接'):'暂不可用';
     const model=row?.model||c.model;
     const canEnable=version&&usable(version)&&candidate&&candidate.state!=='DISCONNECTED'&&(c.route==='account'||candidate.key_ready);
     return <div key={c.id} className="wd-partners-managed">
      <div className="wd-partners-release">
       <div><div className="wd-partners-release-title"><strong>{label}</strong><Status state={disabled?'DISABLED':row?.available?'CONNECTED':undefined} text={status}/></div>
        <p className="wd-partners-note">{[row?.account_label||candidate?.label,model,version?.version].filter(Boolean).join(' · ')}</p>
        {version?.state==='DISABLED'?<a className="wd-partners-back" href={partnerRoute(id)+'/versions'}>前往启用工作端</a>:
         !disabled&&!row?.available&&<p className="wd-partners-note">{row?.reason}</p>}
       </div>
       <div className="wd-partners-actions">
        {row?.available&&!disabled&&<Button variant="outline" aria-expanded={open} disabled={blocked||catalogUnavailable}
          onClick={()=>{setEditing(open?'':c.id);setApiModel('');setNotice('');setModelScope('chat');}}>型号设置</Button>}
        {(!row?.available&&!disabled||disabled&&!canEnable)&&version?.state!=='DISABLED'&&
         <a className="wd-partners-back" href={partnerRoute(id,c.route)} onClick={()=>{
          setReleaseId(c.release_id);if(c.route==='api'){setApiProviderId(connectionProvider(c));setApiAccountId(c.account_id);}else setAccountId(c.account_id);
         }}>重新连接</a>}
        {disabled?canEnable&&<Button variant="outline" disabled={blocked} onClick={()=>void updateSaved(c)}>启用</Button>:
         <Button variant="outline" disabled={blocked} onClick={()=>void perform('connection.disable',{connection_id:c.id,revision:c.revision},'已停用此连接。')}>停用</Button>}
       </div>
      </div>
      {open&&row?.available&&!disabled&&<div className="wd-partners-config">
       <div className="wd-partners-config-title">
        <div className="wd-partners-filter" role="group" aria-label="默认配置范围">{(['chat','work'] as const).map(scope=><button key={scope} type="button" aria-pressed={modelScope===scope} onClick={()=>setModelScope(scope)}>{scope==='chat'?'Chat 默认':'Work 默认'}</button>)}</div>
        <ConnectionCatalogStatus connection={c}/>
       </div>
       {modelDefaults(row,modelScope)}
       {c.route==='api'&&<details className="wd-partners-secondary"><summary>自定义 API 型号</summary>
        <form onSubmit={event=>{event.preventDefault();if(!blocked&&apiModel.trim()&&apiModel.trim()!==c.model)void updateSaved(c,apiModel.trim());}}>
         <Input aria-label="连接模型" value={apiModel} maxLength={200} placeholder={c.model} disabled={blocked} onChange={event=>setApiModel(event.currentTarget.value)}/>
         <Button variant="outline" disabled={blocked||!apiModel.trim()||apiModel.trim()===c.model}>保存连接型号</Button>
        </form></details>}
      </div>}
     </div>;
    })}
   </div>;
  }
  if(dedicated&&(!initialPartner||loaded&&!partner))return <PartnerDirectory data={data} catalog={modelConnections} loaded={loaded} refresh={()=>void refresh()} feedback={feedback}
   adding={initialPartner==='add'} missing={!!initialPartner&&initialPartner!=='add'} failed={!!error}/>;
  if(!settingsPage&&loaded&&!partner)return <div className="wd-connect-form wd-partners-embedded" data-partners-panel>
   {feedback}<p className="wd-partners-note">还没有安装伙伴。</p>
   <Button asChild variant="outline"><a href={partnerRoute('add')}><Plus size={15}/>新增伙伴</a></Button>
  </div>;
  if(mode==='defaults'&&loaded&&!partner)return <div className="wd-partners" data-partners-panel><p>尚未安装此伙伴。</p><a href={partnerRoute('add')}>新增伙伴</a></div>;
  if(dedicated&&!partner)return <div className="wd-partners wd-partners-detail" data-partners-panel>{feedback}<div className="wd-partners-actions">
   {error&&<Button variant="outline" onClick={()=>void refresh()}><RefreshCw size={14}/>重新读取伙伴</Button>}
   <a className="wd-partners-back" href={partnerRoute()}><ArrowLeft size={15}/>切换伙伴</a>
  </div></div>;

  return <div className={settingsPage?'wd-partners'+(dedicated?' wd-partners-detail':''):'wd-connect-form wd-partners-embedded'} data-partners-panel>
   {dedicated&&partner?<header className="wd-partners-heading wd-partners-detail-heading">
    <span className="wd-partners-avatar"><WorkspaceAvatar provider={id}/></span>
     <h1>{partner.name}</h1>
    <a className="wd-partners-back" href={partnerRoute()}><ArrowLeft size={15}/>切换伙伴</a>
   </header>:<div className="wd-settings-section-header wd-partners-toolbar"><label className="wd-partners-endpoint">{settingsPage?'官方工作端':'工作端'}<NativeSelect aria-label={settingsPage?'官方工作端':'工作端'} value={id} disabled={busy||savingApi||pickingBundle||!loaded} onChange={event=>{setPartnerId(event.currentTarget.value);setDefaultsConnectionId('');setApiProviderId('');}}>{selectable.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</NativeSelect></label>
    {!settingsPage&&loaded&&selectable.length<data.partners.length&&<a className="wd-partners-back" href={partnerRoute('add')}><Plus size={15}/>新增伙伴</a>}
    {settingsPage&&<Button variant="outline" className="wd-settings-button" disabled={busy} onClick={()=>void refresh()}><RefreshCw size={14}/>刷新状态</Button>}</div>}
   {feedback}
  {partner&&mode==='defaults'&&<Panel title={partner.name+' 默认设置'}>
    {catalogUnavailable?<p role="alert">模型目录读取失败，请刷新状态。</p>:<>
      <div className="wd-partners-filter" role="group" aria-label="默认配置范围">{(['chat','work'] as const).map(scope=><button key={scope} type="button" aria-pressed={modelScope===scope} onClick={()=>setModelScope(scope)}>{scope==='chat'?'Chat 默认':'Work 默认'}</button>)}</div>
      <label>工作连接<NativeSelect aria-label="工作连接" value={defaultsConnection?.id||''} disabled={blocked||!rowsForPartner.length} onChange={event=>{setDefaultsConnectionId(event.currentTarget.value);setNotice('');}}>
        {!rowsForPartner.length&&<option value="">尚未配置工作连接</option>}
        {rowsForPartner.map(c=><option key={c.id} value={c.id}>{connectionName(c)}{rowsForPartner.some(other=>other!==c&&connectionName(other)===connectionName(c))?' · '+c.id.slice(-8):''}{!c.available?' · 暂不可用':''}</option>)}
      </NativeSelect></label>
      {modelDefaults(defaultsConnection,modelScope)}
      {defaultsConnection?.available&&<a className="wd-partners-back" href={partnerRoute(id)}>管理工作连接</a>}
      {!defaultsConnection?.available&&<p className="wd-partners-note">{defaultsConnection?.reason||'连接后可读取此工作端支持的型号与思考强度。'} <a href={partnerRoute(id)}>管理工作连接</a></p>}
    </>}
  </Panel>}
  {partner&&mode!=='defaults'&&<>
    {dedicated&&<nav className="wd-partners-methods" aria-label="伙伴设置">
     {installed.has(id)&&<>
      <a href={partnerRoute(id)} aria-current={panel==='connection'&&!initialMethod?'page':undefined}><Settings2 size={15}/>连接管理</a>
      <a href={partnerRoute(id,'account')} aria-current={panel==='connection'&&initialMethod==='account'?'page':undefined}><UserRound size={15}/>官方账号</a>
      <a href={partnerRoute(id,'api')} aria-current={panel==='connection'&&initialMethod==='api'?'page':undefined}><KeyRound size={15}/>API</a>
     </>}
     <a href={partnerRoute(id)+'/versions'} onClick={()=>{if(panel!=='versions'){setVersionMethod(initialMethod);setVersionConnectionId('');}}} aria-current={panel==='versions'?'page':undefined}>安装与本地版本</a>
     <a href={partnerRoute(id)+'/history'} aria-current={panel==='history'?'page':undefined}>连接记录</a>
    </nav>}
    {!dedicated?(mode==='work'?officialPanel():apiPanel()):panel==='connection'&&
     <Card className="wd-settings-card wd-partners-sheet gap-0 py-0 shadow-none">
      {initialMethod==='api'?apiPanel():initialMethod==='account'?officialPanel():management()}
     </Card>}
    {dedicated&&panel==='history'&&<ConnectionHistory id={id} name={partner.name} data={data}/>}
    {dedicated&&panel==='versions'&&<section className="wd-partners-management wd-partners-sheet"><div className="wd-partners-management-body">
     <div tabIndex={-1} className="wd-partners-release"><div><strong>{endpointLabel(partner)}</strong><p className="wd-partners-note">{installed.has(id)?'已安装工作端':'尚未安装'}</p></div>
    <div className="wd-partners-actions" role="group" aria-label="工作端安装来源">
     {installed.has(id)?<a className="wd-partners-back" href={'#maintenance/updates/'+encodeURIComponent(id)}>选择更新版本</a>:
      <Button variant="outline" disabled={installBlocked} onClick={()=>void installComponent(false)}>联网安装</Button>}
     <Button variant="outline" disabled={installBlocked} onClick={()=>void installComponent(true)}>{pickingBundle?'正在选择补充包…':'导入本地补充包'}</Button>
    </div></div>
    {managed.length>1&&<label className="wd-partners-preferred-label wd-partners-version-choice">切换版本的连接
     <NativeSelect size="sm" aria-label="切换版本的连接" disabled={blocked} value={versionConnection?.id||''} onChange={e=>selectVersionConnection(managed.find(c=>c.id===e.currentTarget.value))}>
      {!versionConnection&&<option value="">{connectionMethodLabels[method]} · 尚未绑定</option>}
      {managed.map(c=><option value={c.id} key={c.id}>{versionLabel(c)}</option>)}
     </NativeSelect></label>}
    {managed.length===1&&versionConnection&&<p className="wd-partners-note">{versionLabel(versionConnection)}</p>}
    {releases.map(target=>{
     const reason=removalReason(target);
     const boundHere=versionConnection?.release_id===target.id;
     const disabled=versionConnection?.state==='DISABLED';
     const sameEndpoint=versionSource?.work_endpoint===target.work_endpoint;
     const incompatible=versionConnection?.route==='api'&&!allowsApi(target,connectionProvider(versionConnection));
     const configure=!versionConnection||!sameEndpoint||!versionAccount||versionAccount.state==='DISCONNECTED'||
      versionConnection.route==='api'&&!versionAccount.key_ready;
     return <div key={target.id} className="wd-partners-release">
      <div><strong>{endpointLabel(partner,target)} {target.version}</strong> <Status state={target.state}/>
       {boundHere&&<p className="wd-partners-note">{disabled?'连接已停用':versionRow?.available&&usable(target)?'当前使用':'已绑定 · '+(versionRow?.reason||'可用性待核对')}</p>}
       {reason&&<p className="wd-partners-note">{reason}</p>}
       {incompatible&&!boundHere&&usable(target)&&<p className="wd-partners-note">此版本不支持所选 API。</p>}
      </div>
      <div className="wd-partners-actions">
       {usable(target)&&!boundHere&&!incompatible&&!disabled&&(configure?
        <Button variant="outline" disabled={installBlocked} onClick={()=>configureRelease(target)}>设置此版本</Button>:
        <Button variant="outline" disabled={installBlocked||pendingRuns.length>0||catalogUnavailable} onClick={()=>void useRelease(target)}>使用此版本</Button>)}
       {usable(target)&&boundHere&&disabled&&<a className="wd-partners-back" href={partnerRoute(id)}>管理连接</a>}
       {target.state==='DISABLED'?<Button variant="outline" disabled={installBlocked} onClick={()=>void perform('component.enable',{release_id:target.id},'已启用工作端。')}>启用</Button>:
        <Button variant="outline" disabled={installBlocked||!usable(target)} onClick={()=>void perform('component.disable',{release_id:target.id},'已停用工作端。')}>停用</Button>}
       <Button variant="outline" disabled={installBlocked||!!reason||target.managed===false} onClick={()=>confirmRemoval(target)}>卸载</Button>
      </div>
     </div>;
    })}
    {remove&&<div className="wd-partners-confirm" role="group" aria-label="确认卸载组件">
     <strong>卸载 {partner.name} {remove.target.version}？</strong>
     <p>{Object.keys(remove.connections).length>0?'卸载成功后将停用使用此版本的 '+Object.keys(remove.connections).length+' 条连接。':'仅移除此版本的程序。'}项目、成果、账号与会话记录保留。恢复时可能需要重新下载此版本。</p>
     <div className="wd-partners-actions">
      <Button variant="outline" disabled={blocked} onClick={()=>setRemove(null)}>保留</Button>
      <Button variant="destructive" disabled={installBlocked||!!removalReason(remove.target)} onClick={()=>void removeRelease(remove)}>确认卸载</Button>
     </div>
    </div>}
    {installationNotices.map(op=><div key={op.id} className="wd-partners-operation">
     {installing(op)&&activeOperation(op.state)?<InstallProgress op={op} name={partner.name}/>:<Status state={op.state} text={op.kind==='component.remove'&&!unknown(op.state)?'正在卸载…':undefined}/>}
     {unknown(op.state)&&<Button variant="outline" disabled={busy} onClick={()=>void perform('component.reconcile',{operation_id:op.id},'已核对组件操作。')}>{op.kind==='component.remove'?'核对卸载结果':'核对安装结果'}</Button>}
     {op.error&&<p className="wd-partners-error">{op.error}</p>}
    </div>)}
   </div></section>}
  </>}
 </div>;
}
