import { useEffect, useRef, useState } from 'react';
import { apiVendors, creditState, type Credit, type Price } from '../lib/api-credit';
import { ChevronDown, ChevronUp, Plus } from 'lucide-react';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { NativeSelect } from '../components/ui/native-select';
import { formatMoney } from '../lib/format';
import { coreClient } from '../core/client';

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
  const manager='#settings/partners/keys/'+encodeURIComponent(vendor)+'/budget'+(selected?'/'+encodeURIComponent(selected):'');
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
