import { CreditIssueLinks } from '../core/api-credit-issue';
import {useEffect,useImperativeHandle,useRef,useState,type Ref} from 'react';
import {X} from 'lucide-react';
import {coreClient} from '../core/client';
import {connectionName,partnerDisplayName as partnerName} from '../lib/partner-labels';
import {choices,effectiveTurn,confirmedAccess,partnerAccess,selectionStamp,quoteWire,type AccessConfirmations,type EffectiveTurn,type CapturedQuote,type Catalog,type Choice,type Connection,type TurnSelection,type View} from './workspace-chat-data';
import './workspace-methods.css';

const strategies={
  pair:{name:'双人协作',rule:'主办先完成初稿，另一位复核，再由主办汇总交付。',roles:['主办','复核']},
  fixed:{name:'固定流程',rule:'起草、复核、交付依次接力。',roles:['起草','复核','交付']},
  leader:{name:'负责人带队',rule:'负责人分派，成员执行和复核，负责人核对后交付。',roles:['负责人','执行','复核']},
  host_experts:{name:'主持人—专家',rule:'主持人给出同一议题，专家独立提交，主持人收齐意见后汇总。',roles:['主持人','内容专家','表达专家']},
} as const;
type Strategy=keyof typeof strategies;
const defaultDuties:Record<Strategy,string[]>={
  pair:['按要求完成初稿并交付','核对要求、准确性和遗漏'],
  fixed:['根据委托和引用资料完成初稿','核对初稿并给出具体修改意见','结合复核意见完成定稿并交付'],
  leader:['拆分工作并核对最终交付','完成分配的任务并提交结果','核对执行结果和原始要求'],
  host_experts:['确定议题并汇总专家结论','独立检查事实、方法和依据','独立检查结构、表达和可读性'],
};
type MCPConnection = Connection & {capabilities?:{mcp_transports?:string[];mcp_project_trust?:boolean}};
type CollaborationRead={extension:{revision:string; enabled:boolean}; records:{id:string; title:string; strategy:Strategy; state?:string; reason?:string; href:string; approvals?:WorkspaceApproval[]}[]};
const flowState:Record<string,string>={RUNNING:'执行中',WAITING_APPROVAL:'等待审批',PAUSED:'已暂停',BLOCKED:'待处理',RESULTS_AVAILABLE:'成果已齐备',ACTION_REQUIRED:'待确认'};

type Assignment={id?:string;duty?:string};
export type CollaborationHandle={show:()=>void;sendPrepared:()=>Promise<void>};
export type AutonomousChoice={label:string;stamp:string;approved:AccessConfirmations;retry:boolean};
export type AutonomousContext={lead?:EffectiveTurn;people:EffectiveTurn[];confirmation?:AccessConfirmations;reason?:string};
const scopeNames={confirm:'邀请时询问',discuss:'仅讨论',execute:'讨论与执行',off:'不邀请'};

// Carry the same session's invitation limits, without making candidates
// recipients. A per-turn full access grant is tied to an exact selection.
export function autonomousRequest(context:AutonomousContext,approved:AccessConfirmations,retry:boolean){
  const {lead,people,confirmation,reason}=context;
  if(reason||!lead||!confirmedAccess(lead,confirmation))return;
  const cooperation=people.flatMap(turn=>{
    const id=turn.member.provider;
    if(id===lead.member.provider||turn.settings.invitation==='off'||!confirmedAccess(turn,approved))return [];
    return [{member:turn.member,scope:turn.settings.invitation||'confirm',permission:partnerAccess([turn],approved)[id]}];
  });
  const payload={mentions:[lead.member],partner_access:partnerAccess([lead],confirmation),cooperation,
    ...(retry?{retry_arrangement_once:true}:{})};
  return {payload,choice:{label:'自主分工 · '+partnerName(lead.member.provider),stamp:JSON.stringify(payload),approved,retry}};
}

function preferredId(provider:string|undefined,options:Choice[],preferred:Catalog['preferred_routes']) {
  if(!provider)return '';
  const route=preferred?.[provider];
  const matches=options.filter(({member,connection})=>member.provider===provider&&(!route||connection.route===route));
  return matches.length===1?matches[0].connection.id:'';
}

export function WorkspaceCollaboration({ref,currentProvider,currentConnection,selectedFiles=[],view,catalog,quotes=[],disabled=false,instruction='',onPrepared,onStarted,autonomous,onAutonomous,onConfigure}:{
  ref?:Ref<CollaborationHandle>; currentProvider?:string; currentConnection?:TurnSelection; selectedFiles?:string[]; view:View; catalog:Catalog; quotes?:CapturedQuote[]; disabled?:boolean; instruction?:string; onPrepared:(label:string)=>void; onStarted?:(source:string)=>void;
  autonomous:AutonomousContext;onAutonomous:(choice:AutonomousChoice)=>void;onConfigure:()=>void;
}) {
  const dialog=useRef<HTMLDivElement>(null);
  const draftSource=useRef<string|undefined>(undefined);
  const [open,setOpen]=useState(false),[data,setData]=useState<CollaborationRead>(),[error,setError]=useState('');
  const [busy,setBusy]=useState(false),[refresh,update]=useState(0),[strategy,setStrategy]=useState<Strategy>('fixed');
  const [useTemplate,setUseTemplate]=useState(false),[approved,setApproved]=useState<AccessConfirmations>({}),[retry,setRetry]=useState(false);
  const plan=autonomousRequest(autonomous,approved,retry);
  const text=instruction.trim();
  const [roles,setRoles]=useState<Record<number,Assignment>>({});
  const [scope,setScope]=useState('references'),[write,setWrite]=useState(false),[output,setOutput]=useState('');
  const [repair,setRepair]=useState(false);
  const [newFile,setNewFile]=useState(false);
  const [command,setCommand]=useState('');
  const owner=`workspace-collaboration:${view.chatId}:${view.channel}`;
  const prepared=useRef<ReturnType<typeof settings>|undefined>(undefined);
  const pending=command || coreClient.uncertainCommands(owner).find(item=>item.kind==='workspace-collaboration.start')?.id;
  const options=choices(catalog).filter(({connection})=>connection.route&&
    (connection as MCPConnection).capabilities?.mcp_transports?.includes('http'));
  function roleOption(item:Choice){
    const same=options.filter(other=>other.member.provider===item.member.provider);
    const partner=partnerName(item.member.provider);
    if(item.connection.route==='api')return partner+' · '+connectionName(item.connection);
    if(same.length===1)return partner;
    const route='官方账号';
    const routes=same.filter(other=>other.connection.route===item.connection.route);
    if(routes.length===1)return partner+' · '+route;
    const name=item.connection.name;
    const short=name.length>16?name.slice(0,15)+'…':name;
    return partner+' · '+route+' · '+short+' · '+item.connection.id.slice(-6);
  }
  const rule=strategies[strategy];
  const current=view.channel==='group'?currentProvider:view.channel;
  const available=new Set(options.map(({member})=>member.provider)).size;
  const assignments=rule.roles.map((_,index)=>({
    duty:defaultDuties[strategy][index],id:index?'':preferredId(current,options,catalog.preferred_routes),...roles[index]
  }));
  const selections=assignments.map(role=>{
    const choice=options.find(item=>item.connection.id===role?.id);
    const selection=effectiveTurn(options,'work',choice&&choice.connection.id===currentConnection?.id?currentConnection:undefined,choice);
    return {duty:role?.duty||'',member:selection?.member};
  });
  const providers=selections.flatMap(selection=>selection.member?[selection.member.provider]:[]);
  const duplicate=new Set(providers).size<providers.length;
  const tooLong=text.trim().length>8000||selections.some(selection=>selection.duty.trim().length>2000);
  const configured=!tooLong&&selections.every(selection=>selection.duty.trim()&&selection.member)&&!duplicate&&(!write||!!output.trim());
  const valid=configured&&!!text;
  const fileReview=strategy==='pair'&&write&&scope==='workspace';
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
  function show(){
    if(disabled||busy||open)return;
    if(!pending&&instruction!==draftSource.current){
      draftSource.current=instruction;
      setRoles({});setError('');
      setWrite(false);setOutput('');setScope('references');
      setNewFile(false);setStrategy('fixed');
    }
    setUseTemplate(false);setRepair(false);setApproved({});setRetry(false);
    dialog.current?.showPopover();setOpen(true);
  }
  useImperativeHandle(ref,()=>({show,async sendPrepared(){
    if(!prepared.current||busy||pending||disabled||!text||text.length>8000)throw Error('请检查本轮分工与委托内容。');
    const id=crypto.randomUUID();
    draftSource.current=instruction;
    try {
      await coreClient.command('workspace-collaboration.start',{...prepared.current,text,quotes:quoteWire(quotes)},id,owner);
      prepared.current=undefined;
    } catch(failure) {
      if(coreClient.uncertainCommands(owner).some(item=>item.id===id)){setCommand(id);dialog.current?.showPopover();}
      throw failure;
    }
  }}));

  function started(){
    const source=draftSource.current;
    draftSource.current=undefined;
    dialog.current?.hidePopover();
    if(source)onStarted?.(source);
    prepared.current=undefined;
    setRoles({});setScope('references');setOutput('');setWrite(false);setError('');update(value=>value+1);
  }
  function editRole(index:number,change:Assignment) {
    setRoles(current=>({...current,[index]:{...current[index],...change}}));
  }
  function settings(){
    return {
      chat_id:view.chatId,channel:view.channel,side:view.side,strategy,bindings:selections,scope,output:write?output.trim():undefined,
        ...(fileReview?{review_file:true,repair_missing:repair}:{}),
        ...(write&&newFile?{new_file:true}:{}),
        confirmed:true,extension_revision:data?.extension.revision,
    };
  }
  async function confirm() {
    if(!valid||!data?.extension.enabled||busy||pending)return;
    const identity=crypto.randomUUID();
    setBusy(true);setError('');
    try {
      await coreClient.command('workspace-collaboration.start',{...settings(),text,quotes:quoteWire(quotes)},identity,owner);
      started();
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
      if(result.state==='RECORDED'){setCommand('');started();}
      else setError('原协作回执仍待核对。');
    } catch {setError('无法读取原协作回执。');}
    finally {setBusy(false);}
  }
  function editInstruction() {
    dialog.current?.hidePopover();
    dialog.current?.closest('form.composer')?.querySelector<HTMLTextAreaElement>('textarea')?.focus();
  }
  function prepare(){
    prepared.current=settings();
    onPrepared(selections.map((role,i)=>rule.roles[i]+' '+partnerName(role.member!.provider)).join(' · '));
    editInstruction();
  }
  return <>
    <div ref={dialog} popover="auto" role="region" className="wd-chat-new wd-method-dialog wd-team-settings" aria-label="协作设置" onToggle={event=>setOpen(event.currentTarget.matches(':popover-open'))} onKeyDown={event=>{if(event.key==='Enter'){event.stopPropagation();if(event.target instanceof HTMLInputElement)event.preventDefault();}}}>
      <header><h2>协作设置</h2><button type="button" className="ico" aria-label="关闭协作分工" onClick={()=>dialog.current?.hidePopover()}><X/></button></header>
      {!data&&<p role="status">正在读取协作状态…</p>}
      {data&&!data.extension.enabled&&<p role="status">伙伴协作 MCP 已停用。已确认的工作仍可在完整记录中追踪。</p>}
      {useTemplate&&available<rule.roles.length&&<p>当前模板需要 {rule.roles.length} 位支持任务 MCP 的伙伴。<a className="wd-team-partners" href="#settings/partners">打开伙伴连接</a></p>}
      <section>
        <fieldset disabled={!open||busy||!!pending||!data?.extension.enabled}>
          <label>合作方式<select value={useTemplate?strategy:'autonomous'} onChange={event=>{
            const next=event.currentTarget.value;
            setUseTemplate(next!=='autonomous');setRepair(false);
            if(next!=='autonomous'){setStrategy(next as Strategy);setRoles({});}
          }}>
            <option value="autonomous">交给当前伙伴安排</option>
            <optgroup label="固定模板">
              {Object.entries(strategies).map(([id,item])=><option key={id} value={id} disabled={available<item.roles.length}>{item.name}</option>)}
            </optgroup>
          </select></label>
          {!useTemplate?<div className="wd-autonomous">
            {autonomous.reason?<p role="status">{autonomous.reason}</p>:<>
              {autonomous.lead&&<strong>负责人 · {partnerName(autonomous.lead.member.provider)}</strong>}
              <p>只把委托发给负责人。由负责人决定独立完成、咨询、分工或复核。</p>
              {!plan&&<button type="button" className="secondary" onClick={()=>{dialog.current?.hidePopover();onConfigure();}}>
                {autonomous.lead?'确认本次操作权限':'选择执行伙伴'}
              </button>}
              {!!autonomous.lead&&<details className="wd-team-advanced">
                <summary>本次邀请范围</summary>
                <p>沿用本会话的 Chat 邀请设置。未获授权的邀请会先询问你。</p>
                {!autonomous.people.length&&<p>当前没有可邀请的伙伴。</p>}
                {autonomous.people.map(turn=>{
                  const id=turn.member.provider,stamp=selectionStamp(turn.value);
                  return <div key={id}>
                    {partnerName(id)} · {scopeNames[turn.settings.invitation||'confirm']}
                    {turn.requiresConfirmation&&<label><input type="checkbox" checked={approved[id]===stamp}
                      onChange={event=>setApproved({...approved,[id]:event.currentTarget.checked?stamp:undefined})}/>
                      本次允许完全访问并加入邀请名单</label>}
                  </div>;
                })}
                <label><input type="checkbox" checked={retry} onChange={event=>setRetry(event.currentTarget.checked)}/>
                  初始安排未发出或格式有误时重试一次，可能消耗用量</label>
              </details>}
              {plan&&<button type="button" className="primary" onClick={()=>{
                prepared.current=undefined;onAutonomous(plan.choice);editInstruction();
              }}>使用自主分工</button>}
            </>}
          </div>:<>
          <p className="sub">固定模板 · {rule.rule}</p>
          <div className="wd-assignment-roles" role="group" aria-label="执行伙伴">
            {rule.roles.map((name,index)=><label key={name}>{name}
              <select aria-label={name} required value={assignments[index].id} onChange={event=>editRole(index,{id:event.currentTarget.value})}>
                <option value="">选择伙伴</option>{options.map(item=><option key={item.connection.id} value={item.connection.id} title={item.label}>
                  {roleOption(item)}
                </option>)}
              </select>
            </label>)}
          </div>
          {duplicate&&<p role="status">请选择不同的伙伴。</p>}
          <details className="wd-team-advanced"><summary>分工与交付选项</summary>
          {strategy==='host_experts'&&<p>专家{parallel?'并行':'依次'}提交意见，主持人汇总交付。</p>}
          <details><summary>调整角色职责</summary>
            {rule.roles.map((name,index)=><label key={name}>{name}的实际职责<input required maxLength={2000}
              value={assignments[index].duty} onChange={event=>editRole(index,{duty:event.currentTarget.value})}/></label>)}
          </details>
          <details><summary>资料与交付 · {write?output||'选择成果文件':scope==='workspace'?'可参考工作区':'引用与交接'}</summary>
          <label>本次资料<select value={scope} onChange={event=>{const next=event.currentTarget.value;setScope(next);if(next==='references')setWrite(false);}}>
            <option value="references">仅传入引用和上游交接</option><option value="workspace">可参考当前工作区</option>
          </select></label>
          {!!quotes.length&&<p>本次已引用 {quotes.length} 个原文片段。</p>}
          <label><input type="checkbox" checked={write} disabled={scope!=='workspace'} onChange={event=>{
            setWrite(event.currentTarget.checked);
            if(event.currentTarget.checked&&!output){setOutput('协作成果.md');setNewFile(true);}
          }}/>允许交付角色写入成果文件</label>
          {parallel&&<p>并行专家各用空白工作目录，只读取引用和主持议题，额外审批请求将被拒绝。</p>}
          {write&&selectedFiles.some(Boolean)&&<div className="tabline">{selectedFiles.filter(Boolean).map(file=><button key={file} type="button" className="chip" onClick={()=>{setOutput(file);setNewFile(false);}}>{file}</button>)}</div>}
          {write&&<details><summary>交付文件 · {output||'选择路径'}</summary>
            <label>成果相对路径<input required maxLength={500} value={output} onChange={event=>setOutput(event.currentTarget.value)}/></label>
            <label><input type="checkbox" checked={newFile} onChange={event=>setNewFile(event.currentTarget.checked)}/>遇到同名文件时停止</label>
          </details>}
          {write&&newFile&&<p>仅新建文件，遇到同名文件会停止。</p>}
          {fileReview&&<>
            <p>先审文件再定稿。同目录保留带 .review- 编号的待审稿。</p>
            <label><input type="checkbox" checked={repair} onChange={event=>setRepair(event.currentTarget.checked)}/>文件缺失或为空时，允许原伙伴自动补交一次</label>
          </>}
          </details>
          </details>
          {tooLong&&<p role="status">任务最多 8000 字，每位伙伴的职责最多 2000 字。</p>}
          {text?<button type="button" className="primary" disabled={!valid} onClick={()=>void confirm()}>按此分工发送</button>:
            <button type="button" className="primary" disabled={!configured} onClick={prepare}>使用此分工</button>}
          </>}
        </fieldset>
      </section>
      {error&&<p role="alert">{error}<CreditIssueLinks message={error}/></p>}
      {pending&&<button type="button" className="secondary" disabled={busy} onClick={()=>void checkReceipt()}>核对原协作回执</button>}
      {!!data?.records.length&&<details open={data.records.some(record=>record.approvals?.length)?true:undefined}><summary>最近的伙伴协作 · {data.records.length}</summary><ul>{data.records.map(record=><li key={record.id}>
        <a href={record.href}>{record.title}</a> · {strategies[record.strategy]?.name} · {flowState[record.state||'']||record.state}
        {record.reason&&record.state!=='RUNNING'&&<p>{record.reason}</p>}
        <WorkspaceApprovals approvals={record.approvals} disabled={disabled} onRefresh={()=>update(value=>value+1)}/>
      </li>)}</ul></details>}
      {data&&!data.extension.enabled&&<a href="#settings/extensions/mcp">启用伙伴协作</a>}
    </div>
  </>;
}

export type WorkspaceApproval = {
  run_id:string; attempt_id:string; request_id:string; provider:string;
  role?:string|null; operation?:string|null; target?:string|null; can_allow:boolean;
  reason?:string; requires_details?:boolean; can_deny?:boolean; cancel_on_deny?:boolean; turn_permissions?:boolean;
};

function WorkspaceApprovalCard({approval,disabled,onRefresh,inline}:{approval:WorkspaceApproval;disabled?:boolean;onRefresh?:()=>void;inline?:boolean}) {
  const owner=`workspace-approval:${approval.run_id}:${approval.request_id}`;
  const lock=useRef(false);
  const [busy,setBusy]=useState(false), [handled,setHandled]=useState(false);
  const [details,setDetails]=useState<string>(), [problem,setProblem]=useState('');
  const [pending,setPending]=useState(()=>coreClient.uncertainCommands(owner).find(item=>item.kind==='partner.approve'&&item.owner===owner)?.id);
  const needsDetails=!!approval.requires_details||!(approval.operation||approval.reason);
  const label=partnerName(approval.provider)+(approval.role?' · '+approval.role:'');
  const fullRun='#work/partners/run/'+encodeURIComponent(approval.run_id);
  async function readDetails() {
    try {
      const {run}=await coreClient.request<{run:{id:string;parent_attempt_id:string;partner_id:string;state:string;stop_requested?:boolean;
        pending_requests?:{id:string;kind:string;sensitive?:boolean;input_type?:string;details?:unknown}[]}}>('v2/partner-runs/'+encodeURIComponent(approval.run_id));
      const request=run.pending_requests?.find(item=>item.kind==='approval'&&!item.sensitive&&item.input_type!=='password'&&item.id===approval.request_id);
      if(run.id!==approval.run_id||run.parent_attempt_id!==approval.attempt_id||run.partner_id!==approval.provider||!['WAITING_APPROVAL','WAITING_INPUT'].includes(run.state)||run.stop_requested||!request){
        setProblem('原生请求已变化，正在核对当前状态。');onRefresh?.();return;
      }
      if(request.details==null){setProblem('工作端未提供详细参数。');return;}
      setDetails(JSON.stringify(request.details,null,2));
    } catch(error){setProblem(error instanceof Error?error.message:'无法读取本次操作。');}
  }
  async function respond(decision:'allow'|'deny') {
    if(lock.current||disabled||pending||handled||decision==='allow'&&(!approval.can_allow||needsDetails&&!details)
      ||decision==='deny'&&approval.can_deny===false)return;
    const id=crypto.randomUUID();
    lock.current=true;setBusy(true);setProblem('');
    try {
      await coreClient.command('partner.approve',{run_id:approval.run_id,request_id:approval.request_id,decision},id,owner);
      setHandled(true);
    } catch(error){
      if(coreClient.uncertainCommands(owner).some(item=>item.id===id))setPending(id);
      setProblem(error instanceof Error?error.message:'本次审批未提交。');
    } finally {lock.current=false;setBusy(false);onRefresh?.();}
  }
  async function checkReceipt() {
    if(lock.current||!pending)return;
    lock.current=true;setBusy(true);setProblem('');
    try {
      const receipt=await coreClient.receipt(pending);
      if(receipt.state==='RECORDED'){setPending(undefined);setHandled(true);}
      else setProblem('原审批回执仍待核对。');
    } catch(error){setProblem(error instanceof Error?error.message:'无法读取原审批回执。');}
    finally{lock.current=false;setBusy(false);onRefresh?.();}
  }
  return <section className="detailbox wd-approval-card" aria-label={label+'等待审批'}>
    {!inline&&<strong>{label} · 等待审批</strong>}
    {approval.operation&&<p className="wd-approval-operation">{approval.operation}</p>}
    {approval.target&&<p>位置 · <code>{approval.target}</code></p>}
    {approval.reason&&<p>工作端说明 · {approval.reason}</p>}
    {approval.can_allow&&needsDetails&&!details&&<p>请先展开查看完整操作，再决定是否允许。</p>}
    <details onToggle={event=>{if(event.currentTarget.open&&!details)void readDetails();}}>
      <summary>本次操作内容</summary>
      {details?<pre className="wd-chat-message-text">{details}</pre>:<p>正在读取原生请求…</p>}
    </details>
    <div className="tabline">
      {pending?<button className="chip" type="button" disabled={busy} onClick={()=>void checkReceipt()}>核对原审批回执</button>:handled?
        <span role="status">审批已提交，等待工作端处理。</span>:<>
          {approval.can_allow&&<button className="chip" type="button" disabled={disabled||busy||needsDetails&&!details} onClick={()=>void respond('allow')}>{approval.turn_permissions?'允许本轮使用所列权限':'允许本次操作'}</button>}
          {approval.can_deny!==false&&<button className="chip" type="button" disabled={disabled||busy} onClick={()=>void respond('deny')}>{approval.cancel_on_deny?'拒绝并取消本轮':'拒绝本次操作'}</button>}
        </>}
      <a className="chip" href={fullRun}>查看原运行</a>
    </div>
    {problem&&<p role="status">{problem}</p>}
  </section>;
}

export function WorkspaceApprovals({approvals,disabled,onRefresh,inline}:{approvals?:WorkspaceApproval[];disabled?:boolean;onRefresh?:()=>void;inline?:boolean}) {
  return <>{approvals?.map(approval=><WorkspaceApprovalCard key={approval.run_id+':'+approval.request_id}
    approval={approval} disabled={disabled} onRefresh={onRefresh} inline={inline}/>)}</>;
}
