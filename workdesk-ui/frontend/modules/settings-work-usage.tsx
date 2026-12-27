import { useEffect, useState, type ReactNode } from 'react';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { NativeSelect } from '../components/ui/native-select';
import { coreClient } from '../core/client';
import { formatMoney } from '../lib/format';
import { SettingsProjectBudget } from './settings-project-budget';
import './settings-token-usage.css';

type Model = { provider:string;partner_id?:string;api_provider?:string;account_id?:string;account_label?:string;route?:string;run_id?:string;model:string;billing_channel?:string;
  tokens:number|null;input:number|null;cache_hit:number|null;cache_miss:number|null;output:number|null;calls:number;native:number;records:number;unknown_usage_records:number;amount:string|null };
type Call = Model & {id:string;at:number;source:string;status:string;granularity?:string;estimate?:{amount:string;currency:string}|null};
type Step = { id:string;task_id:string;title?:string;state:string;started:number;ended:number|null;models:Model[];calls?:Call[] };
type Work = {id:string;title:string;project?:string;project_id?:string;mode?:string;updated:number;models:Model[];steps:Step[]};
const count = new Intl.NumberFormat('zh-CN');
const dateTime = new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',hour12:false,dateStyle:'short',timeStyle:'medium'});
const n = (v:number|null|undefined) => v == null ? '—' : count.format(v);
const tokenFields=[['input','输入合计'],['cache_hit','缓存命中输入'],['cache_miss','缓存未命中输入'],['output','输出 Tokens'],['tokens','总 Tokens']] as const;
function tokenTotals(rows:Model[]) {
  return Object.fromEntries(tokenFields.map(([key])=>{
    const values=rows.flatMap(row=>row[key]==null?[]:[row[key]]);
    return [key,values.length?values.reduce((sum,value)=>sum+value,0):null];
  })) as Pick<Model,(typeof tokenFields)[number][0]>;
}
const when = (v:number) => dateTime.format(v*1000);
const partners:Record<string,string> = {deepseek:'DeepSeek',codex:'ChatGPT',claude:'Claude',qwen:'Qwen',kimi:'Kimi',glm:'GLM',grok:'Grok',gemini:'Gemini'};
const who = (m:Model) => (partners[m.partner_id||m.provider]||m.partner_id||m.provider)+' / '+m.model;
const source = (m:Model) => (m.billing_channel==='deepseek_harness'?'DeepSeek Harness':m.api_provider?(partners[m.api_provider]||m.api_provider)+' API':'官方账号')+' · '+(m.account_label||m.account_id||'账号未记录');
const states:Record<string,string> = {COMPLETE:'完成',COMPLETED:'已完成',OBSERVED:'已记录',FAILED:'失败',FAILED_NO_SEND:'派发前失败',INTERRUPTED:'已中断',STOPPED_RUNTIME:'已停止',RUNNING:'运行中',REMOTE_UNKNOWN:'远端待核对',SEND_UNKNOWN:'派发待核对',SEND_INTENT:'已发起',CANCELLED:'已取消'};
function UsageDetails({label,children,className}:{label:ReactNode;children:ReactNode;className?:string}) {
  const [open,setOpen]=useState(false);
  return <details className={className} onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary>{label}</summary>{open&&children}
  </details>;
}
function Models({rows}:{rows:Model[]}) {
  return <div className="wd-token-scroll"><table className="wd-token-table">
    <thead><tr><th>伙伴 / 型号</th><th>来源 / 账号</th>{tokenFields.map(([key,label])=><th key={key}>{label}</th>)}<th>Token 费用估算</th><th>回执</th></tr></thead>
    <tbody>{rows.map((m,i)=><tr key={i}><th scope="row">{who(m)}</th><td>{source(m)}</td>{tokenFields.map(([key])=><td key={key}>{n(m[key])}</td>)}<td title={m.amount==null?undefined:m.amount+' CNY'}>{m.amount==null?'—':formatMoney(m.amount,'CNY')}</td><td>{m.calls||0} 条 API · {m.native||0} 条原生{m.unknown_usage_records>0&&<small className="wd-token-usage-note">{m.unknown_usage_records} 条用量待核</small>}</td></tr>)}</tbody>
  </table></div>;
}
function Calls({rows}:{rows:Call[]}) {
  return <UsageDetails label={'对应调用与原生用量（'+rows.length+' 条）'}><CallTable rows={rows}/></UsageDetails>;
}
function CallTable({rows}:{rows:Call[]}) {
  return <div className="wd-token-scroll"><table className="wd-token-table">
    <thead><tr><th>时间 / 运行</th><th>伙伴 / 型号</th><th>来源 / 账号</th><th>粒度 / 状态</th>{tokenFields.map(([key,label])=><th key={key}>{label}</th>)}<th>Token 费用估算</th></tr></thead>
    <tbody>{rows.map(row=><tr key={row.id}><td>{when(row.at)}{row.run_id&&<small className="wd-token-usage-note"><a href={'#work/partners/run/'+encodeURIComponent(row.run_id)}>查看原生运行</a></small>}</td><th scope="row">{who(row)}</th><td>{source(row)}</td><td>{row.granularity==='REQUEST_RECEIPT'?'逐请求回执':row.granularity==='NATIVE_CUMULATIVE'?'原生运行汇总':row.granularity==='NATIVE_MESSAGE'?'原生消息用量':row.granularity==='NO_USAGE_RECEIPT'?'缺少用量回执':'原生观测'} · {states[row.status]||row.status}</td>{tokenFields.map(([key])=><td key={key}>{n(row[key])}</td>)}<td>{row.estimate?row.estimate.amount+' '+row.estimate.currency:'—'}</td></tr>)}</tbody>
  </table></div>;
}
export function SettingsWorkUsage({identity=''}:{identity?:string}) {
  const [tasks,setTasks] = useState<Work[]>();
  const [task,setTask] = useState<Work>();
  const [failure,setFailure] = useState('');
  const [query,setQuery] = useState('');
  const [project,setProject] = useState('all');
  const [retry,refresh] = useState(0);
  useEffect(()=>{
    const abort=new AbortController();setFailure('');setTask(undefined);setTasks(undefined);
    coreClient.request<{tasks?:Work[];task?:Work}>('v1/work-usage'+(identity?'?'+new URLSearchParams({id:identity}):''),{signal:abort.signal})
      .then(value=>{if(!abort.signal.aborted){setTasks(value.tasks);setTask(value.task);}})
      .catch(error=>{if(!abort.signal.aborted)setFailure(error.message||'读取工作用量失败。');});
    return ()=>abort.abort();
  },[identity,retry]);
  const projects=[...new Set(tasks?.map(t=>t.project).filter(Boolean))] as string[];
  const filtered=tasks?.filter(t=>(project==='all'||t.project===project)&&(!query||[t.title,t.project,...t.models.map(who)].join(' ').toLocaleLowerCase().includes(query.toLocaleLowerCase())));
  const totals=tokenTotals(task?.models||[]);
  return <div className="wd-token-report">
    <div className="wd-token-heading"><h2>{task?.title||'按工作任务'}</h2><div className="wd-token-filters"><Button asChild size="sm" variant="outline"><a href={identity?'#settings/usage/tasks':'#settings/usage'}>{identity?'返回任务列表':'用量与额度'}</a></Button><Button size="sm" variant="outline" onClick={()=>refresh(v=>v+1)}>刷新用量</Button></div></div>
    {!identity&&<UsageDetails className="wd-settings-card wd-token-section" label="项目用量"><SettingsProjectBudget usageOnly/></UsageDetails>}
    {failure&&<p role="alert">{failure}</p>}
    {!failure&&!tasks&&!task&&<p role="status">正在读取本地工作用量…</p>}
    {task&&<><p>项目：{task.project||'项目外工作'} · 已记录 {n(totals.tokens)} Token · {task.steps.length} 次执行尝试</p>
      <section className="wd-settings-card wd-token-section"><h3>任务合计</h3><Models rows={task.models}/></section>
      <section className="wd-settings-card wd-token-section"><h3>轮次、阶段与重试</h3>{task.steps.length?task.steps.map((step,i)=><UsageDetails key={step.id}
        label={(step.title||'第 '+(i+1)+' 次执行')+' · '+(states[step.state]||step.state)+' · '+when(step.started)}>
        <p>{step.ended?'运行耗时 '+n(Math.max(0,Math.round(step.ended-step.started)))+' 秒':'尚无结束时间'} · <a href={'#control/task/'+encodeURIComponent(step.task_id)}>查看工作回合</a></p>
        <Models rows={step.models}/><Calls rows={step.calls||[]}/>
      </UsageDetails>):<p>暂无执行记录。</p>}</section></>}
    {tasks&&<><div className="wd-token-filters"><Input aria-label="搜索工作任务" placeholder="搜索任务、项目或模型" value={query} onChange={e=>setQuery(e.target.value)}/><NativeSelect aria-label="用量项目" value={project} onChange={e=>setProject(e.target.value)}><option value="all">全部项目</option>{projects.map(name=><option value={name} key={name}>{name}</option>)}</NativeSelect></div>
      <section className="wd-settings-card wd-token-section">{filtered?.length?<div className="wd-token-scroll"><table className="wd-token-table"><thead><tr><th>工作任务</th><th>项目</th>{tokenFields.map(([key,label])=><th key={key}>{label}</th>)}<th>最近更新</th></tr></thead><tbody>{filtered.map(t=>{const values=tokenTotals(t.models);return <tr key={t.id}><th scope="row"><a href={'#settings/usage/tasks/'+encodeURIComponent(t.id)}>{t.title}</a></th><td>{t.project||'项目外工作'}</td>{tokenFields.map(([key])=><td key={key}>{n(values[key])}</td>)}<td>{when(t.updated)}</td></tr>;})}</tbody></table></div>:<p>暂无匹配的工作用量记录。</p>}</section></>}
    <p className="wd-settings-note">Token 费用按 Workdesk 已保存的用量估算。实际扣款以服务商账单为准。</p>
  </div>;
}
