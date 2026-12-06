import { useEffect, useState } from 'react';
import { coreClient } from '../core/client';
import { NativeSelect } from '../components/ui/native-select';

type Release = {id:string; component_id:string; version:string; state:string};
type Partner = {id:string;name:string};
type Observation = {skills?:string[]; mcp?:string[]; plugins?:string[]; unavailable?:string[]; partial?:boolean; at:number};
type Inventory = {skills:string[]; mcp_manifests:string[]; default_skills?:{names:string[];source:string}; mcp_transports?:string[];mcp_routes?:string[]; observation?:Observation;task_mcp?:{servers:string[];connection_state:string;at:number}};
const labels: Record<string,string> = {skills:'Skills',mcp:'MCP',plugins:'插件'};

function InventoryList({title,names}:{title:string;names?:string[]}) {
  return <div className="wd-settings-row"><div className="wd-settings-copy">
    <h3>{title}</h3><p>{names?.length?names.join('、'):'未列出条目'}</p>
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
      setPartners(data.partners);setReleases(rows);setReady(true);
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
  const observation=inventory?.observation;
  const matching=releases.filter(r=>r.component_id===partner);
  return <><div className="wd-settings-row"><label htmlFor="native-capability-partner">官方工作端</label>
    <NativeSelect id="native-capability-partner" value={partner} onChange={e=>{setInventory(undefined);setProblem('');setPartner(e.target.value);}}>
      {partners.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
    </NativeSelect></div><div className="wd-settings-row"><label className="wd-settings-copy" htmlFor="native-capability-release">工作端版本</label>
    <div className="wd-settings-value"><NativeSelect id="native-capability-release" disabled={!matching.length} value={id}
      onChange={e=>{setProblem('');setInventory(undefined);setID(e.target.value);}}>
      {!matching.length&&<option value="">暂无可用组件</option>}
      {matching.map(r=><option key={r.id} value={r.id}>{r.version} · {r.id.slice(-8)}</option>)}
    </NativeSelect><button type="button" onClick={()=>setRefresh(n=>n+1)}>刷新</button></div></div>
    {problem&&<p role="alert">{problem}</p>}
    {!problem&&!inventory&&<p role="status" className="wd-settings-empty">{ready&&!matching.length?'此工作端尚无可用组件。准备组件后可检查本机能力。':'正在读取工作端能力…'} {ready&&!matching.length&&<a href="#settings/accounts">管理工作端</a>}</p>}
    {inventory&&<>
      {inventory.default_skills&&<><InventoryList title="此版本已核实的默认 Skills" names={inventory.default_skills.names}/>
        <p className="wd-settings-empty">{inventory.default_skills.source}</p></>}
      {!!inventory.mcp_transports?.length&&<p className="wd-settings-empty">任务 MCP 支持 {inventory.mcp_transports.join('、')}，适用连接：{inventory.mcp_routes?.map(v=>v==='account'?'官方账号':'API').join('、')}。</p>}
      <InventoryList title="随组件分发的 Skills" names={inventory.skills}/>
      <InventoryList title="含 MCP 配置的组件包" names={inventory.mcp_manifests}/>
      {inventory.task_mcp&&<><InventoryList title="最近任务传入的 MCP" names={inventory.task_mcp.servers}/>
        <p className="wd-settings-empty">{new Date(inventory.task_mcp.at*1000).toLocaleString()} · {inventory.task_mcp.connection_state==='OFFICIAL_CONNECTED'?'工作端已确认连接':'已配置，连接待工作端确认'}</p></>}
      {partner==='codex'&&<p className="wd-settings-empty">ChatGPT 工作端的 computer-use 依赖宿主电脑控制服务。OpenAI 的桌面 Office 插件依赖宿主运行环境。支持任务 MCP 的版本可在独立工作中通过 workdesk_documents 提请文档操作授权。</p>}
      {partner==='deepseek'&&inventory.default_skills&&<p className="wd-settings-empty">DeepSeek SDK 预置 Office 技能；渲染、转换和重算由其 Office Kit 提供。工作台文档工具可另行发起授权。</p>}
      {observation?<><h3>最近一次原生会话报告</h3><p className="wd-settings-empty">{new Date(observation.at*1000).toLocaleString()}</p>
        <InventoryList title="会话 Skills" names={observation.skills}/><InventoryList title="会话 MCP 服务" names={observation.mcp}/>
        <InventoryList title="启用的本地插件" names={observation.plugins}/>
        {!!observation.unavailable?.length&&<p>工作端未返回{observation.unavailable.map(key=>labels[key]||key).join('、')}目录。</p>}
        {observation.partial&&<p>工作端报告了部分目录。</p>}</>:<p className="wd-settings-empty">暂无此版本的原生会话能力回执。</p>}
    </>}
  </>;
}

export function NativeCapabilities({initialPartner}:{initialPartner?:string}) {
  const [open,setOpen]=useState(!!initialPartner);
  return <details className="wd-settings-group" open={open} onToggle={e=>setOpen(e.currentTarget.open)}
    data-settings-target={initialPartner?'native-'+initialPartner:undefined} tabIndex={-1}>
    <summary>官方工作端自带的 MCP 与 Skills</summary>{open&&<InstalledNativeCapabilities initialPartner={initialPartner}/>}
  </details>;
}
