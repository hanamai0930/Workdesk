import {useEffect,useImperativeHandle,useRef,useState,type Ref} from 'react';
import {Users,X} from 'lucide-react';
import {coreClient} from '../core/client';
import {partnerIds,partnerName as officialName,partnerDisplayName as partnerName} from '../lib/partner-labels';
import {choices,effectiveTurn,quoteWire,type CapturedQuote,type Catalog,type Choice,type Connection,type TurnSelection,type View} from './workspace-chat-data';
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
const namedPartners:Record<string,string>=Object.fromEntries(
  partnerIds.flatMap(id=>[[id,id],[officialName(id).toLowerCase(),id]]));
const fixedActions=['起草|草拟|拟稿','复核|审阅|审核','交付|定稿|统稿|整合'];
const teamActions:Record<Strategy,string[]>={
  pair:['主办|起草','复核|审阅'],
  fixed:fixedActions,
  leader:['带队|牵头|统筹|分派','执行|实施','复核|审阅|审核'],
  host_experts:['主持|汇总','内容评审|内容审查|内容','表达评审|表达审查|表达'],
};
function assignmentPattern(actions:string[]) { return new RegExp('^(?:(?:请|先|再|最后|然后|由|让)\\s*){0,4}@?('+Object.keys(namedPartners).join('|')+
  ')\\s*(?:[:：]\\s*)?(?:负责\\s*)?('+actions.join('|')+')(.*)$','i'); }

const person='(你|@?(?:'+Object.keys(namedPartners).join('|')+'))';
const pairPattern=new RegExp('^(?:(?:请|让|麻烦)\\s*)?'+person+'\\s*(?:和|与|跟|、)\\s*'+person+
  '\\s*(?:一起|共同|合力|合作|协作)\\s*(.+)$','is');

function explicitDuties(text:string) {
  if(!/^请/.test(text.trim())||/[?？]|如果|假设|暂缓|先不|先别|不要|不用|是否|只聊|举例|比如|讨论|还是|或者|能否|能不能|[吗呢]/.test(text))return;
  const clauses=text.trim().split(/[，,；;。\n]/).map(value=>value.trim()).filter(Boolean);
  if(clauses.length!==2&&!(clauses.length===3&&namedNewOutput(clauses[2])))return;
  const rows=teamActions.pair.map((actions,i)=>assignmentPattern([actions]).exec(clauses[i]));
  if(rows.some(row=>!row||/^(了|过|的)/.test(row[3])))return;
  return rows.map(row=>({provider:namedPartners[row![1].toLowerCase()],duty:(row![2]+row![3]).trim()}));
}
function pairRequest(text:string) {
  const delegated=explicitDuties(text);
  if(delegated)return delegated.map(row=>row.provider);
  const match=pairPattern.exec(text.trim());
  if(!match||/[?？]|如果|假设|暂时不|先不|是否|可不可以|只聊|举例|比如|(?:吗|么|呢|怎么样|如何|的话|可以不|好不好|行不行)[。！!]*$|^(?:的话|是不是|能否|可以|先别|不要|别|不用|会不会|怎么|如何|还是|或者|能不能|有什么|讨论|聊聊|想想|有没有|会怎样)/.test(match[3]))return;
  if(!/(?:检查|核对|复核|审阅|评审|分析|整理|撰写|写|编写|修改|改写|修订|完成|处理|制作|开发|实现|设计|排查|修复|总结|归纳|校对|校验|验证|做|审查|测试|研究|比较|对比|润色|优化|翻译)/.test(match[3]))return;
  return match.slice(1,3).map(label=>label==='你'?'你':namedPartners[label.replace(/^@/,'').toLowerCase()]);
}

export function isPairRequest(text:string) {return !!pairRequest(text);}
// Infer only for explicit creation. Direct sends cannot replace an existing file.
function suggestedProgram(text:string) {
  if(!isPairRequest(text)||/不(?:要|用|需)(?!安装)|只(?:看|读|讨论|输出文字|提供|给)|讲解|伪代码|方案|思路|解释|示意|先别|暂不|禁止|无需(?!安装)|修改现有/.test(text))return '';
  if(!/编写|开发|新建|写(?:一|个|出)|从零实现|生成/.test(text))return '';
  const file=text.match(/(?:^|[\s《“"'，、])([A-Za-z0-9_-]+\.(?:cpp|cc|cxx|py|js|ts|rs|go|java|c))(?=$|[\s》”"'，。！？、])/i);
  if(file)return file[1];
  if(/[\\/]|\.\w{1,6}\b/.test(text))return '';
  const lang=/C\+\+/i.test(text)?'cpp':/Python/i.test(text)?'py':/JavaScript/i.test(text)?'js':/TypeScript/i.test(text)?'ts':'';
  if(!lang)return '';
  const subject=text.match(/(?:编写|开发|实现|生成)\s*([A-Z][A-Z0-9_-]{2,20})(?=[\s\u4e00-\u9fff])/u)?.[1];
  return (subject?.toLowerCase()||'main')+'.'+lang;
}
function namedNewOutput(text:string) {
  // A positive creation clause with a single simple name. Other requests keep their original scope.
  if (/[?？]|如果|假设|暂不|先不|不要|不用|禁止|无需|或者/.test(text))return '';
  const names=text.split(/[。；;\n，,]/).map(part=>part.trim().match(
    /^(?:请|最后)?(?:新建|创建)(?:文件)?\s*[《“"]?([\w\u4e00-\u9fff-]+\.(?:md|txt|csv|json))[》”"]?$/i)?.[1]).filter(Boolean);
  return names.length===1?names[0]||'':'';
}
export type CollaborationHandle={send:()=>Promise<void>;sendPrepared:()=>Promise<void>};

function preferredId(provider:string|undefined,options:Choice[],preferred:Catalog['preferred_routes']) {
  if(!provider)return '';
  const route=preferred?.[provider];
  const matches=options.filter(({member,connection})=>member.provider===provider&&(!route||connection.route===route));
  return matches.length===1?matches[0].connection.id:'';
}

function pairAssignments(text:string,options:Choice[],preferred:Catalog['preferred_routes'],current?:string) {
  const delegated=explicitDuties(text);
  if(delegated)return delegated.map(({provider,duty})=>({id:preferredId(provider,options,preferred),duty}));
  const people=pairRequest(text);
  const pair=people?.map(id=>id==='你'?(current&&!people.includes(current)?current:undefined):id);
  const review=/检查|核对|复核|审阅|评审|校对|审查/.test(text);
  const duties=review?['检查内容与逻辑，汇总复核意见和修改建议','复查事实、数据和遗漏，指出依据与分歧']:
    ['按要求完成初稿，结合复核意见交付','核对要求、准确性和遗漏，给出具体修改建议'];
  return duties.map((duty,index)=>({id:preferredId(pair?.[index],options,preferred),duty}));
}

function namedAssignments(strategy:Strategy,text:string,options:Choice[],preferred:Catalog['preferred_routes']) {
  const assignments:Record<number,Assignment>={};
  const seen=new Set<number>();
  const actions=teamActions[strategy];
  const namedAssignment=assignmentPattern(actions);
  for(const clause of text.split(/[，,、。；;！？!?\n]/)){
    const match=namedAssignment.exec(clause.trim());
    if(!match||/或(?:者|是)|还是/.test(clause))continue;
    const [,label,action,detail]=match;
    const index=actions.findIndex(group=>group.split('|').includes(action));
    if(seen.has(index)){delete assignments[index];continue;}
    seen.add(index);
    const provider=namedPartners[label.toLowerCase()];
    assignments[index]={id:preferredId(provider,options,preferred),duty:detail.trim()?(action+detail).trim():defaultDuties[strategy][index]};
  }
  return assignments;
}

export function WorkspaceCollaboration({ref,currentProvider,currentConnection,selectedFiles=[],view,catalog,quotes=[],disabled=false,instruction='',onPrepared,onStarted}:{
  ref?:Ref<CollaborationHandle>; currentProvider?:string; currentConnection?:TurnSelection; selectedFiles?:string[]; view:View; catalog:Catalog; quotes?:CapturedQuote[]; disabled?:boolean; instruction?:string; onPrepared:(label:string)=>void; onStarted?:(source:string)=>void;
}) {
  const dialog=useRef<HTMLDivElement>(null);
  const draftSource=useRef<string|undefined>(undefined);
  const [quotaConsent,setQuotaConsent]=useState('');
  const [fullFor,setFullFor]=useState('');
  const [resolveFor,setResolveFor]=useState('');
  const [routes,setRoutes]=useState<Record<number,string>>({});
  const [open,setOpen]=useState(false),[data,setData]=useState<CollaborationRead>(),[error,setError]=useState('');
  const [busy,setBusy]=useState(false),[refresh,update]=useState(0),[strategy,setStrategy]=useState<Strategy>('fixed');
  const text=instruction.trim();
  const [roles,setRoles]=useState<Record<number,Assignment>>({});
  const [scope,setScope]=useState('references'),[write,setWrite]=useState(false),[output,setOutput]=useState('');
  const [repair,setRepair]=useState(true);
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
    if(same.length===1)return partner;
    const route=item.connection.route==='api'?'API':'官方账号';
    const routes=same.filter(other=>other.connection.route===item.connection.route);
    if(routes.length===1)return partner+' · '+route;
    const name=item.connection.name;
    const short=name.length>16?name.slice(0,15)+'…':name;
    return partner+' · '+route+' · '+short+' · '+item.connection.id.slice(-6);
  }
  const rule=strategies[strategy];
  const current=view.channel==='group'?currentProvider:view.channel;
  const suggested:Record<number,Assignment>=strategy==='pair'&&pairRequest(text)?pairAssignments(text,options,catalog.preferred_routes,current):
    namedAssignments(strategy,text,options,catalog.preferred_routes);
  const available=new Set(options.map(({member})=>member.provider)).size;
  const assignments=rule.roles.map((_,index)=>({
    duty:suggested[index]?.duty||defaultDuties[strategy][index],id:suggested[index]?.id||'',...roles[index]
  }));
  const named=Object.keys(namedPartners).some(name=>text.toLowerCase().includes(name))||!!pairRequest(text);
  const currentOption=options.find(option=>option.connection.id===currentConnection?.id&&String(option.connection.revision)===currentConnection?.revision&&option.member.provider===current);
  if(!named&&roles[0]?.id===undefined&&!assignments[0].id){
    assignments[0].id=currentOption?.connection.id||preferredId(current,options,catalog.preferred_routes);
  }
  const missing=assignments.flatMap((role,i)=>role.id?[]:[i]);
  if(!named&&missing.length===1&&roles[missing[0]]?.id===undefined){
    const used=new Set(assignments.map(role=>options.find(o=>o.connection.id===role.id)?.member.provider));
    const remaining=[...new Set(options.map(o=>o.member.provider))].filter(id=>!used.has(id));
    if(remaining.length===1)assignments[missing[0]].id=preferredId(remaining[0],options,catalog.preferred_routes);
  }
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
      const program=suggestedProgram(instruction)||namedNewOutput(instruction);
      setWrite(!!program);setOutput(program);setScope(program?'workspace':'references');
      setNewFile(!!program);setRepair(true);
      const ranked=(Object.keys(strategies) as Strategy[]).map(id=>({
        id,count:Object.keys(namedAssignments(id,instruction,options,catalog.preferred_routes)).length,
      })).sort((a,b)=>b.count-a.count||strategies[a.id].roles.length-strategies[b.id].roles.length);
      setStrategy(isPairRequest(instruction)||ranked[0].count<2?'pair':ranked[0].id);
    }
    dialog.current?.showPopover();setOpen(true);
  }
  const pair=pairRequest(instruction);
  const directOutput=pair?(suggestedProgram(instruction)||namedNewOutput(instruction)):'';
  const pairRoles=pairAssignments(instruction,options,catalog.preferred_routes,current);
  const people=pair?.map((p,i)=>p==='你'?current:p);
  const matches=pairRoles.map((role,i)=>options.find(option=>
    option.connection.id===(resolveFor===instruction&&routes[i]||role.id)&&
    (!people?.[i]||people[i]===option.member.provider)));
  const accessKey=JSON.stringify([instruction,view.side,matches.map(m=>[m?.connection.id,m?.connection.revision])]);
  const full=fullFor===accessKey;
  useEffect(()=>{setFullFor('');setQuotaConsent('');setResolveFor('');setRoutes({});},[instruction,view.side]);
  useImperativeHandle(ref,()=>({async sendPrepared(){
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
  },async send(){
    if(!pair||pending||busy||disabled)throw Error('请先核对原协作回执。');
    if(instruction.trim().length>8000)throw Error('协作委托最多 8000 字，请精简后发送。');
    if(!matches[0]||!matches[1]||matches[0].member.provider===matches[1].member.provider){
      setResolveFor(instruction);
      throw Error(matches[0]&&matches[1]?'请点名两位不同的伙伴。':'请为未匹配的伙伴选择可用连接。');
    }
    const bindings=matches.map((choice,i)=>({member:effectiveTurn(options,'work',choice&&choice.connection.id===currentConnection?.id?currentConnection:undefined,choice)?.member,duty:pairRoles[i].duty}));
    const output=directOutput;
    if(output&&/^(con|prn|aux|nul|com[1-9]|lpt[1-9])\./i.test(output))throw Error('请换一个可用的文件名。');
    const status=await coreClient.request<CollaborationRead>('v1/workspace-collaboration?'+new URLSearchParams({id:view.chatId,channel:view.channel}));
    if(!status.extension.enabled)throw Error('伙伴协作已停用，请在扩展设置中启用。');
    if(coreClient.uncertainCommands(owner).length)throw Error('请先核对原协作回执。');
    await coreClient.command('workspace-collaboration.start',{
      chat_id:view.chatId,channel:view.channel,side:view.side,strategy:'pair',direct:true,
      text:instruction.trim(),bindings,scope:output?'workspace':'references',
      ...(full?{access:'full',confirm_full_access:true}:{}),
      ...(output?{output,new_file:true,review_file:true,repair_missing:true,...(quotaConsent===accessKey?{quota_handoff:true}:{})}:{}),
      quotes:quoteWire(quotes),extension_revision:status.extension.revision,
    },crypto.randomUUID(),owner);
    setQuotaConsent('');setFullFor('');setResolveFor('');setRoutes({});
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
    {pair&&<>
      {resolveFor===instruction&&matches.map((choice,i)=>!pairRoles[i].id&&<select className="trace" key={i} aria-label={'选择'+(people?.[i]||'当前伙伴')+'连接'}
        value={choice?.connection.id||''} onChange={e=>setRoutes({...routes,[i]:e.currentTarget.value})}>
        <option value="">{people?.[i]||'当前伙伴'} · 选择连接</option>
        {options.filter(o=>(!people?.[i]||people[i]===o.member.provider)&&matches[1-i]?.member.provider!==o.member.provider)
          .map(o=><option key={o.connection.id} value={o.connection.id}>{partnerName(o.member.provider)} · {o.label}</option>)}
      </select>)}
      {directOutput&&<label className="trace" title="仅限本任务已选的订阅连接。接手后由一人完成，记录保留。"><input type="checkbox" checked={quotaConsent===accessKey} onChange={e=>setQuotaConsent(e.target.checked?accessKey:'')}/>额度用尽时允许另一人独立完成</label>}
      <select aria-label="本次双人协作权限" className="trace" value={full?'full':'workspace'}
        onChange={e=>setFullFor(e.currentTarget.value==='full'?accessKey:'')}>
        <option value="workspace">工作区权限</option>
        <option value="full">本次两人完全访问</option>
      </select>
    </>}
    {!full&&<button type="button" className="trace" disabled={disabled} onClick={show}><Users aria-hidden="true"/>协作分工</button>}
    <div ref={dialog} popover="auto" role="region" className="wd-chat-new wd-method-dialog wd-team-settings" aria-label="协作设置" onToggle={event=>setOpen(event.currentTarget.matches(':popover-open'))} onKeyDown={event=>{if(event.key==='Enter'){event.stopPropagation();if(event.target instanceof HTMLInputElement)event.preventDefault();}}}>
      <header><h2>协作设置</h2><button type="button" className="ico" aria-label="关闭协作分工" onClick={()=>dialog.current?.hidePopover()}><X/></button></header>
      {!data&&<p role="status">正在读取协作状态…</p>}
      {data&&!data.extension.enabled&&<p role="status">伙伴协作 MCP 已停用。已确认的工作仍可在完整记录中追踪。</p>}
      {available<rule.roles.length&&<p>当前分工需要 {rule.roles.length} 位支持任务 MCP 的伙伴。<a href="#settings/partners">打开伙伴连接</a></p>}
      <section>
        <fieldset disabled={!open||busy||!!pending||!data?.extension.enabled}>
          <label>合作方式<select value={strategy} onChange={event=>{setStrategy(event.currentTarget.value as Strategy);setRoles({});}}>
            {Object.entries(strategies).map(([id,item])=><option key={id} value={id} disabled={available<item.roles.length}>{item.name}</option>)}
          </select></label>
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
          <p>{strategy==='host_experts'?`专家${parallel?'并行':'依次'}提交意见，主持人汇总交付。`:rule.rule}</p>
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
        </fieldset>
      </section>
      {error&&<p role="alert">{error}</p>}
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
