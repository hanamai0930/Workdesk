import {useEffect,useState} from 'react';
import {coreClient as core,CoreRequestError} from '../core/client';
function maintenanceMessage(error:unknown) {
 if(error instanceof CoreRequestError && error.message==='维护请求无效')
  return '找不到这条维护请求。请核对请求编号，并确认使用的是创建请求时的资料库。';
 return error instanceof Error && !(error instanceof TypeError) ? error.message : '无法读取维护请求，请检查本地服务后重试。';
}
type Row={id:string;request:string;state:string;base:string;draft:string;candidate:string;digest:string;files:string;patch:string};
export function MaintenancePanel({request}:{request:string}){
 const [sources,S]=useState<{id:string;name:string;root:string}[]>([]),[source,U]=useState(''),[release,L]=useState(false);
 useEffect(()=>{let live=true;async function get(){const instance=await core.request<{channel:string}>('v1/instance');if(!live)return;L(instance.channel==='release');if(request&&instance.channel==='release'){
  let cursor='';const rows=[];do{const v=await core.request<{projects:{id:string;name:string;root:string}[];has_more:boolean;cursor:string}>('v2/projects?limit=200&cursor='+cursor);rows.push(...v.projects);cursor=v.has_more?v.cursor:'';}while(live&&cursor);if(live)S(rows);}}
 get().catch(e=>{if(live)M(String(e));});return ()=>{live=false;};},[]);
 const [row,R]=useState<Row>(),[busy,B]=useState(false),[msg,M]=useState(''),[identity,I]=useState('');
 async function read(id:string){const v=await core.request<Row>('v2/maintenance-request?id='+encodeURIComponent(id.trim()));R(v);I(v.id);M('');localStorage.setItem('workdesk.lastMaintenance',v.id);}
 async function openRequest(id:string){B(true);M('');R(undefined);try{await read(id);}catch(e){M(maintenanceMessage(e));}finally{B(false);}}
 useEffect(()=>{const id=localStorage.getItem('workdesk.lastMaintenance');if(id)void openRequest(id);},[]);
 async function act(kind:string){B(true);try{const r=await core.command<{request_id:string}>('maintenance.'+kind,kind==='prepare'?{request,source_project_id:source}:{request_id:row?.id,digest:row?.digest});await read(r.receipt.request_id);M('已记录操作 '+r.command_id);}catch(e){M(String(e));}finally{B(false);}}
 async function draft(){if(!row)return;B(true);try{const r=await core.command<{project_id:string}>('project.create',{name:'Workdesk 维护 '+row.id.slice(0,8),root:row.draft,scene:'development',create_directory:false});
  sessionStorage.setItem('workdesk:explicit-development-request',JSON.stringify({project_id:r.receipt.project_id,text:row.request+'\n在本维护副本完成改动、运行与改动相称的检查，交付差异及结果。请暂存拟交付的新文件。'}));location.hash='#work/development-request';
 }catch(e){M(String(e));}finally{B(false);}}
 return <details className="wd-kit-maintenance"><summary>历史维护副本</summary>{request&&<><p>按消息要求创建编辑副本，审阅差异后可应用到候选副本。</p>
  {release&&<label>安装版对应源码项目<select value={source} onChange={e=>U(e.target.value)}><option value="">选择已登记的源码副本</option>{sources.map(p=><option key={p.id} value={p.id}>{p.name} · {p.root}</option>)}</select></label>}
 <button onClick={()=>act('prepare')} disabled={busy||!request.trim()||(release&&!source)}>建立维护副本</button></>}
 <details><summary>打开已有请求</summary><div className="wd-kit-fields"><label>请求编号<input value={identity} disabled={busy} onChange={e=>I(e.target.value)}/></label><button disabled={busy||!identity.trim()} onClick={()=>void openRequest(identity)}>打开原请求</button></div></details>
 {row&&<section><p>{row.request}</p><p>状态 · {({DRAFT:'等待编辑',REVIEWED:'可应用补丁',APPLIED:'已应用到候选',REVERTED:'已撤回'} as Record<string,string>)[row.state]||row.state}</p><details><summary>源码版本与工作位置</summary><dl><dt>基线提交</dt><dd>{row.base}</dd><dt>编辑副本</dt><dd>{row.draft}</dd><dt>候选副本</dt><dd>{row.candidate}</dd></dl></details>
 <div className="wd-kit-buttons"><button disabled={busy||row.state==='APPLIED'} onClick={draft}>在编辑副本创建 Work 草稿</button>
 <button disabled={busy||row.state==='APPLIED'} onClick={()=>act('review')}>检查改动与候选兼容性</button></div>
 {row.patch&&<details><summary>查看补丁与文件差异</summary><code>{row.digest}</code><pre>{row.files}</pre><pre>{row.patch}</pre></details>}
 <div className="wd-kit-buttons"><button disabled={busy||!['REVIEWED','REVERTED'].includes(row.state)} onClick={()=>act('apply')}>将已审阅补丁应用到候选</button>
 <button disabled={busy||row.state!=='APPLIED'} onClick={()=>act('undo')}>从候选撤回此补丁</button></div><details><summary>在个人实例中使用候选</summary><p>界面配置可在“配置包与恢复”中导入或撤回。源代码改动需从候选构建程序包，再通过更新入口安装。</p></details></section>}
 {msg&&<p role="status">{msg}</p>}</details>;
}
