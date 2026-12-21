import {useEffect,useRef,useState} from 'react';
import {ScrollText,X} from 'lucide-react';
import {coreClient} from '../core/client';
import './workspace-methods.css';

type Reference = {id:string; revision:string};
type Capability = Reference & {kind:'skill'|'mcp'; name:string};
export type WorkspaceMethod = {preset?:Reference; capabilities?:Capability[]};
type Catalog = {
  scenes: {presets:(Reference & {name:string; prompt:string; output:string; enabled:boolean; extensions:string[]; capabilities:string[]})[]};
  capabilities: (Reference & {enabled:boolean; skills:{name:string; description?:string}[]; servers?:Record<string,unknown>})[];
  extensions: (Reference & {name:string; enabled:boolean; kind?:string})[];
};
export const capabilityKey=(item:Capability)=>JSON.stringify([item.kind,item.id,item.revision,item.name]);
function enabledSkills(catalog?:Catalog):Capability[]{
  return (catalog?.capabilities||[]).filter(item=>item.enabled).flatMap(item=>item.skills.map(skill=>({
    kind:'skill' as const,id:item.id,revision:item.revision,name:skill.name,
  })));
}
export async function loadWorkspaceSkills(signal:AbortSignal){
  return enabledSkills(await coreClient.request<Catalog>('v1/extensions',{signal}));
}

export function OptionalMethods({value={},onChange,work=false,disabled=false}:{
  value?:WorkspaceMethod; onChange:(next:WorkspaceMethod)=>void; work?:boolean; disabled?:boolean;
}) {
  const dialog=useRef<HTMLDialogElement>(null);
  const [open,setOpen]=useState(false),[catalog,setCatalog]=useState<Catalog>(),[error,setError]=useState('');
  useEffect(()=>{
    if(!open)return;
    let active=true;
    setCatalog(undefined);setError('');
    void coreClient.request<Catalog>('v1/extensions').then(data=>{if(active)setCatalog(data);},()=>{if(active)setError('无法读取提示词和技能。');});
    return ()=>{active=false;};
  },[open]);
  const presets=(catalog?.scenes.presets||[]).filter(entry=>entry.enabled&&(work||!entry.extensions.length&&
    !entry.capabilities.some(id=>Object.keys(catalog?.capabilities.find(item=>item.id===id)?.servers||{}).length)));
  const listed=enabledSkills(catalog);
  if(work)for(const item of catalog?.extensions||[])if(item.enabled&&item.kind!=='WORKSPACE_COLLABORATION'){
    listed.push({kind:'mcp',id:item.id,revision:item.revision,name:item.name});
  }
  const selected=value.capabilities||[];
  const preset=presets.find(item=>item.id===value.preset?.id&&item.revision===value.preset?.revision);
  const missing=(catalog&&value.preset&&!preset)||catalog&&selected.some(item=>!listed.some(entry=>capabilityKey(entry)===capabilityKey(item)));
  const count=selected.length+Number(!!value.preset);
  function toggle(entry:Capability) {
    const key=capabilityKey(entry);
    const capabilities=selected.some(item=>capabilityKey(item)===key)?selected.filter(item=>capabilityKey(item)!==key):[...selected,entry];
    onChange({...value,capabilities});
  }
  return <>
    <button type="button" className="trace" disabled={disabled} aria-label="本轮提示词与技能" onClick={()=>{dialog.current?.showModal();setOpen(true);}}><ScrollText aria-hidden="true"/>方法{count?` · ${count}`:''}</button>
    <dialog ref={dialog} className="wd-chat-new wd-method-dialog" aria-label="本轮提示词与技能" onClose={()=>setOpen(false)}>
      <header><h2>本轮提示词与技能</h2><button type="button" className="ico" aria-label="关闭方法选择" onClick={()=>dialog.current?.close()}><X/></button></header>
      {error&&<p role="alert">{error}</p>}
      {!catalog&&!error&&<p role="status">正在读取…</p>}
      {catalog&&<>
        <label>提示词预设<select value={preset?.id||''} onChange={event=>{
          const option=presets.find(entry=>entry.id===event.currentTarget.value);
          onChange({...value,preset:option&&{id:option.id,revision:option.revision}});
        }}><option value="">无</option>{presets.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
        {preset&&<details><summary>查看提示词与交付要求</summary><p>{preset.prompt}</p><p>{preset.output}</p></details>}
        {!!listed.length&&<fieldset><legend>按需加载</legend>{listed.map(entry=>{
          const key=capabilityKey(entry),checked=selected.some(item=>capabilityKey(item)===key);
          return <label key={key}><input type="checkbox" checked={checked} disabled={!checked&&selected.length>=30} onChange={()=>toggle(entry)}/>{entry.name}{entry.kind==='mcp'?' · MCP':''}</label>;
        })}</fieldset>}
        {missing&&<p role="alert">所选方法的版本已变化，清空后重新选择。</p>}
      </>}
      <a href="#settings/extensions/scenes">管理提示词与预设</a>
      <button type="button" className="secondary" disabled={!count} onClick={()=>onChange({})}>清空本轮选择</button>
      <button type="button" className="primary" onClick={()=>dialog.current?.close()}>完成</button>
    </dialog>
  </>;
}
