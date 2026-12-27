import { createContext, useContext, useState, type ReactNode } from 'react';
import { NativeSelect } from '../components/ui/native-select';

type Selection = { api_provider:string; api_key_id:string };
type Key = { id:string; provider:string; name:string; deleted?:boolean };
export type UsageSources = Selection & {providers:{id:string;name:string}[];keys:Key[]};
export type ReceiptSource = {
  api_provider?:string;api_provider_name?:string;api_key_id?:string|null;
  api_key_name?:string|null;api_key_deleted?:boolean;
};
const all:Selection={api_provider:'all',api_key_id:'all'};
type SourceState = {
  selection:Selection;
  choose:(value:Selection)=>void;
  options?:UsageSources;
  receive:(value?:UsageSources)=>void;
};
const Context=createContext<SourceState|null>(null);

// Keep selection while opening a work detail or switching the five analysis tabs.
// No URL, browser storage or instance setting retains a key identity.
export function UsageSourceScope({children}:{children:ReactNode}){
  const [selection,choose]=useState(all);
  const [options,receive]=useState<UsageSources>();
  return <Context.Provider value={{selection,choose,options,receive}}>{children}</Context.Provider>;
}
export function useUsageSource(){
  const state=useContext(Context);
  if(!state)throw Error('用量筛选需要设置页面。');
  return state;
}
export function usageMatches(sources:UsageSources|undefined, selection:Selection){
  return (sources?.api_provider??'all')===selection.api_provider&&(sources?.api_key_id??'all')===selection.api_key_id;
}
export function keyLabel(row:ReceiptSource){
  return row.api_key_name?row.api_key_name+(row.api_key_deleted?'（已删除）':''):'历史 API（未关联）';
}
export function UsageSourceFilters({onChange}:{onChange?:()=>void}){
  const {selection,choose,options}=useUsageSource();
  const {api_provider:provider,api_key_id:key}=selection;
  const keys=(options?.keys||[]).filter(k=>provider==='all'||k.provider===provider);
  const keyName=(k:Key)=>{
    const vendor=options?.providers.find(p=>p.id===k.provider)?.name||k.provider;
    return (provider==='all'?vendor+' · ':'')+k.name+(k.deleted?'（已删除）':'');
  };
  const update=(value:Selection)=>{choose(value);onChange?.();};
  return <div className="wd-usage-sources" role="group" aria-label="筛选 API 用量">
    <NativeSelect aria-label="API 厂商" size="sm" value={provider}
      onChange={e=>update({api_provider:e.target.value,api_key_id:'all'})}>
      <option value="all">全部厂商</option>
      {options?.providers.map(p=><option value={p.id} key={p.id}>{p.name}</option>)}
    </NativeSelect>
    <NativeSelect aria-label="API 密钥" size="sm" value={key}
      onChange={e=>update({...selection,api_key_id:e.target.value})}>
      <option value="all">全部密钥</option>
      {key!=='all'&&key!=='unknown'&&!keys.some(k=>k.id===key)&&<option value={key}>原密钥不可用</option>}
      {keys.map(k=><option value={k.id} key={k.id}>{keyName(k)}</option>)}
      <option value="unknown">历史 API（未关联）</option>
    </NativeSelect>
  </div>;
}
