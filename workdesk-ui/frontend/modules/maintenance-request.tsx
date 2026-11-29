import {useEffect,useState} from 'react';
import {coreClient as core} from '../core/client';
type Row={id:string;request:string;state:string;base:string;draft:string;candidate:string;digest:string;files:string;patch:string};
export function MaintenancePanel({request}:{request:string}){
 const [sources,S]=useState<{id:string;name:string;root:string}[]>([]),[source,U]=useState(''),[release,L]=useState(false);
 useEffect(()=>{let live=true;async function get(){const instance=await core.request<{channel:string}>('v1/instance');if(!live)return;L(instance.channel==='release');if(instance.channel==='release'){
  let cursor='';const rows=[];do{const v=await core.request<{projects:{id:string;name:string;root:string}[];has_more:boolean;cursor:string}>('v2/projects?limit=200&cursor='+cursor);rows.push(...v.projects);cursor=v.has_more?v.cursor:'';}while(live&&cursor);if(live)S(rows);}}
 get().catch(e=>{if(live)M(String(e));});return ()=>{live=false;};},[]);
 const [row,R]=useState<Row>(),[busy,B]=useState(false),[msg,M]=useState(''),[identity,I]=useState('');
 async function read(id:string){const v=await core.request<Row>('v2/maintenance-request?id='+encodeURIComponent(id));R(v);I(v.id);localStorage.setItem('workdesk.lastMaintenance',v.id);}
 useEffect(()=>{const id=localStorage.getItem('workdesk.lastMaintenance');if(id)read(id).catch(e=>M(String(e)));},[]);
 async function act(kind:string){B(true);try{const r=await core.command<{request_id:string}>('maintenance.'+kind,kind==='prepare'?{request,source_project_id:source}:{request_id:row?.id,digest:row?.digest});await read(r.receipt.request_id);M('已记录操作 '+r.command_id);}catch(e){M(String(e));}finally{B(false);}}
 async function draft(){if(!row)return;B(true);try{const r=await core.command<{project_id:string}>('project.create',{name:'Workdesk 维护 '+row.id.slice(0,8),root:row.draft,scene:'development',create_directory:false});
  sessionStorage.setItem('workdesk:explicit-development-request',JSON.stringify({project_id:r.receipt.project_id,text:row.request+'\n在本维护副本完成改动、运行与改动相称的检查，交付差异及结果。请暂存拟交付的新文件。'}));location.hash='#work/development-request';
 }catch(e){M(String(e));}finally{B(false);}}
 return <details><summary>Workdesk 自身维护</summary><p>从开发源码当前提交建立编辑副本及审阅候选，填写的开发要求会随原请求保存。</p>
  {release&&<label>安装版对应源码项目<select value={source} onChange={e=>U(e.target.value)}><option value="">选择已登记的源码副本</option>{sources.map(p=><option key={p.id} value={p.id}>{p.name} · {p.root}</option>)}</select></label>}
 <button onClick={()=>act('prepare')} disabled={busy||!request.trim()||(release&&!source)}>按以上要求建立维护副本</button>
 <label>查回请求<input value={identity} onChange={e=>I(e.target.value)}/></label><button disabled={busy||!identity} onClick={()=>read(identity).catch(e=>M(String(e)))}>打开原请求</button>
 {row&&<section><p>{row.request}</p><p>基线 {row.base} · 状态 {row.state}</p><p>编辑位置 {row.draft}</p><p>审阅候选 {row.candidate}</p>
 <button disabled={busy||row.state==='APPLIED'} onClick={draft}>在编辑副本创建 Work 草稿</button>
 <button disabled={busy||row.state==='APPLIED'} onClick={()=>act('review')}>检查改动与候选兼容性</button>
 {row.patch&&<details open><summary>补丁 {row.digest}</summary><pre>{row.files}</pre><pre>{row.patch}</pre></details>}
 <button disabled={busy||!['REVIEWED','REVERTED'].includes(row.state)} onClick={()=>act('apply')}>将已审阅补丁应用到候选</button>
 <button disabled={busy||row.state!=='APPLIED'} onClick={()=>act('undo')}>从候选撤回此补丁</button><p>个人工具配置可在上方直接导入候选中的 workdesk-ui-kit.json，预览后应用，恢复原修订即可撤回。Go、TypeScript 或 Python 源码改动须从候选构建程序包，再从更新入口安装并按原版本恢复。</p></section>}
 <p role="status">{msg}</p></details>;
}
