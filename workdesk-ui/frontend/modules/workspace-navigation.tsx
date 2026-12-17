import {useEffect,useLayoutEffect,useRef,useState,type KeyboardEvent,type MouseEvent,type ReactNode} from 'react';
import {ExternalLink,Copy,Share2,GitBranch,FolderInput,ListTree,Trash2,Archive,ArchiveRestore,Check,ChevronDown,ChevronRight,Ellipsis,Eye,FolderClock,FolderClosed,FolderOpen,LibraryBig,MessageSquare,Pencil,Pin,PinOff,Plus,X} from 'lucide-react';
import {coreClient} from '../core/client';
import {workspaceHref,type ChatRead,type Project,type View,type WorkspaceChat} from './workspace-chat-data';
import {WorkspaceChatActions,type SidebarChatAction} from './workspace-chat-actions';
import {ProjectDirectory} from './workspace-directory';
import {hasOverview} from './workspace-project-overview';
import {localSpace,type LocationDialog} from './workspace-location-dialogs';

type Target={project:Project;chat?:never}|{project?:Project;chat:WorkspaceChat};
type Menu=Target&{x:number;y:number;trigger:HTMLElement};
type Edit={title:string}|{pinned:boolean}|{unread:boolean}|{archived:boolean};
type Props={data:ChatRead;view:View;busy:boolean;onNew:(id:string)=>void;onLocation:(action:LocationDialog)=>void;
  onOverview:(id:string)=>void;
  onRelease:(project:Project)=>void;onOrganized:(chat:WorkspaceChat)=>void;onDeleted:(id:string)=>void;refresh:()=>void};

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
  const [collapsed,setCollapsed]=useState<string[]>([]);
  const [menu,setMenu]=useState<Menu>();
  const [chatAction,setChatAction]=useState<{action:SidebarChatAction;chat:WorkspaceChat;channel:string;side:View['side']}>();
  const [directoryId,setDirectoryId]=useState('');
  const directory=data.projects.find(project=>project.id===directoryId);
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
  function chatList(chats:WorkspaceChat[]){
    const rows=(items:WorkspaceChat[])=>items.map(chat=>{
      const project=data.projects.find(p=>p.id===chat.project_id);return chatRow(chat,project);
    });
    const active=chats.filter(c=>!c.archived).sort((a,b)=>Number(!!b.pinned)-Number(!!a.pinned));
    const archived=chats.filter(c=>c.archived);
    const sections=[...new Set(active.flatMap(c=>c.section?[c.section]:[]))];
    return <>{rows(active.filter(c=>!c.section))}{sections.map(section=><details className="wd-archived" open key={section}>
      <summary>{section}</summary>{rows(active.filter(c=>c.section===section))}
    </details>)}{!!archived.length&&<details className="wd-archived"><summary>已归档（{archived.length}）</summary>{rows(archived)}</details>}</>;
  }
  function projectRow(project:Project):ReactNode{
    const temporary=project.kind==='temporary',open=!collapsed.includes(project.id);
    const children=visibleProjects.filter(p=>p.parent_id===project.id);
    return <section key={project.id}><div className="wsrow" {...events({project})}><button type="button" aria-expanded={open} title={project.root}
      onClick={()=>setCollapsed(prev=>open?[...prev,project.id]:prev.filter(id=>id!==project.id))}>
      {open?<ChevronDown/>:<ChevronRight/>}{temporary?<FolderClock/>:<FolderClosed/>}<span className="cut">{project.name}</span>
      {project.pinned&&<Pin className="wd-row-pin" aria-label="已置顶"/>}{temporary&&<small title="临时工作区文件占用">{localSpace(project.local_bytes)}</small>}
    </button>{more({project})}</div>
    {open&&chatList(data.chats.filter(c=>(c.workspace_owner_id||c.project_id)===project.id))}
    {open&&children.length>0&&<div className="workspace-nested-projects">{children.map(projectRow)}</div>}</section>;
  }
  const visibleProjects=data.projects.filter(p=>!p.directory_execution_only||data.chats.some(c=>c.project_id===p.id&&!c.workspace_owner_id));
  function chatActionEntry(label:string,icon:ReactNode,kind:SidebarChatAction){
    return action(label,icon,()=>{if(menu?.chat)setChatAction({action:kind,chat:menu.chat,channel:menu.chat.id===view.chatId?view.channel:menu.chat.last_channel||'group',
      side:!menu.project||menu.project.kind==='pure'?'chat':menu.chat.id===view.chatId?view.side:menu.chat.last_side||'chat'});},disabled);
  }
  const pureIds=new Set(data.projects.filter(p=>p.kind==='pure').map(p=>p.id));
  const standalone=data.chats.filter(c=>!c.project_id);
  const legacy=data.chats.filter(c=>c.project_id&&pureIds.has(c.project_id));
  function action(label:string,icon:ReactNode,run:()=>void,unavailable=false){
    return <button type="button" role="menuitem" tabIndex={-1} disabled={unavailable} onClick={()=>{setMenu(undefined);menu?.trigger.focus({preventScroll:true});run();}}>{icon}{label}</button>;
  }
  const issue=<>{error&&<p className="wd-row-error" role="alert">{error}</p>}{unknown&&<button type="button" className="chip" onClick={async()=>{
    try{const receipt=await coreClient.receipt(unknown);if(receipt.state!=='RECORDED')throw Error('原操作仍待核对');setUnknown('');setError('');setRename(undefined);refresh();}
    catch(e){setError(e instanceof Error?e.message:String(e));}
  }}>核对原操作</button>}</>;
  return <>
    {visibleProjects.filter(p=>p.kind!=='pure'&&!visibleProjects.some(parent=>parent.id===p.parent_id)).map(projectRow)}
    <section className="wd-independent-chats" aria-label="独立聊天">
      <div className="label">独立聊天</div>
      {standalone.length?chatList(standalone):<span className="sub">暂无独立聊天</span>}
    </section>
    {!!legacy.length&&<details className="wd-archived wd-history-chats" open={legacy.some(c=>c.id===view.chatId)}>
      <summary>资料空间历史聊天（{legacy.length}）</summary>{chatList(legacy)}
    </details>}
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
