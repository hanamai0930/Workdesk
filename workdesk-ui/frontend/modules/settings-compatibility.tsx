import {useState} from 'react';
import {coreClient as core} from '../core/client';
import {Button} from '../components/ui/button';

type Component={id:string;component_id:string;version:string;state:string;dependencies?:{id:string;version:string}[]};
type Run={id:string;partner_id:string;release_id?:string;parent_task_id?:string;state:string;mode?:string;error?:string};
type Operation={id:string;kind:string;partner_id:string;state:string;error?:string;created:number};
type Partners={partners:{id:string;name:string}[];components:Component[];connections:{id:string;release_id:string;revision:number;state:string}[];runs:Run[];operations:Operation[]};
type Target={partner_id:string;release_id:string;version:string;resume?:{method?:string};mcp?:{transports?:string[]}};
type Extension={id:string;name:string;revision:string;enabled:boolean;dependencies?:{kind:string;path?:string}[];servers?:Record<string,unknown>;kind?:string};
type Extensions={extensions:Extension[];capabilities:Extension[];versions:{owner:string;revision:string}[];partner_releases:Target[];checked_tools:Record<string,unknown[]>;runs:{id:string;extension:Extension;task_id?:string;state:string}[]};
type Job={id:string;state:string;task_id?:string;action?:string;tool_version?:string;command_id?:string;error?:string;summary?:string};
type Data={partners:Partners;extensions:Extensions;jobs:Job[];more:boolean};
const statusNames:Record<string,string>={READY:'可用',AVAILABLE:'可用',INSTALLED:'已安装',VERIFIED:'已连接',DISABLED:'已停用',REMOVED:'已卸载',QUARANTINED:'已隔离',QUEUED:'已排队',RUNNING:'运行中',COMPLETED:'已完成',SUCCEEDED:'已完成',FAILED:'失败',FAILED_NO_SEND:'发送失败',BLOCKED:'已阻止',ORPHANED_UNKNOWN:'运行中断，结果未知',UNKNOWN:'结果未知',STOP_UNKNOWN:'停止结果未知',WAITING_APPROVAL:'等待审批',STOPPED_RUNTIME:'已停止',STOP_REQUESTED:'正在停止'};
const status=(s:string)=>statusNames[s]||s;
const failed=(s:string)=>s.includes('FAILED')||s.includes('UNKNOWN')||s==='BLOCKED';
const task=(id:string)=>'#control/task/'+encodeURIComponent(id);
const role=(id:string)=>'#work/partners/run/'+encodeURIComponent(id);
const configured=(s:string)=>['AVAILABLE','READY','INSTALLED','VERIFIED'].includes(s);

export function CompatibilityReview(){
 const [data,setData]=useState<Data>();const [busy,setBusy]=useState(false);const [notice,setNotice]=useState('');
 const [detail,setDetail]=useState<Job>();const [target,setTarget]=useState<Target>();
 async function load(){
  const [partners,extensions,jobs]=await Promise.all([core.request<Partners>('v2/partners?view=settings'),core.request<Extensions>('v1/extensions'),core.request<{jobs:Job[];has_more:boolean}>('v2/jobs?limit=40')]);
  setData({partners,extensions,jobs:jobs.jobs,more:jobs.has_more});
 }
 async function act(fn:()=>Promise<void>){setBusy(true);setNotice('');try{await fn();}catch(e){setNotice(e instanceof Error?e.message:'核对未完成，请查看原回执。');}finally{setBusy(false);}}
 function command(kind:string,payload:object){
  return act(async()=>{const v=await core.command(kind,payload);setNotice('已登记原操作 '+(v.receipt?.operation_id||v.receipt?.run_id||v.command_id)+'，刷新可查看进展。');setTarget(undefined);await load();});
 }
 const ext=data?.extensions;
 return <section className="wd-settings-block wd-compatibility" aria-label="工作端与扩展兼容"><h3>工作端与扩展兼容</h3>
 <Button variant="outline" disabled={busy} onClick={()=>void act(load)}>{data?'刷新版本与最近运行':'核对版本与最近运行'}</Button>
 {notice&&<p role="status">{notice}</p>}
 {data&&ext&&<>
 <h4>工作端版本</h4>
 {data.partners.partners.map(partner=>{
  const releases=data.partners.components.filter(r=>r.component_id===partner.id);
  const targets=ext.partner_releases.filter(r=>r.partner_id===partner.id);
  const runs=data.partners.runs.filter(r=>r.partner_id===partner.id);
  return <details key={partner.id}><summary>{partner.name} · {releases.filter(r=>configured(r.state)).length} 个可用版本</summary>
   {targets.map(t=><div key={t.release_id}><p>官方版本 {t.version} · {t.resume?.method?'可接续原会话':'未登记会话接续方式'} · {t.mcp?.transports?.join(' / ')||'未登记 MCP 传输方式'}</p>
    {!releases.some(r=>r.id===t.release_id&&configured(r.state))&&<Button variant="outline" disabled={busy} onClick={()=>setTarget(t)}>准备 {t.version}</Button>}</div>)}
   {target?.partner_id===partner.id&&<div><p>将从官方来源准备 {partner.name} {target.version} ，安装前将核对版本标识。现有连接继续使用原版本。</p>
    <Button disabled={busy} onClick={()=>void command('component.prepare',{partner_id:partner.id,version:target.version,expected_release:target.release_id})}>确认联网准备</Button>
    <Button variant="outline" disabled={busy} onClick={()=>setTarget(undefined)}>取消</Button></div>}
   {releases.map(r=>{const bindings=data.partners.connections.filter(c=>c.release_id===r.id);
     return <div key={r.id}><p>本机 {r.version} · {status(r.state)} · {targets.some(t=>t.release_id===r.id)?'已收录':'能力目录未收录此版本'}</p>
      <p>依赖 {r.dependencies?.map(d=>d.id+' '+d.version).join('、')||'清单无附加依赖'} · {bindings.length} 条连接引用</p>
      {bindings.filter(c=>c.state!=='DISABLED').map(c=><Button key={c.id} variant="outline" disabled={busy} onClick={()=>void command('connection.inspect',{connection_id:c.id})}>检查连接 {c.id.slice(-8)} · r{c.revision}</Button>)}</div>;})}
   {runs.slice(0,8).map(r=><p key={r.id}><a href={role(r.id)}>原运行 {r.id.slice(-8)}</a> · {r.release_id||'未记录工作端版本'}{r.parent_task_id&&<> · <a href={task(r.parent_task_id)}>原任务</a></>}</p>)}
   {data.partners.operations.filter(o=>o.partner_id===partner.id).sort((a,b)=>b.created-a.created).slice(0,3).map(o=><p key={o.id}>{o.kind} · {status(o.state)} · {o.id.slice(-8)} {o.error}</p>)}
   <p><a href="#settings/accounts">管理连接与已安装版本</a></p>
  </details>;
 })}
 <h4>扩展与历史版本</h4>
 {[...ext.capabilities,...ext.extensions].map(e=>{const versions=ext.versions.filter(v=>v.owner===e.id&&v.revision!==e.revision);
  const isService=ext.extensions.some(x=>x.id===e.id);
  return <details key={e.id}><summary>{e.name} · {e.enabled?'已启用':'已停用'}</summary>
   <p>当前修订 <code>{e.revision}</code> · {isService?(Object.hasOwn(ext.checked_tools,e.id)?'连接检查通过':'暂无此版本的连接检查记录'):'已导入'}</p>
   <p>依赖 {isService?(e.dependencies||[]).map(d=>d.kind==='file'?d.path?.split(/[\\/]/).at(-1):d.kind).join('、')||'未声明依赖':Object.keys(e.servers||{}).join('、')||'未声明服务'}</p>
   {isService&&e.enabled&&<Button variant="outline" disabled={busy} onClick={()=>void command('extension.run',{id:e.id,revision:e.revision,operation:'check'})}>运行此修订的连接检查</Button>}
   {ext.runs.filter(r=>r.extension?.id===e.id).slice(0,5).map(r=><p key={r.id}>{status(r.state)} · 原修订 {r.extension.revision} {r.task_id&&<a href={task(r.task_id)}>原任务</a>}</p>)}
   <p>可恢复修订 {versions.map(v=>v.revision).join('、')||'暂无'}。在 <a href="#extensions">扩展管理</a> 选择具体历史修订，核对依赖后再启用。</p></details>;})}
 {!ext.capabilities.length&&!ext.extensions.length&&<p>本库尚无已装扩展。可从 <a href="#extensions">扩展管理</a> 导入或配置。</p>}
 <h4>失败与结果未知的操作</h4>
 {data.jobs.filter(j=>failed(j.state)).map(j=><p key={j.id}>{j.action||j.tool_version} · {status(j.state)} <Button variant="outline" disabled={busy} onClick={()=>void act(async()=>setDetail(await core.request<Job>('v2/jobs/'+encodeURIComponent(j.id))))}>查看原作业 {j.id.slice(-8)}</Button> {j.task_id&&<a href={task(j.task_id)}>返回原任务</a>}</p>)}
 {detail&&<div><p>{detail.error||detail.summary||detail.state}</p><p>作业 {detail.id} · 命令 {detail.command_id||'待核'} · <a href="#control/receipts">核对命令回执</a></p>{detail.task_id&&<a href={task(detail.task_id)}>在原任务处理</a>}</div>}
 {data.partners.runs.filter(r=>failed(r.state)).slice(0,10).map(r=><p key={r.id}>{r.partner_id} · {status(r.state)} <a href={role(r.id)}>核对原工作端运行</a> {r.parent_task_id&&<a href={task(r.parent_task_id)}>返回原任务</a>}</p>)}
 {data.partners.operations.filter(o=>failed(o.state)).slice(0,10).map(o=><p key={o.id}>{o.partner_id} · {o.kind} · {status(o.state)} {o.error} <a href="#settings/accounts">检查组件或连接</a></p>)}
 {ext.runs.filter(r=>failed(r.state)).slice(0,10).map(r=><p key={r.id}>{r.extension.name} · {status(r.state)} {r.task_id&&<a href={task(r.task_id)}>返回原任务</a>} · <a href="#extensions">检查扩展运行记录</a></p>)}
 {!data.jobs.some(j=>failed(j.state))&&!data.partners.runs.some(r=>failed(r.state))&&!data.partners.operations.some(o=>failed(o.state))&&!ext.runs.some(r=>failed(r.state))&&<p>近期无失败或待核操作。</p>}
 <p>已检查最近 {data.jobs.length} 项本地作业。 <a href="#settings/operations">查看运行与恢复</a></p>
 </>}
 </section>;
}
