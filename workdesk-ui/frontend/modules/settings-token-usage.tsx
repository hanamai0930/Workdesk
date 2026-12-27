import { useEffect, useRef, useState } from 'react';
import { ArrowUpRight, ChevronRight, RefreshCw } from 'lucide-react';
import { Button } from '../components/ui/button';
import { NativeSelect } from '../components/ui/native-select';
import { formatMoney } from '../lib/format';
import type { Partner } from './partners';
import { UsageName, shortUsageText, granularity, SettingsWorkUsage, type Work } from './settings-work-usage';
import { keyLabel, UsageSourceFilters, usageMatches, useUsageSource, type ReceiptSource, type UsageSources } from './settings-usage-source';
import './settings-token-usage.css';

type Tokens = { input: number | null; cache_hit: number | null; cache_miss: number | null; output: number | null; tokens: number | null };
type Counts = Tokens & { calls: number; native: number; records: number; cache_receipts: number; estimated_records: number; amount: string|null;unknown_usage_records?:number };
type Bucket = Counts & { date: string };
type UsageIdentity = {partner_id?:string;api_provider?:string;account_id?:string;account_label?:string;route?:'account'|'api';run_id?:string;run_ids?:string[];usage_note?:string;usage_complete?:boolean;billing_channel?:string};
type Call = Tokens & UsageIdentity & ReceiptSource & { id: string; at: number; provider: string; model: string; source: string; status: string;
  task_id?:string;business_task_id?:string;chat_title?:string;project?:string;stage?:string;granularity?:string;
  estimate: { amount: string|null; period: 'peak' | 'off_peak'; time_basis: string; currency: string } | null };
type Report = {partners:Partner[];view:ViewName;rate_basis?:{version:string;reference_date:string;source:string};
  as_of:number; days:number; page:number; page_size:number; count:number; date_first:string; date_last:string;
  totals:Counts; daily:Bucket[]; usage_sources:UsageSources; tasks?:Work[];task?:Work|null;
  vendors:{id:string;name:string;account?:Counts;api?:Counts;unknown?:Counts}[];
  models:(Counts & {vendor:string;model:string;partner_id?:string})[];rows:Call[] };
type View = 'daily' | 'weekly' | 'cumulative';
type Chart = 'heatmap' | 'bars';

const count = new Intl.NumberFormat('zh-CN');
const dayMs = 86400000;
const fields = [['tokens','总 Tokens'], ['cache_hit','缓存命中输入'], ['cache_miss','缓存未命中输入'], ['output','输出 Tokens']] as const;
const breakdown = [['input','输入合计'], ...fields.slice(1), fields[0]] as const;
const token = (value?: number | null) => value == null ? '—' : count.format(value);
const partnerName = (report:Report,key:string) => report.partners?.find(item=>item.id===key)?.name||key;
const apiName = (report:Report,key:string) => report.usage_sources?.providers.find(item=>item.id===key)?.name||(key==='unknown'?'待核对':key);
function origin(report:Report,row:UsageIdentity&{provider:string;source?:string}){
  if(row.provider==='unknown')return '来源待核对';
  const api=row.api_provider||(['api_chat','gateway','search'].includes(row.source||'')?row.provider:undefined);
  const channel=row.billing_channel==='deepseek_harness'?'DeepSeek Harness':api?apiName(report,api)+' API':'官方账号';
  return api?channel:channel+' · '+(row.account_label||'账号未记录');
}
const identityKey=(row:UsageIdentity&{provider:string;model:string})=>[row.partner_id||row.provider,row.api_provider,row.account_id,row.route,row.run_id,row.model,row.billing_channel].join(':');
const shortDate = (date: string) => date.slice(5).replace('-', '/');
const iso = (time: number) => new Date(time).toISOString().slice(0, 10);
const price = (amount: string|null|undefined, currency = 'CNY') => amount==null?'—':formatMoney(amount, currency);
const cutoffTime=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',timeStyle:'medium',hourCycle:'h23'});
const dayLabel = (date: string, value?: Bucket) =>
  date + (value?.tokens != null ? ' · ' + token(value.tokens) + ' Tokens' : ' · 无 Token 回执');
const sources: Record<string, string> = {
  api_chat: 'API Chat', gateway: 'Work API', search: '搜索 API',
  deepseek_native: '原生模型响应', qwen_native: '原生回合', codex_native: '原生回合',
  partner_native: '官方工作端回执',
  partner_gateway: '工作端 API 请求', partner_request_unknown: 'API 请求待核',
  partner_native_unknown: '原生用量待核',
};
const statuses: Record<string, string> = {
  COMPLETE: '完成', COMPLETED: '完成', FAILED: '失败', INTERRUPTED: '已停止',
  STOPPED_RUNTIME: '已停止', RUNNING: '进行中', SEND_INTENT: '已发起', SEND_UNKNOWN: '待核对',
};
const timeBasis: Record<string,string> = {
  provider_created:'官方响应创建时间', request_sent:'请求发送时间', request_created:'请求登记时间',
  turn_created:'历史会话发起时间', response_observed:'原生响应回执记录时间',
};

function Metrics({ items }: { items: [string, string, string?][] }) {
  return <div className="wd-token-metrics">
    {items.map(([label, value, exact]) => <div className="wd-settings-card wd-token-metric" key={label}>
      <span>{label}</span><strong title={exact}>{value}</strong>
    </div>)}
  </div>;
}

function Heatmap({ report }: { report: Report }) {
  const byDate = new Map(report.daily.map(row => [row.date,row]));
  const [preview,setPreview] = useState<string | null>(null);
  const scroll = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const container = scroll.current;
    if (container) container.scrollLeft = container.scrollWidth;
  }, []);
  const current = preview || report.daily.at(-1)?.date || report.date_last;
  const start = Date.parse(report.date_first), end = Date.parse(report.date_last);
  const firstMonday = start - ((new Date(start).getUTCDay() + 6) % 7) * dayMs;
  const weeks = Array.from({length: Math.ceil((end - firstMonday + dayMs) / (dayMs * 7))}, (_,i) => firstMonday + i * 7 * dayMs);
  const magnitude = Math.max(1,...report.daily.map(row=>row.tokens??0));
  return <div className="wd-token-plot">
    <div className="wd-token-scroll" ref={scroll}>
      <div className="wd-token-calendar" aria-label="每日 Token 活动图">
        {weeks.map((week,i) => {
          const days = Array.from({length:7}, (_,j)=>week+j*dayMs);
          const monthStart = days.find(day=>day>=start&&day<=end&&new Date(day).getUTCDate()===1);
          const month = monthStart!=null||i===0 ? new Date(monthStart??start).getUTCMonth()+1 : null;
          return <div className="wd-token-week" key={week}>
            {days.map(day=>{
              const date=iso(day), value=byDate.get(date);
              const total=value?.tokens??0, level=total>0?Math.max(1,Math.ceil(4*Math.sqrt(total/magnitude))):0;
              return day < start || day > end ? <div key={day} className="wd-token-blank"/> :
                <button type="button" key={day} data-level={level} data-day={date}
                  className="wd-token-square" title={dayLabel(date,value)} aria-label={dayLabel(date,value)}
                  aria-pressed={date===current} tabIndex={value||date===current?0:-1}
                  onMouseEnter={()=>setPreview(date)} onFocus={()=>setPreview(date)} onClick={()=>setPreview(date)}>
                  <span aria-hidden="true"/>
                </button>;
            })}
            <span className="wd-token-month">{month==null?'':month+'月'}</span>
          </div>;
        })}
      </div>
    </div>
    <div className="wd-token-plot-readout">
      <strong>{dayLabel(current,byDate.get(current))}</strong>
      <span className="wd-token-scale" aria-label="颜色由少到多">少 {[0,1,2,3,4].map(level=><i data-level={level} key={level}/>)} 多</span>
    </div>
    {byDate.get(current)?.tokens!=null&&<p className="wd-token-detail">
      命中 {token(byDate.get(current)?.cache_hit)} · 未命中 {token(byDate.get(current)?.cache_miss)} · 输出 {token(byDate.get(current)?.output)}
    </p>}
  </div>;
}

type Bar = { label: string; value: number; description: string; details?: string };
function Bars({ bars, label, unit }: { bars: Bar[]; label: string; unit: 'Tokens' | 'CNY' | '次' }) {
  const [selected, setSelected] = useState<number | null>(null);
  const observedMax=Math.max(0,...bars.map(bar=>Number.isFinite(bar.value)?bar.value:0));
  const max=observedMax||1;
  const tick=(value:number)=>new Intl.NumberFormat('zh-CN',{maximumSignificantDigits:4}).format(value);
  const current=bars[selected??bars.map(bar=>bar.value>0).lastIndexOf(true)];
  return <div className="wd-token-plot">
    <p className="wd-token-axis-unit">单位：{unit}{unit==='CNY'?'（估算）':''}</p>
    <div className="wd-token-bar-layout">
    <div className="wd-token-y-axis" aria-label={'纵轴，单位 '+unit}>
      <span>{tick(max)}</span><span>{tick(max/2)}</span><span>0</span>
    </div>
    <div className="wd-token-scroll">
      <div className="wd-token-bars" style={{minWidth: Math.max(252,bars.length*11)}} aria-label={label}>
        {bars.map((bar,i)=><button type="button" className="wd-token-bar" title={bar.description}
          aria-label={bar.description} aria-pressed={selected===i} key={i}
          onClick={()=>setSelected(i)} onFocus={()=>setSelected(i)} onMouseEnter={()=>setSelected(i)}>
          <span style={{height:bar.value>0?bar.value/max*100+'%':'2px'}} data-empty={bar.value===0}/>
        </button>)}
      </div>
    </div>
    </div>
    <div className="wd-token-plot-readout"><span>{bars[0]?.label}</span><strong>{current?.description || '暂无记录'}</strong><span>{bars.at(-1)?.label}</span></div>
    {current?.details&&<p className="wd-token-detail">{current.details}</p>}
  </div>;
}

function tokenSeries(report: Report, view: View):Bar[] {
  const start=Date.parse(report.date_first), end=Date.parse(report.date_last);
  const daily=view==='daily', cumulative=view==='cumulative';
  const first=daily?start:start-((new Date(start).getUTCDay()+6)%7)*dayMs;
  const size=dayMs*(daily?1:7);
  const slots=new Map<number,Partial<Tokens>>();
  const keys=['tokens','cache_hit','cache_miss','output'] as const;
  function add(bucket:Partial<Tokens>, source:Partial<Tokens>) {
    for(const key of keys)if(source[key]!=null)bucket[key]=(bucket[key]??0)+source[key];
  }
  for (const row of report.daily) {
    const index=Math.floor((Date.parse(row.date)-first)/size);
    const bucket=slots.get(index)||{};
    add(bucket,row);slots.set(index,bucket);
  }
  const running:Partial<Tokens>={};
  return Array.from({length:Math.ceil((end-first+dayMs)/size)},(_,i)=>{
    const from=iso(Math.max(start,first+i*size)), to=iso(Math.min(end,first+(i+1)*size-dayMs));
    const bucket=slots.get(i)||{};
    if(cumulative)add(running,bucket);
    const values=cumulative?running:bucket, label=shortDate(from);
    const range=from===to?label:label+'–'+shortDate(to);
    return {label,value:values.tokens??0,description:range+' · '+(values.tokens==null?'无 Token 回执':
      (cumulative?'累计 ':'')+token(values.tokens)+' Tokens'), details:values.tokens==null?undefined:
      '缓存命中 '+token(values.cache_hit)+' · 缓存未命中 '+token(values.cache_miss)+' · 输出 '+token(values.output)};
  });
}

function PeriodHeatmap({series}:{series:Bar[]}) {
  const [selected,setSelected]=useState<number>();
  const value=series[selected??series.map(row=>row.value>0).lastIndexOf(true)]??series.at(-1);
  const max=Math.max(1,...series.map(row=>row.value));
  return <div className="wd-token-plot">
    <div className="wd-token-scroll"><div className="wd-token-calendar wd-token-period-heatmap" role="group" aria-label="每周 Token 活动图">
      {series.map((row,index)=><button className="wd-token-square" type="button" key={row.label+index}
        aria-label={row.description} aria-pressed={value===row} title={row.description}
        data-level={Math.ceil(4*Math.sqrt(row.value/max))} onFocus={()=>setSelected(index)} onClick={()=>setSelected(index)}><span/></button>)}
    </div></div>
    <div className="wd-token-plot-readout"><strong>{value?.description||'暂无记录'}</strong>
      <span className="wd-token-scale" aria-label="颜色由少到多">少 {[0,1,2,3,4].map(level=><i data-level={level} key={level}/>)} 多</span></div>
    {value?.details&&<p className="wd-token-detail">{value.details}</p>}
  </div>;
}

function TokenActivity({ report }: { report: Report }) {
  const [view,setView]=useState<View>('daily');
  const [chart,setChart]=useState<Chart>('heatmap');
  const series=tokenSeries(report,view);
  const [metric,setMetric]=useState<'tokens'|'cost'|'calls'>('tokens');
  const chartKey=view+metric+report.as_of;
  const byDay=new Map(report.daily.map(day=>[day.date,day]));
  const bars=Array.from({length:report.days},(_,i)=>{
    const date=iso(Date.parse(report.date_first)+i*dayMs), day=byDay.get(date),label=shortDate(date);
    if(metric==='cost')return {label,value:Number(day?.amount??0),description:date+' · '+(day?.amount!=null?
      price(day.amount)+'（原始估算 CNY '+day.amount+'）':'没有可估算的回执')};
    return {label,value:day?.calls??0,description:date+' · '+(day?.calls?token(day.calls)+' 次已核实请求':day?'请求次数未提供':'暂无记录')};
  });
  return <>
    <Metrics items={fields.map(([key,label])=>[label,token(report.totals[key])])}/>
    <section className="wd-settings-card wd-token-section" aria-label="Token 活动图">
      <div className="wd-token-heading">
        <NativeSelect aria-label="趋势指标" size="sm" value={metric} onChange={e=>setMetric(e.target.value as typeof metric)}>
          <option value="tokens">Token 用量</option><option value="calls">已核实请求次数</option><option value="cost">估算费用</option>
        </NativeSelect>
        {metric==='tokens'&&<div className="wd-token-filters"><div className="wd-settings-theme" role="group" aria-label="活动统计方式">
          {([['daily','每天'],['weekly','每周'],['cumulative','累计总量']] as const).map(([key,label])=>
            <Button key={key} type="button" variant="ghost" aria-pressed={view===key} onClick={()=>setView(key)}>{label}</Button>)}
        </div><div className="wd-settings-theme" role="group" aria-label="活动图表类型">
          {([['heatmap','热力图'],['bars','柱状图']] as const).map(([key,label])=>
            <Button key={key} type="button" variant="ghost" aria-pressed={chart===key} onClick={()=>setChart(key)}>{label}</Button>)}
        </div></div>}
      </div>
      {metric!=='tokens'?<Bars key={chartKey} bars={bars} label={metric==='calls'?'每日已核实请求':'每日估算费用'} unit={metric==='calls'?'次':'CNY'}/>:
        chart==='bars'?<Bars key={chartKey} bars={series} label="Token 活动柱状图" unit="Tokens"/>:
        view==='daily'?<Heatmap key={chartKey} report={report}/>:<PeriodHeatmap key={chartKey} series={series}/>}
    </section>
    {metric==='cost'&&<p className="wd-settings-note">估算覆盖 {token(report.totals.estimated_records)} / {token(report.totals.records)} 条回执，实际扣款以厂商账单为准。</p>}
    {!report.totals.records&&<p className="wd-token-detail">所选范围内暂无用量。</p>}
  </>;
}

function ModelSummary({ report }: { report: Report }) {
  return <>
    <Metrics items={fields.map(([key,label])=>[label,token(report.totals[key])])}/>
    <section className="wd-settings-card wd-token-section" aria-label="按模型统计">
      {report.models.length?<div className="wd-token-scroll"><table className="wd-token-table wd-usage-models">
        <thead><tr><th>模型</th><th>总 Token</th><th>输入</th><th>缓存命中</th><th>未命中</th><th>输出</th></tr></thead>
        <tbody>{report.models.map(row=><tr key={JSON.stringify([row.vendor,row.model,row.partner_id])}>
          <th scope="row"><span title={row.model}>{row.model}</span>
            <small>{row.vendor==='unknown'?'厂商待核对':apiName(report,row.vendor)}{row.partner_id&&' · '+partnerName(report,row.partner_id)}</small></th>
          <td data-title="总 Token">{known(row)}</td><td data-title="输入">{token(row.input)}</td><td data-title="缓存命中">{token(row.cache_hit)}</td>
          <td data-title="未命中">{token(row.cache_miss)}</td><td data-title="输出">{token(row.output)}</td>
        </tr>)}</tbody>
      </table></div>:<p className="wd-token-detail">所选范围内暂无模型用量。</p>}
    </section>
    {!!report.totals.records&&<p className="wd-settings-note">缓存明细覆盖 {token(report.totals.cache_receipts)} / {token(report.totals.records)} 条记录。</p>}
  </>;
}

function known(row?:Counts){
  return (row?.tokens!=null&&row.unknown_usage_records?'已知 ':'')+token(row?.tokens);
}

function ByPartner({report}:{report:Report}){
  const {vendors}=report;
  const pending=vendors.some(v=>v.unknown);
  return <>
    <section className="wd-settings-card wd-token-section" aria-label="按厂商统计">
      <div className="wd-token-scroll"><table className="wd-token-table wd-usage-vendors">
        <thead><tr><th>伙伴</th><th>账号</th><th>API</th>{pending&&<th>渠道待核对</th>}<th>总 Token</th></tr></thead>
        <tbody>{vendors.map(v=>{
          const name=apiName(report,v.id);
          const channels=[v.account,v.api,v.unknown].filter((n):n is Counts=>!!n);
          const sum=channels.reduce<number|null>((n,t)=>t.tokens==null?n:(n??0)+t.tokens,null);
          return <tr key={v.id}><th scope="row">{v.name}{v.id!=='unknown'&&name!==v.name&&<small>{name}</small>}</th>
            <td data-title="账号">{known(v.account)}</td><td data-title="API">{known(v.api)}</td>{pending&&<td data-title="渠道待核对">{known(v.unknown)}</td>}
            <td data-title="总 Token">{sum!=null&&channels.some(c=>c.unknown_usage_records)?'已知 ':''}{token(sum)}</td>
          </tr>;
        })}</tbody>
      </table></div>
      {!report.totals.records&&<p className="wd-token-detail">所选范围内暂无用量。</p>}
    </section>
    <p className="wd-settings-note">按提供模型服务的厂商归集。指定密钥后只统计该密钥的 API 用量。执行伙伴见明细。</p>
  </>;
}

const callTime=(at:number)=>new Date(at*1000).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false});
function CallDetails({ report, setPage }: { report: Report; setPage: (page: number) => void }) {
  const [call,setCall]=useState<Call>();
  const dialog=useRef<HTMLDialogElement>(null);
  useEffect(()=>{if(call&&!dialog.current?.open)dialog.current?.showModal();},[call]);
  const maxPage=Math.max(1,Math.ceil(report.count/report.page_size));
  const unverified=report.totals.records-report.count;
  return <>
    <div className="wd-usage-confirmed">
      <strong>已核实请求 {report.count?token(report.count)+' 次':report.totals.records?'未提供':'暂无记录'}</strong>
      {!!unverified&&<p className="wd-settings-note">另有 {token(unverified)} 条原生或待核记录，未计入请求次数。<a href="#settings/usage/tasks">查看项目任务用量</a></p>}
    </div>
    <section className="wd-settings-card wd-token-section" aria-label="调用明细">
      <h3>调用明细</h3>
      {report.rows.length?<div className="wd-usage-list">
        {report.rows.map((row,index)=><button key={identityKey(row)+row.source+row.id}
          className="wd-usage-call" type="button" onClick={()=>setCall(row)}
          aria-label={'查看调用详情 '+((report.page-1)*report.page_size+index+1)+' '+shortUsageText(row.project||'无项目',18)+' '+shortUsageText(row.chat_title||'未关联聊天')}>
          <UsageName row={row} stacked hint={callTime(row.at)+' · '+row.model}/><ChevronRight aria-hidden="true" size={16}/>
        </button>)}
      </div>:<p className="wd-token-detail">所选范围内暂无可核实的请求。</p>}
      {maxPage>1&&<div className="wd-token-page">
        <Button type="button" variant="outline" className="wd-settings-button" disabled={report.page<=1} onClick={()=>setPage(report.page-1)}>上一页</Button>
        <span>第 {report.page} / {maxPage} 页</span>
        <Button type="button" variant="outline" className="wd-settings-button" disabled={report.page>=maxPage} onClick={()=>setPage(report.page+1)}>下一页</Button>
      </div>}
    </section>
    {call&&<dialog ref={dialog} className="wd-token-call-detail" aria-label="调用详情" onClose={()=>setCall(undefined)}>
      <div className="wd-token-heading"><h3>调用详情</h3><Button size="sm" variant="ghost" onClick={()=>dialog.current?.close()}>关闭</Button></div>
      <UsageName row={call} stacked/>
      <dl>{([
        ['调用时间',callTime(call.at)],
        ['执行伙伴 / 型号',partnerName(report,call.partner_id||call.provider)+' / '+call.model],
        ['来源 / 账号',origin(report,call)],...(call.api_provider?[['密钥名称',keyLabel(call)]]:[]),
        ['阶段',shortUsageText(call.stage||'—')],
        ['渠道',sources[call.source]||'工作端回执'],['状态',statuses[call.status]||call.status||'待核对'],
        ['记录方式',granularity(call.granularity)],
        ...breakdown.map(([key,label])=>[label,token(call[key])]),
        ['参考费用',call.estimate?price(call.estimate.amount,call.estimate.currency)+' · '+(call.estimate.period==='peak'?'高峰':'空闲'):'—'],
      ]).map(([label,value])=><div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
      {call.estimate&&<p className="wd-settings-note">原始估算 {call.estimate.currency} {call.estimate.amount} · {timeBasis[call.estimate.time_basis]||'记录时间'}</p>}
      <div className="wd-token-filters">
        {call.business_task_id&&<a href={'#settings/usage/tasks/'+encodeURIComponent(call.business_task_id)}>查看项目任务用量</a>}
        {call.run_id&&<a href={'#work/partners/run/'+encodeURIComponent(call.run_id)}>查看原生运行</a>}
      </div>
      {call.usage_note&&<p className="wd-settings-note">{call.usage_note}</p>}
    </dialog>}
    <p className="wd-settings-note">按请求回执统计，实际计费以厂商账单为准。
      {report.rate_basis&&<> <a href={report.rate_basis.source} target="_blank" rel="noreferrer">参考费率 <ArrowUpRight aria-hidden="true"/></a></>}
    </p>
  </>;
}

type ViewName='models'|'partners'|'activity'|'calls'|'tasks';
const headings={models:'按模型',partners:'按伙伴',activity:'按日期',calls:'按调用次数',tasks:'按项目任务'};
export function SettingsTokenUsage({mode,identity,initialProject}:{mode:ViewName;identity:string;initialProject:string}) {
  const {selection,choose,receive,cutoff}=useUsageSource();
  const [page,setPage]=useState(1);
  const [report,setReport]=useState<Report|null>(null);
  const [loading,setLoading]=useState(false);
  const [error,setError]=useState(false);
  const [retry,setRetry]=useState(0);
  useEffect(()=>{
    const control=new AbortController();
    setError(false);
    setLoading(true);
    const params=new URLSearchParams({view:mode,page:String(page),...selection});
    if(identity)params.set('id',identity);
    if(cutoff.current)params.set('as_of',cutoff.current);
    fetch('api/v1/settings-token-usage?'+params,{signal:control.signal,cache:'no-store'})
      .then(response=>{if(!response.ok)throw Error();return response.json() as Promise<Report>;})
      .then(value=>{
        if(control.signal.aborted)return;
        if(value.view!==mode||!value.as_of||!usageMatches(value.usage_sources,selection))throw Error();
        cutoff.current=String(value.as_of);
        setReport(value);
        receive(value.usage_sources);
      })
      .catch(()=>{if(!control.signal.aborted)setError(true);})
      .finally(()=>{if(!control.signal.aborted)setLoading(false);});
    return ()=>control.abort();
  },[mode,identity,page,retry,selection,receive,cutoff]);
  const current=report?.days===Number(selection.days)&&(report.page??1)===page&&usageMatches(report.usage_sources,selection)?report:null;
  return <div className="wd-token-report" aria-busy={loading}>
    <div className="wd-token-heading">
      <div><h2>{identity?'项目任务用量':headings[mode]}</h2>
        {current&&<div className="wd-token-clock">北京时间 {current.date_first} 至 {current.date_last} {cutoffTime.format(current.as_of*1000)}</div>}
      </div>
      <div className="wd-token-filters wd-token-range">
        <UsageSourceFilters onChange={()=>setPage(1)}/>
        <NativeSelect aria-label="用量周期" size="sm" value={selection.days}
          onChange={e=>{choose({...selection,days:e.target.value});setPage(1);}}>
          {[1,7,30,90,365].map(value=><option key={value} value={value}>{value===1?'今天':'近 '+value+' 天'}</option>)}
        </NativeSelect>
        <Button size="sm" variant="outline" className="wd-settings-button" disabled={loading}
          onClick={()=>{cutoff.current='';setPage(1);setRetry(value=>value+1);}} aria-label="刷新用量"><RefreshCw size={14}/>刷新</Button>
      </div>
    </div>
    {error&&current&&<p className="wd-token-detail" role="alert">刷新失败，仍显示上次读取的记录。</p>}
    {!current?(error?<p className="wd-token-detail" role="status">暂时无法读取记录，请稍后刷新。</p>:
      <p className="wd-token-detail" role="status">正在读取本地用量…</p>):<>
      {mode==='models'?<ModelSummary report={current}/>:mode==='partners'?<ByPartner report={current}/>:
        mode==='activity'?<TokenActivity report={current}/>:mode==='calls'?<CallDetails report={current} setPage={setPage}/>:
        <SettingsWorkUsage identity={identity} initialProject={initialProject} tasks={current.tasks} task={current.task}/>}
      {mode!=='calls'&&mode!=='tasks'&&!!current.totals.records&&<p className="wd-settings-note">
        — 表示未提供，0 表示用量为零。{!!current.totals.unknown_usage_records&&<>有 {token(current.totals.unknown_usage_records)} 条用量不完整，合计仅含已知值。</>}
      </p>}
    </>}
  </div>;
}
