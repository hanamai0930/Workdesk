import { useEffect, useRef, useState } from 'react';
import { apiVendors, creditState, type Credit, type Price } from '../lib/api-credit';
import { ChevronDown, ChevronUp, Plus } from 'lucide-react';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { NativeSelect } from '../components/ui/native-select';
import { formatMoney } from '../lib/format';
import { partners, shortUsageText } from './settings-work-usage';
import { UsageSourceFilters, useUsageSource, type UsageSources } from './settings-usage-source';
import { coreClient } from '../core/client';

type Amount = { known: number; known_records: number; unknown_records: number };
type Usage = { record_count: number; observed_at: number; tokens: Record<string, Amount>; has_more: boolean;
  groups: { id: string | null; label?:string; chat_title?:string; at?:number; records: number; known_tokens: number; unknown_token_records: number }[];
  cost: { known_model_cny: string | null; estimated_cny: string | null; unknown_records: number; price_basis: {version: string} };
  rows: { id: string; source: string; model?:string; account_label?:string; partner_id?:string; chat_title?:string; status: string; at: number; tokens: number | null; elapsed_seconds?: number; model_cost_cny?: string; estimate?: {amount: string} }[] };
const dimensionLabels = {partner_id:'伙伴',task_id:'工作任务',attempt_id:'执行记录',account_id:'账号',tool_version:'工具版本'};
type Dimension = keyof typeof dimensionLabels;
const displayError = (e: unknown) => e instanceof Error ? e.message : '用量读取失败。';

const emptyPrice:Price = {model:'',hit:'',miss:'',output:''};
const priceLabels = {hit:'缓存命中',miss:'缓存未命中',output:'输出'};

function CreditEditor({source,onSave,onCancel}:{source:Credit;onSave:()=>void;onCancel:()=>void}) {
  const [mode,setMode]=useState(source.mode);
  const [remaining,setRemaining]=useState(source.mode==='off'?'':source.remaining);
  const [prices,setPrices]=useState<Price[]>(source.prices.length?source.prices:[emptyPrice]);
  const [confirmed,setConfirmed]=useState(false);
  const [saving,setSaving]=useState(false);
  const [failure,setFailure]=useState('');
  const confirmRequired=source.uncertain||mode==='off'&&source.mode!=='off';
  function update(index:number,key:keyof Price,value:string) {
    setPrices(current=>current.map((row,i)=>i===index?{...row,[key]:value}:row));
  }
  async function save() {
    if(saving||source.busy||confirmRequired&&!confirmed)return;
    setSaving(true);setFailure('');
    try {
      await coreClient.command('resource.api-credit-save',{id:source.id,revision:source.revision,mode,confirm:true,
        remaining:mode==='off'?'0':remaining.trim(),prices:mode==='amount'?prices:source.prices});
      onSave();
    }catch(e){setFailure(displayError(e));}
    finally{setSaving(false);}
  }
  return <form className="wd-credit-form" onSubmit={e=>{e.preventDefault();void save();}}>
    <p className="wd-credit-impact">调整 <strong>{source.name}</strong> 的本机额度{source.partners?.length?'，适用于 '+source.partners.join('、'):''}。</p>
    {source.uncertain&&<p role="alert">上次用量未能确认，已暂停该来源。请核对厂商账单，填入实际可用余额。</p>}
    {!source.busy&&!source.uncertain&&source.mode!=='off'&&source.remaining==='0'&&<p role="alert">预存额度已用尽，已暂停该来源的后续请求。</p>}
    <fieldset disabled={saving||source.busy}>
      <div className="wd-project-budget-fields">
        <label>限制方式<NativeSelect aria-label="限制方式" value={mode} onChange={e=>{
          const next=e.target.value as Credit['mode'];setMode(next);setRemaining(next===source.mode?source.remaining:'');setConfirmed(false);
        }}>
          <option value="off">不限制</option><option value="amount">按金额</option><option value="tokens">按 Token</option>
        </NativeSelect></label>
        {mode!=='off'&&<label>{mode==='amount'?'可用余额（元）':'可用 Token'}
          <Input required inputMode={mode==='amount'?'decimal':'numeric'} maxLength={28} value={remaining}
            onChange={e=>setRemaining(e.target.value)} placeholder="输入新的可用余额"/>
        </label>}
      </div>
      {mode==='amount'&&<>
        <p>模型单价（元 / 百万 Token）</p>
        {prices.map((row,index)=><div key={index} className="wd-credit-price">
          {index===0?<strong>默认价格</strong>:<label>模型名称<Input required maxLength={200} value={row.model}
            onChange={e=>update(index,'model',e.target.value)} placeholder="填写完整型号"/></label>}
          {(Object.keys(priceLabels) as (keyof typeof priceLabels)[]).map(key=><label key={key}>{priceLabels[key]}
            <Input required inputMode="decimal" maxLength={22} placeholder="元" value={row[key]} onChange={e=>update(index,key,e.target.value)}/>
          </label>)}
          {index>0&&<Button size="sm" variant="outline" type="button" onClick={()=>setPrices(current=>current.filter((_,i)=>i!==index))}>移除</Button>}
        </div>)}
        <div><Button size="sm" variant="outline" type="button" disabled={prices.length>=64}
          onClick={()=>setPrices([...prices,emptyPrice])}>添加模型单价</Button></div>
        <p className="wd-settings-note">使用请求中的模型名称匹配单价，其余模型采用默认价格。若厂商不区分输入缓存，两项输入价格填相同数值。</p>
      </>}
      {mode!=='off'&&<p className="wd-settings-note">保存会替换当前可用余额。填 0 暂停请求。此处仅做本机管理，不向厂商充值。</p>}
      {confirmRequired&&<label className="wd-credit-confirm"><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/>
        {mode==='off'?'确认取消这把密钥的额度限制':'已核对账单，使用上述余额恢复请求'}</label>}
      <div className="wd-project-budget-fields"><Button size="sm" type="submit" disabled={confirmRequired&&!confirmed||mode==='off'&&source.mode==='off'}>
        {saving?'正在保存…':'保存 API 额度'}
      </Button><Button size="sm" variant="outline" type="button" onClick={onCancel}>取消</Button></div>
    </fieldset>
    {failure&&<p role="alert">{failure}</p>}
  </form>;
}

export function ApiCredits({initialProvider,initialKey}:{initialProvider?:string;initialKey?:string}){
  const [sources,setSources]=useState<Credit[]>();
  const [selected,setSelected]=useState(initialKey||'');
  const deepLink=useRef<HTMLDivElement>(null);
  const [vendor,setVendor]=useState(initialProvider&&Object.hasOwn(apiVendors,initialProvider)?initialProvider:'');
  const [version,refresh]=useState(0);
  const [failure,setFailure]=useState('');
  const [saved,setSaved]=useState('');
  useEffect(()=>{
    const abort=new AbortController();
    async function load(){
      setFailure('');setSources(undefined);
      await coreClient.loadIdentity(abort.signal);
      const result=await coreClient.request<{api_credits:Credit[]}>('v1/settings-usage?days=7&scope=quotas',{signal:abort.signal});
      if(abort.signal.aborted)return;
      setSources(result.api_credits);
      setVendor(current=>current||result.api_credits[0]?.provider||'deepseek');
    }
    void load().catch(e=>{if(!abort.signal.aborted)setFailure(displayError(e));});
    return ()=>abort.abort();
  },[version]);
  useEffect(()=>{
    if(sources&&initialKey&&selected===initialKey)deepLink.current?.scrollIntoView({block:'nearest'});
  },[sources,initialKey,selected]);
  const rows=sources?.filter(row=>row.provider===vendor)||[];
  const missing=!!selected&&sources&&!rows.some(item=>(item.key_id||item.id)===selected);
  const manager='#settings/partners/keys/'+vendor;
  return <section aria-label="API 额度" className="wd-token-report">
    <div className="wd-token-heading"><h2>API 额度</h2>
      <Button type="button" size="sm" variant="outline" onClick={()=>{setSaved('');refresh(v=>v+1);}}>刷新余额</Button>
    </div>
    <div className="wd-settings-card wd-project-budget">
      <div className="wd-credit-toolbar">
        <label className="wd-credit-source">API 厂商<NativeSelect aria-label="API 厂商" value={vendor||'deepseek'}
          onChange={e=>{setSaved('');setSelected('');setVendor(e.target.value);}}>
          {Object.entries(apiVendors).map(([id,name])=><option value={id} key={id}>{name}</option>)}
        </NativeSelect></label>
        {sources&&rows.length>0&&<a className="wd-settings-text-link" href={manager}>管理 API 密钥</a>}
      </div>
      {saved&&<p role="status">{saved}</p>}
      {missing&&<p role="alert">这把密钥已不可用，请重新选择。</p>}
      {failure?<p role="alert">{failure}</p>:!sources?<p role="status">正在读取额度…</p>:rows.length===0?
        <div className="wd-credit-empty"><p>还没有保存 {apiVendors[vendor]} 密钥。</p>
          <a className="wd-settings-text-link" href={manager}><Plus size={15}/>添加密钥</a>
        </div>:
        <div className="wd-credit-list">
          <div className="wd-credit-columns wd-credit-head"><span>密钥名称</span><span>使用伙伴</span><span>剩余额度</span><span>操作</span></div>
          {rows.map(source=>{
            const identity=source.key_id||source.id,expanded=selected===identity;
            const Toggle=expanded?ChevronUp:ChevronDown;
            return <div className="wd-credit-entry" key={source.id} ref={expanded?deepLink:undefined} data-open={expanded||undefined}>
              <div className="wd-credit-columns">
                <strong title={source.name}>{source.name}</strong>
                <span className="wd-credit-users">{source.partners?.join('、')||'暂未使用'}</span>
                <span className="wd-credit-left" data-warning={source.uncertain||source.mode!=='off'&&source.remaining==='0'||undefined}>
                  {creditState(source)}
                </span>
                <Button type="button" size="sm" variant="outline" aria-expanded={expanded}
                  aria-label={(expanded?'收起':'设置额度')+' · '+source.name}
                  onClick={()=>{setSaved('');setSelected(expanded?'':identity);}}>
                  {expanded?'收起':'设置额度'}<Toggle size={14}/>
                </Button>
              </div>
              {expanded&&<CreditEditor key={source.id+':'+source.revision} source={source} onCancel={()=>setSelected('')} onSave={()=>{
                setSaved('已保存 '+source.label+' 的额度。');setSelected('');refresh(v=>v+1);
              }}/>}
            </div>;
          })}
        </div>}
      <p className="wd-settings-note">同一把密钥在各项目的 Chat 和 Work 中共用额度。官方账号不受限制。已发出的请求可能超出余额，实际费用以厂商账单为准。</p>
    </div>
  </section>;
}

const number = new Intl.NumberFormat('zh-CN');
const amount = (field:Amount)=>field.known_records?number.format(field.known):'—';
const times=(at:number)=>new Date(at*1000).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false});
function groupName(row:Usage['groups'][number],group:Dimension,index:number) {
  if(!row.id)return '未关联'+dimensionLabels[group];
  if(group==='task_id'||group==='attempt_id')return shortUsageText(row.chat_title||'未关联聊天');
  if(group==='account_id')return shortUsageText(row.label||'账号 '+(index+1));
  if(group==='partner_id')return partners[row.id]||shortUsageText(row.id);
  return shortUsageText(row.id);
}
function ProjectUsage({ project,projects,select }: {project:string;projects:{id:string;name:string}[];select:(id:string)=>void}) {
  const {selection,receive}=useUsageSource();
  const [usage,setUsage] = useState<Usage>();
  const [days,setDays] = useState('30');
  const [group,setGroup] = useState<Dimension>('partner_id');
  const [filter,setFilter] = useState('');
  const [page,setPage] = useState(1);
  const [version,refresh] = useState(0);
  const [usageFailure,setUsageFailure] = useState('');
  useEffect(() => {
    const abort=new AbortController();
    setUsageFailure('');setUsage(undefined);
    const args=new URLSearchParams({project_id:project,days,group_by:group,page:String(page),...selection});
    if(filter)args.set(group,filter);
    coreClient.request<Usage&{usage_sources?:UsageSources}>('v1/project-usage?'+args,{signal:abort.signal}).then(result=>{
      if(!abort.signal.aborted){setUsage(result);receive(result.usage_sources);}
    }).catch(e=>{if(!abort.signal.aborted)setUsageFailure(displayError(e));});
    return ()=>abort.abort();
  },[project,version,days,group,filter,page,selection,receive]);
  return <>
    <UsageSourceFilters onChange={()=>{setFilter('');setPage(1);}}/>
    <div className="wd-project-budget-fields wd-project-filters">
      <label>项目<NativeSelect aria-label="统计项目" value={project} onChange={e=>{select(e.target.value);setFilter('');setPage(1);}}>
        {projects.map(row=><option key={row.id} value={row.id}>{shortUsageText(row.name,24)}</option>)}
      </NativeSelect></label>
      <label>统计区间<NativeSelect value={days} onChange={e=>{setDays(e.target.value);setPage(1);}}>
        {[1,7,30,90,365].map(v=><option value={v} key={v}>近 {v} 天</option>)}
      </NativeSelect></label>
      <label>分组方式<NativeSelect value={group} onChange={e=>{setGroup(e.target.value as Dimension);setFilter('');setPage(1);}}>
        {Object.entries(dimensionLabels).map(([k,v])=><option key={k} value={k}>{v}</option>)}
      </NativeSelect></label>
      <Button type="button" variant="outline" size="sm" onClick={()=>refresh(v=>v+1)}>刷新记录</Button>
      {filter&&<Button type="button" variant="outline" size="sm" onClick={()=>{setFilter('');setPage(1);}}>清除筛选</Button>}
    </div>
    {usageFailure&&<p role="alert">{usageFailure}</p>}
    {!usage&&!usageFailure&&<p role="status">正在读取项目用量…</p>}
    {usage&&<>
      <div className="wd-token-metrics">
        {[
          [usage.tokens.tokens.unknown_records?'已知 Token':'总 Token',amount(usage.tokens.tokens)],
          ['缓存命中',amount(usage.tokens.cache_hit)],['缓存未命中',amount(usage.tokens.cache_miss)],
          ['估算费用',usage.cost.estimated_cny==null?'—':formatMoney(usage.cost.estimated_cny,'CNY')],
        ].map(([label,value])=><div className="wd-settings-card wd-token-metric" key={label}><span>{label}</span><strong>{value}</strong></div>)}
      </div>
      <section className="wd-settings-card wd-token-section">
        <div className="wd-token-heading"><h3>{dimensionLabels[group]}用量</h3><span className="wd-token-detail">共 {number.format(usage.record_count)} 条记录</span></div>
        {usage.groups.length?<div className="wd-usage-list">
          <div className="wd-usage-row wd-usage-columns"><span>{dimensionLabels[group]}</span><span>已知 Token</span><span>记录数</span></div>
          {usage.groups.map((row,index)=>{
            const name=groupName(row,group,index);
            return <div key={row.id||'none'} className="wd-usage-row">
              <div className="wd-project-group">{row.id?<button type="button" onClick={()=>{setFilter(row.id!);setPage(1);}}>{name}</button>:name}
                {row.at&&<small>{times(row.at)}</small>}</div>
              <strong>{row.records===row.unknown_token_records?'—':number.format(row.known_tokens)}</strong>
              <span>{number.format(row.records)}</span>
            </div>;
          })}
        </div>:<p className="wd-token-detail">所选时段内暂无用量记录。</p>}
        {usage.rows.length>0&&<details><summary>用量来源</summary>
          <div className="wd-usage-list">{usage.rows.map(row=><div key={row.source+'/'+row.id} className="wd-usage-row wd-project-source">
            <span className="wd-project-group">{shortUsageText(row.chat_title||row.model||partners[row.partner_id||'']||(row.source==='local_tool'?'本地工具':'未关联聊天'))}
              <small>{times(row.at)}{row.elapsed_seconds!=null?' · '+Math.round(row.elapsed_seconds)+' 秒':''}</small></span>
            <strong>{row.tokens==null?'—':number.format(row.tokens)+' Token'}</strong>
            <span>{row.estimate?formatMoney(row.estimate.amount,'CNY'):row.model_cost_cny!=null?formatMoney(row.model_cost_cny,'CNY'):'—'}</span>
          </div>)}</div>
          <div className="wd-token-page">
            {page>1&&<Button type="button" variant="outline" size="sm" onClick={()=>setPage(p=>p-1)}>上一页</Button>}
            {usage.has_more&&<Button type="button" variant="outline" size="sm" onClick={()=>setPage(p=>p+1)}>下一页</Button>}
          </div>
        </details>}
        {usage.record_count>0&&<p className="wd-token-detail">用量未知 {usage.tokens.tokens.unknown_records} 条 · 费用未知 {usage.cost.unknown_records} 条
          {usage.cost.known_model_cny!=null&&' · 已知费用 '+formatMoney(usage.cost.known_model_cny,'CNY')} · 价目 {usage.cost.price_basis.version}</p>}
      </section>
    </>}
  </>;
}

export function SettingsProjectUsage({initialProject}:{initialProject:string}){
  const [loaded,setLoaded]=useState(false);
  const [projects,setProjects]=useState<{id:string;name:string}[]>([]);
  const [project,selectProject]=useState('');
  const [error,setError]=useState('');
  useEffect(()=>{
    const abort=new AbortController();
    async function load(){
      await coreClient.loadIdentity();
      const list:{id:string;name:string}[]=[];
      let cursor='0';
      do{
        const result=await coreClient.request<{projects:typeof list;cursor?:number|string;has_more:boolean}>('v2/projects?'+new URLSearchParams({limit:'100',cursor}),{signal:abort.signal});
        list.push(...result.projects);cursor=result.has_more&&result.cursor?String(result.cursor):'';
      }while(cursor);
      if(!abort.signal.aborted){setProjects(list);selectProject(list.find(row=>row.id===initialProject)?.id||list[0]?.id||'');setLoaded(true);}
    }
    void load().catch(e=>{if(!abort.signal.aborted)setError(displayError(e));});
    return ()=>abort.abort();
  },[initialProject]);
  return <section aria-label="项目用量" className="wd-token-report">
    <div className="wd-token-heading"><h2>按项目</h2></div>
    {error?<p role="alert">{error}</p>:project?<ProjectUsage project={project} projects={projects} select={selectProject}/>
      :<p className="wd-token-detail" role="status">{loaded?'暂无可统计的项目。':'正在读取项目…'}</p>}
  </section>;
}
