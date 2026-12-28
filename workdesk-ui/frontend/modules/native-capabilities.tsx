import { useEffect, useState } from 'react';
import { coreClient } from '../core/client';
import { NativeSelect } from '../components/ui/native-select';

type Release = {id:string; component_id:string; version:string; state:string};
type Partner = {id:string;name:string};
type Inventory = {skills:string[]; mcp_manifests:string[]; default_skills?:{names:string[];source:string}; mcp_transports?:string[];mcp_routes?:string[]};

function InventoryList({title,names}:{title:string;names?:string[]}) {
  return <div className="wd-settings-row"><div className="wd-settings-copy">
    <h3>{title}</h3>{names?.length?<ul className="wd-native-names">{names.map((name,i)=><li key={i}>{name}</li>)}</ul>:<p>未列出条目</p>}
  </div></div>;
}

function InstalledNativeCapabilities({initialPartner}:{initialPartner?:string}) {
  const [releases,setReleases]=useState<Release[]>([]);
  const [partners,setPartners]=useState<Partner[]>([]);
  const [partner,setPartner]=useState(initialPartner||'codex');
  const [id,setID]=useState('');
  const [inventory,setInventory]=useState<Inventory>();
  const [problem,setProblem]=useState('');
  const [ready,setReady]=useState(false);
  const [refresh,setRefresh]=useState(0);
  useEffect(()=>{
    const request=new AbortController();
    setProblem('');setReady(false);
    coreClient.request<{components:Release[];partners:Partner[]}>('v2/components',{signal:request.signal}).then(data=>{
      if(request.signal.aborted)return;
      const rows=data.components.filter(item=>item.state==='AVAILABLE');
      const installed=data.partners.filter(p=>data.components.some(r=>r.component_id===p.id&&['AVAILABLE','DISABLED'].includes(r.state)));
      setPartner(current=>installed.some(p=>p.id===current)?current:installed[0]?.id||'');
      setPartners(installed);setReleases(rows);setReady(true);
    }).catch(()=>{if(!request.signal.aborted)setProblem('读取已安装工作端失败。');});
    return ()=>request.abort();
  },[refresh]);
  useEffect(()=>{
    const matching=releases.filter(r=>r.component_id===partner);
    setID(current=>matching.some(r=>r.id===current)?current:matching[0]?.id||'');
  },[partner,releases]);
  useEffect(()=>{
    setInventory(undefined);
    if (!id) return;
    const request=new AbortController();
    coreClient.request<Inventory>('v2/native-capabilities?release='+encodeURIComponent(id),{signal:request.signal})
      .then(data=>{if(!request.signal.aborted)setInventory(data);})
      .catch(()=>{if(!request.signal.aborted)setProblem('读取该版本的能力清单失败。');});
    return ()=>request.abort();
  },[id,refresh]);
  const matching=releases.filter(r=>r.component_id===partner);
  return <><div className="wd-settings-row"><label htmlFor="native-capability-partner">官方工作端</label>
    <NativeSelect id="native-capability-partner" disabled={!partners.length} value={partner} onChange={e=>{setInventory(undefined);setProblem('');setPartner(e.target.value);}}>
      {ready&&!partners.length&&<option value="">尚未安装伙伴</option>}
      {partners.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
    </NativeSelect></div><div className="wd-settings-row"><label className="wd-settings-copy" htmlFor="native-capability-release">工作端版本</label>
    <div className="wd-settings-value"><NativeSelect id="native-capability-release" disabled={!matching.length} value={id}
      onChange={e=>{setProblem('');setInventory(undefined);setID(e.target.value);}}>
      {!matching.length&&<option value="">暂无可用组件</option>}
      {matching.map((r,index)=><option key={r.id} value={r.id}>{r.version}{matching.filter(x=>x.version===r.version).length>1?' · 安装项 '+(index+1):''}</option>)}
    </NativeSelect><button type="button" onClick={()=>setRefresh(n=>n+1)}>刷新</button></div></div>
    {problem&&<p role="alert">{problem}</p>}
    {!problem&&!inventory&&<p role="status" className="wd-settings-empty">{ready&&!matching.length?'此工作端尚无可用组件。准备组件后可检查本机能力。':'正在读取工作端能力…'} {ready&&!matching.length&&<a href={'#settings/partners/'+partner}>管理工作端</a>}</p>}
    {inventory&&<>
      {inventory.default_skills?<InventoryList title="默认 Skills" names={inventory.default_skills.names}/>:
        <p className="wd-settings-empty">此版本的默认 Skills 尚未核实。</p>}
      {!!inventory.mcp_transports?.length&&<p className="wd-settings-empty">任务 MCP 支持 {inventory.mcp_transports.join('、')}，适用连接：{inventory.mcp_routes?.map(v=>v==='account'?'官方账号':'API').join('、')}。</p>}
      <InventoryList title="随组件分发的 Skills" names={inventory.skills}/>
      <InventoryList title="含 MCP 配置的组件包" names={inventory.mcp_manifests}/>

    </>}
  </>;
}

export function NativeCapabilities({initialPartner}:{initialPartner?:string}) {
  return <section className="wd-settings-group wd-settings-card" data-settings-target={initialPartner?'native-'+initialPartner:undefined} tabIndex={-1}>
    <InstalledNativeCapabilities initialPartner={initialPartner}/>
  </section>;
}
