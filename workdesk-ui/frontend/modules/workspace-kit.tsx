import {MaintenancePanel} from './maintenance-request';
import {useEffect,useState} from 'react';
import {coreClient as core} from '../core/client';

export const destinations:Record<string,string>={'#chat':'Chat','#work':'Work','#projects':'项目','#records':'记录','#resources':'资料空间','#planning':'计划','#monitor':'运行','#extensions/plugins':'插件','#extensions/scenes':'场景','#settings':'设置','#settings/extensions':'扩展'};
const operations={formula:'自定义公式','text-count':'统计字数','number-total':'数字求和','deduplicate-lines':'逐行去重'};
type Operation=keyof typeof operations;
export type KitPanel={id:string;title:string;enabled:boolean;operation:Operation;fields?:{id:string;label:string}[];formula?:string[]};
export type Kit={format:string;font:string;size:number;density:string;links:{route:string;key:string}[];panels:KitPanel[]};
export type SavedKit={revision:number;package:Kit};
export const kitEvent='workdesk:workspace-kit';
const pretty=(v:unknown)=>JSON.stringify(v,null,2);

export function KitTool({panel}:{panel:KitPanel}){
 const [input,setInput]=useState(''),[values,setValues]=useState<Record<string,string>>({});
 if(panel.operation==='formula'){
  const stack:number[]=[];for(const tok of panel.formula||[]){
   if(['+','-','*','/','min','max'].includes(tok)){const b=stack.pop()!,a=stack.pop()!;stack.push(tok==='+'?a+b:tok==='-'?a-b:tok==='*'?a*b:tok==='/'?a/b:tok==='min'?Math.min(a,b):Math.max(a,b));}
   else stack.push(Number(panel.fields?.some(f=>f.id===tok)?values[tok]||NaN:tok));
  }
  return <section><h3>{panel.title}</h3>{panel.fields?.map(f=><label key={f.id}>{f.label}<input type="number" value={values[f.id]||''} onChange={e=>setValues({...values,[f.id]:e.target.value})}/></label>)}<output>{Number.isFinite(stack[0])?stack[0]:'填写各项后计算'}</output></section>;
 }
 const chunks=input.trim().split(/[\s,，]+/).filter(Boolean), numbers=chunks.map(Number);
 const result=panel.operation==='text-count' ? [...input.replace(/\s/gu,'')].length+' 字符' :
   panel.operation==='number-total' ? (numbers.every(Number.isFinite)?String(numbers.reduce((a,b)=>a+b,0)):'请输入以空格或逗号分隔的数字') :
   [...new Set(input.split(/\r?\n/))].join('\n');
 return <section><h3>{panel.title}</h3><label>输入<textarea value={input} onChange={e=>setInput(e.target.value)} /></label><pre aria-live="polite">{result}</pre></section>;
}

export function KitEditor(){
 const [saved,setSaved]=useState<SavedKit>(),[draft,setDraft]=useState<Kit>(),[source,setSource]=useState('当前实例'),[preview,setPreview]=useState<Kit>();
 const [message,setMessage]=useState(''),[busy,setBusy]=useState(false),[req,setReq]=useState(''),[version,setVersion]=useState(0),[src,setSrc]=useState('');
 async function read(){const v=await core.request<SavedKit>('v2/workspace-kit');setSaved(v);setDraft(v.package);setPreview(undefined);setVersion(Math.max(0,v.revision-1));setSource('当前实例');}
 useEffect(()=>{read().catch(e=>setMessage(e.message));},[]);
 function edit(k:Kit,from='本机修改'){setDraft(k);setSource(from);setPreview(undefined);setMessage('');}
 async function inspect(k:unknown,from:string){
  setPreview(undefined);setBusy(true);try{
   const checked=await core.request<Kit>('v2/workspace-kit/preview',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(k)});
   edit(checked,from);setPreview(checked);
  }catch(e){setMessage(String(e));}finally{setBusy(false);}
 }
 async function apply(){
  if(!preview||!saved)return;
  setBusy(true);try{const res=await core.command<{revision:number}>('workspace-kit.apply',{package:preview,revision:saved.revision});
   window.dispatchEvent(new CustomEvent(kitEvent,{detail:{revision:res.receipt.revision,package:preview}}));
   await read();setMessage('已应用配置并保存修订 '+res.receipt.revision);
  }catch(e){setMessage(String(e));}finally{setBusy(false);}
 }
 function generate(){
  if(!draft||!req.trim())return;
  const op:Operation|undefined=/去重|重复行/.test(req)?'deduplicate-lines':/求和|合计|加总/.test(req)?'number-total':/字数|字符|计数/.test(req)?'text-count':undefined;
  if(!op){setMessage('选择字数统计、数字求和或逐行去重，其他需求可用下方的开发任务。');return;}
  const title=req.match(/[「“](.{1,48}?)[」”]/u)?.[1]||operations[op];
  edit({...draft,panels:[...draft.panels,{id:'panel-'+crypto.randomUUID().slice(0,8),title,operation:op,enabled:true}]});
 }
 function download(){if(!saved)return;const url=URL.createObjectURL(new Blob([pretty(saved.package)],{type:'application/json'}));const a=document.createElement('a');a.href=url;a.download='workdesk-ui-kit-r'+saved.revision+'.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
 async function recover(){try{const v=await core.request<SavedKit>('v2/workspace-kit?revision='+version);await inspect(v.package,'历史修订 '+v.revision);}catch(e){setMessage(String(e));}}
 function work(){if(!req.trim())return;
 const example={...saved?.package,panels:[{id:'price-total',title:'合计',enabled:true,operation:'formula',fields:[{id:'qty',label:'数量'},{id:'price',label:'单价'}],formula:['qty','price','*']}]};
 sessionStorage.setItem('workdesk:explicit-development-request',JSON.stringify({text:req.trim()+'\n请在所选自用项目按要求制作工作台工具，交付可导入的 workdesk-ui-kit.json，保留配置中的已有入口及面板。可自定字段与后缀公式，支持 + - * / min max，参考格式：\n'+pretty(example)}));location.hash='#work/development-request';}
 if(!draft||!saved)return <p role="status">{message||'正在读取工作台设置…'}</p>;
 return <section className="wd-settings-group wd-kit-editor"><h2>个人工作台与用户开发</h2><fieldset disabled={busy}>
 <header className="wd-kit-block-title"><h3>外观</h3><small>当前修订 {saved.revision}</small></header><div className="wd-kit-fields">
 <label>字体<select value={draft.font} onChange={e=>edit({...draft,font:e.target.value})}><option value="system">系统字体</option><option value="serif">衬线字体</option><option value="mono">等宽字体</option></select></label>
 <label>字号<input type="number" min="12" max="24" value={draft.size} onChange={e=>edit({...draft,size:Number(e.target.value)})}/></label>
 <label>密度<select value={draft.density} onChange={e=>edit({...draft,density:e.target.value})}><option value="normal">标准</option><option value="compact">紧凑</option></select></label>
 </div><section className="wd-kit-block"><h3>常用入口与快捷键</h3><div className="wd-kit-fields">{draft.links.map((l,i)=><label key={l.route}>{destinations[l.route]} · Alt + Shift + <input aria-label={destinations[l.route]+' 快捷键数字'} value={l.key} maxLength={1} onChange={e=>edit({...draft,links:draft.links.map((item,j)=>i===j?{...item,key:e.target.value}:item)})}/><button onClick={()=>edit({...draft,links:draft.links.filter(x=>x!==l)})}>移除</button></label>)}
 <select aria-label="添加常用入口" value="" onChange={e=>edit({...draft,links:[...draft.links,{route:e.target.value,key:''}]})}><option value="">添加常用入口…</option>{Object.entries(destinations).filter(([r])=>!draft.links.some(l=>l.route===r)).map(([r,s])=><option key={r} value={r}>{s}</option>)}</select>
 </div></section><section className="wd-kit-block"><h3>自定义工具</h3><label>开发要求<textarea placeholder="制作一个名为「校稿」的字数统计面板" value={req} onChange={e=>setReq(e.target.value)}/></label>
 <div className="wd-kit-buttons"><button onClick={generate} disabled={!req.trim()}>生成面板草案</button><button onClick={work} disabled={!req.trim()}>送到 Work 开发草稿</button></div>

 <MaintenancePanel request={req}/>
 {draft.panels.map(p=><div className="wd-kit-fields" key={p.id}><label><input type="checkbox" checked={p.enabled} onChange={e=>edit({...draft,panels:draft.panels.map(x=>p.id===x.id?{...x,enabled:e.target.checked}:x)})}/>{p.title}{p.title!==operations[p.operation]&&' · '+operations[p.operation]}</label><button onClick={()=>edit({...draft,panels:draft.panels.filter(x=>x.id!==p.id)})}>移除面板</button></div>)}
 </section><div className="wd-kit-buttons"><button onClick={()=>void inspect(draft,source)}>预览修改</button><button onClick={()=>read().catch(e=>setMessage(e.message))}>重新读取</button></div>
 <section className="wd-kit-block"><h3>配置包与恢复</h3><div className="wd-kit-fields"><button onClick={download}>导出已保存的配置包</button>
 <label>从文件预览<input type="file" accept=".json,application/json" onChange={async e=>{const f=e.target.files?.[0];e.target.value='';if(!f)return;try{if(f.size>32768)throw Error('配置包超过 32 KiB');await inspect(JSON.parse(await f.text()),f.name);}catch(err){setMessage(String(err));}}}/></label>
 </div><details><summary>粘贴配置包</summary><textarea aria-label="配置包 JSON" value={src} onChange={e=>setSrc(e.target.value)}/><button onClick={()=>{try{void inspect(JSON.parse(src),'粘贴的配置包');}catch(err){setMessage(String(err));}}}>检查配置包</button></details>
 <div className="wd-kit-fields"><label>恢复修订（0 为默认）<input type="number" min="0" max={saved.revision} value={version} onChange={e=>setVersion(Number(e.target.value))}/></label><button onClick={()=>void recover()}>预览恢复</button></div></section>
 {preview&&<section className="wd-kit-block"><h3>修改预览</h3><p>{source} · {preview.format} · 仅使用工作台内置工具</p>
 {(['font','size','density','links','panels'] as const).filter(k=>pretty(preview[k])!==pretty(saved.package[k])).map(k=><details key={k} open><summary>{{font:'字体',size:'字号',density:'密度',links:'入口与快捷键',panels:'面板'}[k]}</summary><pre>{pretty(saved.package[k])} → {pretty(preview[k])}</pre></details>)}
 {preview.panels.filter(p=>p.enabled).map(p=><KitTool key={p.id} panel={p}/>)}<button onClick={()=>void apply()}>应用此配置</button></section>}
 </fieldset>{message&&<p role="status">{message}</p>}</section>;
}
