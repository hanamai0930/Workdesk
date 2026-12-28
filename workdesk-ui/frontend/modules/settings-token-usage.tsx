import { useEffect, useRef, useState } from 'react';
import { ArrowUpRight, RefreshCw } from 'lucide-react';
import { Button } from '../components/ui/button';
import { NativeSelect } from '../components/ui/native-select';
import { coreClient } from '../core/client';
import { formatMoney } from '../lib/format';
import type { Partner } from './partners';
import { UsageName, shortUsageText, granularity, SettingsWorkUsage, type Work } from './settings-work-usage';
import { keyLabel, UsageSourceFilters, usageMatches, useUsageSource, type ReceiptSource, type UsageSources } from './settings-usage-source';
import './settings-token-usage.css';

type Tokens = { input: number | null; cache_hit: number | null; cache_miss: number | null; output: number | null; tokens: number | null };
type Counts = Tokens & { calls: number; native: number; records: number; cache_receipts: number; estimated_records: number; amount: string|null;unknown_usage_records?:number };
type Bucket = Counts & { date: string };
type UsageIdentity = {partner_id?:string;api_provider?:string;account_id?:string;account_label?:string;route?:'account'|'api';run_id?:string;run_ids?:string[];usage_note?:string;usage_complete?:boolean;billing_channel?:string};
export type Call = Tokens & UsageIdentity & ReceiptSource & { id: string; at: number; provider: string; model: string; source: string; status: string;
  task_id?:string;business_task_id?:string;chat_title?:string;project?:string;stage?:string;granularity?:string;
  estimate: { amount: string|null; period: 'peak' | 'off_peak'; time_basis: string; currency: string } | null };
type Report = {partners:Partner[];view:ViewName;rate_basis?:{version:string;reference_date:string;source:string};
  as_of:number; refresh_after?:number; stale?:boolean; days:number; period?:'month'; page:number; page_size:number; count:number; date_first:string; date_last:string;
  totals:Counts; daily:Bucket[]; usage_sources:UsageSources; tasks?:Work[];task?:Work|null;
  vendors:{id:string;name:string;account?:Counts;api?:Counts;unknown?:Counts}[];
  models:(Counts & {vendor:string;model:string;partner_id?:string})[];trends:Trend[] };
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
  COMPLETE: '完成', COMPLETED: '完成', FAILED: '失败', INTERRUPTED: '已停止', HTTP_ERROR: '厂商返回错误',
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

function Heatmap({report}:{report:Report}) {
  const byDate=new Map(report.daily.map(row=>[row.date,row]));
  const [preview,setPreview]=useState('');
  const scroll=useRef<HTMLDivElement>(null);
  const current=preview>=report.date_first&&preview<=report.date_last?preview:report.daily.at(-1)?.date||report.date_last;
  const start=Date.parse(report.date_first);
  const annual=report.days===365;
  const rows=annual?7:report.days===90?5:report.period==='month'?Math.ceil(report.days/9):report.days===30?2:1;
  const offset=annual?(new Date(start).getUTCDay()+6)%7:0;
  const columns=Math.ceil((report.days+offset)/rows);
  const dates=Array.from({length:report.days},(_,i)=>iso(start+i*dayMs));
  const maximum=Math.max(1,...report.daily.map(row=>row.tokens??0));
  const months:{column:number;label:string}[]=[];
  if(annual)dates.forEach((date,i)=>{
    const column=Math.floor((i+offset)/7)+1;
    if((i===0&&Number(date.slice(-2))<=10||date.endsWith('-01'))&&column<=columns-2&&column-(months.at(-1)?.column??-5)>=3)
      months.push({column,label:Number(date.slice(5,7))+'月'});
  });
  useEffect(()=>{
    const box=scroll.current;
    if(box)box.scrollLeft=box.scrollWidth;
  },[report.days,report.date_first]);
  const selected=byDate.get(current);
  const position={gridTemplateColumns:'repeat('+columns+', minmax(0,1fr))'};
  return <div className="wd-token-plot wd-date-plot" data-period={report.days}>
    <div className="wd-date-scroll" ref={scroll}>
      <div className="wd-date-chart">
        <div className="wd-date-grid" role="group" aria-label="每日 Token 活动图"
          style={{...position,gridTemplateRows:'repeat('+rows+', minmax(0,1fr))'}}>
          {dates.map((date,i)=>{
            const value=byDate.get(date);
            const level=Math.ceil(4*Math.sqrt((value?.tokens??0)/maximum));
            return <button type="button" key={date} data-level={level} data-day={date}
              className="wd-token-square" aria-pressed={date===current} tabIndex={date===current?0:-1}
              style={annual?{gridColumn:Math.floor((i+offset)/7)+1,gridRow:(i+offset)%7+1}:undefined}
              title={dayLabel(date,value)} aria-label={dayLabel(date,value)}
              onMouseMove={()=>setPreview(date)} onFocus={()=>setPreview(date)} onClick={()=>setPreview(date)}
              onKeyDown={event=>{
                const horiz=annual?7:1, vert=annual?1:columns;
                const target=({ArrowLeft:i-horiz,ArrowRight:i+horiz,ArrowUp:i-vert,ArrowDown:i+vert,
                  Home:0,End:dates.length-1} as Record<string,number>)[event.key];
                if(target==null)return;
                event.preventDefault();
                const index=Math.min(dates.length-1,Math.max(0,target));
                event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[data-day]')[index].focus();
              }}>
              <span aria-hidden="true">{!annual&&<b>{Number(date.slice(-2))}</b>}</span>
            </button>;
          })}
        </div>
        {annual?<div className="wd-date-months" style={position}>
          {months.map(m=><span key={m.column} style={{gridColumn:m.column+' / span 3'}}>{m.label}</span>)}
        </div>:<div className="wd-date-edges">
          <span>{shortDate(report.date_first)}</span>{report.days>1&&<span>{shortDate(report.date_last)}</span>}
        </div>}
      </div>
    </div>
    <div className="wd-token-plot-readout">
      <strong>{dayLabel(current,selected)}</strong>
      <span className="wd-token-scale" aria-label="颜色由少到多">少 {[0,1,2,3,4].map(level=><i data-level={level} key={level}/>)} 多</span>
    </div>
    <p className="wd-token-detail">命中 {token(selected?.cache_hit)} · 未命中 {token(selected?.cache_miss)} · 输出 {token(selected?.output)}</p>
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
  const [metric,setMetric]=useState<'tokens'|'cost'>('tokens');
  const chartKey=view+metric+report.as_of;
  const byDay=new Map(report.daily.map(day=>[day.date,day]));
  const bars=Array.from({length:report.days},(_,i)=>{
    const date=iso(Date.parse(report.date_first)+i*dayMs), day=byDay.get(date),label=shortDate(date);
    return {label,value:Number(day?.amount??0),description:date+' · '+(day?.amount!=null?
      price(day.amount)+'（原始估算 CNY '+day.amount+'）':'没有可估算的回执')};
  });
  return <>
    <Metrics items={fields.map(([key,label])=>[label,token(report.totals[key])])}/>
    <section className="wd-settings-card wd-token-section" aria-label="Token 活动图">
      <div className="wd-token-heading">
        <NativeSelect aria-label="趋势指标" size="sm" value={metric} onChange={e=>setMetric(e.target.value as typeof metric)}>
          <option value="tokens">Token 用量</option><option value="cost">估算费用</option>
        </NativeSelect>
        {metric==='tokens'&&<div className="wd-token-filters"><div className="wd-settings-theme" role="group" aria-label="活动统计方式">
          {([['daily','每天'],['weekly','每周'],['cumulative','累计总量']] as const).map(([key,label])=>
            <Button key={key} type="button" variant="ghost" aria-pressed={view===key} onClick={()=>setView(key)}>{label}</Button>)}
        </div><div className="wd-settings-theme" role="group" aria-label="活动图表类型">
          {([['heatmap','热力图'],['bars','柱状图']] as const).map(([key,label])=>
            <Button key={key} type="button" variant="ghost" aria-pressed={chart===key} onClick={()=>setChart(key)}>{label}</Button>)}
        </div></div>}
      </div>
      {metric!=='tokens'?<Bars key={chartKey} bars={bars} label="每日估算费用" unit="CNY"/>:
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
type CountSeries={total:number|null;partial:boolean;daily:Record<string,number|null>;items:{name:string;count:number}[]};
type Trend={id:string;name:string;requests:CountSeries;tools:CountSeries};
const totalCalls=(series:CountSeries)=>series.total==null?'未提供':(series.partial?'已核实 ':'')+token(series.total)+' 次';

function CallCurve({series,title,dates,kind}:{series:CountSeries;title:string;dates:string[];kind:'requests'|'tools'}) {
  const latest=dates.map(date=>series.daily[date]!=null).lastIndexOf(true);
  const [index,select]=useState(latest===-1?dates.length-1:latest);
  const date=dates[index]||dates.at(-1)!;
  const active=series.daily[date];
  const readout=date+' · '+(active!=null?token(active)+' 次':active===null?'未提供次数':'无记录');
  const values=dates.map(d=>series.daily[d]);
  const peak=Math.max(1,...values.map(value=>value??0));
  const step=10**Math.max(0,Math.floor(Math.log10(peak))-1);
  const max=Math.ceil(peak/(step*2))*step*2;
  const toX=(i:number)=>dates.length===1?500:i/(dates.length-1)*1000;
  const toY=(n:number)=>100-(n/max)*96;
  // Keep unmeasured days separate. Draw isolated points even when the
  // adjacent days have no telemetry and a continuous area would mislead.
  const paths:{line:string;begin:number;end:number;value:number}[]=[];
  values.forEach((value,i)=>{
    if(value===null)return;
    const y=toY(value??0),x=toX(i),last=paths.at(-1);
    if(!last||values[i-1]===null)paths.push({line:'M'+x+' '+y,begin:x,end:x,value:y});
    else{
      const mid=(x+last.end)/2;
      last.line+='C'+mid+' '+last.value+' '+mid+' '+y+' '+x+' '+y;
      last.end=x;last.value=y;
    }
  });
  const ticks=dates.length===1?[0]:Array.from({length:5},(_,i)=>Math.round(i*(dates.length-1)/4));
  return <section className="wd-settings-card wd-token-section wd-call-card" data-curve={kind} aria-label={title}>
    <div className="wd-call-top"><h3>{title}</h3><strong>{totalCalls(series)}</strong></div>
    <div className="wd-call-readout">{readout}</div>
    <div className="wd-curve-layout">
      <div className="wd-curve-scale" aria-hidden="true"><span>{token(max)}</span><span>{max>1?token(Math.round(max/2)):''}</span><span>0</span></div>
      <div className="wd-curve-area" tabIndex={0} role="slider" aria-label={title+'日期'} aria-valuemin={1}
        aria-valuemax={dates.length} aria-valuenow={index+1} aria-valuetext={readout}
        onPointerMove={event=>{
          const area=event.currentTarget.getBoundingClientRect();
          select(Math.max(0,Math.min(dates.length-1,Math.round((event.clientX-area.left)/area.width*(dates.length-1)))));
        }}
        onKeyDown={event=>{
          const i=({ArrowLeft:index-1,ArrowDown:index-1,ArrowRight:index+1,ArrowUp:index+1,
            Home:0,End:dates.length-1} as Record<string,number>)[event.key];
          if(i!=null){event.preventDefault();select(Math.max(0,Math.min(dates.length-1,i)));}
        }}>
        <svg viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true">
          <defs><linearGradient id={'wd-curve-'+kind} x1="0" x2="0" y1="0" y2="1">
            <stop offset="0%" stopColor="currentColor" stopOpacity=".24"/>
            <stop offset="100%" stopColor="currentColor" stopOpacity=".035"/>
          </linearGradient></defs>
          {[4,52,100].map(y=><path key={y} d={'M0 '+y+'H1000'} stroke="var(--wk-line)" vectorEffect="non-scaling-stroke" strokeDasharray={y===100?'':'4 4'}/>)}
          {series.total!=null&&paths.map(p=><g key={p.begin}>
            <path fill={'url(#wd-curve-'+kind+')'} d={p.line+'L'+p.end+' 100H'+p.begin+'Z'}/>
            <path fill="none" stroke="currentColor" strokeWidth="2" vectorEffect="non-scaling-stroke" d={p.line}/>
          </g>)}
        </svg>
        {series.total==null?<span className="wd-curve-none">暂无已核实的{title}</span>:<>
          <span className="wd-curve-cursor" style={{left:toX(index)/10+'%'}}/>
          {values.map((v,i)=>v!=null&&(i===index||values[i-1]==null&&values[i+1]==null)?
            <i key={i} className="wd-curve-dot" style={{left:toX(i)/10+'%',top:toY(v)+'%'}}/>:null)}
        </>}
      </div>
      <div className="wd-curve-dates">{ticks.map(i=><span key={i} style={{left:dates.length===1?0:toX(i)/10+'%'}}>{shortDate(dates[i])}</span>)}</div>
    </div>
  </section>;
}

function CallTrends({report}:{report:Report}){
  const [selected,setSelected]=useState('all');
  const trend=report.trends.find(row=>row.id===selected)||report.trends[0];
  const dates=Array.from({length:report.days},(_,i)=>iso(Date.parse(report.date_first)+i*dayMs));
  const partners=trend.id==='all'?report.trends.slice(1):[trend];
  return <>
    <div className="wd-call-filter"><NativeSelect aria-label="执行伙伴" size="sm" value={trend.id} onChange={e=>setSelected(e.target.value)}>
      {report.trends.map(row=><option key={row.id} value={row.id}>{row.name}</option>)}
    </NativeSelect></div>
    <div className="wd-call-curves" key={trend.id+report.as_of}>
      <CallCurve series={trend.requests} title="模型请求次数" dates={dates} kind="requests"/>
      <CallCurve series={trend.tools} title="工具调用次数" dates={dates} kind="tools"/>
    </div>
    {[['requests','按伙伴和模型查看'],['tools','按伙伴和工具查看']].map(([type,title])=>
      <details className="wd-call-breakdown" key={type}>
        <summary>{title}</summary>
        {partners.length?partners.map(row=>{
          const series=row[type as 'requests'|'tools'];
          return <div key={row.id}><div className="wd-call-top"><strong>{row.name}</strong><span>{totalCalls(series)}</span></div>
            {series.items.map(item=><div className="wd-call-top" key={item.name}><span>{item.name}</span><span>{token(item.count)} 次</span></div>)}
          </div>;
        }):<p className="wd-token-detail">所选范围内暂无记录。</p>}
      </details>)}
    <p className="wd-settings-note">按执行伙伴统计。原生运行汇总不折算为请求。缺少回执的次数不计入合计，逐条回执见<a href="#settings/usage/tasks">按项目任务</a>。</p>
  </>;
}

function TaskUsage({report,identity,initialProject}:{report:Report;identity:string;initialProject:string}){
  const [call,setCall]=useState<Call>();
  const dialog=useRef<HTMLDialogElement>(null);
  useEffect(()=>{if(call&&!dialog.current?.open)dialog.current?.showModal();},[call]);
  return <>
    <SettingsWorkUsage identity={identity} initialProject={initialProject} tasks={report.tasks} task={report.task} onReceipt={setCall}/>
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
        {call.run_id&&<a href={'#work/partners/run/'+encodeURIComponent(call.run_id)}>查看原生运行</a>}
      </div>
      {call.usage_note&&<p className="wd-settings-note">{call.usage_note}</p>}
    </dialog>}
    {identity&&report.rate_basis&&<p className="wd-settings-note"><a href={report.rate_basis.source} target="_blank" rel="noreferrer">参考费率 <ArrowUpRight aria-hidden="true"/></a></p>}
  </>;
}

type ViewName='models'|'partners'|'activity'|'calls'|'tasks';
const headings={models:'按模型',partners:'按伙伴',activity:'按日期',calls:'按调用次数',tasks:'按项目任务'};
function periodMatches(report:Report,days:string){
  return days==='month'?report.period==='month':report.period!=='month'&&report.days===Number(days);
}
export function SettingsTokenUsage({mode,identity,initialProject}:{mode:ViewName;identity:string;initialProject:string}) {
  const {selection,choose,receive}=useUsageSource();
  const monthLink=mode==='tasks'&&!!(identity||initialProject)&&location.hash.split('/')[4]==='month';
  const [appliedLink,setAppliedLink]=useState(false);
  const forceRefresh=useRef(false);
  const [report,setReport]=useState<Report|null>(null);
  const [loading,setLoading]=useState(false);
  const [error,setError]=useState(false);
  const [retry,setRetry]=useState(0);
  useEffect(()=>{
    // Match the requested project's complete month once, then respect manual filter changes.
    if(monthLink!==appliedLink){
      setAppliedLink(monthLink);
      if(monthLink)choose({vendor:'all',api_key_id:'all',days:'month'});
      return;
    }
    const control=new AbortController();
    setError(false);
    setLoading(true);
    let timer:number|undefined;
    const automatic=()=>{
      if(document.hidden)document.addEventListener('visibilitychange',automatic,{once:true});
      else setRetry(value=>value+1);
    };
    const params=new URLSearchParams({view:mode,snapshot:'1',...selection});
    if(identity)params.set('id',identity);
    if(forceRefresh.current)params.set('refresh','1');
    forceRefresh.current=false;
    coreClient.request<Report>('v1/settings-token-usage?'+params,{signal:control.signal})
      .then(value=>{
        if(control.signal.aborted)return;
        if(value.view!==mode||!periodMatches(value,selection.days)||!value.as_of||!usageMatches(value.usage_sources,selection))throw Error();
        setError(!!value.stale);
        if(value.refresh_after)timer=window.setTimeout(automatic,value.refresh_after*1000);
        setReport(value);
        receive(value.usage_sources);
      })
      .catch(()=>{if(!control.signal.aborted){setError(true);timer=window.setTimeout(automatic,60000);}})
      .finally(()=>{if(!control.signal.aborted)setLoading(false);});
    return ()=>{
      control.abort();window.clearTimeout(timer);
      document.removeEventListener('visibilitychange',automatic);
    };
  },[mode,identity,retry,selection,receive,monthLink,appliedLink,choose]);
  const current=report&&periodMatches(report,selection.days)&&usageMatches(report.usage_sources,selection)?report:null;
  return <div className="wd-token-report" aria-busy={loading}>
    <div className="wd-token-heading">
      <div><h2>{identity?'项目任务用量':headings[mode]}</h2>
        {current&&<div className="wd-token-clock">北京时间 {current.date_first} 至 {current.date_last} · {cutoffTime.format(current.as_of*1000)} 更新 · 每 10 分钟刷新</div>}
      </div>
      <div className="wd-token-filters wd-token-range">
        <UsageSourceFilters/>
        <NativeSelect aria-label="用量周期" size="sm" value={selection.days}
          onChange={e=>{choose({...selection,days:e.target.value});}}>
          {[1,7,30,90,365].map(value=><option key={value} value={value}>{value===1?'今天':'近 '+value+' 天'}</option>)}
          <option value="month">本月</option>
        </NativeSelect>
        <Button size="sm" variant="outline" className="wd-settings-button" disabled={loading}
          onClick={()=>{forceRefresh.current=true;setRetry(value=>value+1);}} aria-label="刷新用量"><RefreshCw size={14}/>{loading?'刷新中…':'刷新'}</Button>
      </div>
    </div>
    {error&&current&&<p className="wd-token-detail" role="alert">刷新失败，仍显示上次读取的记录。</p>}
    {!current?(error?<p className="wd-token-detail" role="status">暂时无法读取记录，请稍后刷新。</p>:
      <p className="wd-token-detail" role="status">正在读取本地用量…</p>):<>
      {mode==='models'?<ModelSummary report={current}/>:mode==='partners'?<ByPartner report={current}/>:
        mode==='activity'?<TokenActivity report={current}/>:mode==='calls'?<CallTrends report={current}/>:
        <TaskUsage report={current} identity={identity} initialProject={initialProject}/>}
      {mode!=='calls'&&mode!=='tasks'&&!!current.totals.records&&<p className="wd-settings-note">
        — 表示未提供，0 表示用量为零。{!!current.totals.unknown_usage_records&&<>有 {token(current.totals.unknown_usage_records)} 条用量不完整，合计仅含已知值。</>}
      </p>}
    </>}
  </div>;
}
