import {useEffect, useState} from 'react';
import {Popover} from 'radix-ui';
import {ChevronDown} from 'lucide-react';
import {coreClient} from '../core/client';
import {partnerName as displayPartnerName} from '../lib/partner-labels';
import type {PartnerRun} from '../core/partner-runtime';
import {effortNames,ModelChoices,type WorkModel} from './work-model-picker';
import './work-model-picker.css';

export type TurnConnection = {
  id: string; revision: string; partner_id: string; route: string; model: string;
  source_label: string; account_label: string; available: boolean; reason?: string;
  model_label?: string; effort?:string; turn_models?:WorkModel[];
  chat_defaults?:{model:string;effort:string};
  work_access?:string; saved_work_access?:string;
  permission_modes?:{id:string;name:string;description?:string;supported:boolean;requires_computer_window?:boolean}[];
};
type Catalog = {partner_connections: {connections: TurnConnection[]}};
export const partnerName = (id?:string) => id && displayPartnerName(id);
export function turnModelName(provider?:string, model?:string) {
  const name=partnerName(provider);
  if (!model || model==='official-default') return name;
  return name && !model.toLowerCase().startsWith(name.toLowerCase()) ? name+' · '+model : model;
}

export function TurnModelPicker({run,choice,onChoose,disabled,recover=false,currentModel,currentEffort,binding}:{
  run:PartnerRun;choice:TurnConnection|null;onChoose:(choice:TurnConnection)=>void;disabled:boolean;recover?:boolean;
  currentModel?:string;currentEffort?:string;binding?:{id?:string;provider?:string;revision?:string|number};
}){
  const [open,setOpen]=useState(false),[connection,setConnection]=useState<TurnConnection>(),[error,setError]=useState('');
  const connectionId=run.connection_id||binding?.id,provider=run.partner_id||binding?.provider;
  const revision=run.connection_snapshot?.revision??binding?.revision;
  useEffect(()=>{
    if(!open)return;
    const ctl=new AbortController();
    setConnection(undefined);setError('');
    coreClient.request<Catalog>('v1/workspace?view=connections',{signal:ctl.signal}).then(data=>{
      if(ctl.signal.aborted)return;
      const current=data.partner_connections.connections.find(row=>row.id===connectionId&&row.partner_id===provider);
      if(current?.available&&String(current.revision)===String(revision))setConnection(current);
      else setError(current&&String(current.revision)!==String(revision)?'原连接配置已修改。此任务保留原配置。':current?.reason||'原工作端连接暂不可用。');
    }).catch(()=>{if(!ctl.signal.aborted)setError('暂时读不到型号目录，请重新打开。');});
    return ()=>ctl.abort();
  },[open,connectionId,provider,revision]);
  const original=currentModel||run.connection_snapshot?.model||run.model||'official-default';
  const selected=choice?.model||(recover?'':original);
  const options=(connection?.turn_models||[]).filter(m=>!recover||m.id!=='official-default');
  const effort=choice?.effort||currentEffort||run.connection_snapshot?.options?.reasoningEffort||'default';
  const label=choice?.model_label||(recover?'选择型号':original==='official-default'?'工作端默认':original);
  return <Popover.Root open={open&&!disabled} onOpenChange={setOpen}>
    <Popover.Trigger asChild><button type="button" role="combobox" aria-haspopup="dialog" aria-expanded={open&&!disabled}
      aria-label="选择下一条消息的模型" className="wd-talk-model-trigger" disabled={disabled}
      title={disabled?'本轮型号已固定':'选择型号和思考强度'}><span>{label}</span>{effort!=='default'&&<small>思考 · {effortNames[effort]||effort}</small>}<ChevronDown size={14}/></button></Popover.Trigger>
    <Popover.Portal><Popover.Content className="wk-model-picker wd-turn-model-menu" data-ui-module="workbench" side="top" align="end" sideOffset={8} collisionPadding={8} aria-label="型号和思考强度">
      {connection&&<ModelChoices models={options} selected={selected} effort={effort} listLabel="选择模型" onChoose={(m,strength)=>{
        onChoose({...connection,model:m.id,model_label:m.name,effort:strength});
        if(!m.efforts?.length)setOpen(false);
      }}/>}
      {!connection&&<p className="wk-model-picker-note" role="status">{error||'正在读取型号目录…'}</p>}
    </Popover.Content></Popover.Portal>
  </Popover.Root>;
}
