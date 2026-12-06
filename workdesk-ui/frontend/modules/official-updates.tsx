import {useEffect, useRef, useState} from 'react';
import {coreClient as core} from '../core/client';

type Policy={enabled:boolean;interval_minutes:number;mode:'notify'|'idle'|'auto';revision:number};
type Agent={partner_id:string;name:string;state:string;current_version?:string;latest_version?:string;message?:string;source?:string;upgrade_id?:string};
type ModelCatalog={connection_id:string;connection_label?:string;provider:string;route:string;state:string;count:number;message?:string};
type Snapshot={policy:Policy;state:string;message?:string;last_checked_at:number;next_check_at:number;last_check_id?:string;agents:Agent[];models:ModelCatalog[]};
const route='v2/official-updates';
const labels:Record<string,string>={READY:'就绪',CHECKING:'正在检查',APPLYING:'正在更新',WAITING_IDLE:'等待工作空闲',INTERRUPTED:'上次操作中断',
  CURRENT:'已是最新',AVAILABLE:'可更新',FAILED:'失败',NOT_INSTALLED:'未安装',AHEAD:'本机版本较新',INSTALLED:'已更新',
  NEEDS_ADAPTATION:'待适配',REFRESHED:'已刷新',OBSERVED:'已读取本地记录',UNAVAILABLE:'暂无目录',DEFERRED:'稍后核对'};
const status=(value:string)=>labels[value]||value;
const date=(unix:number)=>new Date(unix*1000).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});
const errorText=(e:unknown)=>e instanceof Error?e.message:String(e);
const routes:Record<string,string>={api:'Work API',chat_api:'Chat API',account:'官方账号'};
const providerNames:Record<string,string>={codex:'ChatGPT',deepseek:'DeepSeek',kimi:'Kimi',claude:'Claude',gemini:'Gemini',qwen:'Qwen',grok:'Grok',glm:'GLM'};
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

export function OfficialUpdates(){
  const [snapshot,setSnapshot]=useState<Snapshot>(),[release,setRelease]=useState(false),[error,setError]=useState(''),[busy,setBusy]=useState(false);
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
            setSnapshot(view);if(['CHECKING','APPLYING','WAITING_IDLE'].includes(view.state))delay=2200;
          }
        }catch(e){if(!abort.signal.aborted&&version.current===ticket)setError(errorText(e));}
      }
      if(!abort.signal.aborted){clearTimeout(timer);timer=setTimeout(refresh,delay);}
    }
    wake.current=()=>{clearTimeout(timer);timer=setTimeout(refresh,750);};
    void refresh();void core.loadIdentity(abort.signal).then(v=>{if(!abort.signal.aborted)setRelease(v.channel==='release');}).catch(()=>{});
    return()=>{active.current=false;abort.abort();clearTimeout(timer);};
  },[]);
  async function act(action:Record<string,unknown>){
    if(editing.current)return;
    editing.current=true;++version.current;setBusy(true);setError('');
    const key=JSON.stringify(action),id=retry.current?.key===key?retry.current.id:crypto.randomUUID();
    retry.current={key,id};
    try{const view=await core.request<Snapshot>(route,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...action,id})});
      retry.current=null;if(active.current)setSnapshot(view);
    }catch(e){if(active.current)setError(errorText(e));}
    finally{editing.current=false;if(active.current){setBusy(false);wake.current();}}
  }
  const agents=snapshot?.agents||[],models=snapshot?.models||[];
  const running=!!snapshot&&['CHECKING','APPLYING'].includes(snapshot.state);
  return <section className="mc-card"><div className="mc-title"><h2>官方更新</h2>{release&&<a href="#settings/diagnostics">Workdesk 发行版更新</a>}</div>
    {error&&<p className="mc-error" role="alert">{error}</p>}
    {!snapshot?<p role="status">正在读取更新记录…</p>:<>
      <p className="mc-dates">{snapshot.last_checked_at?'上次检查 '+date(snapshot.last_checked_at):'尚未完成首次检查'}
        {snapshot.policy.enabled&&snapshot.next_check_at>0?' · 下次检查 '+date(snapshot.next_check_at):''}</p>
      <div className="mc-actions"><button className="mc-primary" disabled={busy||running} onClick={()=>void act({action:'check'})}>立即检查</button>
        {agents.some(a=>a.state==='AVAILABLE')&&<button disabled={busy||running||!snapshot.last_check_id} onClick={()=>void act({action:'apply',check_id:snapshot.last_check_id})}>立即更新</button>}</div>
      {(snapshot.message||snapshot.state!=='READY')&&<p role="status">{snapshot.message||status(snapshot.state)}</p>}
      <UpdatePolicy key={snapshot.policy.revision} policy={snapshot.policy} busy={busy} save={p=>act({action:'policy',...p})}/>
      {agents.length>0&&<section><h3>官方工作端</h3><ul className="mc-results">{agents.map(a=><li key={a.partner_id}>
        <div><strong>{a.name||a.partner_id}</strong><span>{a.current_version||''}{a.latest_version&&a.latest_version!==a.current_version?' → '+a.latest_version:''}</span><small>{status(a.state)}</small></div>
        {a.message&&<p>{a.message}</p>}{a.upgrade_id&&<a href={'#maintenance/'+encodeURIComponent(a.upgrade_id)}>查看适配需求</a>}</li>)}</ul></section>}
      {models.length>0&&<section><h3>连接的型号目录</h3><ul className="mc-results">{models.map(m=><li key={m.route+'/'+m.connection_id}>
        <div><strong>{m.connection_label||providerNames[m.provider]||m.provider}</strong><span>{routes[m.route]||m.route}{m.state==='REFRESHED'||m.state==='OBSERVED'?' · '+m.count+' 个型号':''}</span><small>{status(m.state)}</small></div>{m.message&&<p>{m.message}</p>}</li>)}</ul></section>}
    </>}
  </section>;
}
