import { useEffect, useState, type ReactNode } from 'react';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { NativeSelect } from '../components/ui/native-select';
import { formatMoney } from '../lib/format';
import { keyLabel, useUsageSource, type ReceiptSource, type UsageSources } from './settings-usage-source';
import type { Call } from './settings-token-usage';
import './settings-token-usage.css';

type Model = ReceiptSource & { provider:string;partner_id?:string;account_id?:string;account_label?:string;route?:string;run_id?:string;model:string;billing_channel?:string;
  tokens:number|null;input:number|null;cache_hit:number|null;cache_miss:number|null;output:number|null;calls:number;native:number;records:number;unknown_usage_records:number;amount:string|null };
type Step = { id:string;run_id?:string;task_id:string;title?:string;state:string;started:number;ended:number|null;models:Model[];calls?:Call[] };
export type Work = {id:string;unassigned?:boolean;chat_title?:string;started?:number;project?:string;project_id?:string;mode?:string;updated:number;models:Model[];steps:Step[]};
const count = new Intl.NumberFormat('zh-CN');
const dateTime = new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',hour12:false,dateStyle:'short',timeStyle:'medium'});
const n = (v:number|null|undefined) => v == null ? '—' : count.format(v);
const tokenFields=[['input','输入'],['cache_hit','缓存命中'],['cache_miss','未命中'],['output','输出'],['tokens','总 Token']] as const;
function tokenTotals(rows:Model[]) {
  return Object.fromEntries(tokenFields.map(([key])=>{
    const values=rows.flatMap(row=>row[key]==null?[]:[row[key]]);
    return [key,values.length?values.reduce((sum,value)=>sum+value,0):null];
  })) as Pick<Model,(typeof tokenFields)[number][0]>;
}
type UsageNames = {unassigned?:boolean;project?:string|null;chat_title?:string|null};
const dateOnly = new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'});
export function shortUsageText(text:string,limit=24) {
  const clean=text.replace(/\s+/g,' ').trim();
  const chars=Array.from(clean);
  return chars.length>limit ? chars.slice(0,limit-1).join('')+'…' : clean;
}
function names(row:UsageNames) {
  return [row.project?.trim()||'无项目',row.chat_title?.trim()||(row.unassigned?'未归入任务':'未关联聊天')];
}
export function UsageName({row,stacked=false,hint}:{row:UsageNames;stacked?:boolean;hint?:string}) {
  const [project,chat]=names(row);
  return <span className={'wd-usage-name'+(stacked?' is-stacked':'')} title={[project+' - '+chat,hint].filter(Boolean).join('\n')}>
    <span>{shortUsageText(project,18)}</span>{!stacked&&<span className="wd-usage-divider"> - </span>}
    <span>{shortUsageText(chat)}</span>
  </span>;
}
function totalLabel(rows:Model[]) {
  const {tokens}=tokenTotals(rows);
  if(tokens==null)return '—';
  const partial=rows.some(row=>row.tokens==null||row.unknown_usage_records>0);
  return (partial?'已知 ':'')+n(tokens)+' Token';
}
const when = (v:number) => dateTime.format(v*1000);
export const partners:Record<string,string> = {deepseek:'DeepSeek',codex:'ChatGPT',claude:'Claude',qwen:'Qwen',kimi:'Kimi',glm:'GLM',grok:'Grok',gemini:'Gemini',unknown:'待核对'};
const who = (m:Model|Call) => (partners[m.partner_id||m.provider]||m.partner_id||m.provider)+' / '+m.model;
function source(m:Model|Call,options?:UsageSources) {
  if(m.provider==='unknown'||m.api_provider==='unknown')return '来源待核对';
  if(m.api_provider){
    const vendor=options?.providers.find(p=>p.id===m.api_provider)?.name||m.api_provider;
    return vendor+' API · '+keyLabel(m);
  }
  return (m.billing_channel==='deepseek_harness'?'DeepSeek Harness':'官方账号')+' · '+(m.account_label||'账号未记录');
}
const states:Record<string,string> = {COMPLETE:'完成',COMPLETED:'已完成',OBSERVED:'已记录',FAILED:'失败',HTTP_ERROR:'厂商返回错误',FAILED_NO_SEND:'派发前失败',INTERRUPTED:'已中断',STOPPED_RUNTIME:'已停止',RUNNING:'运行中',REMOTE_UNKNOWN:'远端待核对',SEND_UNKNOWN:'派发待核对',SEND_INTENT:'已发起',CANCELLED:'已取消'};
function UsageDetails({label,children,className}:{label:ReactNode;children:ReactNode;className?:string}) {
  const [open,setOpen]=useState(false);
  return <details className={className} onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary>{label}</summary>{open&&children}
  </details>;
}
function Receipt({row,onReceipt}:{row:Model|Call;onReceipt?:(call:Call)=>void}) {
  const {options}=useUsageSource();
  const isCall='at' in row;
  const cost=isCall?row.estimate?.amount:row.amount;
  return <div className="wd-usage-receipt">
    <div>
      <strong title={who(row)}>{shortUsageText(who(row),40)}</strong>
      <small>{source(row,options)}</small>
      {isCall&&onReceipt&&<button type="button" className="wd-usage-call" onClick={()=>onReceipt(row)}>查看调用详情</button>}
      {isCall?<small>{when(row.at)} · {granularity(row.granularity)} · {states[row.status]||row.status}
        {row.run_id&&<> · <a href={'#work/partners/run/'+encodeURIComponent(row.run_id)}>查看原生运行</a></>}</small>
        :<small>已核实请求 {row.calls?n(row.calls)+' 次':'未提供'}{row.native>0&&' · 原生记录 '+n(row.native)+' 条'}
          {row.unknown_usage_records>0&&' · '+n(row.unknown_usage_records)+' 条用量待核'}</small>}
    </div>
    <dl>{tokenFields.map(([key,label])=><div key={key}><dt>{label}</dt><dd>{n(row[key])}</dd></div>)}
      <div><dt>估算费用</dt><dd title={cost==null?undefined:cost+' '+(isCall?row.estimate?.currency:'CNY')}>
        {cost==null?'—':formatMoney(cost,isCall?row.estimate?.currency||'CNY':'CNY')}</dd></div>
    </dl>
  </div>;
}
export function granularity(value?:string) {
  if(value==='NON_MODEL_REQUEST')return '模型目录或计数查询';
  if(value==='TOOL_RECEIPT')return '工具调用回执';
  return value==='REQUEST_INTENT_ONLY'?'请求未核实':value==='REQUEST_RECEIPT'?'逐请求回执':value==='NATIVE_CUMULATIVE'?'原生运行汇总':
    value==='NATIVE_MESSAGE'?'原生消息用量':value==='NO_USAGE_RECEIPT'?'缺少用量回执':'原生观测记录';
}
function Models({rows}:{rows:Model[]}) {
  return rows.length?<div>{rows.map((row,i)=><Receipt key={i} row={row}/>)}</div>
    :<p className="wd-token-detail">暂无用量回执。</p>;
}
export function SettingsWorkUsage({tasks,task,identity,initialProject,onReceipt}:{tasks?:Work[];task?:Work|null;identity:string;initialProject:string;onReceipt:(call:Call)=>void}) {
  const {selection,query,setQuery,project,setProject}=useUsageSource();
  useEffect(()=>{if(initialProject){setProject(initialProject);setQuery('');}},[initialProject,setProject,setQuery]);
  const projects=new Map(tasks?.flatMap(t=>t.project_id&&t.project?[[t.project_id,t.project] as const]:[]));
  const search=query.trim().toLocaleLowerCase();
  const filtered=tasks?.filter(t=>(project==='all'||(t.project_id||'none')===project)
      &&(!search||[...names(t),...t.models.map(who)].join(' ').toLocaleLowerCase().includes(search)));
  return <>
    {identity&&<div><Button asChild size="sm" variant="outline"><a href="#settings/usage/tasks">返回任务列表</a></Button></div>}
    {identity&&!task&&<p role="status">所选范围内没有这项工作的用量记录。</p>}
    {task&&<>
      <section className="wd-settings-card wd-token-section">
        <div className="wd-usage-row wd-usage-summary"><UsageName row={task}/><strong>{totalLabel(task.models)}</strong>
          <time>{dateOnly.format((task.started||task.updated)*1000)}</time></div>
        <h3>{selection.api_key_id==='all'&&selection.vendor==='all'?'任务合计':'筛选结果合计'}</h3><Models rows={task.models}/>
      </section>
      <section className="wd-settings-card wd-token-section"><h3>执行明细</h3>
        {task.steps.length?task.steps.map((step,i)=><UsageDetails key={step.id}
          label={shortUsageText(step.title||'第 '+(i+1)+' 次执行')+' · '+(states[step.state]||step.state)+' · '+when(step.started)}>
          {step.ended!=null&&<p>运行耗时 {n(Math.max(0,Math.round(step.ended-step.started)))} 秒</p>}
          {step.task_id&&!step.run_id&&<a href={'#control/task/'+encodeURIComponent(step.task_id)}>查看工作回合</a>}
          {step.calls?.length?step.calls.map(row=><Receipt key={row.source+':'+row.id} row={row} onReceipt={onReceipt}/>):<Models rows={step.models}/>}
        </UsageDetails>):<p>暂无执行记录。</p>}
      </section>
      <p className="wd-settings-note">费用按已保存的用量估算，实际扣款以服务商账单为准。</p>
    </>}
    {tasks&&<>
      <div className="wd-usage-search">
        <Input aria-label="搜索工作任务" placeholder="搜索项目、聊天或模型" value={query} onChange={e=>setQuery(e.target.value)}/>
        <NativeSelect aria-label="用量项目" value={project} onChange={e=>setProject(e.target.value)}>
          <option value="all">全部项目</option>
          {project!=='all'&&project!=='none'&&!projects.has(project)&&<option value={project}>所选项目暂无记录</option>}
          {(project==='none'||tasks.some(t=>!t.project_id))&&<option value="none">无项目</option>}
          {[...projects].map(([id,name])=><option key={id} value={id}>{shortUsageText(name,18)}</option>)}
        </NativeSelect>
      </div>
      <section className="wd-settings-card wd-token-section wd-usage-list" aria-label="工作用量">
        {filtered?.length?<><div className="wd-usage-row wd-usage-columns"><span>项目 - 聊天</span><span>总 Token</span><span>任务日期</span></div>
          {filtered.map(t=><a className="wd-usage-row" key={t.id} href={'#settings/usage/tasks/'+encodeURIComponent(t.id)}>
            <UsageName row={t}/><strong>{totalLabel(t.models)}</strong>
            <time title="所选范围内最近一次用量日期">{dateOnly.format((t.started||t.updated)*1000)}</time>
          </a>)}</>:<p className="wd-token-detail">所选范围内暂无匹配的项目任务。</p>}
      </section>
    </>}
  </>;
}
