import { useEffect, useState } from 'react';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { NativeSelect } from '../components/ui/native-select';
import { coreClient } from '../core/client';

type Amount = { known: number; known_records: number; unknown_records: number };
type Usage = { record_count: number; observed_at: number; tokens: Record<string, Amount>; has_more: boolean;
  groups: { id: string | null; records: number; known_tokens: number; unknown_token_records: number }[];
  cost: { known_model_cny: string | null; estimated_cny: string | null; unknown_records: number; price_basis: {version: string} };
  rows: { id: string; source: string; status: string; at: number; tokens: number | null; elapsed_seconds?: number; model_cost_cny?: string; estimate?: {amount: string} }[] };
const dimensionLabels = {task_id:'任务',attempt_id:'尝试',tool_version:'工具版本',partner_id:'伙伴',account_id:'账号'};
type Dimension = keyof typeof dimensionLabels;
const displayError = (e: unknown) => e instanceof Error ? e.message : '用量读取失败。';

type Price = {model:string; hit:string; miss:string; output:string};
type Credit = {id:string; label:string; mode:'off'|'tokens'|'amount'; revision:number; remaining:string;
  prices:Price[]; busy:boolean; uncertain:boolean};
const emptyPrice:Price = {model:'',hit:'',miss:'',output:''};
const priceLabels = {hit:'缓存命中',miss:'缓存未命中',output:'输出'};

function creditState(credit:Credit) {
  if(credit.mode==='off')return '未限制';
  if(credit.busy)return '工作中，余额已预留';
  if(credit.uncertain)return '需核对账单，已暂停';
  if(credit.remaining==='0')return '额度已用尽';
  return '可用 '+credit.remaining+(credit.mode==='tokens'?' Token':' 元');
}

function CreditEditor({source,onSave}:{source:Credit;onSave:()=>void}) {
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
        {mode==='off'?'确认取消该来源的额度限制':'已核对账单，使用上述余额恢复请求'}</label>}
      <div><Button size="sm" type="submit" disabled={confirmRequired&&!confirmed||mode==='off'&&source.mode==='off'}>
        {saving?'正在保存…':'保存 API 额度'}
      </Button></div>
    </fieldset>
    {failure&&<p role="alert">{failure}</p>}
  </form>;
}

function ApiCredits(){
  const [sources,setSources]=useState<Credit[]>();
  const [selected,setSelected]=useState('');
  const [version,refresh]=useState(0);
  const [failure,setFailure]=useState('');
  const [saved,setSaved]=useState('');
  useEffect(()=>{
    const abort=new AbortController();
    async function load(){
      setFailure('');setSources(undefined);
      await coreClient.loadIdentity(abort.signal);
      const result=await coreClient.request<{api_credits:Credit[]}>('v1/settings-usage?days=7&scope=quotas',{signal:abort.signal});
      if(!abort.signal.aborted)setSources(result.api_credits);
    }
    void load().catch(e=>{if(!abort.signal.aborted)setFailure(displayError(e));});
    return ()=>abort.abort();
  },[version]);
  const source=sources?.find(row=>row.id===selected)||sources?.[0];
  return <section aria-label="API 额度" className="wd-settings-group wd-settings-card wd-project-budget">
    <h2>API 额度</h2>
    <p className="wd-settings-note">同一来源的 Chat 和 Work 跨项目共用余额。官方账号不受此限制。</p>
    {source&&<div className="wd-project-budget-fields">
      <label>计费来源<NativeSelect aria-label="计费来源" value={source.id} onChange={e=>{setSaved('');setSelected(e.target.value);}}>
        {sources?.map(row=><option key={row.id} value={row.id}>{row.label} · {creditState(row)}</option>)}
      </NativeSelect></label>
      <Button type="button" size="sm" variant="outline" onClick={()=>{setSaved('');refresh(v=>v+1);}}>刷新余额</Button>
    </div>}
    {source&&<CreditEditor key={source.id+':'+source.revision} source={source} onSave={()=>{
      setSaved('已保存 '+source.label+' 的额度。');refresh(v=>v+1);
    }}/>}
    {saved&&<p role="status">{saved}</p>}
    {failure?<p role="alert">{failure}</p>:!sources?<p>正在读取…</p>:!sources.length?<p>暂无 API 来源。</p>:null}
    <p className="wd-settings-note">启用后，同一来源一次只处理一项工作。按厂商回执扣减，余额用尽或费用无法确认时暂停后续请求。已发出的请求可能超出余额，实际费用以厂商账单为准。</p>
  </section>;
}

function ProjectUsage({ project }: {project: string}) {
  const [usage,setUsage] = useState<Usage>();
  const [days,setDays] = useState('30');
  const [group,setGroup] = useState<Dimension>('tool_version');
  const [filter,setFilter] = useState('');
  const [page,setPage] = useState(1);
  const [version,refresh] = useState(0);
  const [usageFailure,setUsageFailure] = useState('');
  useEffect(() => {
    const abort=new AbortController();
    setUsageFailure('');setUsage(undefined);
    const args=new URLSearchParams({project_id:project,days,group_by:group,page:String(page)});
    if(filter)args.set(group,filter);
    coreClient.request<Usage>('v1/project-usage?'+args,{signal:abort.signal}).then(result=>{
      if(!abort.signal.aborted)setUsage(result);
    }).catch(e=>{if(!abort.signal.aborted)setUsageFailure(displayError(e));});
    return ()=>abort.abort();
  },[project,version,days,group,filter,page]);
  const times=(at:number)=>new Date(at*1000).toLocaleString();
  return <>
    <div className="wd-project-budget-fields">
      <label>统计区间<NativeSelect value={days} onChange={e=>{setDays(e.target.value);setPage(1);}}>{[1,7,30,90,365].map(v=><option value={v} key={v}>最近 {v} 天</option>)}</NativeSelect></label>
      <label>按项归集<NativeSelect value={group} onChange={e=>{setGroup(e.target.value as Dimension);setFilter('');setPage(1);}}>
        {Object.entries(dimensionLabels).map(([k,v])=><option key={k} value={k}>{v}</option>)}</NativeSelect></label>
      {filter&&<Button type="button" variant="outline" size="sm" onClick={()=>{setFilter('');setPage(1);}}>清除筛选</Button>}
      <Button type="button" variant="outline" size="sm" onClick={()=>refresh(v=>v+1)}>刷新记录</Button>
    </div>
    {usageFailure&&<p role="alert">{usageFailure}</p>}
    {usage&&<>
      <p>实测 Token {usage.tokens.tokens.known_records?usage.tokens.tokens.known:'暂无'}（{usage.tokens.tokens.unknown_records} 条未知） · 已知缓存命中 {usage.tokens.cache_hit.known_records?usage.tokens.cache_hit.known:'暂无'} · 已知缓存未命中 {usage.tokens.cache_miss.known_records?usage.tokens.cache_miss.known:'暂无'}</p>
      <p>已知模型费用 {usage.cost.known_model_cny===null?'暂无':usage.cost.known_model_cny+' 元'} · 估算费用 {usage.cost.estimated_cny===null?'暂无':usage.cost.estimated_cny+' 元'} · 费用未知 {usage.cost.unknown_records} 条</p>
      <p className="wd-settings-note">观测于 {times(usage.observed_at)} · 估算价目 {usage.cost.price_basis.version} · 共 {usage.record_count} 条用量记录</p>
      {usage.groups.length>0&&<ul>{usage.groups.map(row=><li key={row.id||'none'}>{row.id?<button type="button" onClick={()=>{setFilter(row.id!);setPage(1);}}>{row.id}</button>:'未关联'+dimensionLabels[group]} · {row.records} 条 · 已知 {row.known_tokens} Token，{row.unknown_token_records} 条待核</li>)}</ul>}
      {usage.rows.length>0&&<details><summary>查阅原始用量来源</summary><ul>{usage.rows.map(row=><li key={row.source+'/'+row.id}><code>{row.id}</code> · {row.source} · {row.status} · {times(row.at)} · {row.tokens===null?'Token 未知':row.tokens+' Token'}{row.elapsed_seconds!=null?' · '+row.elapsed_seconds.toFixed(2)+' 秒（含排队）':''}</li>)}</ul>
        {page>1&&<Button type="button" variant="outline" size="sm" onClick={()=>setPage(p=>p-1)}>上一页</Button>}
        {usage.has_more&&<Button type="button" variant="outline" size="sm" onClick={()=>setPage(p=>p+1)}>下一页</Button>}
      </details>}
    </>}
  </>;
}

export function SettingsProjectBudget({usageOnly=false}:{usageOnly?:boolean}){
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
      if(!abort.signal.aborted){setProjects(list);selectProject(list[0]?.id||'');}
    }
    void load().catch(e=>{if(!abort.signal.aborted)setError(displayError(e));});
    return ()=>abort.abort();
  },[]);
  return <>{!usageOnly&&<ApiCredits/>}
  <section aria-label="项目用量" className="wd-settings-group wd-settings-card wd-project-budget">
    <h2>项目用量</h2>
    <label>项目<NativeSelect aria-label="统计项目" value={project} onChange={e=>selectProject(e.target.value)}>{projects.map(row=><option key={row.id} value={row.id}>{row.name}</option>)}</NativeSelect></label>
    {error&&<p role="alert">{error}</p>}
    {project&&<ProjectUsage key={project} project={project}/>}
  </section></>;
}
