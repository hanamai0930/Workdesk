import { useEffect, useState } from 'react';
import { Popover, Slider } from 'radix-ui';
import { Brain, Check, ChevronRight, RotateCcw, Zap } from 'lucide-react';
import { Button } from '../components/ui/button';
import './work-model-picker.css';

export const effortNames:Record<string,string>={default:'工作端默认',off:'关闭思考',none:'关闭思考',low:'low',medium:'medium',high:'high',xhigh:'xhigh',max:'max',ultra:'ultra'};
export function reasoningLevels(efforts?:string[]) {
  return ['off','none','low','medium','high','xhigh','max','ultra'].filter(level=>efforts?.includes(level));
}
const modelName=(id:string)=>id.replace(/^gpt-/i,'GPT-').replace(/-(sol|luna|astra|terra)$/i,(_,name)=>' '+name[0].toUpperCase()+name.slice(1));

export type WorkModel={id:string;name:string;efforts?:string[];default_effort?:string};
export function modelEffort(model:WorkModel|undefined,requested?:string){
  const levels=reasoningLevels(model?.efforts);
  if(requested&&(requested==='default'||levels.includes(requested)))return requested;
  return model?.default_effort&&levels.includes(model.default_effort)?model.default_effort:'default';
}
export function ModelChoices({models,selected,effort,onChoose,listLabel}:{models:WorkModel[];selected:string;effort:string;
  onChoose:(m:WorkModel,effort:string)=>void;listLabel:string}){
  const current=models.find(m=>m.id===selected);
  const strength=modelEffort(current,effort);
  const levels=reasoningLevels(current?.efforts);
  return <><div className="wk-model-picker-note">型号</div>
    <div className="wk-model-picker-list" role="listbox" aria-label={listLabel}>
      {models.map(m=><button key={m.id} type="button" role="option" aria-selected={m.id===selected}
        onClick={()=>onChoose(m,m.id===selected?strength:modelEffort(m))}><span>{m.name}</span>{m.id===selected&&<Check/>}</button>)}
    </div>
    {!models.length&&<p className="wk-model-picker-note" role="status">当前连接没有可选型号。</p>}
    <label className="wk-picker-effort">思考强度<select aria-label="思考强度" value={strength} disabled={!levels.length}
      onChange={e=>current&&onChoose(current,e.currentTarget.value)}>
      <option value="default">{!current?'先选择型号':levels.length?'工作端默认':'由工作端管理'}</option>
      {levels.map(id=><option key={id} value={id}>{effortNames[id]}</option>)}
    </select></label></>;
}

function PartnerConnectionPicker({v,disabled}:any){
  const [open,setOpen]=useState(false);
  const catalog=v.data?.partner_connections;
  const rows=(catalog?.connections||[]).filter((row:any)=>row.available&&row.partner_id===v.provider);
  const route=catalog?.preferred_routes?.[v.provider];
  const preferredRows=route?rows.filter((row:any)=>row.route===route):[];
  const selected=rows.find((row:any)=>row.id===v.connectionId),changed=selected&&String(selected.revision)!==String(v.connectionRevision);
  const models=selected?.turn_models||[];
  const current=models.find((m:any)=>m.id===v.model);
  const choose=(row:any,model:any,effort?:string)=>window.WorkdeskWorkbench.selectIndependentConfig({
    provider:row.partner_id,connectionId:row.id,connectionRevision:String(row.revision),model:model.id,
    workEffort:effort||model.default_effort||'default',workTier:'standard'});
  return <Popover.Root open={open} onOpenChange={setOpen}>
    <Popover.Trigger asChild><Button id="wb-model" type="button" variant="ghost" role="combobox" aria-haspopup="dialog" aria-label="选择工作连接与模型" aria-expanded={open} disabled={disabled} className="wk-model-picker-trigger">
      <span className="wk-model-picker-level">{changed?'连接已更新':current?.efforts?.length?'思考 · '+(effortNames[v.workEffort]||v.workEffort||'工作端默认'):'型号'}</span>
      <span className="wk-model-picker-name">{current?.name||(v.model==='official-default'?'工作端默认':v.model)||'选择连接'}<ChevronRight/></span>
    </Button></Popover.Trigger>
    <Popover.Portal><Popover.Content data-ui-module="workbench" className="wk-model-picker" side="top" align="end" sideOffset={10} collisionPadding={12} aria-label="工作连接与模型">
      <label>工作连接<select value={changed?'':selected?.id||''} onChange={e=>{const row=rows.find((c:any)=>c.id===e.target.value);if(row)choose(row,{id:row.model,default_effort:row.effort});}}>
        <option value="">选择连接</option>{rows.map((row:any)=><option key={row.id} value={row.id}>{row.choice_label}{row.route==='account'?' · 官方账号':row.route==='api'?' · API':''}{route&&row.route===route?' · 默认':''}</option>)}</select></label>
      {selected&&<ModelChoices models={models} selected={changed?'':v.model} effort={v.workEffort||'default'} listLabel="模型型号" onChoose={(m,effort)=>choose(selected,m,effort)}/>}
      {!selected&&route&&!!rows.length&&preferredRows.length!==1&&<p className="wk-model-picker-note" role="status">{preferredRows.length?'默认方式有多个可用连接，请选择本次连接。':'默认连接当前不可用，请手动选择。'}</p>}
      {!rows.length&&<p className="wk-model-picker-note">请先配置工作连接。</p>}
      <p className="wk-model-picker-note"><a href="#settings/accounts">账号与模型</a></p>
    </Popover.Content></Popover.Portal>
  </Popover.Root>;
}

/** Explicit native model/effort choices. No change is sent until the next turn. */
export function WorkModelPicker(props:any){
  if(!props.v.detail)return <PartnerConnectionPicker {...props}/>;
  return <NativeModelPicker {...props}/>;
}
function NativeModelPicker({v,profile,disabled}:any){
  const [open,setOpen]=useState(false);
  const entry=profile?.model_catalog?.models.find((m:any)=>m.model===v.model);
  const unavailableModels=(profile?.model_catalog?.models||[]).filter((m:any)=>m.access_status==='NOT_IN_CURRENT_ACCOUNT_CATALOG');
  const efforts:string[]=(entry?.selection_efforts||entry?.efforts||[profile?.effort]).filter(Boolean);
  const selected=efforts.includes(v.workEffort)?v.workEffort:efforts.includes(profile?.effort)?profile.effort:efforts[0];
  const [preview,setPreview]=useState(Math.max(0,efforts.indexOf(selected)));
  useEffect(()=>setPreview(Math.max(0,efforts.indexOf(selected))),[v.model,selected,open]);
  const qwen=v.provider==='qwen';
  const pick=(values:any)=>window.WorkdeskWorkbench.selectIndependentConfig(values);
  return <Popover.Root open={open} onOpenChange={setOpen}>
    <Popover.Trigger asChild><Button id="wb-model" type="button" variant="ghost" role="combobox" aria-label="选择工作模型" aria-expanded={open} disabled={disabled} className="wk-model-picker-trigger" title="选择下一回合的模型和思考强度"><span className="wk-model-picker-level">{qwen?'官方思考配置':effortNames[selected]||selected}</span><span className="wk-model-picker-name">{modelName(v.model||'正在载入模型')}<ChevronRight/></span></Button></Popover.Trigger>
    <Popover.Portal><Popover.Content data-ui-module="workbench" className="wk-model-picker" side="top" align="end" sideOffset={10} collisionPadding={12} aria-label="模型和思考配置">
      <div className="wk-model-picker-top"><Zap/><span>{qwen?'官方思考配置':effortNames[efforts[preview]]||efforts[preview]}</span><Button type="button" variant="ghost" size="icon" aria-label="恢复默认思考强度" disabled={qwen||!efforts.length} onClick={()=>{const next=efforts.includes(profile.effort)?profile.effort:efforts[0];setPreview(efforts.indexOf(next));pick({workEffort:next});}}><RotateCcw/></Button></div>
      {!qwen&&efforts.length>1?<>
        <Slider.Root className="wk-effort-slider" aria-label="思考强度" value={[preview]} min={0} max={efforts.length-1} step={1} onValueChange={value=>setPreview(value[0])} onValueCommit={value=>pick({workEffort:efforts[value[0]]})}>
          <Slider.Track className="wk-effort-track"><Slider.Range className="wk-effort-range"/>{efforts.map((e,i)=><span key={e} className="wk-effort-dot" style={{left:`${i/(efforts.length-1)*100}%`}}/>)}</Slider.Track><Slider.Thumb className="wk-effort-thumb" aria-label="思考强度" aria-valuetext={effortNames[efforts[preview]]||efforts[preview]}/>
        </Slider.Root><div className="wk-effort-labels">{efforts.map((e,i)=><button type="button" key={e} aria-pressed={preview===i} onClick={()=>{setPreview(i);pick({workEffort:e});}}>{effortNames[e]||e}</button>)}</div>
      </>:<p className="wk-model-picker-note">{qwen?'当前官方 SDK 沿用原生思考设置，尚不支持完整开关。':'此模型使用固定的官方思考配置。'}</p>}
      <div className="wk-model-picker-divider"/><div className="wk-model-picker-list" role="listbox" aria-label="工作模型">
        {(profile?.enabled_models||profile?.models||[]).map((model:string)=><button type="button" key={model} role="option" aria-selected={v.model===model} onClick={()=>{pick({model,workEffort:''});setOpen(false);}}><Brain/><span>{modelName(model)}</span>{v.model===model&&<Check/>}</button>)}
        {unavailableModels.map((model:any)=><button type="button" key={model.model} role="option" aria-selected={false} disabled><Brain/><span>{model.display_name||modelName(model.model)} · 账号目录未列出</span></button>)}
      </div><p className="wk-model-picker-note">应用到下一回合</p>
    </Popover.Content></Popover.Portal>
  </Popover.Root>;
}
