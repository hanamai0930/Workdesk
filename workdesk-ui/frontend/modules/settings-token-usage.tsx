import { useEffect, useRef, useState } from 'react';
import { ArrowUpRight, RefreshCw } from 'lucide-react';
import { Button } from '../components/ui/button';
import { NativeSelect } from '../components/ui/native-select';
import { formatMoney } from '../lib/format';
import type { APIProvider, Partner } from './partners';
import './settings-token-usage.css';

type Tokens = { input: number | null; cache_hit: number | null; cache_miss: number | null; output: number | null; tokens: number | null };
type Counts = Tokens & { calls: number; native: number; records: number; cache_receipts: number; estimated_records: number; amount: string|null;unknown_usage_records?:number };
type Bucket = Counts & { date: string };
type UsageIdentity = {partner_id?:string;api_provider?:string;account_id?:string;account_label?:string;route?:'account'|'api';run_id?:string;run_ids?:string[];usage_note?:string;usage_complete?:boolean;billing_channel?:string};
type Call = Tokens & UsageIdentity & { id: string; at: number; provider: string; model: string; source: string; status: string;
  task_id?:string;business_task_id?:string;task_title?:string;project?:string;stage?:string;granularity?:string;
  estimate: { amount: string|null; period: 'peak' | 'off_peak'; time_basis: string; currency: string } | null };
type Report = {partners?:Partner[];api_providers?:APIProvider[];partner_id?:string; rate_basis?: {version:string;reference_date:string;source:string}; days: number; provider: string; page: number; page_size: number; count: number;
  date_first: string; date_last: string; totals: Counts; daily: Bucket[];
  billing?: { api?: Counts; deepseek_harness?: Counts }; models: (Counts & UsageIdentity & { provider: string; model: string })[]; rows: Call[] };
type View = 'daily' | 'weekly' | 'cumulative';
type Chart = 'heatmap' | 'bars';

const count = new Intl.NumberFormat('zh-CN');
const clock = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Shanghai' });
const dayMs = 86400000;
const fields = [['tokens','总 Tokens'], ['cache_hit','缓存命中输入'], ['cache_miss','缓存未命中输入'], ['output','输出 Tokens']] as const;
const breakdown = [['input','输入合计'], ...fields.slice(1), fields[0]] as const;
const token = (value?: number | null) => value == null ? '—' : count.format(value);
const partnerName = (report:Report,key:string) => report.partners?.find(item=>item.id===key)?.name||key;
const apiName = (report:Report,key:string) => report.api_providers?.find(item=>item.id===key)?.name||key;
function origin(report:Report,row:UsageIdentity&{provider:string;source?:string}){
  const api=row.api_provider||(['api_chat','gateway','search'].includes(row.source||'')?row.provider:undefined);
  const channel=row.billing_channel==='deepseek_harness'?'DeepSeek Harness':api?apiName(report,api)+' API':'官方账号';
  return channel+' · '+(row.account_label||row.account_id||'账号未记录');
}
const identityKey=(row:UsageIdentity&{provider:string;model:string})=>[row.partner_id||row.provider,row.api_provider,row.account_id,row.route,row.run_id,row.model,row.billing_channel].join(':');
const shortDate = (date: string) => date.slice(5).replace('-', '/');
const iso = (time: number) => new Date(time).toISOString().slice(0, 10);
const price = (amount: string|null|undefined, currency = 'CNY') => amount==null?'—':formatMoney(amount, currency);
const beijingTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', weekday: 'short',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
type ClockSample = { now: number; status: 'synced' | 'estimated' | 'local'; source: string; last_synced_at: number | null };

function BeijingClock() {
  const [sample,setSample] = useState<ClockSample | null>(null);
  const [now,setNow] = useState(Date.now);
  useEffect(()=>{
    const controller = new AbortController();
    let base = Date.now(), start = performance.now(), reading = false;
    const tick = () => setNow(base + performance.now() - start);
    async function sync() {
      if (reading || document.hidden) return;
      reading = true;
      try {
        const response = await fetch('api/v1/settings-network-time', {signal:controller.signal,cache:'no-store'});
        if (!response.ok) throw Error();
        const result: ClockSample = await response.json();
        if (controller.signal.aborted) return;
        base = result.now * 1000;
        start = performance.now();
        setSample(result);
      } catch {
        if (controller.signal.aborted) return;
        base = Date.now();
        start = performance.now();
        setSample({now:base/1000,status:'local',source:'本机',last_synced_at:null});
      } finally { reading = false; }
      tick();
    }
    void sync();
    const ticker = window.setInterval(tick,1000);
    const resync = window.setInterval(sync,60000);
    document.addEventListener('visibilitychange',sync);
    return () => {controller.abort();window.clearInterval(ticker);window.clearInterval(resync);document.removeEventListener('visibilitychange',sync);};
  },[]);
  const label = !sample ? '校时中' : sample.status === 'synced' ? '已联网校时'
    : sample.status === 'estimated' ? '沿用上次校时' : '联网校时失败，使用本机时间';
  return <span className="wd-token-clock" title={sample?.last_synced_at
    ? sample.source+' · 最近校时 '+beijingTime.format(sample.last_synced_at*1000) : label}>
    北京时间 {beijingTime.format(now)} · {label}</span>;
}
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
function Bars({ bars, label, unit }: { bars: Bar[]; label: string; unit: 'Tokens' | 'CNY' | '条' }) {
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
  const chartKey=view+report.provider+report.days;
  return <>
    <Metrics items={fields.map(([key,label])=>[label,token(report.totals[key])])}/>
    <section className="wd-settings-card wd-token-section" aria-label="Token 活动图">
      <div className="wd-token-heading"><h3>活动趋势</h3>
        <div className="wd-token-filters"><div className="wd-settings-theme" role="group" aria-label="活动统计方式">
          {([['daily','每天'],['weekly','每周'],['cumulative','累计总量']] as const).map(([key,label])=>
            <Button key={key} type="button" variant="ghost" aria-pressed={view===key} onClick={()=>setView(key)}>{label}</Button>)}
        </div><div className="wd-settings-theme" role="group" aria-label="活动图表类型">
          {([['heatmap','热力图'],['bars','柱状图']] as const).map(([key,label])=>
            <Button key={key} type="button" variant="ghost" aria-pressed={chart===key} onClick={()=>setChart(key)}>{label}</Button>)}
        </div></div>
      </div>
      {chart==='bars'?<Bars key={chartKey} bars={series} label="Token 活动柱状图" unit="Tokens"/>:
        view==='daily'?<Heatmap key={chartKey} report={report}/>:<PeriodHeatmap key={chartKey} series={series}/>}
    </section>
    <p className="wd-settings-note">每日、每周和累计均按当前所选周期及伙伴统计。</p>
  </>;
}

function ModelSummary({ report }: { report: Report }) {
  return <>
    <Metrics items={fields.map(([key,label])=>[label,token(report.totals[key])])}/>
    <section className="wd-settings-card wd-token-section" aria-label="按模型统计">
      <h3>按模型统计</h3>
      {report.models.length?<div className="wd-token-scroll"><table className="wd-token-table">
        <thead><tr><th>伙伴 / 型号</th><th>来源 / 账号</th><th>输入</th>{fields.slice(1).map(([key,label])=><th key={key}>{label}</th>)}<th>总计</th><th>Token 费用估算</th></tr></thead>
        <tbody>{report.models.map(row=><tr key={identityKey(row)}><th scope="row">{partnerName(report,row.partner_id||row.provider)} / {row.model}</th><td>{origin(report,row)}{row.usage_note&&<small className="wd-token-usage-note">{row.usage_note}</small>}</td>
          <td>{token(row.input)}</td>{fields.slice(1).map(([key])=><td key={key}>{token(row[key])}</td>)}<td>{token(row.tokens)}{row.run_ids?.length ? <details><summary>{row.run_ids.length} 次原生运行</summary>{row.run_ids.map(id=><p key={id}><a href={'#work/partners/run/'+encodeURIComponent(id)}>{id}</a></p>)}</details>:null}</td><td>{price(row.amount)}</td></tr>)}</tbody>
      </table></div>:<p className="wd-token-detail">这一周期暂无用量记录。</p>}
    </section>
    <p className="wd-settings-note">缓存拆分覆盖 {count.format(report.totals.cache_receipts)} / {count.format(report.totals.records)} 条用量记录。缺失的字段显示为「—」。</p>
    {report.totals.unknown_usage_records!=null&&<p className="wd-settings-note">用量回执未知：{count.format(report.totals.unknown_usage_records)} 条。</p>}
  </>;
}

function CallDetails({ report, setPage }: { report: Report; setPage: (page: number) => void }) {
  const [graph,setGraph]=useState<'calls'|'cost'>('calls');
  const [call,setCall]=useState<Call>();
  const dialog=useRef<HTMLDialogElement>(null);
  useEffect(()=>{if(call&&!dialog.current?.open)dialog.current?.showModal();},[call]);
  const maxPage=Math.max(1,Math.ceil(report.count/report.page_size));
  const days=Array.from({length:report.days},(_,i)=>iso(Date.parse(report.date_first)+i*dayMs));
  const daily=new Map(report.daily.map(day=>[day.date,day]));
  const bars=days.map(date=>{
    const day=daily.get(date), label=shortDate(date);
    if(graph==='cost') return {label,value:Number(day?.amount??0),description:label+' · '+(day?.estimated_records?price(day.amount)+'（原始估算 CNY '+day.amount+'）':'无估算记录')};
    const value=(day?.calls??0)+(day?.native??0);
    return {label,value,description:label+' · '+(day?token(day.calls)+' 次 API 请求 / '+token(day.native)+' 条原生用量':'无调用记录')};
  });
  return <>
    <Metrics items={[
      ['API 请求', count.format(report.totals.calls)], ['原生用量记录', count.format(report.totals.native)],
      ['总 Tokens',token(report.totals.tokens)],
      ['Token 费用估算',report.totals.estimated_records ? price(report.totals.amount) : '—',report.totals.estimated_records ? '原始估算 CNY '+report.totals.amount : undefined],
    ]}/>
    {report.billing?.deepseek_harness&&<p className="wd-settings-note">DeepSeek Harness {price(report.billing.deepseek_harness.amount)}{report.billing.api&&' · API 连接 '+price(report.billing.api.amount)}</p>}
    <p className="wd-settings-note">请求回执数量不等于计费次数。{report.totals.unknown_usage_records!=null&&<> 用量回执未知：{count.format(report.totals.unknown_usage_records)} 条，不计作已确认的 API 请求。</>}</p>
    <section className="wd-settings-card wd-token-section" aria-label="调用消耗图">
      <div className="wd-token-heading"><h3>{graph==='calls'?'每日调用记录':'每日 Token 费用估算'}</h3>
        <div className="wd-settings-theme" role="group" aria-label="调用图表">
          <Button type="button" variant="ghost" aria-pressed={graph==='calls'} onClick={()=>setGraph('calls')}>调用记录</Button>
          <Button type="button" variant="ghost" aria-pressed={graph==='cost'} onClick={()=>setGraph('cost')}>估算费用</Button>
        </div>
      </div>
      <Bars key={graph+report.provider+report.days} bars={bars} label={graph==='calls'?'每日调用记录':'每日估算费用'} unit={graph==='calls'?'条':'CNY'}/>
    </section>
    <section className="wd-settings-card wd-token-section" aria-label="调用明细">
      <h3>调用明细</h3>
      {report.rows.length?<div className="wd-token-scroll"><table className="wd-token-table wd-token-call-table">
        <thead><tr><th>时间</th><th>伙伴 / 型号</th><th>来源 / 账号</th><th>所属任务 / 阶段</th><th>渠道 / 状态</th>
          {breakdown.map(([key,label])=><th key={key}>{label}</th>)}<th>参考费用</th><th>详情</th></tr></thead>
        <tbody>{report.rows.map(row=><tr key={identityKey(row)+row.source+row.id}>
          <td><time dateTime={new Date(row.at*1000).toISOString()}>{clock.format(row.at*1000)}</time></td>
          <th scope="row">{row.run_id?<a href={'#work/partners/run/'+encodeURIComponent(row.run_id)}>{partnerName(report,row.partner_id||row.provider)} / {row.model}</a>:<>{partnerName(report,row.partner_id||row.provider)} / {row.model}</>}</th><td>{origin(report,row)}{row.usage_note&&<small className="wd-token-usage-note">{row.usage_note}</small>}</td>
          <td>{row.business_task_id?<a href={'#settings/usage/tasks/'+encodeURIComponent(row.business_task_id)}>{row.task_title||row.business_task_id}</a>:row.source==='api_chat'?'API Chat':'未关联工作任务'}{row.project&&<small className="wd-token-usage-note">{row.project}</small>}{row.stage&&<small className="wd-token-usage-note">{row.stage}</small>}</td>
          <td>{sources[row.source]||(row.run_id?'官方工作端回执':row.source)} · {statuses[row.status]||row.status||'待核对'}<small className="wd-token-usage-note">{row.granularity==='REQUEST_RECEIPT'?'逐请求回执':row.granularity==='NATIVE_CUMULATIVE'?'原生运行汇总':row.granularity==='NATIVE_MESSAGE'?'原生消息用量':row.granularity==='NO_USAGE_RECEIPT'?'缺少用量回执':'原生观测记录'}</small></td>
          {breakdown.map(([key])=><td key={key}>{token(row[key])}</td>)}
          <td title={row.estimate ? '原始估算 '+row.estimate.currency+' '+row.estimate.amount+' · '+(timeBasis[row.estimate.time_basis] || '') : undefined}>{row.estimate?<>{price(row.estimate.amount,row.estimate.currency)} <small>{row.estimate.period==='peak'?'高峰':'空闲'}</small></>:'—'}</td>
          <td><Button type="button" variant="ghost" size="sm" aria-label={'查看调用详情 '+row.id} onClick={()=>setCall(row)}>查看</Button></td>
        </tr>)}</tbody>
      </table></div>:<p className="wd-token-detail">这一周期暂无调用记录。</p>}
      {maxPage>1&&<div className="wd-token-page">
        <Button type="button" variant="outline" className="wd-settings-button" disabled={report.page<=1} onClick={()=>setPage(report.page-1)}>上一页</Button>
        <span>第 {report.page} / {maxPage} 页</span>
        <Button type="button" variant="outline" className="wd-settings-button" disabled={report.page>=maxPage} onClick={()=>setPage(report.page+1)}>下一页</Button>
      </div>}
    </section>
    {call&&<dialog ref={dialog} className="wd-token-call-detail" aria-label="调用详情" onClose={()=>setCall(undefined)}>
      <div className="wd-token-heading"><h3>调用详情</h3><Button size="sm" variant="ghost" onClick={()=>dialog.current?.close()}>关闭</Button></div>
      <dl>{([
        ['时间',clock.format(call.at*1000)], ['伙伴 / 型号',partnerName(report,call.partner_id||call.provider)+' / '+call.model],
        ['来源 / 账号',origin(report,call)], ...breakdown.map(([key,label])=>[label,token(call[key])]),
        ['参考费用',call.estimate?price(call.estimate.amount,call.estimate.currency):'—'],
      ]).map(([label,value])=><div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
      {call.usage_note&&<p className="wd-settings-note">{call.usage_note}</p>}
    </dialog>}
    <div className="wd-settings-note">Token 费用按 Workdesk 已保存的用量和费率估算，覆盖 {count.format(report.totals.estimated_records)} 条记录。缺少价格或用量的记录显示为「—」。{report.rate_basis && <details><summary>计价依据 · {report.rate_basis.version}</summary><div>费率核对日 {report.rate_basis.reference_date}。<a href={report.rate_basis.source} target="_blank" rel="noreferrer">定价来源 <ArrowUpRight aria-hidden="true"/></a></div></details>}账号全部消费与搜索、抓取等费用请查看厂商官方账单。</div>
  </>;
}

export function SettingsTokenUsage({ mode }: { mode: 'models' | 'activity' | 'calls' }) {
  const [provider,setProvider]=useState('all');
  const [days,setDays]=useState(mode==='activity'?365:30);
  const [page,setPage]=useState(1);
  const [report,setReport]=useState<Report|null>(null);
  const [loading,setLoading]=useState(false);
  const [error,setError]=useState(false);
  const [retry,setRetry]=useState(0);
  useEffect(()=>{
    const control=new AbortController();
    setError(false);
    setLoading(true);
    fetch('api/v1/settings-token-usage?'+new URLSearchParams({partner_id:provider,days:String(days),page:String(page)}),{signal:control.signal,cache:'no-store'})
      .then(response=>{if(!response.ok)throw Error();return response.json() as Promise<Report>;})
      .then(value=>{if(!control.signal.aborted)setReport(value);})
      .catch(()=>{if(!control.signal.aborted)setError(true);})
      .finally(()=>{if(!control.signal.aborted)setLoading(false);});
    return ()=>control.abort();
  },[provider,days,page,retry]);
  const current=(report?.partner_id??report?.provider)===provider&&report?.days===days&&report.page===page?report:null;
  return <div className="wd-token-report" aria-busy={loading}>
    <div className="wd-token-heading">
      <div className="wd-token-heading">
        <h2>{mode==='models'?'按伙伴／模型':mode==='activity'?'按日期':'按调用'}</h2>
        {mode==='calls' && <BeijingClock/>}
      </div>
      <div className="wd-token-filters wd-token-range">
        <NativeSelect aria-label="伙伴" size="sm" value={provider} onChange={e=>{setProvider(e.target.value);setPage(1);}}>
          <option value="all">全部伙伴</option>{report?.partners?.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}
        </NativeSelect>
        <NativeSelect aria-label="用量周期" size="sm" value={days} onChange={e=>{setDays(Number(e.target.value));setPage(1);}}>
          {[7,30,90,365].map(value=><option key={value} value={value}>{value===365?'近一年':'近 '+value+' 天'}</option>)}
        </NativeSelect>
        <Button size="sm" variant="outline" className="wd-settings-button" disabled={loading} onClick={()=>setRetry(value=>value+1)} aria-label="刷新用量"><RefreshCw size={14}/>刷新</Button>
      </div>
    </div>
    {error&&current&&<p className="wd-token-detail" role="alert">刷新失败，仍显示上次读取的记录。</p>}
    {!current?(error?<p className="wd-token-detail" role="status">暂时无法读取记录，请稍后刷新。</p>:
      <p className="wd-token-detail" role="status">正在读取本地用量…</p>):
      mode==='models'?<ModelSummary report={current}/>:mode==='activity'?<TokenActivity report={current}/>:<CallDetails report={current} setPage={setPage}/>}
  </div>;
}
