import {useEffect,useRef,useState} from 'react';
import {Users,X} from 'lucide-react';
import {coreClient} from '../core/client';
import {choices,effectiveTurn,quoteWire,type CapturedQuote,type Catalog,type Connection,type View} from './workspace-chat-data';
import './workspace-methods.css';

const strategies={
  fixed:{name:'固定流程',rule:'起草、复核、交付依次接力。',roles:['起草','复核','交付']},
  leader:{name:'负责人带队',rule:'负责人分派，成员执行和复核，负责人核对后交付。',roles:['负责人','执行','复核']},
  host_experts:{name:'主持人—专家',rule:'主持人给出同一议题，专家独立提交，主持人收齐意见后汇总。',roles:['主持人','内容专家','表达专家']},
} as const;
type Strategy=keyof typeof strategies;
type MCPConnection = Connection & {capabilities?:{mcp_transports?:string[];mcp_project_trust?:boolean}};
type CollaborationRead={extension:{revision:string; enabled:boolean}; records:{id:string; title:string; strategy:Strategy; state?:string; reason?:string; href:string}[]};
const flowState:Record<string,string>={RUNNING:'执行中',PAUSED:'已暂停',BLOCKED:'待处理',RESULTS_AVAILABLE:'成果已齐备',ACTION_REQUIRED:'待确认'};

export function WorkspaceCollaboration({view,catalog,quotes=[],disabled=false}:{
  view:View; catalog:Catalog; quotes?:CapturedQuote[]; disabled?:boolean;
}) {
  const dialog=useRef<HTMLDialogElement>(null);
  const [open,setOpen]=useState(false),[data,setData]=useState<CollaborationRead>(),[error,setError]=useState('');
  const [busy,setBusy]=useState(false),[refresh,update]=useState(0),[strategy,setStrategy]=useState<Strategy>('fixed');
  const [text,setText]=useState(''),[roles,setRoles]=useState<Record<number,{id:string;duty:string}>>({});
  const [scope,setScope]=useState('references'),[write,setWrite]=useState(false),[output,setOutput]=useState('');
  const [preview,setPreview]=useState(false),[command,setCommand]=useState('');
  const owner=`workspace-collaboration:${view.chatId}:${view.channel}`;
  const pending=command || coreClient.uncertainCommands(owner).find(item=>item.kind==='workspace-collaboration.start')?.id;
  const options=choices(catalog).filter(({connection})=>connection.route&&
    (connection as MCPConnection).capabilities?.mcp_transports?.includes('http'));
  const rule=strategies[strategy];
  const selections=rule.roles.map((_,index)=>{
    const role=roles[index];
    const choice=options.find(item=>item.connection.id===role?.id);
    const selection=effectiveTurn(options,'work',undefined,choice);
    return {duty:role?.duty||'',member:selection?.member};
  });
  const duplicate=new Set(selections.map(selection=>selection.member?.provider)).size<selections.length;
  const valid=!!text.trim()&&selections.every(selection=>selection.duty.trim()&&selection.member)&&!duplicate&&(!write||!!output.trim());
  const parallel=strategy==='host_experts'&&scope==='references'&&selections.slice(1).every(selection=>{
    const selected=options.find(option=>option.connection.id===selection.member?.connection_id);
    return selected&&!(selected.connection as MCPConnection).capabilities?.mcp_project_trust;
  });
  useEffect(()=>{
    if(!open)return;
    let active=true,looking=false;
    const path='v1/workspace-collaboration?'+new URLSearchParams({id:view.chatId,channel:view.channel});
    async function read(){
      if(looking)return;
      looking=true;
      try {const value=await coreClient.request<CollaborationRead>(path);if(active)setData(value);}
      catch {if(active)setError('无法读取伙伴协作。');}
      finally {looking=false;}
    }
    void read();
    const timer=window.setInterval(()=>void read(),2500);
    return ()=>{active=false;window.clearInterval(timer);};
  },[view.chatId,view.channel,open,refresh]);
  function reset(){setPreview(false);setText('');setRoles({});setOutput('');setWrite(false);setError('');update(value=>value+1);}
  function editRole(index:number,change:Partial<{id:string;duty:string}>) {
    setRoles(current=>({...current,[index]:{...(current[index]||{id:'',duty:''}),...change}}));setPreview(false);
  }
  async function confirm() {
    if(!valid||!data?.extension.enabled||busy||pending)return;
    if(!preview){setPreview(true);return;}
    const identity=crypto.randomUUID();
    setBusy(true);setError('');
    try {
      await coreClient.command('workspace-collaboration.start',{
        chat_id:view.chatId,channel:view.channel,strategy,text,bindings:selections,scope,output:write?output.trim():undefined,
        quotes:quoteWire(quotes),confirmed:true,extension_revision:data.extension.revision,
      },identity,owner);
      reset();
    } catch (failure) {
      if(coreClient.uncertainCommands(owner).some(item=>item.id===identity))setCommand(identity);
      setError(failure instanceof Error?failure.message:'无法确认协作。');
    } finally {setBusy(false);}
  }
  async function checkReceipt() {
    if(!pending)return;
    setBusy(true);
    try {
      const result=await coreClient.receipt(pending);
      if(result.state==='RECORDED'){setCommand('');reset();}
      else setError('原协作回执仍待核对。');
    } catch {setError('无法读取原协作回执。');}
    finally {setBusy(false);}
  }
  return <>
    <button type="button" className="trace" disabled={disabled} onClick={()=>{dialog.current?.showModal();setOpen(true);}}><Users aria-hidden="true"/>协作分工</button>
    <dialog ref={dialog} className="wd-chat-new wd-method-dialog" aria-label="伙伴协作" onClose={()=>setOpen(false)} onKeyDown={event=>{if(event.key==='Enter')event.stopPropagation();}}>
      <header><h2>伙伴协作</h2><button type="button" className="ico" aria-label="关闭协作分工" onClick={()=>dialog.current?.close()}><X/></button></header>
      <a href="#settings/extensions/mcp">管理伙伴协作 MCP</a>
      {!data&&<p role="status">正在读取协作状态…</p>}
      {data&&!data.extension.enabled&&<p role="status">伙伴协作 MCP 已停用。已确认的工作仍可在完整记录中追踪。</p>}
      {new Set(options.map(({member})=>member.provider)).size<3&&<p>请连接三位支持当前任务 MCP 的官方伙伴。<a href="#settings/partners">打开伙伴连接</a></p>}
      <section>
        <fieldset disabled={busy||!!pending||!data?.extension.enabled||options.length<3}>
          <label>合作方式<select value={strategy} onChange={event=>{setStrategy(event.currentTarget.value as Strategy);setRoles({});setPreview(false);}}>
            {Object.entries(strategies).map(([id,item])=><option key={id} value={id}>{item.name}</option>)}
          </select></label>
          <p>{rule.rule}</p>
          <label>口头分工<textarea required maxLength={8000} value={text} onChange={event=>{setText(event.currentTarget.value);setPreview(false);}}/></label>
          {rule.roles.map((name,index)=><div key={name}>
            <label>{name}<select required value={roles[index]?.id||''} onChange={event=>editRole(index,{id:event.currentTarget.value})}>
              <option value="">选择伙伴和连接</option>{options.map(item=><option key={item.connection.id} value={item.connection.id}>{item.label}</option>)}
            </select></label>
            <label>{name}的实际职责<input required maxLength={2000} value={roles[index]?.duty||''} onChange={event=>editRole(index,{duty:event.currentTarget.value})}/></label>
          </div>)}
          <label>本次资料<select value={scope} onChange={event=>{const next=event.currentTarget.value;setScope(next);if(next==='references')setWrite(false);setPreview(false);}}>
            <option value="references">仅传入引用和上游交接</option><option value="workspace">可参考当前工作区</option>
          </select></label>
          {!!quotes.length&&<p>本次已引用 {quotes.length} 个原文片段。</p>}
          <label><input type="checkbox" checked={write} disabled={scope!=='workspace'} onChange={event=>{setWrite(event.currentTarget.checked);setPreview(false);}}/>允许交付角色写入成果文件</label>
          {write&&<label>成果相对路径<input required maxLength={500} placeholder="成果/摘要.md" value={output} onChange={event=>{setOutput(event.currentTarget.value);setPreview(false);}}/></label>}
          {preview&&<>
            {strategy==='host_experts'&&<p>{parallel?'两位专家并发接话。各自使用空白工作目录，读取已确认引用和主持议题，额外审批请求将被拒绝。':'两位专家按顺序接话，各自读取同一主持议题。'}</p>}
            <p>角色、来源和交接顺序将保存到任务记录。工作端使用请求批准权限，原生工具的实际文件访问由工作端控制。</p>
          </>}
          <button type="button" className="primary" disabled={!valid} onClick={()=>void confirm()}>{preview?'确认分工并开始':'预览并核对分工'}</button>
        </fieldset>
      </section>
      {error&&<p role="alert">{error}</p>}
      {pending&&<button type="button" className="secondary" disabled={busy} onClick={()=>void checkReceipt()}>核对原协作回执</button>}
      {!!data?.records.length&&<section aria-label="最近的伙伴协作"><h3>最近的伙伴协作</h3><ul>{data.records.map(record=><li key={record.id}>
        <a href={record.href}>{record.title}</a> · {strategies[record.strategy]?.name} · {flowState[record.state||'']||record.state}
        {record.reason&&record.state!=='RUNNING'&&<p>{record.reason}</p>}
      </li>)}</ul></section>}
    </dialog>
  </>;
}
