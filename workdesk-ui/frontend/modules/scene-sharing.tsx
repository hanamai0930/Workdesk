import {useState} from 'react';
import {coreClient as core} from '../core/client';
import {presetLabels} from '../lib/preset-labels';
type Entry={id:string;revision:string;name:string;enabled:boolean;scene?:string};
type Pkg={format:'workdesk-scene/1';source_revision:string;name:string;scene:string;prompt:string;output:string;dependencies:{name:string;kind:'capability'|'extension';revision:string}[]};
type Catalog={capabilities:Entry[];extensions:Entry[];scenes:{categories?:{id:string;name:string}[];presets:Entry[];shared_versions?:{owner:string;revision:string;source_revision:string}[]}};
export function SceneSharing({catalog,refresh}:{catalog:Catalog;refresh:()=>void}){
 const [selected,S]=useState(''),[pkg,P]=useState<Pkg>(),[bindings,B]=useState<Entry[]>([]),[target,T]=useState(''),[msg,M]=useState(''),[busy,Q]=useState(false),[name,N]=useState('');
 const presets=catalog.scenes.presets;
 const display=presetLabels(presets,catalog.scenes.categories);
 async function exportOne(){
  const row=presets.find(r=>r.id===selected);if(!row)return;
  Q(true);try{const {receipt}=await core.command<{package:Pkg}>('scene.package-export',{id:row.id,revision:row.revision});const url=URL.createObjectURL(new Blob([JSON.stringify(receipt.package,null,2)],{type:'application/json'}));const a=document.createElement('a');a.href=url;a.download='workdesk-scene.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);M('已导出所选修订。');}catch(e){M(String(e));}finally{Q(false);}
 }
 function inspect(v:Pkg,file:string){
  if(v?.format!=='workdesk-scene/1'||!Array.isArray(v.dependencies)||v.dependencies.length>60||typeof v.prompt!=='string'||typeof v.name!=='string'||typeof v.output!=='string'||v.dependencies.some(d=>!['capability','extension'].includes(d?.kind)||typeof d.name!=='string'||typeof d.revision!=='string'))throw Error('无效的场景包');
  P(v);N(file);B([]);T('');M('');
 }
 const options=(kind:string)=>(kind==='capability'?catalog.capabilities:catalog.extensions).filter(x=>x.enabled);
 async function apply(){if(!pkg)return;Q(true);try{const row=presets.find(r=>r.id===target);const res=await core.command<{source_revision:string;preset:Entry}>('scene.package-apply',{package:pkg,bindings:bindings.map(x=>({id:x.id,revision:x.revision})),...(row?{id:row.id,revision:row.revision}:{})});
  P(undefined);M('已安装 '+res.receipt.preset.name+'，来源 '+res.receipt.source_revision+'，本机修订 '+res.receipt.preset.revision);refresh();
 }catch(e){M(String(e));}finally{Q(false);}}
 return <section className="wd-kit-editor wd-settings-group"><h2>分享与恢复场景配置</h2><fieldset disabled={busy}><div className="wd-kit-fields">
 <label>导出场景<select value={selected} onChange={e=>S(e.target.value)}><option value="">选择场景预设</option>{presets.map(p=><option value={p.id} key={p.id}>{display(p).label}</option>)}</select></label><button disabled={!selected} onClick={exportOne}>导出场景包</button></div>
 <label>导入场景包<input type="file" accept=".json" onChange={async e=>{const f=e.target.files?.[0];e.target.value='';if(f)try{if(f.size>100000)throw Error('场景包过大');inspect(JSON.parse(await f.text()),f.name);}catch(err){P(undefined);M(String(err));}}}/></label>
 {pkg&&<section><h3>{pkg.name} · {name}</h3><p>{pkg.scene} · 来源修订 {pkg.source_revision}</p><details open><summary>任务提示与交付要求</summary><pre>{pkg.prompt}{'\n'}{pkg.output}</pre></details>
 <label>应用到<select value={target} onChange={e=>T(e.target.value)}><option value="">新建预设</option>{presets.filter(x=>x.name===pkg.name).map(x=><option key={x.id} value={x.id}>替换同名预设 {x.name} · {catalog.scenes.categories?.find(c=>c.id===x.scene)?.name||x.scene} · {x.revision}</option>)}</select></label>
 {pkg.dependencies.map((dep,i)=><label key={i}>{dep.kind==='extension'?'MCP 连接':'插件或 Skill'} · {dep.name} · 来源 {dep.revision}<select value={bindings[i]?.id||''} onChange={e=>{const b=[...bindings];b[i]=options(dep.kind).find(x=>x.id===e.target.value)!;B(b);}}><option value="">选择已核对的本机依赖</option>{options(dep.kind).map(x=><option key={x.id} value={x.id}>{x.name} · {x.revision}</option>)}</select></label>)}<p>配置供新任务选用。MCP 和插件仍遵循任务的权限与审批。</p><button disabled={pkg.dependencies.some((_,i)=>!bindings[i])} onClick={apply}>确认绑定并保存</button></section>}
 <details><summary>已导入的版本</summary>{!catalog.scenes.shared_versions?.length&&<p>暂无导入记录。</p>}{catalog.scenes.shared_versions?.map(x=><p key={x.revision}>{presets.find(r=>r.id===x.owner)?.name||x.owner} · {x.revision} ← {x.source_revision}</p>)}</details>
 {msg&&<p role="status">{msg}</p>}</fieldset></section>;
}
