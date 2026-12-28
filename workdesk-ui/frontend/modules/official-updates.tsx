import {useEffect, useRef, useState} from 'react';
import {History} from 'lucide-react';
import {coreClient as core} from '../core/client';
import {partnerName} from '../lib/partner-labels';
import {useInstalledPartners} from './installed-partners';

type Policy={enabled:boolean;interval_minutes:number;mode:'notify'|'idle'|'auto';revision:number};
type Agent={partner_id:string;targets?:{version:string}[];pending?:boolean;name:string;state:string;current_version?:string;latest_version?:string;message?:string;source?:string;upgrade_id?:string;manual_only?:boolean};
type LocalVersion={release_id:string;version:string;prepared_at:string;current:number;accounts:number;apis:number;older:boolean;reason?:string;snapshot?:string};
type Snapshot={policy:Policy;state:string;message?:string;last_checked_at:number;next_check_at:number;last_check_id?:string;agents:Agent[]};
const route='v2/official-updates';
const labels:Record<string,string>={READY:'就绪',CHECKING:'正在检查',APPLYING:'正在更新',WAITING_IDLE:'等待工作空闲',INTERRUPTED:'上次操作中断',
  CURRENT:'已是最新',AVAILABLE:'可更新',FAILED:'失败',NOT_INSTALLED:'未安装',AHEAD:'本机版本较新',INSTALLED:'已更新',RESTORED:'已切换',
  NEEDS_ADAPTATION:'查看适配',DISABLED:'已停用',EXPIRED:'重新检查',LOCAL:'本机已安装'};
const status=(value:string)=>labels[value]||value;
const date=(unix:number)=>new Date(unix*1000).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});
const errorText=(e:unknown)=>e instanceof Error?e.message:String(e);
const modes={notify:'只提示，手动更新',idle:'工作台空闲时自动更新',auto:'发现新版后自动更新'};

function UpdatePolicy({policy,save,busy}:{policy:Policy;save:(p:Policy)=>Promise<void>;busy:boolean}){
  const [enabled,setEnabled]=useState(policy.enabled),[mode,setMode]=useState(policy.mode);
  const initialUnit=policy.interval_minutes%1440===0?1440:policy.interval_minutes%60===0?60:1;
  const [unit,setUnit]=useState(initialUnit),[interval,setIntervalText]=useState(String(policy.interval_minutes/initialUnit));
  const minutes=Number(interval)*unit;
  const valid=interval.trim()!==''&&Number.isInteger(minutes)&&minutes>=1&&minutes<=525600;
  const changed=enabled!==policy.enabled||mode!==policy.mode||minutes!==policy.interval_minutes;
  return <details className="mc-settings"><summary>更新设置</summary>
    <form onSubmit={e=>{e.preventDefault();if(valid&&changed)void save({...policy,enabled,mode,interval_minutes:minutes});}}>
      <label className="mc-check"><input type="checkbox" checked={enabled} onChange={e=>setEnabled(e.target.checked)}/>定期检查官方更新</label>
      <div className="mc-policy-fields"><label>检查间隔<input type="number" required aria-label="检查间隔" min={1} max={Math.floor(525600/unit)} step={1} value={interval} onChange={e=>setIntervalText(e.target.value)}/></label>
        <label>单位<select aria-label="单位" value={unit} onChange={e=>setUnit(Number(e.target.value))}><option value={1}>分钟</option><option value={60}>小时</option><option value={1440}>天</option></select></label>
        <label>发现新版时<select aria-label="发现新版时" value={mode} onChange={e=>setMode(e.target.value as Policy['mode'])}>{Object.entries(modes).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></label></div>
      <button disabled={busy||!valid||!changed}>保存设置</button>
    </form></details>;
}

function VersionHistory({agent,disabled,change}:{agent:Agent;disabled:boolean;change:(v:LocalVersion)=>void}){
  const [entries,setEntries]=useState<LocalVersion[]>(),[selected,setSelected]=useState<LocalVersion>(),[error,setError]=useState('');
  const [retry,setRetry]=useState(0);
  const confirm=useRef<HTMLButtonElement>(null),previous=useRef<HTMLButtonElement|null>(null);
  useEffect(()=>{
    const abort=new AbortController();
    core.request<LocalVersion[]>(route+'?history='+encodeURIComponent(agent.partner_id),{signal:abort.signal})
      .then(values=>{if(!abort.signal.aborted)setEntries(values);})
      .catch(e=>{if(!abort.signal.aborted)setError(errorText(e));});
    return ()=>abort.abort();
  },[agent.partner_id,retry]);
  useEffect(()=>{if(selected)confirm.current?.focus();},[selected]);
  function cancel(){setSelected(undefined);requestAnimationFrame(()=>previous.current?.focus());}
  return <section className="mc-versions" id={'versions-'+agent.partner_id} aria-label={agent.name+' 历史版本'}
    onKeyDown={e=>{if(selected&&e.key==='Escape'){e.preventDefault();cancel();}}}>
    {error?<p role="alert">{error} <button type="button" onClick={()=>{setError('');setRetry(n=>n+1);}}>重新读取历史版本</button></p>:!entries?<p role="status">正在读取本机版本…</p>:<>
      {entries.map(v=><div className="mc-version" key={v.release_id}>
        <strong title={v.release_id}>{v.version}{entries.some(x=>x!==v&&x.version===v.version)?' · '+v.release_id.slice(-8):''}</strong>
        <span>{v.prepared_at&&new Date(v.prepared_at).toLocaleDateString('zh-CN')}</span>
        {v.current>0&&<span className="mc-current">使用中 · {v.current} 个连接</span>}
        {v.reason&&<span>{v.reason}</span>}
        {v.snapshot&&<button type="button" disabled={disabled||!!selected} aria-label={(v.older?'回退到 ':'切换到 ')+v.version}
          onClick={e=>{previous.current=e.currentTarget;setSelected(v);}}>{v.older?'回退':'切换到此版本'}</button>}
      </div>)}
      {!entries.some(v=>v.snapshot)&&<p>{entries.length?'暂无可切换的历史版本。':'本机尚未安装这位伙伴的工作端。'}</p>}
      {agent.manual_only&&<p>当前版本仅手动更新。更新到最新可用版后恢复跟随更新设置。</p>}
      {selected&&<div className="mc-version-confirm">
        <strong>将 {agent.name} {selected.older?'回退':'切换'}到 {selected.version}？</strong>
        <p>将{[selected.accounts?'官方账号连接 '+selected.accounts+' 个':'',selected.apis?'API 连接 '+selected.apis+' 个':''].filter(Boolean).join('、')}切换到所选版本。已有任务仍保留原版本。</p>
        {selected.older&&<p>自动更新将跳过这位伙伴，直至你手动更新或切回新版。</p>}
        <div className="mc-actions"><button type="button" ref={confirm} onClick={cancel}>取消</button>
          <button className="mc-primary" type="button" disabled={disabled} onClick={()=>change(selected)}>确认{selected.older?'回退':'切换'}</button></div>
      </div>}
    </>}
  </section>;
}

function TargetChoice({agent,disabled,apply}:{agent:Agent;disabled:boolean;apply:(version:string)=>void}){
  const options=agent.targets||[];
  const [selected,setSelected]=useState(options[0]?.version||''),[confirming,setConfirming]=useState(false);
  const trigger=useRef<HTMLButtonElement>(null),cancelButton=useRef<HTMLButtonElement>(null);
  useEffect(()=>{if(confirming)cancelButton.current?.focus();},[confirming]);
  function cancel(){setConfirming(false);requestAnimationFrame(()=>trigger.current?.focus());}
  const name=agent.name||agent.partner_id;
  if(!options.length||!options.some(v=>v.version===selected))return <small>请重新检查版本</small>;
  return <div className="mc-target" onKeyDown={e=>{if(confirming&&e.key==='Escape'){e.preventDefault();cancel();}}}>
    <div className="mc-actions">
      <select aria-label={name+' 目标版本'} value={selected} disabled={disabled||confirming} onChange={e=>setSelected(e.currentTarget.value)}>
        {options.map((o,i)=><option key={o.version} value={o.version}>{o.version}{i===0?' · 最新可用':''}</option>)}
      </select>
      <button type="button" ref={trigger} disabled={disabled||confirming} aria-label={'更新 '+name} onClick={()=>setConfirming(true)}>更新</button>
    </div>
    {confirming&&<div className="mc-version-confirm" role="group" aria-label={'确认更新 '+name}>
      <strong>仅将 {name} 从 {agent.current_version} 更新至 {selected}？</strong>
      <p>只切换兼容的连接。已有任务保留原版本。</p>
      {selected!==options[0].version&&<p>选择中间版本后，这位伙伴将暂停自动更新，直到手动更新到最新可用版。</p>}
      <div className="mc-actions">
        <button type="button" ref={cancelButton} onClick={cancel}>取消</button>
        <button type="button" className="mc-primary" disabled={disabled} onClick={()=>{setConfirming(false);apply(selected);}}>确认更新</button>
      </div>
    </div>}
  </div>;
}

export function OfficialUpdates(){
  const [expanded,setExpanded]=useState(''),[reason,setReason]=useState('');
  const [snapshot,setSnapshot]=useState<Snapshot>(),[release,setRelease]=useState(false),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  const [readError,setReadError]=useState('');
  useEffect(()=>{
    if(snapshot)window.dispatchEvent(new CustomEvent('workdesk:official-updates',{detail:{last_check_id:snapshot.last_check_id,agents:snapshot.agents}}));
  },[snapshot]);
  const active=useRef(false),version=useRef(0),editing=useRef(false);
  const retry=useRef<{key:string;id:string}|null>(null),wake=useRef<()=>void>(()=>{});
  useEffect(()=>{
    active.current=true;const abort=new AbortController();let timer:ReturnType<typeof setTimeout>;
    async function refresh(){
      let delay=12000;
      if(!editing.current){
        const ticket=++version.current;
        try{const view=await core.request<Snapshot>(route,{signal:abort.signal});
          if(!abort.signal.aborted&&version.current===ticket){
            setSnapshot(view);setReadError('');if(['CHECKING','APPLYING','WAITING_IDLE'].includes(view.state))delay=2200;
          }
        }catch(e){if(!abort.signal.aborted&&version.current===ticket)setReadError(errorText(e));}
      }
      if(!abort.signal.aborted){clearTimeout(timer);timer=setTimeout(refresh,delay);}
    }
    wake.current=()=>{clearTimeout(timer);timer=setTimeout(refresh,750);};
    window.addEventListener('workdesk:installed-partners',wake.current);
    void refresh();void core.loadIdentity(abort.signal).then(v=>{if(!abort.signal.aborted)setRelease(v.channel==='release');}).catch(()=>{});
    return()=>{window.removeEventListener('workdesk:installed-partners',wake.current);active.current=false;abort.abort();clearTimeout(timer);};
  },[]);
  async function act(action:Record<string,unknown>){
    if(editing.current)return;
    editing.current=true;++version.current;setBusy(true);setError('');
    const key=JSON.stringify(action),id=retry.current?.key===key?retry.current.id:crypto.randomUUID();
    retry.current={key,id};
    try{const view=await core.request<Snapshot>(route,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...action,id})});
      retry.current=null;if(active.current){setSnapshot(view);setReadError('');if(action.action==='switch')setExpanded('');}
    }catch(e){if(active.current)setError(errorText(e));}
    finally{editing.current=false;if(active.current){setBusy(false);wake.current();}}
  }
  const installed=useInstalledPartners();
  // Local history is available before the first online check. It is never an update offer.
  const agents=[...(snapshot?.agents||[])];
  for(const id of installed||[]){
    if(!agents.some(a=>a.partner_id===id))agents.push({partner_id:id,name:partnerName(id),state:'LOCAL'});
  }
  const focusId=location.hash.match(/^#maintenance\/updates\/([a-z0-9_-]+)(?:[/?]|$)/i)?.[1];
  const hasFocusTarget=!!focusId&&agents.some(a=>a.partner_id===focusId);
  useEffect(()=>{
    if(!hasFocusTarget)return;
    const row=document.getElementById('mc-update-'+focusId);
    row?.focus({preventScroll:true});
    row?.scrollIntoView({block:'center'});
  },[focusId,hasFocusTarget]);
  const running=!!snapshot&&['CHECKING','APPLYING'].includes(snapshot.state);
  return <section className="mc-card"><div className="mc-title"><h2>官方更新</h2>{release&&<a href="#settings/diagnostics">Workdesk 发行版更新</a>}</div>
    {error&&<p className="mc-error" role="alert">{error}</p>}
    {readError&&<p className="mc-error" role="alert">{readError}{snapshot&&' 显示上次读取的记录。'} <button type="button" disabled={busy} onClick={()=>wake.current()}>重新读取更新记录</button></p>}
    {busy&&<p role="status">正在提交操作，请稍候…</p>}
    {!snapshot?!readError&&<p role="status">正在读取更新记录…</p>:<>
      <p className="mc-dates">{snapshot.last_checked_at?'上次检查 '+date(snapshot.last_checked_at):'尚未完成首次检查'}
        {snapshot.policy.enabled&&snapshot.next_check_at>0?' · 下次检查 '+date(snapshot.next_check_at):''}</p>
      <div className="mc-actions"><button className="mc-primary" disabled={busy||running} onClick={()=>void act({action:'check'})}>立即检查</button></div>
      {focusId&&installed&&!hasFocusTarget&&!running&&<p role="status">上次检查没有这位伙伴的记录，请重新检查。</p>}
      {(snapshot.message||snapshot.state!=='READY')&&<p role="status">{snapshot.message||status(snapshot.state)}</p>}
      <UpdatePolicy key={snapshot.policy.revision} policy={snapshot.policy} busy={busy} save={p=>act({action:'policy',...p})}/>
      {agents.length>0&&<section><h3>官方工作端</h3><ul className="mc-results">{agents.map(a=><li key={a.partner_id} id={'mc-update-'+a.partner_id}
        tabIndex={-1} aria-label={a.name||a.partner_id} data-highlight={focusId===a.partner_id||undefined}>
        <div className="mc-agent-row">
          <strong>{a.name||a.partner_id}</strong><span>{a.current_version?'当前 '+a.current_version:''}</span>
          {a.state==='AVAILABLE'&&snapshot.last_check_id&&a.targets?.length&&!running?
            <TargetChoice key={snapshot.last_check_id+'/'+a.current_version} agent={a} disabled={busy||!!readError}
              apply={target_version=>void act({action:'apply',check_id:snapshot.last_check_id,partner_id:a.partner_id,target_version})}/>:
            running?<small>{status(snapshot.state)}</small>:
        ['NEEDS_ADAPTATION','FAILED','DISABLED'].includes(a.state)?
          <button type="button" aria-expanded={reason===a.partner_id} aria-controls={reason===a.partner_id?'mc-reason-'+a.partner_id:undefined}
            onClick={()=>setReason(reason===a.partner_id?'':a.partner_id)}>
            {a.state==='NEEDS_ADAPTATION'?'查看适配原因':a.state==='DISABLED'?'已停用 · 管理':'查看失败原因'}
          </button>:
        ['AVAILABLE','EXPIRED','NOT_INSTALLED'].includes(a.state)?
          <button type="button" disabled={busy} title={a.message||'重新核对官方版本，检查不会安装更新'} onClick={()=>void act({action:'check'})}>重新检查</button>:
          <small>{a.state==='INSTALLED'&&!a.manual_only?'已是最新':status(a.state)}</small>}
          <button type="button" className="mc-versions-trigger" aria-expanded={expanded===a.partner_id}
            aria-controls={expanded===a.partner_id?'versions-'+a.partner_id:undefined} aria-label={a.name+' 历史版本'}
            onClick={()=>setExpanded(expanded===a.partner_id?'':a.partner_id)}><History size={14} aria-hidden="true"/>历史版本</button>
        </div>
        {reason===a.partner_id&&['NEEDS_ADAPTATION','FAILED','DISABLED'].includes(a.state)&&
          <section className="mc-versions" id={'mc-reason-'+a.partner_id} aria-label={a.name+' 版本说明'}>
            {a.latest_version&&<strong>官方版本 {a.latest_version}</strong>}
            <p>{a.message||'当前连接暂无可用的升级版本，请查看伙伴连接设置。'}</p>
            <div className="mc-actions">
              <a href={'#settings/partners/'+encodeURIComponent(a.partner_id)}>管理连接</a>
              <a href={'#settings/partners/'+encodeURIComponent(a.partner_id)+'/versions'}>管理版本</a>
              {a.upgrade_id&&<a href={'#maintenance/'+encodeURIComponent(a.upgrade_id)}>查看适配需求</a>}
              <button type="button" disabled={busy||running} onClick={()=>void act({action:'check'})}>重新检查</button>
            </div>
          </section>}
        {expanded===a.partner_id&&<VersionHistory key={[a.partner_id,snapshot.state,a.current_version,snapshot.last_checked_at].join('/')}
          agent={a} disabled={busy||!!readError||running||snapshot.state==='WAITING_IDLE'}
          change={v=>void act({action:'switch',partner_id:a.partner_id,release_id:v.release_id,snapshot:v.snapshot})}/>}
      </li>)}</ul></section>}
    </>}
  </section>;
}
