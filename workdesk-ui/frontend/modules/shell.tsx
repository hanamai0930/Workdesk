import { createPortal, flushSync } from 'react-dom';
import {WorkspaceViews} from './workspace-views';
import { ArrowLeft, ArrowRight, PanelLeft, House, LibraryBig, ClipboardList, MessageSquare, Plug, Wrench, MoreHorizontal, Search, SquarePen, Plus, Bell, Settings, CircleHelp, Gauge, RefreshCw, Clock3, Folder, Shield, MessagesSquare, Menu } from 'lucide-react';
import { Button } from '../components/ui/button';
import { Separator } from '../components/ui/separator';
import { type ReactNode, lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Usage } from './settings-usage';
import { apiVendors, creditFor, creditState } from '../lib/api-credit';
import { formatMoney } from '../lib/format';
import { coreClient, type InstanceIdentity } from '../core/client';
import { initialIdentity } from '../core/launch';
import { Download, BookOpen, NotebookPen, Trash2, History, ListChecks } from 'lucide-react';

const quotaNumber=new Intl.NumberFormat('zh-CN');

type PopupBalanceGroup={id:string;name:string;source:string;lines:Set<string>;balance?:{text:string;exact:string;at:number}};
function popupBalances(data:Usage|null){
  const groups=new Map<string,PopupBalanceGroup>();
  for(const credit of data?.api_credits||[]){
    if(!credit.key_id||credit.mode==='off')continue;
    groups.set(credit.key_id,{id:credit.key_id,name:apiVendors[credit.provider]||credit.provider,source:credit.name,
      lines:new Set(['本机额度 '+creditState(credit)])});
  }
  for(const quota of data?.quotas||[]){
    const provider=quota.api_provider||quota.provider;
    const credit=creditFor(data?.api_credits,quota);
    const name=apiVendors[provider]||data?.api_providers?.find(item=>item.id===provider)?.name||data?.partners?.find(item=>item.id===provider)?.name||quota.label;
    const source=credit?.name||(quota.legacy||!quota.route?'历史连接':quota.route==='api'?`${name} API`:'官方账号');
    const id=credit?.key_id||provider+':'+source;
    const group:PopupBalanceGroup=groups.get(id)||{id,name,source,lines:new Set<string>()};
    const main=(quota.buckets||[]).find(bucket=>bucket.limit_id==='codex')||quota.buckets?.[0];
    for(const window of [main?.primary,main?.secondary])if(window?.remaining_percent!=null){
      const duration=window.duration_minutes===10080?'每周':window.duration_minutes===300?'5 小时':window.duration_minutes?`${quotaNumber.format(window.duration_minutes/60)} 小时`:'订阅';
      group.lines.add(`${duration}剩余 ${quotaNumber.format(window.remaining_percent)}%`);
    }
    if(main?.credits?.unlimited)group.lines.add('Credits 不限量');
    else if(main?.credits?.balance!=null)group.lines.add(`${quotaNumber.format(main.credits.balance)} Credits`);
    const cash=quota.console_snapshots?.find(snapshot=>snapshot.source==='cash');
    const available=(quota.balances||[]).map(balance=>({amount:balance.total_balance,currency:balance.currency,at:quota.official_at||0}));
    if(cash)available.push({amount:cash.rows.available,currency:cash.rows.currency,at:cash.observed_at});
    for(const balance of available)if(balance.amount!=null&&String(balance.amount).trim()&&Number.isFinite(Number(balance.amount))&&(!group.balance||balance.at>group.balance.at))group.balance={text:(credit?'厂商余额 ':'可用余额 ')+formatMoney(balance.amount,balance.currency),exact:balance.currency+' '+balance.amount,at:balance.at};
    const free=quota.console_snapshots?.find(snapshot=>snapshot.source==='free');
    for(const row of free?.rows||[])if(row.remaining!=null)group.lines.add(`${row.model} 剩余 ${quotaNumber.format(row.remaining)} Tokens`);
    if(group.lines.size||group.balance)groups.set(id,group);
  }
  return [...groups.values()];
}

const CoreWorkspace = lazy(() => import('../core/workspace'));

function DevelopmentIdentity(){
  const development=document.documentElement.dataset.workdeskChannel==='development';
  const [instance,setInstance]=useState<InstanceIdentity|null>(null);
  const [failed,setFailed]=useState(false);
  const [revision,reload]=useState(0);
  const [open,setOpen]=useState(false);
  const panel=useRef<HTMLDialogElement>(null);
  useEffect(()=>{
    if(!development)return;
    const controller=new AbortController();
    setFailed(false);
    const identity=revision===0?initialIdentity:coreClient.loadIdentity(controller.signal);
    identity
      .then(result=>{
        if(!result||result.schema!==1||result.channel!=='development'||typeof result.program_root!=='string')throw Error();
        if(!controller.signal.aborted)setInstance(result);
      })
      .catch(()=>{if(!controller.signal.aborted)setFailed(true);});
    return ()=>controller.abort();
  },[development,revision]);
  useEffect(()=>{if(development)document.title='Workdesk · 开发';},[development]);
  useEffect(()=>{
    if(!development)return;
    const show=()=>panel.current?.showModal();
    const close=()=>panel.current?.close();
    window.addEventListener('workdesk:instance-details',show);
    window.addEventListener('hashchange',close);
    return ()=>{window.removeEventListener('workdesk:instance-details',show);window.removeEventListener('hashchange',close);};
  },[development]);
  if(!development)return null;
  const fields=instance?[
    ['程序位置',instance.program_root],['用户资料',instance.user_root],['活动资料库',instance.data_root],
    ['源码版本',instance.source_revision+(instance.source_dirty?' · 含未提交修改':'')],
    ['实例身份',instance.instance_id],['当前服务',instance.process_instance],
    ['运行实现',instance.implementation_revision],['控制协议',String(instance.protocol)],
    ...(instance.core_engine?[['应用核心',instance.core_engine==='go'?'Go':instance.core_engine],['资料格式',String(instance.storage_schema??'—')]]:[]),
  ]:[];
  return <>
    <section className="wd-instance-bar" data-instance-channel="development" aria-label="开发实例">
      <Button type="button" variant="outline" size="xs" aria-haspopup={instance?'dialog':undefined} aria-controls={instance?'wd-instance-dialog':undefined}
        disabled={!instance&&!failed} onClick={()=>{if(instance){panel.current?.showModal();}else reload(value=>value+1);}}>开发<span className="wd-instance-more">{instance?' · 实例详情':failed?' · 重新读取':''}</span></Button>
      {instance?<span className="wd-instance-location" title={instance.program_root}>开发源码目录：{instance.program_root}</span>:
        <span role="status">{failed?'实例信息读取失败。':'正在读取实例信息…'}</span>}
    </section>
    {createPortal(<dialog id="wd-instance-dialog" ref={panel} className="wd-instance-dialog" aria-labelledby="wd-instance-title" onClose={()=>{panel.current?.querySelectorAll('details[open]').forEach(d=>d.removeAttribute('open'));setOpen(false);}}>
      <header><h2 id="wd-instance-title">Workdesk · 开发实例</h2>
        <Button type="button" variant="ghost" size="sm" onClick={()=>panel.current?.close()} aria-label="关闭实例详情">关闭</Button>
      </header>
      {!instance?(failed?<Button onClick={()=>reload(value=>value+1)}>重新读取实例信息</Button>:<p role="status">正在读取实例信息…</p>):<>
      <dl>{fields.slice(0,3).map(([label,value])=><div key={label}><dt>{label}</dt><dd>{value||'无记录'}</dd></div>)}</dl>
      <details><summary>版本与服务身份</summary><dl>{fields.slice(3).map(([label,value])=><div key={label}><dt>{label}</dt><dd>{value||'无记录'}</dd></div>)}</dl></details>
      <details onToggle={e=>setOpen(e.currentTarget.open)}><summary>本地工具与记录</summary>
      {open&&<Suspense fallback={<p role="status">正在打开本地工具与记录…</p>}><CoreWorkspace instance={instance}/></Suspense>}
      </details></>}
    </dialog>,document.body)}
  </>;
}

export function QuotaPopup({id='wd-quota-popup',className='wk-rail-button',label='额度'}:{id?:string;className?:string;label?:string}={}){
  const panel=useRef<HTMLDivElement>(null);
  const [open,setOpen]=useState(false);
  const [data,setData]=useState<Usage|null>(null);
  const [revision,reload]=useState(0);
  const [loading,setLoading]=useState(false);
  const [message,setMessage]=useState('');
  const [readState,setReadState]=useState<'reading'|'ready'|'failed'>('reading');
  const balances=popupBalances(data),models=data?.model_summaries||[];
  useEffect(()=>{
    if(!open)return;
    const controller=new AbortController();
    setReadState('reading');
    fetch('api/v1/settings-usage?days=7',{signal:controller.signal,cache:'no-store'})
      .then(response=>{if(!response.ok)throw Error();return response.json() as Promise<Usage>;})
      .then(result=>{if(!controller.signal.aborted){setData(result);setReadState('ready');}})
      .catch(()=>{if(!controller.signal.aborted)setReadState('failed');});
    const close=()=>panel.current?.hidePopover();
    window.addEventListener('hashchange',close);
    return ()=>{controller.abort();window.removeEventListener('hashchange',close);};
  },[open,revision]);
  async function refresh(){
    if(loading)return;
    if(!data||readState==='failed'){setMessage('');reload(value=>value+1);return;}
    setLoading(true);
    setMessage('');
    const requests=data.quotas.flatMap(quota=>[
      ...(quota.refresh?[{route:'resource-quota-check',body:quota.refresh}]:[]),
      ...(quota.console_snapshots??[]).map(snapshot=>({route:'settings-qwen-quota',body:{source:snapshot.source}})),
    ]);
    const results=await Promise.allSettled(requests.map(async ({route,body})=>{
      const response=await fetch('api/v1/'+route,{method:'POST',
        headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
      if(!response.ok)throw Error();
      const result=await response.json();
      if(result.observation?.status==='FAILED')throw Error();
    }));
    if(results.some(result=>result.status==='rejected'))setMessage('部分账户额度刷新失败。请查看用量明细。');
    setLoading(false);
    reload(value=>value+1);
  }
  return <>
    <Button type="button" variant="ghost" className={className} aria-label={label} title={label}
      popoverTarget={id} aria-haspopup="dialog" aria-expanded={open}><Gauge/></Button>
    <div id={id} ref={panel} popover="auto" role="dialog" aria-label="余额与用量" data-quota-popup=""
      onToggle={e=>{const visible=e.currentTarget.matches(':popover-open');setOpen(visible);if(!visible)setMessage('');}}>
      <header><strong>余额与用量</strong>
        <Button type="button" variant="ghost" size="icon" className="wk-icon" onClick={refresh}
          aria-label="刷新额度" title="刷新额度" disabled={loading||readState==='reading'}>
          <RefreshCw/></Button>
      </header>
      {readState==='reading'&&<p role="status">正在读取额度…</p>}
      {readState==='failed'&&<p role="status">{data?'读取失败，显示上次记录。':'额度读取失败。'}</p>}
      {models.map(model=><div key={model.id} className="wd-quota-popup-row" data-model-summary={model.id}>
        <div className="wd-quota-popup-heading"><strong>{model.model}</strong>{model.partial&&<small>部分记录</small>}</div>
        <small>来源：{model.source_label}</small><span>近 7 天已记录 {model.tokens==null?'—':quotaNumber.format(model.tokens)} Tokens</span>
      </div>)}
      {balances.map(group=><div key={group.id} className="wd-quota-popup-row" data-quota-source={group.id}>
        <strong>{group.name}</strong><small>来源：{group.source}</small>
        {group.balance&&<span title={group.balance.exact}>{group.balance.text}</span>}
        {[...group.lines].map(line=><span key={line}>{line}</span>)}
      </div>)}
      {readState==='ready'&&!models.length&&!balances.length&&<p>近 7 天无用量记录。</p>}
      {message&&<p role="status">{message}</p>}
      <a href="#settings/usage" onClick={()=>panel.current?.hidePopover()}>用量与 API 额度</a>
    </div>
  </>;
}

function SidebarResize() {
  const clamp=(n:number)=>Math.max(180,Math.min(n,Math.min(520,window.innerWidth-420)));
  const [width,setWidth]=useState(()=>{try{return clamp(Number(localStorage.getItem('workdesk.sidebar.width'))||Math.max(200,Math.min(innerWidth*.148,232)));}catch{return 212;}});
  useLayoutEffect(()=>{document.documentElement.style.setProperty('--wk-sidebar-width',width+'px');},[width]);
  const save=(n:number)=>{setWidth(clamp(n));try{localStorage.setItem('workdesk.sidebar.width',String(clamp(n)));}catch{/* local settings may be unavailable */}};
  return <div className="wk-sidebar-resize" role="separator" aria-label="调整侧栏宽度" aria-orientation="vertical" aria-valuenow={Math.round(width)} aria-valuemin={180} aria-valuemax={Math.min(520,innerWidth-420)} tabIndex={0}
    onPointerDown={e=>{if(e.button!==0)return;e.preventDefault();e.currentTarget.setPointerCapture(e.pointerId);document.body.dataset.sidebarResizing='true';}}
    onPointerMove={e=>{if(e.currentTarget.hasPointerCapture(e.pointerId)){const left=document.getElementById('sidebar')!.getBoundingClientRect().left;save(e.clientX-left);}}}
    onPointerUp={e=>{if(e.currentTarget.hasPointerCapture(e.pointerId))e.currentTarget.releasePointerCapture(e.pointerId);delete document.body.dataset.sidebarResizing;}}
    onLostPointerCapture={()=>{delete document.body.dataset.sidebarResizing;}}
    onKeyDown={e=>{if(['ArrowLeft','ArrowRight','Home','End'].includes(e.key)){e.preventDefault();save(e.key==='Home'?180:e.key==='End'?520:width+(e.key==='ArrowLeft'?-16:16));}}}
    onDoubleClick={()=>save(212)}/>;
}

// Workspace and the other pages use separate React roots. Keep only this
// window's return links when the workspace root is released on navigation.
export function WorkspaceBrand(){
  return <><span className="app-glyph" aria-hidden="true">W</span><b className="brandtext">Workdesk</b><span className="sep"/></>;
}
export function ModeLabel({side}:{side:'chat'|'work'}){
  return side==='chat'?<><MessagesSquare aria-hidden="true"/>Chat</>:<><ClipboardList aria-hidden="true"/>Work</>;
}

// Both roots must expose the same destinations, order, icons and accessible names.
type UpdateSummary={last_check_id?:string;agents?:{name:string;state:string;pending?:boolean;current_version?:string;latest_version?:string;message?:string}[]};

function AvailableUpdates({className}:{className:string}){
  const [summary,setSummary]=useState('');
  useEffect(()=>{
    const abort=new AbortController();
    let sequence=0;
    function show(view:UpdateSummary){
      const updates=view?.agents?.filter(agent=>agent.pending===true&&(agent.state==='EXPIRED'||agent.state==='AVAILABLE'&&!!view.last_check_id));
      setSummary((updates||[]).map(agent=>[
        agent.name,agent.state==='EXPIRED'?agent.message||'需要重新检查版本':[agent.current_version,agent.latest_version].filter(Boolean).join(' → ')
      ].filter(Boolean).join(' · ')).join('\n'));
    }
    // Read the saved schedule only. Checks, downloads and installs belong to
    // the maintenance page and the user's own configured policy.
    async function read(){
      if(document.hidden)return;
      const ticket=++sequence;
      try{
        const view=await coreClient.request<UpdateSummary>('v2/official-updates',{signal:abort.signal});
        if(!abort.signal.aborted&&ticket===sequence)show(view);
      }catch{if(!abort.signal.aborted&&ticket===sequence)setSummary('');}
    }
    function changed(event:Event){++sequence;show((event as CustomEvent<UpdateSummary>).detail);}
    window.addEventListener('workdesk:official-updates',changed);
    window.addEventListener('workdesk:inbox-changed',read);
    window.addEventListener('workdesk:installed-partners',read);
    document.addEventListener('visibilitychange',read);
    const timer=window.setInterval(read,30000);
    void read();
    return ()=>{
      abort.abort();window.clearInterval(timer);
      document.removeEventListener('visibilitychange',read);
      window.removeEventListener('workdesk:official-updates',changed);
      window.removeEventListener('workdesk:inbox-changed',read);
      window.removeEventListener('workdesk:installed-partners',read);
    };
  },[]);
  return summary?<a className={className} href="#maintenance/updates" aria-label="查看可用更新"
    title={'更新提醒\n'+summary}><Download aria-hidden="true"/></a>:null;
}

export function WorkspaceRail({home=false,account}:{home?:boolean;account:ReactNode}){
  const button=home?'ico':'wk-rail-button';
  function link(Glyph:typeof House,label:string,href:string,entry?:'resource'|'management'){
    const active=home&&href==='#workspace';
    return <a className={button+(active?' on':'')} aria-label={label} title={label} href={href}
      data-resource-entry={entry==='resource'||undefined} data-management-entry={entry==='management'||undefined}
      aria-current={active?'page':undefined}><Glyph aria-hidden="true"/></a>;
  }
  return <nav className={home?'rail':'wk-rail'} aria-label="功能分区">
    {link(House,'主页','#workspace')}
    {link(LibraryBig,'资料空间','#resources/library','resource')}
    {link(ClipboardList,'工作与记录','#records','management')}
    {link(Plug,'插件与 Skills','#extensions')}
    {link(Clock3,'计划','#planning')}
    <i className={home?'line':'wk-rail-divider'} aria-hidden="true"/>
    {link(Shield,'维护中心','#maintenance')}
    <span className={home?'spacer':'wk-rail-spacer'}/>
    <AvailableUpdates className={button}/>
    {link(CircleHelp,'帮助与诊断','#settings/diagnostics')}
    {link(Bell,'任务通知','#settings/notifications/inbox')}
    <QuotaPopup id={home?'workspace-quota-popup':'wd-quota-popup'} className={button} label="余额与用量"/>
    {link(Settings,'设置','#settings')}
    {account}
  </nav>;
}

type WorkspaceTabs={chat:string;work?:string;draft?:string};
let workspaceTabs:WorkspaceTabs={chat:'#workspace//group/chat',work:'#workspace//group/work'};
export function rememberWorkspaceTabs(tabs:WorkspaceTabs){workspaceTabs=tabs;}

export function Shell() {
  const development=document.documentElement.dataset.workdeskChannel==='development';
  const [{hash,tabs},setRoute]=useState({hash:location.hash,tabs:workspaceTabs});
  useLayoutEffect(()=>{
    // The URL may change while the previous page is still on screen.
    const onRoute=()=>{
      const path=location.hash;
      // Workspace chat owns its own navigation. Avoid redrawing a hidden rail.
      if(document.getElementById('root')?.inert)return;
      flushSync(()=>setRoute({hash:path,tabs:workspaceTabs}));
    };
    window.addEventListener('workdesk:route-commit',onRoute);
    return ()=>window.removeEventListener('workdesk:route-commit',onRoute);
  },[]);
  const section=hash.slice(1).split('/')[0];
  const chrome=document.body.hasAttribute('data-v21-chrome');
  const conversation=['work','chat'].includes(section);
  const recordsSection=conversation||['records','drafts','work-items','projects','results'].includes(section);
  const category=section==='planning'?'计划':section==='files'?'资料空间':recordsSection?'工作与记录':'';
  const settingsParent=({libraries:'storage',management:'records',connect:'chat',archives:'records',providers:'partners'} as Record<string,string>)[section];
  const singleRail=chrome&&!category&&!['settings','management','libraries','discussion'].includes(section);
  const nav=section==='planning' ? [
    ['planning','我的计划',Clock3],['planning/changes','变更记录',ListChecks],['planning/history','执行记录',History],
  ] as const : section==='files' ? [
    ['resources/library','资料库',Folder],['resources/knowledge','知识库',BookOpen],['resources/memory','记忆与项目接续',BookOpen],
    ['resources','笔记与收藏',NotebookPen],['resources/recent','最近',Clock3],['resources/trash','回收站',Trash2],['files','项目文件',Folder],
  ] as const : [
    ['records','对话记录',MessageSquare],['drafts','草稿箱',SquarePen],['projects','项目与任务',Folder],
  ] as const;
  const current=section==='planning' ? (hash.match(/^#(planning\/(?:history|changes))(?:[/?]|$)/)?.[1] || 'planning') :
    section==='files'?'files':section==='drafts'?'drafts':section==='projects'||section==='results'||section==='work-items'&&!hash.includes('from-records')?'projects':'records';
  return <>
    <div className="wk-topbar">
      {chrome&&<span className="wk-v21-brand"><WorkspaceBrand/></span>}
      {chrome&&<button type="button" className="wk-icon wk-compact-menu" data-wb-menu="compact" aria-label="工作台菜单" aria-haspopup="menu"><Menu/></button>}
      <Button variant="ghost" size="icon" className="wk-icon" data-wb="back" aria-label="后退" title="后退"><ArrowLeft/></Button>
      <Button variant="ghost" size="icon" className="wk-icon" data-wb="forward" aria-label="前进" title="前进"><ArrowRight/></Button>
      {!singleRail&&<Button variant="ghost" size="icon" className="wk-icon" data-wb="sidebar" aria-label="显示或收起侧栏" title="展开或收起侧栏" aria-controls="sidebar" aria-expanded="false"><PanelLeft/></Button>}
      {singleRail&&<span className="wk-icon-slot" aria-hidden="true"/>}
      <WorkspaceViews/>
      <nav className="wk-menubar" aria-label="应用菜单">{[['file','文件'],['edit','编辑'],['view','视图'],['help','帮助']].map(([key,label]) => <Button key={key} variant="ghost" className="wk-top-menu" data-wb-menu={key} aria-haspopup="menu" aria-expanded="false">{label}</Button>)}</nav>
      {!chrome&&<div className="wk-topbar-workspace"><span id="wb-title" className="wk-header-title"/>
        <div className="wk-mode-tabs" aria-label="对话模式"><a href="#chat" id="wb-chat-tab">Chat</a><a href="#work" id="wb-work-tab">Work</a></div>
        <div className="wk-header-actions" id="wb-header-actions"><Button variant="ghost" size="icon" className="wk-icon" data-wb="new" aria-label="新建对话" title="新建对话"><Plus/></Button></div>
      </div>}
      {chrome&&<nav className="wk-v21-tabs" aria-label="Chat 与 Work">
        <a href={tabs.chat}><ModeLabel side="chat"/></a>
        <a href={tabs.work} aria-disabled={!tabs.work||undefined} title={tabs.work?undefined:'请从项目聊天进入 Work'}><ModeLabel side="work"/></a>
      </nav>}
      {chrome&&<div className="wk-v21-end"><button type="button" className="wk-icon" data-wb="workspace-new" data-draft={tabs.draft||'#workspace//group/chat'} aria-label="开始新聊天" title="开始新聊天"><Plus/></button></div>}
    </div>
    <DevelopmentIdentity/>
    <div className="wk-shell" data-single-rail={singleRail||undefined}>
      {chrome?<WorkspaceRail
        account={<button type="button" className="wk-account" data-wb-menu="app" title="应用与设置" aria-label="应用与设置" aria-haspopup="menu" aria-expanded="false">W</button>}/>
      :<nav className="wk-rail" aria-label="功能分区">
        <div className="wk-rail-group">
          <a className="wk-rail-button" href="#chat" aria-label="主页" title="主页"><House/></a>
          <a className="wk-rail-button" href="#resources/library" data-resource-entry aria-label="资料空间" title="资料空间"><LibraryBig/></a>
          <a className="wk-rail-button wk-v21-replaced" href="#discussion" aria-label="讨论室" title="讨论室"><MessageSquare/></a>
          <a className="wk-rail-button" href="#records" data-management-entry aria-label="工作与记录" title="工作与记录"><ClipboardList/></a>
        </div><Separator className="wk-rail-divider"/>
        <div className="wk-rail-group"><a className="wk-rail-button" href="#settings/extensions" aria-label="插件与 Skills" title="插件与 Skills"><Plug/></a>
          <a className="wk-rail-button" href="#maintenance" aria-label="维护中心" title="维护中心"><Wrench/></a><Button variant="ghost" className="wk-rail-button wk-v21-replaced" data-wb-menu="more" aria-label="更多功能" title="更多功能" aria-haspopup="menu" aria-expanded="false"><MoreHorizontal/></Button></div>
        <div className="wk-rail-footer">
          <AvailableUpdates className="wk-rail-button"/>
          <a className="wk-rail-button" href="#settings/diagnostics" aria-label="帮助与诊断" title="帮助与诊断"><CircleHelp/></a>
          <a className="wk-rail-button" href="#settings/notifications/inbox" aria-label="任务通知" title="任务通知"><Bell/></a>
          <QuotaPopup/>
          <a className="wk-rail-button" href="#settings" aria-label="设置" title="设置"><Settings/></a>
          <Button variant="ghost" className="wk-account" data-wb-menu="app" aria-haspopup="menu" aria-expanded="false" aria-label="应用与设置">W</Button>
        </div>
      </nav>}
      <aside className="wk-sidebar" id="sidebar" aria-label={category||'导航'}>
        {!chrome&&<>
        <div className="wk-brand">Workdesk<Button variant="ghost" size="icon" className="wk-icon" data-wb="search" aria-label="搜索对话" title="搜索对话"><Search/></Button><Button variant="ghost" size="icon" className="wk-icon wk-sidebar-close" data-wb="sidebar" aria-label="关闭导航侧栏" title="收起侧栏"><PanelLeft/></Button></div>
        <Button variant="ghost" className="wk-new" data-wb="new"><SquarePen/><span id="wb-new-label">新聊天</span></Button>
        <div id="wb-sidebar"/>
        </>}
        {chrome&&section==='discussion'&&<div className="wk-v21-sidebar">
          <h2>讨论室</h2>
          <Button variant="outline" data-wb="new"><SquarePen/>新讨论</Button>
          <div id="wb-discussion-rooms"/>
        </div>}
        <div id="wb-settings-sidebar" data-ui-module="settings"/>
        {chrome&&settingsParent&&!singleRail&&<nav className="wk-v21-sidebar" aria-label="设置">
          <h2>设置</h2>
          <a href="#settings"><Settings/>总览</a>
          <section><div>资料</div>
            <a href="#settings/resources"><LibraryBig/>资料空间</a>
            <a href="#settings/records" aria-current={settingsParent==='records'?'page':undefined}><ClipboardList/>数据与记录</a>
            <a href="#settings/archives"><MessagesSquare/>已归档的聊天与项目</a>
            <a href="#settings/storage" aria-current={settingsParent==='storage'?'page':undefined}><Folder/>本地存储与恢复</a>
          </section>
        </nav>}
        {chrome&&category&&<nav className="wk-v21-sidebar" aria-label={category}>
          <h2>{category}</h2>
          <section>{nav.map(([path,label,Icon])=><a key={path} href={'#'+path} aria-current={current===path?'page':undefined}>
            <Icon aria-hidden="true"/>{label}
          </a>)}</section>
        </nav>}
      </aside>
      <SidebarResize/>
      <section className="wk-main">
        <div id="wb-section-label" className="wk-location-label" aria-label="当前分区" hidden/>
        <div data-management-navigation hidden/>
        <main id="main" tabIndex={-1}><div className="loading">正在读取工作台…</div></main>
      </section>
    </div>
    {chrome&&<footer className="wk-v21-footer"><span>{development?'Workdesk · 开发':'Workdesk'}</span><span>本地工作台</span></footer>}
    <div hidden aria-hidden="true"><span id="task-count"/><div id="recent-nav"/><span id="breadcrumb"/><span id="load-status"/><button data-action="theme"/></div>
    <dialog id="search-dialog" className="search-dialog" aria-label="搜索已保存记录"><div className="search-field"><Search/><input id="search-input" placeholder="搜索已保存记录…" aria-label="搜索已保存记录"/><kbd>Esc</kbd></div><div id="search-results" className="search-results"/><div className="search-foot">仅搜索本地记录</div></dialog>
    <dialog id="confirm-dialog" className="confirm-dialog" aria-labelledby="wd-stop-confirm-title"><h2 id="wd-stop-confirm-title">停止所选任务？</h2><p>提交请求后，可在任务详情查看进程退出状态。</p><div className="dialog-actions"><Button variant="outline" data-action="cancel-stop">取消</Button><Button variant="destructive" data-action="confirm-stop">请求停止</Button></div></dialog>
    <dialog id="wb-dialog" className="wb-dialog"/><div id="wb-overlays"/><div className="toast" id="toast" role="status" aria-live="polite"/>
  </>;
}
