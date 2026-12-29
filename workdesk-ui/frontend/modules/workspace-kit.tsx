import {MaintenancePanel} from './maintenance-request';
import {useEffect,useState} from 'react';
import {coreClient as core} from '../core/client';

export const destinations:Record<string,string>={'#chat':'Chat','#work':'Work','#projects':'项目','#records':'记录','#resources':'资料空间','#planning':'计划','#monitor':'运行与恢复','#extensions/plugins':'插件','#extensions/scenes':'场景','#settings':'设置','#settings/extensions':'扩展'};
const operations={formula:'自定义公式','text-count':'统计字数','number-total':'数字求和','deduplicate-lines':'逐行去重'};
type Operation=keyof typeof operations;
export type KitPanel={id:string;title:string;enabled:boolean;operation:Operation;fields?:{id:string;label:string}[];formula?:string[]};
export type Kit={format:string;font:string;size:number;density:string;links:{route:string;key:string}[];panels:KitPanel[]};
export type SavedKit={revision:number;package:Kit};
export const kitEvent='workdesk:workspace-kit';
const pretty=(v:unknown)=>JSON.stringify(v,null,2);

function formulaResult(panel:KitPanel,values:Record<string,string>,invalid:Record<string,boolean>){
 const stack:number[]=[];
 for(const tok of panel.formula||[]){
  let next:number;
  if(['+','-','*','/','min','max'].includes(tok)){
   const b=stack.pop(),a=stack.pop();
   if(a===undefined||b===undefined)return '请检查公式';
   if(tok==='/'&&b===0)return '除数不能为零';
   next=tok==='+'?a+b:tok==='-'?a-b:tok==='*'?a*b:tok==='/'?a/b:tok==='min'?Math.min(a,b):Math.max(a,b);
  }else if(panel.fields?.some(f=>f.id===tok)){
   if(invalid[tok])return '请输入有效数字';
   if(!values[tok])return '填写各项后计算';
   next=Number(values[tok]);
  }else next=Number(tok);
  if(!Number.isFinite(next))return '计算结果超出有效范围';
  stack.push(next);
 }
 return stack.length===1?stack[0]:'请检查公式';
}

export function KitTool({panel}:{panel:KitPanel}){
 const [input,setInput]=useState(''),[values,setValues]=useState<Record<string,string>>({});
 const [invalid,setInvalid]=useState<Record<string,boolean>>({});
 if(panel.operation==='formula'){
  return <section><h3>{panel.title}</h3>{panel.fields?.map(f=><label key={f.id}>{f.label}
   <input type="number" step="any" value={values[f.id]||''} onInput={e=>setInvalid({...invalid,[f.id]:e.currentTarget.validity.badInput})}
    onChange={e=>setValues({...values,[f.id]:e.target.value})}/></label>)}
   <output>{formulaResult(panel,values,invalid)}</output></section>;
 }
 const chunks=input.trim().split(/[\s,，]+/).filter(Boolean), numbers=chunks.map(Number);
 const total=numbers.reduce((a,b)=>a+b,0);
 const result=panel.operation==='text-count' ? [...input.replace(/\s/gu,'')].length+' 字符' :
   panel.operation==='number-total' ? (!numbers.every(Number.isFinite)?'请输入以空格或逗号分隔的数字':Number.isFinite(total)?String(total):'计算结果超出有效范围') :
   [...new Set(input.split(/\r?\n/))].join('\n');
 return <section><h3>{panel.title}</h3><label>输入<textarea value={input} onChange={e=>setInput(e.target.value)} /></label><pre aria-live="polite">{result}</pre></section>;
}

type KitSection = 'appearance'|'shortcuts'|'tools'|'storage';
const headings:Record<KitSection,string> = {appearance:'工作台文字与间距', shortcuts:'常用入口与快捷键',
 tools:'自定义工具', storage:'工作台配置包与恢复'};

export function KitEditor({section,embedded=false}:{section:KitSection|'maintenance';embedded?:boolean}){
 if(section==='maintenance')return <section className="wd-settings-group wd-kit-editor">
   <h2>程序维护</h2><a className="wd-kit-link" href="#maintenance">打开维护中心</a>
   <MaintenancePanel request=""/>
 </section>;
 return <KitSectionEditor key={section} section={section} embedded={embedded}/>;
}

function KitSectionEditor({section,embedded}:{section:KitSection;embedded:boolean}){
 const toolsHere=section==='tools'&&embedded;
 const [importing,setImporting]=useState(false);
 const [saved,setSaved]=useState<SavedKit>(),[draft,setDraft]=useState<Kit>(),[source,setSource]=useState('当前实例'),[preview,setPreview]=useState<Kit>();
 const [message,setMessage]=useState(''),[busy,setBusy]=useState(false),[version,setVersion]=useState(0),[src,setSrc]=useState('');
 async function read(){const v=await core.request<SavedKit>('v2/workspace-kit');setSaved(v);setDraft(v.package);setPreview(undefined);setVersion(Math.max(0,v.revision-1));setSource('当前实例');}
 useEffect(()=>{read().catch(e=>setMessage(e.message));},[]);
 function edit(k:Kit,from='本机修改'){setDraft(k);setSource(from);setPreview(undefined);setMessage('');}
 async function previewText(text:string,from:string){
  let value:unknown;
  try{value=JSON.parse(text.replace(/^\uFEFF/,''));}
  catch{
   setPreview(undefined);
   setMessage('配置包格式有误。请使用工作台导出的 JSON 文件，或检查粘贴的内容是否完整。');
   return;
  }
  await inspect(value,from,toolsHere);
 }
 async function previewFile(file:File){
  setPreview(undefined);setMessage('');
  if(file.size>32768){setMessage('配置包超过 32 KiB，请选择较小的配置包。');return;}
  setBusy(true);
  try{await previewText(await file.text(),file.name);}
  catch{setMessage('无法读取配置包。请确认文件可以打开后重新选择。');}
  finally{setBusy(false);}
 }
 const validate=(value:unknown)=>core.request<Kit>('v2/workspace-kit/preview',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(value)});
 async function inspect(k:unknown,from:string,importPanels=false){
  setPreview(undefined);setMessage('');setBusy(true);try{
   let checked=await validate(k);
   if(importPanels&&draft){
    if(!checked.panels.length){setMessage('配置包中没有工具面板。');return;}
    const panels=new Map(draft.panels.map(p=>[p.id,p]));
    for(const panel of checked.panels)panels.set(panel.id,panel);
    checked=await validate({...draft,panels:[...panels.values()]});
   }
   edit(checked,from);setPreview(checked);
  }catch(e){setMessage(e instanceof Error && !(e instanceof TypeError || e instanceof SyntaxError) ? e.message : '无法预览配置包，请核对文件和本地服务后重试。');}finally{setBusy(false);}
 }
 async function apply(){
  if(!preview||!saved)return;
  setBusy(true);try{const res=await core.command<{revision:number}>('workspace-kit.apply',{package:preview,revision:saved.revision});
   window.dispatchEvent(new CustomEvent(kitEvent,{detail:{revision:res.receipt.revision,package:preview}}));
   await read();setMessage('已应用配置并保存修订 '+res.receipt.revision);
  }catch(e){setMessage(String(e));}finally{setBusy(false);}
 }
 function download(){if(!saved)return;const url=URL.createObjectURL(new Blob([pretty(saved.package)],{type:'application/json'}));const a=document.createElement('a');a.href=url;a.download='workdesk-ui-kit-r'+saved.revision+'.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
 async function recover(){try{const v=await core.request<SavedKit>('v2/workspace-kit?revision='+version);await inspect(v.package,'历史修订 '+v.revision);}catch(e){setMessage(String(e));}}
 function work(){
 if(!saved)return;
 const example={...saved.package,panels:[...saved.package.panels,{id:'price-total',title:'合计',enabled:true,operation:'formula',fields:[{id:'qty',label:'数量'},{id:'price',label:'单价'}],formula:['qty','price','*']}]};
 try{sessionStorage.setItem('workdesk:explicit-development-request',JSON.stringify({text:'自定义工具需求：\n\n请按上面填写的要求制作工作台工具，交付可导入的 workdesk-ui-kit.json，保留配置中的已有入口及面板。可自定字段与后缀公式，支持 + - * / min max，参考格式：\n'+pretty(example)}));location.hash='#work/development-request';}catch{setMessage('无法保存开发草稿，请检查本地存储。');}}
 if(toolsHere&&message&&(!draft||!saved))return <p role="alert">{message} <button onClick={()=>{setMessage('');read().catch(e=>setMessage(e.message));}}>重试</button></p>;
 if(!draft||!saved)return <p role="status">{message||'正在读取工作台设置…'}</p>;
 const fileInput=<label>从文件预览<input type="file" accept=".json,application/json" onChange={e=>{const f=e.target.files?.[0];e.target.value='';if(f)void previewFile(f);}}/></label>;
 const pasteInput=<details><summary>粘贴配置包</summary><textarea aria-label="配置包 JSON" value={src} onChange={e=>{setSrc(e.target.value);setPreview(undefined);setMessage('');}}/><button onClick={()=>previewText(src,'粘贴的配置包')}>检查配置包</button></details>;
 return <section className="wd-settings-group wd-kit-editor"><h2>{headings[section]}</h2><fieldset disabled={busy}>
 {section==='appearance'&&<div className="wd-kit-fields">
 <label>字体<select value={draft.font} onChange={e=>edit({...draft,font:e.target.value})}><option value="system">系统字体</option><option value="serif">衬线字体</option><option value="mono">等宽字体</option></select></label>
 <label>字号<input type="number" min="12" max="24" value={draft.size} onChange={e=>edit({...draft,size:Number(e.target.value)})}/></label>
 <label>密度<select value={draft.density} onChange={e=>edit({...draft,density:e.target.value})}><option value="normal">标准</option><option value="compact">紧凑</option></select></label>
 </div>}
 {section==='shortcuts'&&<div className="wd-kit-fields">{draft.links.map((l,i)=><label key={l.route}>{destinations[l.route]} · Alt + Shift + <input aria-label={destinations[l.route]+' 快捷键数字'} value={l.key} maxLength={1} onChange={e=>edit({...draft,links:draft.links.map((item,j)=>i===j?{...item,key:e.target.value}:item)})}/><button onClick={()=>edit({...draft,links:draft.links.filter(x=>x!==l)})}>移除</button></label>)}
 <select aria-label="添加常用入口" value="" onChange={e=>edit({...draft,links:[...draft.links,{route:e.target.value,key:''}]})}><option value="">添加常用入口…</option>{Object.entries(destinations).filter(([r])=>r!=='#monitor'&&!draft.links.some(l=>l.route===r)).map(([r,s])=><option key={r} value={r}>{s}</option>)}</select>
 </div>}
 {section==='tools'&&<>
 <div className="wd-kit-buttons"><button onClick={work}>在 Work 创建开发草稿</button>
 {toolsHere?<button aria-expanded={importing} onClick={()=>setImporting(!importing)}>导入工具配置包</button>:
  <a className="wd-kit-link" href="#settings/storage/kit">导入工具配置包</a>}</div>
 {toolsHere&&importing&&<section className="wd-kit-import">
  <p>预览时合并工具，同编号的面板会更新。确认应用后保存，保留工作台外观和快捷键。</p>
  {fileInput}{pasteInput}
 </section>}
 {toolsHere&&!draft.panels.length&&!importing&&<p className="ex-empty">暂无自定义工具。可以导入配置包，或在 Work 中创建开发草稿。</p>}
 {draft.panels.map(p=><div className="wd-kit-fields" key={p.id}><label><input type="checkbox" checked={p.enabled} onChange={e=>edit({...draft,panels:draft.panels.map(x=>p.id===x.id?{...x,enabled:e.target.checked}:x)})}/>{p.title}{p.title!==operations[p.operation]&&' · '+operations[p.operation]}</label><button onClick={()=>edit({...draft,panels:draft.panels.filter(x=>x.id!==p.id)})}>移除面板</button></div>)}
 </>}
 {section!=='storage'&&draft!==saved.package&&<div className="wd-kit-buttons"><button onClick={()=>void inspect(draft,source)}>预览修改</button><button onClick={()=>read().catch(e=>setMessage(e.message))}>重新读取</button></div>}
 {section==='storage'&&<><div className="wd-kit-fields"><button onClick={download}>导出已保存的配置包</button>
 {fileInput}
 </div>{pasteInput}
 <div className="wd-kit-fields"><label>恢复修订（0 为默认）<input type="number" min="0" max={saved.revision} value={version} onChange={e=>setVersion(Number(e.target.value))}/></label><button onClick={()=>void recover()}>预览恢复</button><small>当前修订 {saved.revision}</small></div></>}
 {preview&&<section className="wd-kit-block"><h3>修改预览</h3><p>{source} · {preview.format} · 仅使用工作台内置工具</p>
 {(['font','size','density','links','panels'] as const).filter(k=>pretty(preview[k])!==pretty(saved.package[k])).map(k=><details key={k} open><summary>{{font:'字体',size:'字号',density:'密度',links:'入口与快捷键',panels:'面板'}[k]}</summary><pre>{pretty(saved.package[k])} → {pretty(preview[k])}</pre></details>)}
 {(section==='storage'||section==='tools')&&preview.panels.filter(p=>p.enabled).map(p=><KitTool key={p.id} panel={p}/>)}<button onClick={()=>void apply()}>应用此配置</button></section>}
 </fieldset>{message&&<p role="status">{message}</p>}</section>;
}
