import {useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type ReactNode} from 'react';
import {ArrowLeft, ArrowRight, Bell, ClipboardList, Clock3, Ellipsis, FolderPlus, HardDrive, House, LibraryBig, Menu, MessagesSquare, PanelLeft, Plug, Plus, Search, Settings, SquarePen, Shield, X, CircleHelp, type LucideProps} from 'lucide-react';
import {draftHref,workspaceHref, roomName, stamp, type Side, type Project, type View, type WorkspaceChat, type WorkspaceSpaceRead} from './workspace-chat-data';
import {isWorkspaceReference,resolveWorkspaceReference} from './workspace-chat-link';
import {coreClient} from '../core/client';
import {partnerDisplayName as partnerName} from '../lib/partner-labels';
import './workspace-search.css';
import {QuotaPopup, rememberWorkspaceTabs} from './shell';
import {localSpace, WorkspaceSpaceDialog} from './workspace-location-dialogs';
import {WorkspacePaneBoundary, WorkspacePaneSizing, useWorkspacePaneSizing} from './workspace-pane-resize';

export {WorkspacePaneBoundary};

// The parent is the scroll container. Keep the selected row, keyboard neighbours
// and both tab entry points mounted even when the user drags the scrollbar.
export function WorkspaceList<T>({items,height,keyOf,render,selected=-1}:{
  items:readonly T[];height:number;keyOf:(item:T)=>string;render:(item:T)=>ReactNode;selected?:number;
}){
  const list=useRef<HTMLDivElement>(null);
  const [range,setRange]=useState({start:0,end:36});
  const [focus,setFocus]=useState(-1);
  const count=items.length,large=count>64;
  const key=selected>=0?keyOf(items[selected]):'';
  const previous=useRef({key:'',index:-1});
  useLayoutEffect(()=>{
    const node=list.current!,parent=node.parentElement!;
    const old=previous.current;
    previous.current={key,index:selected};
    // Keep the viewport when the user scrolls away and folds another project.
    // A later catalogue page can still move a previously visible selection.
    const moved=old.index!==selected&&large&&Math.abs(old.index*height-parent.scrollTop)<parent.clientHeight;
    let reveal=!!key&&(key!==old.key||moved);
    if(!large&&!reveal)return;
    function update(){
      const size=parent.clientHeight;
      if(!size)return;
      if(reveal){
        if(!large)node.children[selected]?.scrollIntoView({block:'nearest'});
        else {
          const top=node.offsetTop+selected*height;
          if(top<parent.scrollTop||top+height>parent.scrollTop+size)parent.scrollTop=top-(size-height)/2;
        }
        reveal=false;
      }
      if(!large)return;
      const start=Math.max(0,Math.floor((parent.scrollTop-node.offsetTop)/(height*8))*8-8);
      const end=Math.min(count,start+Math.ceil(size/height)+24);
      setRange(old=>old.start===start&&old.end===end?old:{start,end});
    }
    update();
    const resize=new ResizeObserver(update);
    resize.observe(parent);
    parent.addEventListener('scroll',update);
    return ()=>{resize.disconnect();parent.removeEventListener('scroll',update);};
  },[large,count,key,selected,height]);
  function row(index:number){
    const item=items[index];
    return <div key={keyOf(item)} role="listitem" aria-posinset={index+1} aria-setsize={count}
      onFocusCapture={large?()=>setFocus(index):undefined} style={large?{top:index*height,height}:undefined}>
      {render(item)}
    </div>;
  }
  if(!large)return <div ref={list} role="list">{items.map((_,index)=>row(index))}</div>;
  const visible=new Set([0,1,count-3,count-2,count-1,selected,focus-2,focus-1,focus,focus+1,focus+2]);
  for(let i=range.start;i<range.end;i++)visible.add(i);
  return <div ref={list} className="workspace-window" role="list" style={{height:count*height}}>
    {[...visible].filter(i=>i>=0&&i<count).sort((a,b)=>a-b).map(row)}
  </div>;
}

type Mode = 'chat' | 'work' | 'split';
type MenuName = 'file' | 'edit' | 'layout' | 'help' | 'compact' | 'more' | 'account';
type Icon = ComponentType<LucideProps>;
type FrameProps = {
  view: View;
  navigation: ReactNode;
  children: ReactNode;
  folder?: string;
  chats?: readonly WorkspaceChat[];
  projects?: readonly Project[];
  localRecordsBytes?: number|null;
  space?: WorkspaceSpaceRead;
  onSpaceRefresh?: () => void;
  onSpaceMigrate?: (id:string) => void;
  chatOnly?: boolean;
  onNewChat: () => void;
  newChatVersion: number;
  onRegisterWorkspace?: () => void;
  mode?: Mode;
  onModeChange?: (mode: Mode) => void;
};

function IconButton({icon: Glyph,label,onClick,className='',pressed,expanded}: {
  icon:Icon; label:string; onClick:()=>void; className?:string; pressed?:boolean; expanded?:boolean;
}) {
  return <button type="button" className={'ico '+className} title={label} aria-label={label}
    aria-pressed={pressed} aria-expanded={expanded} onClick={onClick}><Glyph aria-hidden="true"/></button>;
}

function RailLink({icon:Glyph,label,href,active=false}: {icon:Icon;label:string;href:string;active?:boolean}) {
  return <a className={'ico'+(active?' on':'')} aria-label={label} title={label} aria-current={active?'page':undefined} href={href}><Glyph aria-hidden="true"/></a>;
}

export function WorkspaceFrame({view,navigation,children,folder,chats=[],projects=[],localRecordsBytes,space,
  onSpaceRefresh,onSpaceMigrate,chatOnly,onNewChat,newChatVersion,onRegisterWorkspace,mode,onModeChange}:FrameProps) {
  const [navOpen,setNavOpen]=useState(true);
  const [drawer,setDrawer]=useState(false);
  const [menu,setMenu]=useState<MenuName|null>(null);
  const [searchOpen,setSearchOpen]=useState(false);
  const [spaceOpen,setSpaceOpen]=useState(false);
  const paneMode=mode||view.side;
  const {root, resizing, refresh}=useWorkspacePaneSizing();

  useLayoutEffect(()=>{
    const {chatId,channel}=view;
    rememberWorkspaceTabs({
      chat:chatId?workspaceHref(chatId,channel,'chat'):draftHref(channel),
      work:chatOnly?undefined:chatId?workspaceHref(chatId,channel,'work'):'#workspace//group/work',
    });
  },[view.chatId,view.channel,chatOnly]);

  useLayoutEffect(()=>setDrawer(false),[newChatVersion]);
  useLayoutEffect(()=>refresh(),[children,navOpen,drawer,refresh]);

  useEffect(()=>{
    const handleKey=(event:KeyboardEvent)=>{
      if(event.key==='Escape'){setMenu(null);setDrawer(false);}
      if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='k'){
        event.preventDefault();
        showSearch();
      }
    };
    const closeMenu=()=>{setMenu(null);setDrawer(false);};
    window.addEventListener('keydown',handleKey);
    window.addEventListener('hashchange',closeMenu);
    return ()=>{window.removeEventListener('keydown',handleKey);window.removeEventListener('hashchange',closeMenu);};
  },[]);

  function toggleNav() {
    if(window.matchMedia('(max-width:680px)').matches)setDrawer(open=>!open);
    else setNavOpen(open=>!open);
  }
  function showSearch() {setSearchOpen(true);}
  function selectMode(next:Mode) {
    if(onModeChange){onModeChange(next);return;}
    if(next!=='split')location.hash=workspaceHref(view.chatId,view.channel,next);
  }
  function toggleMenu(name:MenuName) {setMenu(current=>current===name?null:name);}
  function selectAction(action:()=>void) {setMenu(null);action();}
  const layout=<>
    <button type="button" onClick={()=>selectAction(()=>selectMode('chat'))}>Chat</button>
    {!chatOnly&&<button type="button" onClick={()=>selectAction(()=>selectMode('work'))}>Work</button>}
    {!chatOnly&&onModeChange&&<button type="button" onClick={()=>selectAction(()=>selectMode('split'))}>Chat 与 Work 左右分栏</button>}
  </>;
  const help=<>
    <a href="#settings/diagnostics">帮助与诊断</a>
    {document.documentElement.dataset.workdeskChannel==='development'&&<button type="button" onClick={()=>selectAction(()=>window.dispatchEvent(new Event('workdesk:instance-details')))}>开发实例详情</button>}
  </>;
  const menuContent:Record<MenuName,ReactNode>={
    file:<>
      <button type="button" onClick={()=>selectAction(onNewChat)}>新聊天</button>
      {onRegisterWorkspace&&<button type="button" onClick={()=>selectAction(onRegisterWorkspace)}>新建工作区</button>}
    </>,
    edit:<button type="button" onClick={()=>selectAction(showSearch)}>搜索工作区</button>,
    layout:<>{layout}<button type="button" onClick={()=>selectAction(toggleNav)}>展开或收起工作区</button></>,
    help,
    compact:<>
      <button type="button" onClick={()=>selectAction(onNewChat)}>新聊天</button>
      {onRegisterWorkspace&&<button type="button" onClick={()=>selectAction(onRegisterWorkspace)}>新建工作区</button>}
      <button type="button" onClick={()=>selectAction(showSearch)}>搜索工作区</button>
      {help}
    </>,
    more:<><a href="#files">文件与版本</a><a href="#results">成果记录</a></>,
    account:<><a href="#settings/partners">伙伴连接</a><a href="#settings/usage">余额与用量</a><a href="#settings">设置总览</a></>,
  };
  const localUse=useMemo(()=>space?null:projects.reduce<number|null>((total,p)=>
    p.local_bytes==null?total:(total||0)+p.local_bytes,localRecordsBytes??null),[projects,localRecordsBytes,!!space]);

  function dropdown(name:MenuName) {
    return menu===name&&<div className="workspace-menu-items" onClick={event=>{
      if(event.target instanceof Element&&event.target.closest('a'))setMenu(null);
    }}>{menuContent[name]}</div>;
  }

  return <WorkspacePaneSizing.Provider value={resizing}><div className="workspace-frame" onClick={event=>{
    if(event.target instanceof Element&&!event.target.closest('[data-frame-menu]'))setMenu(null);
  }}>
    <header className="bar">
      <span className="app-glyph" aria-hidden="true">W</span><b className="brandtext">Workdesk</b><span className="sep"/>
      <div className="workspace-menu compactmenu" data-frame-menu>
        <IconButton icon={Menu} label="工作台菜单" expanded={menu==='compact'} onClick={()=>toggleMenu('compact')}/>{dropdown('compact')}
      </div>
      <IconButton icon={ArrowLeft} label="后退" className="hist" onClick={()=>history.back()}/>
      <IconButton icon={ArrowRight} label="前进" className="hist" onClick={()=>history.forward()}/>
      <IconButton icon={PanelLeft} label="展开或收起工作区" onClick={toggleNav}/>
      {([['file','文件'],['edit','编辑'],['layout','视图'],['help','帮助']] as const).map(([name,label])=><div className="workspace-menu workspace-menu-bar" key={name} data-frame-menu>
        <button type="button" className="mitem" aria-expanded={menu===name} onClick={()=>toggleMenu(name)}>{label}</button>{dropdown(name)}
      </div>)}
      <div className="center" aria-label="Chat 与 Work">
        {(['chat','work'] as const).map((side)=><button key={side} type="button" className={paneMode===side?'on':''} aria-pressed={paneMode===side||paneMode==='split'}
          disabled={chatOnly&&side==='work'} onClick={()=>selectMode(side)}>
          {side==='chat'?<MessagesSquare aria-hidden="true"/>:<ClipboardList aria-hidden="true"/>}
          {side==='chat'?'Chat':'Work'}
        </button>)}
      </div>
      <div className="right"><IconButton icon={Plus} label="开始新聊天" onClick={onNewChat}/></div>
    </header>

    <div className="root" ref={root}>
      <nav className="rail" aria-label="功能分区">
        <RailLink icon={House} label="主页" href="#workspace" active/>
        <RailLink icon={LibraryBig} label="资料空间" href="#resources/library"/>
        <RailLink icon={ClipboardList} label="工作与记录" href="#records"/>
        <RailLink icon={Plug} label="插件与 Skills" href="#extensions"/>
        <RailLink icon={Clock3} label="计划与预约" href="#planning"/>
        <i className="line" aria-hidden="true"/>
        <RailLink icon={Shield} label="维护中心" href="#maintenance"/>
        <div className="workspace-menu workspace-menu-rail" data-frame-menu>
          <IconButton icon={Ellipsis} label="更多功能" expanded={menu==='more'} onClick={()=>toggleMenu('more')}/>{dropdown('more')}
        </div>
        <span className="spacer"/>
        <RailLink icon={CircleHelp} label="帮助与诊断" href="#settings/diagnostics"/>
        <RailLink icon={Bell} label="任务通知" href="#settings/notifications"/>
        <QuotaPopup id="workspace-quota-popup" className="ico" label="余额与用量"/>
        <RailLink icon={Settings} label="设置" href="#settings"/>
        <div className="workspace-menu workspace-menu-rail workspace-menu-bottom" data-frame-menu>
          <button type="button" className="account" aria-label="应用与设置" title="应用与设置" aria-expanded={menu==='account'} onClick={()=>toggleMenu('account')}>W</button>{dropdown('account')}
        </div>
      </nav>

      <aside className={'nav'+(!navOpen&&!drawer?' hid':'')+(drawer?' drawer':'')} id="workspace-width-target-workspace" aria-label="工作区">
        <div className="navhead"><h2>工作区</h2>
          <IconButton icon={Search} label="搜索工作区" onClick={showSearch}/>
          {onRegisterWorkspace&&<IconButton icon={FolderPlus} label="新建工作区" onClick={onRegisterWorkspace}/>}
        </div>
        <button type="button" className="newchat" onClick={onNewChat}><SquarePen aria-hidden="true"/>新聊天</button>
        <div className="navscroll">{navigation}</div>
        <div className="navfoot">{space?<button type="button" className="workspace-local-space" aria-haspopup="dialog" onClick={()=>setSpaceOpen(true)}>
          <span><HardDrive aria-hidden="true"/>本地空间</span><small>{localSpace(space.used_bytes)}</small>
          {space.state!=='available'||space.volumes.some(volume=>volume.state!=='available')?
            <small role="status">{space.state==='blocked'?'临时额度已满':space.volumes.some(volume=>volume.state==='blocked')?
              '磁盘空间不足':space.state==='unknown'?'占用待核对':'空间预警'}</small>:<i aria-hidden="true"/>}
        </button>:<a className="workspace-local-space" href="#settings/storage" title="活动资料库记录与临时工作区文件占用">
          <span><HardDrive aria-hidden="true"/>本地空间</span><small>{localSpace(localUse)}</small><i aria-hidden="true"/>
        </a>}</div>
      </aside>
      <WorkspacePaneBoundary pane="workspace"/>
      <main className="surface">{children}</main>
    </div>

    <footer className="statusbar">
      {folder&&<><HardDrive aria-hidden="true"/><span className="cut" title={folder}>{folder}</span></>}
    </footer>

    {spaceOpen&&space&&<WorkspaceSpaceDialog data={space} onClose={()=>setSpaceOpen(false)} onRefresh={onSpaceRefresh}
      onMigrate={onSpaceMigrate?id=>{setSpaceOpen(false);onSpaceMigrate(id);}:undefined}/>}

    {searchOpen&&<WorkspaceSearch chats={chats} projects={projects} onClose={()=>setSearchOpen(false)}/>}
  </div></WorkspacePaneSizing.Provider>;
}

function WorkspaceSearch({chats,projects,onClose}:{chats:readonly WorkspaceChat[];projects:readonly Project[];onClose:()=>void}){
  const search=useRef<HTMLDialogElement>(null);
  const [query,setQuery]=useState('');
  const keyword=query.trim();
  const reference=isWorkspaceReference(keyword);
  const target=reference?resolveWorkspaceReference(keyword):undefined;
  const referencedChat=target&&chats.find(chat=>chat.id===target.id);
  const close=()=>search.current?.close();
  useLayoutEffect(()=>{
    search.current?.showModal();
    search.current?.querySelector('input')?.focus();
  },[]);
  const projectNames=useMemo(()=>new Map(projects.map(project=>[project.id,project.name])),[projects]);
  const chatNames=useMemo(()=>new Map(chats.map(chat=>[chat.id,chat.title])),[chats]);
  const index=useMemo(()=>chats.map(chat=>({
    chat,title:chat.title.toLocaleLowerCase(),
    project:chat.project_id?projectNames.get(chat.project_id)?.toLocaleLowerCase():'独立聊天'
  })),[chats,projectNames]);
  const matches=useMemo(()=>{
    if(!keyword||reference)return chats;
    const term=keyword.toLocaleLowerCase();
    return index.filter(item=>item.title.includes(term)||item.project?.includes(term)).map(item=>item.chat);
  },[keyword,reference,chats,index]);
  return <dialog className="workspace-search" ref={search} aria-label="搜索工作区" onClose={onClose}>
      <header className="dlghead"><h2>搜索工作区</h2><IconButton icon={X} label="关闭搜索" onClick={close}/></header>
      <div className="dlgbody">
        <input autoFocus type="search" aria-label="搜索聊天、正文、任务和交付文件名" placeholder="聊天、正文、任务或交付文件名" maxLength={200}
          onChange={event=>{if(!(event.nativeEvent as InputEvent).isComposing)setQuery(event.target.value);}}
          onCompositionEnd={event=>setQuery(event.currentTarget.value)}/>
        {reference?<div className="workspace-search-results">{referencedChat&&target?<a className="entry" href={target.href} onClick={close}>
          <MessagesSquare aria-hidden="true"/><span>{referencedChat.title}</span></a>:<p role="status">当前实例找不到此聊天引用。</p>}</div>
          :<SearchResults key={keyword} keyword={keyword} matches={matches} projectNames={projectNames} chatNames={chatNames} close={close}/>}
      </div>
    </dialog>;
}

type SearchHit={href:string;chat_id:string;channel:string;side:Side;at:number;author?:string;version?:number;
  kind:'file'|'attachment'|'message'|'instruction'|'answer'|'task';before:string;match:string;after:string};
type RecordHit={href:string;title:string;project_name?:string;updated:number};
type SearchData={hits:SearchHit[];more:boolean};
function SearchResults({keyword,matches,projectNames,chatNames,close}:{keyword:string;matches:readonly WorkspaceChat[];
  projectNames:Map<string,string>;chatNames:Map<string,string>;close:()=>void}) {
  const [data,setData]=useState<SearchData>();
  const [records,setRecords]=useState<RecordHit[]>();
  const [problem,setProblem]=useState(false);
  const [recordsProblem,setRecordsProblem]=useState(false);
  const [expanded,setExpanded]=useState(false);
  useEffect(()=>{
    if(!keyword)return;
    const abort=new AbortController();
    const {signal}=abort;
    const timer=setTimeout(()=>{
      void coreClient.request<SearchData>('v1/workspace-search?'+new URLSearchParams({q:keyword}),{signal})
        .then(result=>{if(!signal.aborted)setData(result);})
        .catch(()=>{if(!signal.aborted)setProblem(true);});
      void coreClient.request<{records:RecordHit[]}>('v1/record-catalog?'+new URLSearchParams({scope:'directory',q:keyword,limit:'8'}),{signal})
        .then(result=>{if(!signal.aborted)setRecords(result.records);})
        .catch(()=>{if(!signal.aborted)setRecordsProblem(true);});
    },120);
    return ()=>{clearTimeout(timer);abort.abort();};
  },[keyword]);
  const hits=data?.hits||[];
  const other=records?.filter(row=>!hits.some(hit=>hit.href===row.href||hit.href.startsWith(row.href+'/')))||[];
  const loaded=!!data&&!!records;
  const label={file:'交付文件',attachment:'回复中的文件链接',message:'消息',instruction:'委托',answer:'任务答复',task:'任务'};
  return <div className="workspace-search-results">
    <WorkspaceList items={keyword&&!expanded?matches.slice(0,3):matches} height={58} keyOf={chat=>chat.id}
      render={chat=><a className="entry" title={chat.title} href={workspaceHref(chat.id,chat.last_channel,chat.last_side)} onClick={close}>
      <MessagesSquare aria-hidden="true"/><span>{chat.title}<small>{chat.project_id?projectNames.get(chat.project_id):'独立聊天'}</small></span>
    </a>}/>
    {keyword&&!expanded&&matches.length>3&&<button type="button" className="chip" onClick={()=>setExpanded(true)}>展开全部 {matches.length} 条聊天</button>}
    {hits.map(hit=><a key={hit.href} href={hit.href} onClick={close} className="hit">
      <span><small>{chatNames.get(hit.chat_id)} · {roomName(hit.channel)} · {hit.side==='work'?'Work':'Chat'} {label[hit.kind]}
        {hit.version?' · 第 '+hit.version+' 版':''}{hit.author&&hit.channel!==hit.author?' · '+partnerName(hit.author):''} · {stamp.format(hit.at*1000)}</small>
        {hit.before}<mark>{hit.match}</mark>{hit.after}</span>
    </a>)}
    {data?.more&&<p>优先显示文件，最多列出 40 条命中，请补充关键词缩小范围。</p>}
    {other.map(row=><a key={row.href} href={row.href} onClick={close} className="hit">
      <span><small>{row.project_name||'工作与记录'} · {stamp.format(row.updated*1000)}</small>{row.title}</span>
    </a>)}
    {problem&&<p role="status">工作区原文和交付文件名读取失败，请重新搜索。</p>}
    {recordsProblem&&<p role="status">工作与记录读取失败，请重新搜索。</p>}
    {keyword&&(!data&&!problem||!records&&!recordsProblem)&&<p role="status">正在查找记录…</p>}
    {!matches.length&&!hits.length&&!other.length&&(!keyword||loaded)&&<p role="status">{keyword?'没有匹配的记录，请换个关键词。':'暂时没有工作区聊天。'}</p>}
    {keyword&&<a className="chip" href={'#records/search?'+new URLSearchParams({q:keyword})} onClick={close}>在工作与记录中搜正文</a>}
  </div>;
}
