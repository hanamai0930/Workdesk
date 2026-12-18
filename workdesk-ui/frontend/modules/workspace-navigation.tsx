import {useEffect,useLayoutEffect,useMemo,useRef,useState,type KeyboardEvent,type MouseEvent,type ReactNode} from 'react';
import {ExternalLink,Copy,Share2,GitBranch,FolderInput,ListTree,Trash2,Archive,ArchiveRestore,Check,ChevronDown,ChevronRight,Ellipsis,Eye,FolderClock,FolderClosed,FolderOpen,LibraryBig,MessageSquare,Pencil,Pin,PinOff,Plus,X} from 'lucide-react';
import {coreClient} from '../core/client';
import {workspaceHref,type ChatRead,type Project,type View,type WorkspaceChat} from './workspace-chat-data';
import {WorkspaceChatActions,type SidebarChatAction} from './workspace-chat-actions';
import {ProjectDirectory} from './workspace-directory';
import {WorkspaceList} from './workspace-frame';
import {hasOverview} from './workspace-project-overview';
import {localSpace,type LocationDialog} from './workspace-location-dialogs';

type Target={project:Project;chat?:never}|{project?:Project;chat:WorkspaceChat};
type Menu=Target&{x:number;y:number;trigger:HTMLElement};
type Edit={title:string}|{pinned:boolean}|{unread:boolean}|{archived:boolean};
type Props={data:ChatRead;view:View;busy:boolean;onNew:(id:string)=>void;onLocation:(action:LocationDialog)=>void;
  onOverview:(id:string)=>void;
  onRelease:(project:Project)=>void;onOrganized:(chat:WorkspaceChat)=>void;onDeleted:(id:string)=>void;refresh:()=>void};

type NavRow={key:string;parents:string[];indent:number}&(
  {kind:'project';project:Project}|{kind:'chat';chat:WorkspaceChat}|{kind:'group';title:string}|{kind:'label'}|{kind:'empty'}
);

// Build the hierarchy once per catalogue revision. Siblings share their path,
// so opening a search result can reveal its ancestors without rebuilding the tree.
function buildNavigation(projects:Project[],chats:WorkspaceChat[]){
  const byId=new Map(projects.map(p=>[p.id,p]));
  const owned=new Map<string,WorkspaceChat[]>(),children=new Map<string,Project[]>();
  const direct=new Set<string>();
  const standalone:WorkspaceChat[]=[],legacy:WorkspaceChat[]=[];
  for(const chat of chats){
    const owner=chat.workspace_owner_id||chat.project_id;
    if(!owner||!byId.has(owner)){standalone.push(chat);continue;}
    if(byId.get(owner)?.kind==='pure'){legacy.push(chat);continue;}
    if(!chat.workspace_owner_id)direct.add(owner);
    if(!owned.has(owner))owned.set(owner,[]);
    owned.get(owner)!.push(chat);
  }
  const projectsShown=projects.filter(p=>p.kind!=='pure'&&(!p.directory_execution_only||direct.has(p.id)));
  const visibleIds=new Set(projectsShown.map(p=>p.id));
  for(const project of projectsShown){
    const parent=project.parent_id&&visibleIds.has(project.parent_id)?project.parent_id:'';
    if(!children.has(parent))children.set(parent,[]);
    children.get(parent)!.push(project);
  }
  const rows:NavRow[]=[],initiallyClosed=new Set<string>();
  const chatRows=new Map<string,NavRow>();
  function addChats(list:WorkspaceChat[],parents:string[],indent:number){
    const pinned:WorkspaceChat[]=[],other:WorkspaceChat[]=[],archived:WorkspaceChat[]=[];
    for(const chat of list)(chat.archived?archived:chat.pinned?pinned:other).push(chat);
    const sections=new Map<string,WorkspaceChat[]>();
    function append(items:WorkspaceChat[],path:string[],left:number){
      for(const chat of items){
        const item:NavRow={kind:'chat',chat,key:'c:'+chat.id,parents:path,indent:left};
        chatRows.set(chat.id,item);
        rows.push(item);
      }
    }
    for(const group of [pinned,other])for(const chat of group){
      const section=chat.section||'';
      if(!sections.has(section))sections.set(section,[]);
      sections.get(section)!.push(chat);
    }
    append(sections.get('')||[],parents,indent);
    for(const [title,items] of sections){
      if(!title)continue;
      const key='s:'+JSON.stringify([parents.at(-1),title]);
      rows.push({kind:'group',key,title,parents,indent});
      append(items,[...parents,key],indent+16);
    }
    if(archived.length){
      const key='a:'+(parents.at(-1)||'');
      initiallyClosed.add(key);
      rows.push({kind:'group',key,title:'已归档（'+archived.length+'）',parents,indent});
      append(archived,[...parents,key],indent+16);
    }
  }
  function addProjects(parent:string,parents:string[],indent:number){
    for(const project of children.get(parent)||[]){
      const key='p:'+project.id;
      rows.push({kind:'project',key,project,parents,indent});
      const path=[...parents,key],list=owned.get(project.id);
      if(list)addChats(list,path,indent);
      addProjects(project.id,path,indent+10);
    }
  }
  addProjects('',[],0);
  rows.push({kind:'label',key:'standalone',parents:[],indent:0});
  if(standalone.length)addChats(standalone,[],0);
  else rows.push({kind:'empty',key:'empty',parents:[],indent:0});
  if(legacy.length){
    initiallyClosed.add('legacy');
    rows.push({kind:'group',key:'legacy',title:'资料空间历史聊天（'+legacy.length+'）',parents:[],indent:0});
    addChats(legacy,['legacy'],16);
  }
  return {rows,chatRows,initiallyClosed,byId};
}

function RowMenu({menu,close,children}:{menu:Menu;close:()=>void;children:ReactNode}){
  const ref=useRef<HTMLDivElement>(null);
  useLayoutEffect(()=>{
    const node=ref.current!;
    node.showPopover();
    const place=()=>{
      const box=node.getBoundingClientRect();
      node.style.left=Math.max(6,Math.min(menu.x,innerWidth-box.width-6))+'px';
      node.style.top=Math.max(6,Math.min(menu.y,innerHeight-box.height-6))+'px';
    };
    place();
    node.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus({preventScroll:true});
    window.addEventListener('resize',place);
    return ()=>{window.removeEventListener('resize',place);};
  },[menu]);
  function handleKey(event:KeyboardEvent<HTMLDivElement>){
    const items=Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)'));
    const index=items.indexOf(document.activeElement as HTMLElement);
    if(event.key==='Escape'||event.key==='Tab'){
      if(event.key==='Escape')event.preventDefault();
      event.stopPropagation();close();menu.trigger.focus({preventScroll:true});return;
    }
    if(!items.length)return;
    const next=event.key==='ArrowDown'?(index+1)%items.length:event.key==='ArrowUp'?(index+items.length-1)%items.length:event.key==='Home'?0:event.key==='End'?items.length-1:null;
    if(next!==null){event.preventDefault();items[next].focus();}
  }
  return <div ref={ref} role="menu" popover="auto" className="wd-row-menu" aria-label={menu.chat?'聊天操作':'项目操作'}
    onKeyDown={handleKey} onToggle={e=>{if(e.newState==='closed')close();}}>{children}</div>;
}

export function WorkspaceNavigation({data,view,busy,onNew,onLocation,onOverview,onRelease,onOrganized,onDeleted,refresh}:Props){
  const catalog=useMemo(()=>buildNavigation(data.projects,data.chats),[data.projects,data.chats]);
  const [expanded,setExpanded]=useState(new Map<string,boolean>());
  const isOpen=(key:string)=>expanded.get(key)??!catalog.initiallyClosed.has(key);
  const rows=useMemo(()=>catalog.rows.filter(row=>row.parents.every(isOpen)),[catalog,expanded]);
  const selected=catalog.chatRows.get(view.chatId);
  const index=useMemo(()=>selected?rows.indexOf(selected):-1,[selected,rows]);
  const lastSelection=useRef('');
  useLayoutEffect(()=>{
    if(!selected){lastSelection.current='';return;}
    if(lastSelection.current===selected.key)return;
    lastSelection.current=selected.key;
    if(index<0)setExpanded(old=>{
      const next=new Map(old);
      for(const parent of selected.parents)next.set(parent,true);
      return next;
    });
  },[selected,index]);
  const [menu,setMenu]=useState<Menu>();
  const [chatAction,setChatAction]=useState<{action:SidebarChatAction;chat:WorkspaceChat;channel:string;side:View['side']}>();
  const [directoryId,setDirectoryId]=useState('');
  const directory=catalog.byId.get(directoryId);
  const [rename,setRename]=useState<Target>();
  const [title,setTitle]=useState('');
  const [error,setError]=useState('');
  const [saving,setSaving]=useState(false);
  const [unknown,setUnknown]=useState('');
  const operation=useRef(false);
  const dialog=useRef<HTMLDialogElement>(null);
  const input=useRef<HTMLInputElement>(null);
  const owner='workspace-sidebar';
  useEffect(()=>{setUnknown(coreClient.uncertainCommands(owner)[0]?.id||'');},[saving]);
  useEffect(()=>{
    setMenu(undefined);setChatAction(undefined);setDirectoryId('');setRename(undefined);setError('');
  },[view.chatId,view.channel,view.side]);
  useLayoutEffect(()=>{if(rename){dialog.current?.showModal();input.current?.select();}},[rename]);
  const disabled=busy||saving||!!unknown;
  async function save(target:Target,edit:Edit){
    if(disabled||operation.current)return;
    operation.current=true;setSaving(true);setError('');
    try{
      const chat=target.chat;
      if(chat){
        const result=await coreClient.command<{chat:WorkspaceChat}>('workspace-chat.organize',{chat_id:chat.id,revision:chat.organize_revision??0,...edit},undefined,owner);
        onOrganized(result.receipt.chat);
      }else await coreClient.command('work.project-record',{project_id:target.project.id,revision:target.project.revision,...edit},undefined,owner);
      setRename(undefined);
    }catch(e){setError(e instanceof Error?e.message:String(e));}
    finally{operation.current=false;setSaving(false);refresh();}
  }
  function events(target:Target){
    const show=(trigger:HTMLElement,x:number,y:number)=>{setMenu({...target,trigger,x,y});setError('');};
    return {
      onContextMenu:(event:MouseEvent<HTMLElement>)=>{
        event.preventDefault();event.stopPropagation();
        const item=event.currentTarget.querySelector<HTMLElement>('a,button')||event.currentTarget;
        const b=item.getBoundingClientRect();show(item,event.clientX||b.left,event.clientY||b.bottom);
      },
      onKeyDown:(event:KeyboardEvent<HTMLElement>)=>{
        if(event.key!=='ContextMenu'&&!(event.shiftKey&&event.key==='F10'))return;
        event.preventDefault();event.stopPropagation();const item=event.target as HTMLElement,b=item.getBoundingClientRect();show(item,b.left,b.bottom);
      }
    };
  }
  function more(target:Target){
    const name=target.chat?.title||target.project?.name;
    return <button type="button" className="ico wd-row-more" aria-label={name+'选项'} title={name+'选项'} aria-haspopup="menu"
      onClick={event=>{const b=event.currentTarget.getBoundingClientRect();setMenu({...target,x:b.left,y:b.bottom,trigger:event.currentTarget});setError('');}}><Ellipsis aria-hidden="true"/></button>;
  }
  function chatHref(chat:WorkspaceChat,project?:Project){
    return workspaceHref(chat.id,chat.last_channel,!project||project.kind==='pure'?'chat':chat.last_side||view.side);
  }
  function chatRow(chat:WorkspaceChat,project?:Project){
    const target={chat,project};
    return <div className={'wd-chat-row'+(chat.id===view.chatId?' selected':'')} key={chat.id} {...events(target)}>
      <a className={'chatrow'+(chat.id===view.chatId?' active':'')} href={chatHref(chat,project)} title={chat.title}
        onClick={e=>{if(chat.unread&&!e.ctrlKey&&!e.metaKey&&!e.shiftKey&&!e.altKey)void save(target,{unread:false});}}
        aria-current={chat.id===view.chatId?'page':undefined}><MessageSquare aria-hidden="true"/><span className="cut">{chat.title===project?.name&&chat.last_side?<>{chat.last_side==='work'?'Work':'Chat'} · </>:null}{chat.title}</span>
        {chat.pinned&&<Pin className="wd-row-pin" aria-label="已置顶"/>}{chat.unread&&<i className="wd-unread" aria-label="未读"/>}</a>{more(target)}
    </div>;
  }
  function renderRow(row:NavRow){
    if(row.kind==='label')return <div className="wd-independent-chats"><div className="label">独立聊天</div></div>;
    if(row.kind==='empty')return <span className="sub wd-independent-empty">暂无独立聊天</span>;
    if(row.kind==='chat')return <div style={{paddingInlineStart:row.indent}}>{chatRow(row.chat,catalog.byId.get(row.chat.project_id||''))}</div>;
    const open=isOpen(row.key),toggle=()=>setExpanded(old=>new Map(old).set(row.key,!open));
    if(row.kind==='group')return <button type="button" className="wd-archived" style={{paddingInlineStart:row.indent}}
      onClick={toggle} title={row.title} aria-expanded={open}>{open?<ChevronDown/>:<ChevronRight/>}<span className="cut">{row.title}</span></button>;
    const project=row.project,temporary=project.kind==='temporary';
    return <div className="wsrow" style={{paddingInlineStart:row.indent}} {...events({project})}><button type="button" aria-expanded={open} title={project.root} onClick={toggle}>
      {open?<ChevronDown/>:<ChevronRight/>}{temporary?<FolderClock/>:<FolderClosed/>}<span className="cut">{project.name}</span>
      {project.pinned&&<Pin className="wd-row-pin" aria-label="已置顶"/>}{temporary&&<small title="临时工作区文件占用">{localSpace(project.local_bytes)}</small>}
    </button>{more({project})}</div>;
  }
  function chatActionEntry(label:string,icon:ReactNode,kind:SidebarChatAction){
    return action(label,icon,()=>{if(menu?.chat)setChatAction({action:kind,chat:menu.chat,channel:menu.chat.id===view.chatId?view.channel:menu.chat.last_channel||'group',
      side:!menu.project||menu.project.kind==='pure'?'chat':menu.chat.id===view.chatId?view.side:menu.chat.last_side||'chat'});},disabled);
  }
  function action(label:string,icon:ReactNode,run:()=>void,unavailable=false){
    return <button type="button" role="menuitem" tabIndex={-1} disabled={unavailable} onClick={()=>{setMenu(undefined);menu?.trigger.focus({preventScroll:true});run();}}>{icon}{label}</button>;
  }
  const issue=<>{error&&<p className="wd-row-error" role="alert">{error}</p>}{unknown&&<button type="button" className="chip" onClick={async()=>{
    try{const receipt=await coreClient.receipt(unknown);if(receipt.state!=='RECORDED')throw Error('原操作仍待核对');setUnknown('');setError('');setRename(undefined);refresh();}
    catch(e){setError(e instanceof Error?e.message:String(e));}
  }}>核对原操作</button>}</>;
  return <>
    <WorkspaceList items={rows} height={34} keyOf={row=>row.key} selected={index} render={renderRow}/>
    {!rename&&issue}
    {menu&&<RowMenu menu={menu} close={()=>setMenu(undefined)}>
      {menu.chat? <>
        {action('在新窗口中打开',<ExternalLink/>,()=>{
          const chat=menu.chat!,href=chat.id===view.chatId?workspaceHref(chat.id,view.channel,view.side):chatHref(chat,menu.project);
          window.open(href,'_blank','noopener');
        })}
      </>:<>
        {action('在这里新建聊天',<Plus/>,()=>onNew(menu.project.id),disabled)}
        {hasOverview(menu.project)&&action('项目总览',<ListTree/>,()=>onOverview(menu.project.id))}
        {action('查看工作区',<FolderOpen/>,()=>setDirectoryId(menu.project.id))}
        {action('文件与版本',<LibraryBig/>,()=>{location.hash='#files/'+encodeURIComponent(menu.project.id);})}
      </>}
      <hr/>
      {action('重命名',<Pencil/>,()=>{setTitle(menu.chat?.title||menu.project?.name||'');setRename(menu);},disabled)}
      {(menu.chat||menu.project).pinned? action('取消置顶',<PinOff/>,()=>void save(menu,{pinned:false}),disabled):action('置顶',<Pin/>,()=>void save(menu,{pinned:true}),disabled)}
      {menu.chat&&action(menu.chat.unread?'标记为已读':'标记为未读',menu.chat.unread?<Check/>:<Eye/>,()=>void save(menu,{unread:!menu.chat!.unread}),disabled)}
      {menu.chat&&<><hr/>{chatActionEntry('移动到项目',<FolderInput/>,'move')}{chatActionEntry('分区',<ListTree/>,'section')}
        {chatActionEntry('创建聊天分支',<GitBranch/>,'branch')}<hr/>{chatActionEntry('分享',<Share2/>,'share')}{chatActionEntry('复制',<Copy/>,'copy')}</>}
      {(menu.project?.kind==='temporary'||menu.project?.kind==='pure')&&action('转为正式工作区',<FolderOpen/>,()=>onLocation({kind:'migrate',project:menu.project!,chat:menu.chat}),disabled)}
      {!menu.chat&&menu.project.migration_problem&&action('核对并释放原临时文件',<FolderOpen/>,()=>onRelease(menu.project),disabled)}
      {menu.chat&&<><hr/>{action(menu.chat.archived?'恢复聊天':'归档',menu.chat.archived?<ArchiveRestore/>:<Archive/>,()=>void save(menu,{archived:!menu.chat!.archived}),disabled)}{chatActionEntry('永久删除',<Trash2/>,'delete')}</>}
    </RowMenu>}
    {chatAction&&<WorkspaceChatActions key={chatAction.chat.id+chatAction.action} {...chatAction} data={data} onDeleted={onDeleted} onOrganized={onOrganized}
      refresh={refresh} onClose={()=>setChatAction(undefined)}/>}
    {directory&&<ProjectDirectory key={directory.id} project={directory} refresh={refresh} onClose={()=>setDirectoryId('')}/>}
    {rename&&<dialog className="wd-chat-new" ref={dialog} aria-label={rename.chat?'重命名聊天':'重命名项目'} onClose={()=>setRename(undefined)}>
      <form onSubmit={e=>{e.preventDefault();if(title.trim())void save(rename,{title:title.trim()});}}>
        <header><h2>{rename.chat?'重命名聊天':'重命名项目'}</h2><button type="button" className="ico" aria-label="取消重命名" onClick={()=>setRename(undefined)}><X/></button></header>
        <label>{rename.chat?'聊天名称':'项目名称'}<input ref={input} value={title} maxLength={rename.chat?160:100} required onChange={e=>setTitle(e.target.value)}/></label>
        {issue}<button type="submit" className="primary" disabled={disabled||!title.trim()}>保存</button>
      </form>
    </dialog>}
  </>;
}
