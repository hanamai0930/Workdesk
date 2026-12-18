import {useEffect,useLayoutEffect,useMemo,useRef,useState,type ReactNode} from 'react';
import {X} from 'lucide-react';
import {coreClient} from '../core/client';
import {partnerName as officialName,partnerDisplayName as partnerName} from '../lib/partner-labels';
import {stamp,workspaceHref,type Message,type Project} from './workspace-chat-data';
import {Handoff} from './workspace-handoff';
import {deliverySourceLine,stageLabel} from './workspace-mentions';

type Delivery={message:Message;href:string;current:boolean;files:string[];paths:string[]};
type ModuleChat={
  id:string;title:string;goal:string;updated:number;partners:string[];state:string;problem:string;href:string;
  activity:{partner:string;stage?:string;state:string;href:string;waiting_for?:string[]}[];
  pending:{label:string;href:string}[];depends_on:{title:string;href:string;version?:string}[];
  deliveries:Delivery[];tasks:{title:string;href:string;state:string;partner:string}[];
};
type Overview={
  project_id:string;name:string;no_dispatch:true;more?:boolean;
  decisions:{title:string;text:string;href:string}[];chats:ModuleChat[];
};
type Discussion=[id:string,title:string,updated:number,goal:string,...partners:string[]];
type OverviewRead=Omit<Overview,'chats'>&{chats:(ModuleChat|Discussion)[]};
const pageSize=32;

export function hasOverview(project?:Project):project is Project {
  return !!project&&(!project.kind||project.kind==='formal')&&!project.directory_execution_only;
}

const groupLink=(item:{href:string})=>/^#workspace\/[^/]+\/group\/(?:chat|work)(?:\/|$)/.test(item.href);
function groupOverview(result:OverviewRead):Overview{
  const chats:ModuleChat[]=[];
  for(const chat of result.chats){
    if(Array.isArray(chat)){
      const [id,title,updated,goal,...partners]=chat;
      chats.push({id,title,updated,goal,href:workspaceHref(id,'group','chat'),state:partners.length?'已回复':'讨论',problem:'',
        partners,activity:[],pending:[],depends_on:[],tasks:[],deliveries:[]});
    }else if(groupLink(chat)){
      chats.push({...chat,activity:chat.activity.filter(groupLink),pending:chat.pending.filter(groupLink),
        depends_on:chat.depends_on.filter(groupLink),tasks:chat.tasks.filter(groupLink),
        deliveries:chat.deliveries.filter(item=>groupLink(item)&&item.message.location?.channel==='group'&&
          item.message.location.chat_id===chat.id&&item.message.handoff?.status==='done')});
    }
  }
  return {...result,decisions:result.decisions.filter(groupLink),chats};
}
function Original({href,children}:{href:string;children:ReactNode}){
  return <a className="chip" href={href}>{children}</a>;
}

function matches(query:string,...items:(string|undefined)[]){
  return !query||items.some(item=>item?.toLowerCase().includes(query));
}
function matchesDelivery(query:string,{message,paths}:Delivery){
  return matches(query,message.id,message.handoff?.version)||paths.some(path=>path.toLowerCase().includes(query));
}
function matchesChat(query:string,chat:ModuleChat){
  if(!query)return true;
  return matches(query,chat.title,chat.goal,chat.state,chat.problem,...chat.partners,...chat.partners.map(partnerName),...chat.partners.map(officialName))||
    chat.pending.some(item=>matches(query,item.label))||
    chat.depends_on.some(item=>matches(query,item.title,item.version))||
    chat.tasks.some(item=>matches(query,item.title,item.state,item.partner,item.partner&&partnerName(item.partner)))||
    chat.deliveries.some(item=>matchesDelivery(query,item));
}

function ModuleRow({chat,query,disabled,onStart,preview,onPreview}:{
  chat:ModuleChat;query:string;disabled:boolean;onStart:(source:string)=>void;
  preview:string;onPreview:(id:string)=>void;
}){
  const [expanded,setExpanded]=useState(false);
  const recent=chat.deliveries.find(item=>item.current);
  const matching=query?chat.deliveries.filter(item=>matchesDelivery(query,item)):[];
  const deliveries=matching.length?matching:chat.deliveries;
  return <article className="workspace-original-row" aria-label={chat.title}>
    <div className="workspace-reading-meta">
      <span>{chat.state}</span><span>{chat.partners.map(partnerName).join('、')}</span>
      <time>{stamp.format(chat.updated*1000)}</time>
    </div>
    <strong>{chat.title}</strong>
    {chat.goal&&chat.goal!==chat.title&&<p className={expanded?'':'workspace-reading-excerpt'}>{chat.goal}</p>}
    {chat.problem&&<p role="note">{chat.problem}</p>}
    {chat.activity.map((item,i)=><div className="workspace-reading-actions" key={item.href+i}>
      <Original href={item.href}>{[partnerName(item.partner),item.stage&&stageLabel[item.stage],item.state].filter(Boolean).join(' · ')}</Original>
      {item.waiting_for?.length?<span>{item.waiting_for.map(partnerName).join('、')} 正等待交回</span>:null}
    </div>)}
    {!!chat.pending.length&&<div className="workspace-reading-actions">待处理
      {chat.pending.map((item,i)=><Original key={item.href+i} href={item.href}>{item.label}</Original>)}
    </div>}
    {!expanded&&recent&&<p className="workspace-reading-meta">最近交付 · {recent.files.join('、')||recent.message.handoff?.version?.slice(0,12)}</p>}
    <div className="workspace-reading-actions">
      <Original href={chat.href}>打开群聊</Original>
      <button type="button" className="chip" aria-expanded={expanded} onClick={()=>setExpanded(!expanded)}>
        {expanded?'收起详情':'展开详情'} · {chat.tasks.length} 项任务 · {chat.depends_on.length} 项依赖 · {chat.deliveries.length} 次交付
      </button>
    </div>
    {expanded&&<>
      {!!chat.depends_on.length&&<div className="workspace-reading-actions">依赖
        {chat.depends_on.map((item,i)=><Original key={item.href+i} href={item.href}>
          {item.title}{item.version&&<span title={item.version}> · {item.version.slice(0,12)}</span>}
        </Original>)}
      </div>}
      {!!chat.tasks.length&&<div className="workspace-reading-actions">原任务
        {chat.tasks.map((task,i)=><Original key={task.href+i} href={task.href}>
          {[task.title,task.partner&&partnerName(task.partner),task.state].filter(Boolean).join(' · ')}
        </Original>)}
      </div>}
      {matching.length>0&&matching.length<chat.deliveries.length&&<small>只列出匹配的 {matching.length} 次交付，清空搜索可查看全部版本。</small>}
      {deliveries.map(({message,current,href,files,paths})=>{
        const matched=query?paths.filter(path=>path.toLowerCase().includes(query)):[];
        const handoff=message.handoff,version=handoff?.version;
        const source='交付来源 '+message.id+' @ '+version;
        const opened=preview===message.id;
        return <section key={message.id} className="workspace-original-row" aria-label={current?'本会话最近交付':'历史交付'}>
          <div className="workspace-reading-meta">
            <b>{current?'本会话最近交付':'历史交付'}</b>
            {version&&<span title={version}>版本 {version.slice(0,12)}</span>}
            <time>{stamp.format(message.at*1000)}</time>
          </div>
          {!!files.length&&<p>{matched.length?'匹配文件 · '+matched.slice(0,12).join('、'):files.join('、')}</p>}
          <div className="workspace-reading-actions">
            <Original href={href}>查看交付原文</Original>
            {handoff?.directory&&version&&<>
              <button className="chip" type="button" aria-expanded={opened} onClick={()=>onPreview(opened?'':message.id)}>
                {opened?'收起交付':'查看交付'}
              </button>
              {deliverySourceLine.test(source)&&<button className="chip" type="button" disabled={disabled} title="只把这次交付的来源填入群聊草稿"
                onClick={()=>onStart(source)}>从此版开新聊天</button>}
            </>}
          </div>
          {opened&&version&&handoff?.directory&&<div className="msg"><div className="body">
            <Handoff key={message.id+version} message={message}>
              <p className="workspace-reading-excerpt">{message.text}</p>
            </Handoff>
          </div></div>}
        </section>;
      })}
    </>}
  </article>;
}

export function WorkspaceProjectOverview({project,busy,draftOccupied,onStart,onClose}:{
  project:Project;busy:boolean;draftOccupied:boolean;onStart:(source:string)=>void;onClose:()=>void;
}){
  const dialog=useRef<HTMLDialogElement>(null);
  const [overview,setOverview]=useState<Overview>();
  const [all,setAll]=useState(false);
  const [loading,setLoading]=useState(true);
  const [page,setPage]=useState(0);
  const [error,setError]=useState('');
  const [generation,refresh]=useState(0);
  const [input,setInput]=useState('');
  const [filter,setFilter]=useState('all');
  const [partner,setPartner]=useState('');
  const [preview,setPreview]=useState('');
  useLayoutEffect(()=>{dialog.current?.showModal();},[]);
  useEffect(()=>{
    const controller=new AbortController();
    setError('');setLoading(true);
    const query=new URLSearchParams({project_id:project.id,scope:all?'compact':'recent'});
    void coreClient.request<OverviewRead>('v1/workspace-project-overview?'+query,{signal:controller.signal})
      .then(result=>{
        if(controller.signal.aborted)return;
        if(result.project_id!==project.id||result.no_dispatch!==true)throw Error('项目总览与当前项目不符，请重新读取。');
        setOverview(groupOverview(result));
      }).catch(cause=>{if(!controller.signal.aborted)setError(cause instanceof Error?cause.message:String(cause));})
      .finally(()=>{if(!controller.signal.aborted)setLoading(false);});
    return ()=>controller.abort();
  },[project.id,generation,all]);
  const query=input.trim().toLowerCase();
  const disabled=busy||draftOccupied;
  const partners=useMemo(()=>[...new Set(overview?.chats.flatMap(chat=>chat.partners))],[overview]);
  const decisions=!partner&&(filter==='all'||filter==='decisions')?
    overview?.decisions.filter(item=>matches(query,item.title,item.text))||[]:[];
  const chats=useMemo(()=>overview?.chats.filter(chat=>(!partner||chat.partners.includes(partner))&&
    (filter==='all'||filter==='pending'&&chat.pending.length||filter==='deliveries'&&chat.deliveries.length||
      filter==='dependencies'&&chat.depends_on.length)&&matchesChat(query,chat))||[],[overview,partner,filter,query]);
  const pending=useMemo(()=>chats.reduce((n,chat)=>n+chat.pending.length,0),[chats]);
  const pages=Math.max(1,Math.ceil(chats.length/pageSize));
  const current=Math.min(page,pages-1);
  const partial=overview?.more&&filter!=='decisions';
  function showPage(index:number){
    setPage(index);setPreview('');
    if(dialog.current)dialog.current.scrollTop=0;
  }
  function loadAll(){
    if(overview?.more)setAll(true);
  }
  function search(value:string){
    setInput(value);setPage(0);
    if(value.trim()&&filter!=='decisions')loadAll();
  }
  return <dialog className="wd-chat-new workspace-reading-dialog" ref={dialog} aria-label="项目总览"
    onClose={e=>{if(e.target===e.currentTarget)onClose();}}
    onClick={e=>{
      if(e.defaultPrevented||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey)return;
      if(e.target instanceof Element&&e.target.closest('a[href^="#workspace/"]'))dialog.current?.close();
    }}>
    <header><h2>项目总览</h2>
      <button type="button" className="ico" aria-label="关闭项目总览" onClick={()=>dialog.current?.close()}><X/></button>
    </header>
    <div className="workspace-summary-body">
      <strong>{overview?.name||project.name}</strong>
      <div className="workspace-reading-actions">
        <button type="button" className="chip" disabled={disabled} onClick={()=>onStart('')}>在项目中新建聊天</button>
        <button type="button" className="chip" disabled={loading} onClick={()=>{
          setOverview(undefined);setPreview('');setPage(0);refresh(value=>value+1);
        }}>刷新总览</button>
      </div>
      {draftOccupied?<p role="status">已有未发送的新聊天草稿，请先处理草稿。</p>:
        <small>仅显示群聊及相关工作。从历史版本开新聊天只会填入交付来源，补充要求并选择伙伴后再发送。</small>}
      {error&&<p role="alert">{error}</p>}
      {!overview?loading&&<p role="status">正在读取项目总览…</p>:<>
        <label>搜索项目记录<input type="search" placeholder="约定、会话目标、伙伴、任务、依赖、文件或版本"
          value={input} onChange={e=>(e.nativeEvent as InputEvent).isComposing?setInput(e.target.value):search(e.target.value)}
          onCompositionEnd={e=>search(e.currentTarget.value)}/></label>
        <div className="workspace-location-actions">
          <label>筛选范围<select value={filter} onChange={e=>{
            const next=e.target.value;
            setFilter(next);setPage(0);
            if(next==='decisions')setPartner('');
            else if(next!=='all'||query)loadAll();
          }}>
            <option value="all">全部</option><option value="decisions">项目约定</option>
            <option value="pending">有待处理项</option><option value="deliveries">有交付</option>
            <option value="dependencies">有依赖</option>
          </select></label>
          <label>参与伙伴<select value={partner} disabled={filter==='decisions'} onChange={e=>{
            if(e.target.value!=='more')setPartner(e.target.value);
            loadAll();setPage(0);
          }}>
            <option value="">全部伙伴</option>
            {partners.map(id=><option value={id} key={id}>{partnerName(id)}</option>)}
            {partial&&<option value="more" disabled={loading}>加载全部伙伴…</option>}
          </select></label>
          <button type="button" className="chip" onClick={()=>{setInput('');setFilter('all');setPartner('');setPage(0);}}>清空筛选</button>
        </div>
        <p className="workspace-reading-meta" role="status">
          {partial&&(loading?'正在读取全部会话，先显示近期记录 · ':'仅显示近期记录 · ')}
          {decisions.length} 条项目约定 · {chats.length} 个模块会话 · {pending} 项待处理
        </p>
        {partial&&!loading&&!error&&<button type="button" className="chip" onClick={loadAll}>加载全部会话</button>}
        {!partial&&!decisions.length&&!chats.length&&<p>{query||filter!=='all'||partner?'没有匹配的记录。':'项目暂无群聊记录或约定。'}</p>}
        {decisions.map((item,i)=><article key={item.href+i} className="workspace-original-row">
          <strong>项目约定 · {item.title}</strong><p>{item.text}</p>
          <Original href={item.href}>查看约定原文</Original>
        </article>)}
        {pages>1&&<nav className="workspace-reading-actions" aria-label="模块会话分页">
          <button type="button" className="chip" disabled={!current} onClick={()=>showPage(0)}>首页</button>
          <button type="button" className="chip" disabled={!current} onClick={()=>showPage(current-1)}>上一页</button>
          <span>第 {current+1} / {pages} 页</span>
          <button type="button" className="chip" disabled={current+1===pages} onClick={()=>showPage(current+1)}>下一页</button>
          <button type="button" className="chip" disabled={current+1===pages} onClick={()=>showPage(pages-1)}>末页</button>
        </nav>}
        {chats.slice(current*pageSize,(current+1)*pageSize).map(chat=><ModuleRow key={chat.id} chat={chat} query={query} preview={preview} onPreview={setPreview}
          disabled={disabled} onStart={onStart}/>)}
        {partial&&!loading&&!error&&chats.length>0&&<button type="button" className="chip" onClick={()=>{loadAll();showPage(chats.length===pageSize?1:0);}}>继续浏览其余会话</button>}
        {current+1<pages&&<button type="button" className="chip" onClick={()=>showPage(current+1)}>继续浏览下一页</button>}
      </>}
    </div>
  </dialog>;
}
