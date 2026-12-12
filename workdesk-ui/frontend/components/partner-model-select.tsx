import {useRef,useState} from 'react';
import {modelName} from '../lib/partner-labels';
import {NativeSelect} from './ui/native-select';

type Model={id:string;name?:string};

export function PartnerModelSelect({models,value,onChange,label,disabled,empty='请选择连接',variant='workspace'}:{
  models:Model[];value:string;onChange:(id:string)=>void;label:string;disabled?:boolean;empty?:string;variant?:'workspace'|'settings';
}) {
  const [expanded,setExpanded]=useState(false);
  const [search,setSearch]=useState('');
  const trigger=useRef<HTMLSelectElement>(null);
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
  const items=models.length<=limit?models:quick;
  const matches=models.filter((model,i)=>search.trim().toLowerCase().split(/\s+/).every(word=>(model.id+' '+names[i]).toLowerCase().includes(word)));
  const dated=(m:Model)=>/-\d{4}-\d{2}-\d{2}$/.test(m.id);
  const groups:[string, Model[]][] = [
    ['常用',matches.filter(m=>quick.includes(m))],
    ['其他型号',matches.filter(m=>!quick.includes(m)&&!dated(m))],
    ['指定版本',matches.filter(m=>!quick.includes(m)&&dated(m))]
  ];
  function close(id?:string) {
    if(id)onChange(id);
    setExpanded(false);setSearch('');
    requestAnimationFrame(()=>trigger.current?.focus());
  }
  const Select=variant==='settings'?NativeSelect:'select';
  return <><Select data-long={(current?names[models.indexOf(current)]:value).length>16||undefined} ref={trigger} aria-label={label} title={value||undefined} disabled={disabled} value={value} style={{minWidth:0,maxWidth:'100%',width:'100%'}} onChange={event=>{
    if(event.currentTarget.selectedOptions[0]?.dataset.more){setExpanded(true);return;}
    close(event.currentTarget.value);
  }}>
    {!current&&<option disabled value={value}>{value?short(value)+'（当前目录不可用）':empty}</option>}
    {items.map(model=>{
      const index=models.indexOf(model),display=labels[index];
      return <option key={model.id} value={model.id} title={model.id}>{labels.indexOf(display)===labels.lastIndexOf(display)?display:model.id}</option>;
    })}
    {items.length<models.length&&<option data-more="true" value=" show more ">其他可用型号（共 {models.length} 项）</option>}
  </Select>
  {expanded&&!disabled&&<div className="wd-model-search" onKeyDown={event=>{
    if(event.nativeEvent.isComposing)return;
    if(event.key==='Escape'){event.preventDefault();event.stopPropagation();close();}
    if(event.key==='Enter'&&event.target instanceof HTMLInputElement){
      event.preventDefault();event.stopPropagation();if(matches.length===1)close(matches[0].id);
    }
  }}>
    <div><input autoFocus type="search" aria-label="搜索型号" value={search} onChange={event=>setSearch(event.currentTarget.value)}
      placeholder="搜索名称、版本或日期"/><button type="button" onClick={()=>close()}>收起</button></div>
    <section aria-label="可用型号">
      {!matches.length&&<small role="status">没有匹配的型号</small>}
      {groups.map(([heading,rows])=>{
        return rows.length>0&&<div key={heading}><small>{heading} · {rows.length}</small>{rows.map(model=>{
          const name=names[models.indexOf(model)];
          return <button key={model.id} type="button" title={model.id} aria-pressed={value===model.id}
            onClick={()=>close(model.id)}>{name}{name!==model.id&&<small>{model.id}</small>}</button>;
        })}</div>;
      })}
    </section>
  </div>}</>;
}
