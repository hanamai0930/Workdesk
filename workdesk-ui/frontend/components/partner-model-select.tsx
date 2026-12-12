import {useState} from 'react';
import {modelName} from '../lib/partner-labels';
import {NativeSelect} from './ui/native-select';

type Model={id:string;name?:string};

export function PartnerModelSelect({models,value,onChange,label,disabled,empty='请选择连接',variant='workspace'}:{
  models:Model[];value:string;onChange:(id:string)=>void;label:string;disabled?:boolean;empty?:string;variant?:'workspace'|'settings';
}) {
  const [expanded,setExpanded]=useState(false);
  const current=models.find(model=>model.id===value);
  const names=models.map(model=>modelName(model.id,model.name));
  const short=(text:string)=>text.length>40?text.slice(0,22)+'…'+text.slice(-13):text;
  const labels=names.map(short);
  const limit=7;
  function priority(model:Model) {
    if(model===current)return 0;
    if(/^qwen(?:[\d.]+)?-(?:plus|max|flash|turbo|coder)$/i.test(model.id))return 1;
    return /-\d{4}-\d{2}-\d{2}$/.test(model.id)?3:2;
  }
  const quick=[...models].sort((a,b)=>priority(a)-priority(b)).slice(0,limit);
  const items=expanded||models.length<=limit?models:quick;
  const Select=variant==='settings'?NativeSelect:'select';
  return <Select aria-label={label} title={value||undefined} disabled={disabled} value={value} style={{minWidth:0,maxWidth:'100%',width:'100%'}} onChange={event=>{
    if(event.currentTarget.selectedOptions[0]?.dataset.more){setExpanded(true);return;}
    onChange(event.currentTarget.value);
  }}>
    {!current&&<option disabled value={value}>{value?short(value)+'（当前目录不可用）':empty}</option>}
    {items.map(model=>{
      const index=models.indexOf(model),display=labels[index];
      return <option key={model.id} value={model.id} title={model.id}>{labels.indexOf(display)===labels.lastIndexOf(display)?display:model.id}</option>;
    })}
    {items.length<models.length&&<option data-more="true" value=" show more ">其他可用型号（共 {models.length} 项）</option>}
  </Select>;
}
