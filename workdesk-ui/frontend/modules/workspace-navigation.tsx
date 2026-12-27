import {useEffect,useLayoutEffect,useMemo,useRef,useState,type KeyboardEvent,type MouseEvent,type ReactNode} from 'react';
import {ExternalLink,Copy,Share2,GitBranch,FolderInput,ListTree,Trash2,Archive,ArchiveRestore,Check,ChevronDown,ChevronRight,ChevronsDownUp,ChevronsUpDown,Ellipsis,Eye,FolderClock,FolderClosed,FolderOpen,Layers,ListPlus,LibraryBig,MessageSquare,Pencil,Pin,PinOff,Plus,X} from 'lucide-react';
import {coreClient} from '../core/client';
import {ArrowUpDown,CheckCheck,SquarePen} from 'lucide-react';
import {projectArchived,workspaceHref,type ChatRead,type Project,type View,type WorkspaceChat} from './workspace-chat-data';
import {WorkspaceChatActions,type SidebarChatAction} from './workspace-chat-actions';
import {ProjectDirectory} from './workspace-directory';
import {WorkspaceList} from './workspace-frame';
import {hasOverview} from './workspace-project-overview';
import {localSpace,type LocationDialog} from './workspace-location-dialogs';
import {CategoryDialog,useCategories,type Category,type CategoryAction} from './workspace-categories';

type Target={project:Project;chat?:never}|{project?:Project;chat:WorkspaceChat};
type MenuTarget=Target|{category:Category};
type Menu=MenuTarget&{x:number;y:number;trigger:HTMLElement};
type Edit={title:string}|{pinned:boolean}|{unread:boolean}|{archived:boolean};
type Props={data:ChatRead;view:View;busy:boolean;onNew:(id:string)=>void;onLocation:(action:LocationDialog)=>void;
  onOverview:(id:string)=>void;draftProject:string|null;onProjectRemoved:(id:string)=>void;
  onRelease:(project:Project)=>void;onOrganized:(chat:WorkspaceChat)=>void;onDeleted:(id:string)=>void;refresh:()=>void};
const rowHeight=34;

type NavRow={key:string;parents:string[];indent:number}&(
  {kind:'project';project:Project}|{kind:'chat';chat:WorkspaceChat}|{kind:'group';title:string}|
  {kind:'category';category?:Category;count:number}|{kind:'add';category:Category}
);

// Build the hierarchy once per catalogue revision. Siblings share their path,
// so opening a search result can reveal its ancestors without rebuilding the tree.
function buildNavigation(projects:Project[],chats:WorkspaceChat[],categories:Category[]){
  const byId=new Map(projects.map(p=>[p.id,p]));
  const owned=new Map<string,WorkspaceChat[]>(),children=new Map<string,Project[]>();
  const direct=new Set<string>();
  const standalone:WorkspaceChat[]=[],legacy:WorkspaceChat[]=[],pinned:WorkspaceChat[]=[];
  for(const chat of chats){
    const owner=chat.workspace_owner_id||chat.project_id;
    if(chat.archived||(owner&&byId.has(owner)&&projectArchived(byId.get(owner)!)))continue;
    // A direct chat still belongs to the project if its only visible row moves to Pins.
    if(owner&&!chat.workspace_owner_id)direct.add(owner);
    if(chat.pinned){pinned.push(chat);continue;}
    if(!owner||!byId.has(owner)){standalone.push(chat);continue;}
    if(byId.get(owner)?.kind==='pure'){legacy.push(chat);continue;}
    if(!owned.has(owner))owned.set(owner,[]);
    owned.get(owner)!.push(chat);
  }
  const projectsShown=projects.filter(p=>!projectArchived(p)&&p.kind!=='pure'&&(!p.directory_execution_only||direct.has(p.id)));
  const visibleIds=new Set(projectsShown.map(p=>p.id));
  for(const project of projectsShown){
    const parent=project.parent_id&&visibleIds.has(project.parent_id)?project.parent_id:'';
    if(!children.has(parent))children.set(parent,[]);
    children.get(parent)!.push(project);
  }
  const projectRows:NavRow[]=[],independentRows:NavRow[]=[],initiallyClosed=new Set<string>();
  const chatRows=new Map<string,NavRow>();
  const pinnedRows:NavRow[]=pinned.map(chat=>({kind:'chat',chat,key:'c:'+chat.id,parents:['pins'],indent:0}));
  for(const row of pinnedRows)if(row.kind==='chat')chatRows.set(row.chat.id,row);
  const pinnedProjects:NavRow[][]=[];
  function addChats(rows:NavRow[],list:WorkspaceChat[],parents:string[],indent:number){
    const sections=new Map<string,WorkspaceChat[]>();
    function append(items:WorkspaceChat[],path:string[],left:number){
      for(const chat of items){
        const item:NavRow={kind:'chat',chat,key:'c:'+chat.id,parents:path,indent:left};
        chatRows.set(chat.id,item);
        rows.push(item);
      }
    }
    for(const chat of list){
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
  }
  const roots=children.get('')||[];
  const rootByProject=new Map<string,Project>();
  function addProjects(list:Project[],parents:string[],indent:number,root?:Project,original=projectRows){
    for(const project of list){
      rootByProject.set(project.id,root||project);
      const key='p:'+project.id;
      // Pin only the presentation. The parent/category mapping is retained
      // even when a child and an ancestor are both pinned.
      const rows:NavRow[]=project.pinned?[]:original;
      const ancestors=project.pinned?['pins']:parents,left=project.pinned?0:indent;
      if(project.pinned)pinnedProjects.push(rows);
      if(projectsShown.length>8)initiallyClosed.add(key);
      rows.push({kind:'project',key,project,parents:ancestors,indent:left});
      const path=[...ancestors,key],messages=owned.get(project.id);
      if(messages)addChats(rows,messages,path,left);
      addProjects(children.get(project.id)||[],path,left+10,root||project,rows);
    }
  }
  if(!categories.length)addProjects(roots,['projects'],0);
  else{
    function lastActivity(project:Project):number{
      let latest=0;
      for(const chat of owned.get(project.id)||[])latest=Math.max(latest,chat.updated||0);
      for(const child of children.get(project.id)||[])latest=Math.max(latest,lastActivity(child));
      return latest;
    }
    const membership=new Map(categories.flatMap(c=>c.projects.map(id=>[id,c.id] as const)));
    const buckets=new Map<string,Project[]>();
    for(const p of roots){
      const id=membership.get(p.id)||'';
      if(!buckets.has(id))buckets.set(id,[]);
      buckets.get(id)!.push(p);
    }
    for(const category of [...categories,undefined]){
      const id=category?.id||'',list=buckets.get(id)||[],key='g:'+id;
      const visible=list.filter(p=>!p.pinned).length;
      if(category?.sort){
        const activity=category.sort==='recent'?new Map(list.map(p=>[p.id,lastActivity(p)])):null;
        list.sort((a,b)=>Number(!!b.pinned)-Number(!!a.pinned)||(activity?
          activity.get(b.id)!-activity.get(a.id)!:a.name.localeCompare(b.name,'zh-CN',{numeric:true})));
      }
      if(visible||category)projectRows.push({kind:'category',key,category,count:visible,parents:['projects'],indent:0});
      if(!list.length&&category)projectRows.push({kind:'add',key:'add:'+id,category,parents:['projects',key],indent:0});
      addProjects(list,['projects',key],10);
    }
  }
  addChats(independentRows,standalone,['standalone'],0);
  if(legacy.length){
    initiallyClosed.add('legacy');
    independentRows.push({kind:'group',key:'legacy',title:'资料空间历史聊天（'+legacy.length+'）',parents:['standalone'],indent:0});
    addChats(independentRows,legacy,['standalone','legacy'],16);
  }
  for(const group of pinnedProjects)for(const row of group)pinnedRows.push(row);
  return {projectRows,pinnedRows,pinnedCount:pinned.length+pinnedProjects.length,
    rootCount:roots.filter(p=>!p.pinned).length,independentRows,standaloneCount:standalone.length,roots,rootByProject,chatRows,initiallyClosed,byId};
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
    const observer=new ResizeObserver(place);
    observer.observe(node);
    return ()=>{observer.disconnect();window.removeEventListener('resize',place);};
  },[menu]);
  function handleKey(event:KeyboardEvent<HTMLDivElement>){
    const items=Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)'))
      .filter(item=>item.getClientRects().length>0);
    const index=items.indexOf(document.activeElement as HTMLElement);
    if(event.key==='Escape'||event.key==='Tab'){
      if(event.key==='Escape')event.preventDefault();
      event.stopPropagation();close();menu.trigger.focus({preventScroll:true});return;
    }
    if(!items.length)return;
    const next=event.key==='ArrowDown'?(index+1)%items.length:event.key==='ArrowUp'?(index+items.length-1)%items.length:event.key==='Home'?0:event.key==='End'?items.length-1:null;
    if(next!==null){event.preventDefault();items[next].focus();}
  }
  return <div ref={ref} role="menu" popover="auto" className="wd-row-menu" aria-label={'category' in menu?'分类操作':menu.chat?'聊天操作':'项目操作'}
    onKeyDown={handleKey} onToggle={e=>{if(e.newState==='closed')close();}}>{children}</div>;
}

function ProjectDeleteItem({project,disabled,hasDraft,choose}:{
  project:Project;disabled:boolean;hasDraft:boolean;choose:()=>void;
}){
  // Only the open menu needs this read. A paged sidebar can omit older chats and tasks.
  const [check,setCheck]=useState('正在核对项目内容…');
  useEffect(()=>{
    const ctl=new AbortController();
    void coreClient.request<{revision:string;reason:string}>('v1/workspace-chats?scope=project-removal&id='+encodeURIComponent(project.id),{signal:ctl.signal})
      .then(result=>{if(!ctl.signal.aborted)setCheck(result.revision===project.revision?result.reason:'项目已变化，请重新打开菜单。');})
      .catch(()=>{if(!ctl.signal.aborted)setCheck('未能核对项目内容，请重试。');});
    return ()=>ctl.abort();
  },[project]);
  const reason=hasDraft?'项目有未发送的草稿，请归档。':check;
  return <>
    <button type="button" role="menuitem" tabIndex={-1} disabled={disabled||!!reason} aria-describedby={reason?'wd-project-delete-reason':undefined}
      onClick={choose}><Trash2/>删除项目</button>
    {reason&&<small id="wd-project-delete-reason" role="status">{reason}</small>}
  </>;
}

export function WorkspaceNavigation(props:Props){
  const identity=coreClient.identity();
  const scope=identity?JSON.stringify([identity.instance_id,identity.data_root]):'';
  return <LibraryNavigation key={scope} scope={scope} {...props}/>;
}

function readFolds(key:string):Map<string,boolean>{
  try{
    const values=JSON.parse(localStorage.getItem(key)||'[]');
    return new Map(values.filter(([id,open]:[unknown,unknown])=>typeof id==='string'&&typeof open==='boolean'));
  }catch{return new Map();}
}

function LibraryNavigation({scope,data,view,busy,draftProject,onProjectRemoved,onNew,onLocation,onOverview,onRelease,onOrganized,onDeleted,refresh}:Props&{scope:string}){
  const {categories,save:saveCategories}=useCategories(scope);
  const working=useMemo(()=>new Set(data.working_chat_ids),[data.working_chat_ids]);
  const [categoryAction,setCategoryAction]=useState<CategoryAction>();
  const catalog=useMemo(()=>buildNavigation(data.projects,data.chats,categories),[data.projects,data.chats,categories]);
  const foldKey='workdesk.workspace.folds.v1:'+scope;
  const [expanded,setExpanded]=useState(()=>readFolds(foldKey));
  function remember(next:Map<string,boolean>){
    setExpanded(next);
    // Chat sections may include private text. Only keep headers and stable IDs.
    try{if(scope)localStorage.setItem(foldKey,JSON.stringify([...next].filter(([key])=>/^(pins$|projects$|standalone$|[pg]:)/.test(key))));}
    catch{/* Folding still works for the lifetime of the window. */}
  }
  const isOpen=(key:string)=>expanded.get(key)??!catalog.initiallyClosed.has(key);
  const toggle=(key:string)=>remember(new Map(expanded).set(key,!isOpen(key)));
  const projects=useMemo(()=>catalog.projectRows.filter(row=>row.parents.every(isOpen)),[catalog,expanded]);
  const pins=useMemo(()=>catalog.pinnedRows.filter(row=>row.parents.every(isOpen)),[catalog,expanded]);
  const independent=useMemo(()=>catalog.independentRows.filter(row=>row.parents.every(isOpen)),[catalog,expanded]);
  const canFold=useMemo(()=>projects.some(row=>(row.kind==='category'||row.kind==='project')&&isOpen(row.key)),[projects]);
  const projectList=useRef<HTMLDivElement>(null);
  const revealGroup=useRef('');
  function foldAll(){
    const next=new Map(expanded);
    for(const row of catalog.projectRows)if(row.kind==='project'||row.kind==='category')next.set(row.key,!canFold);
    remember(next);
  }
  function organize(next:Category[],target?:string){
    saveCategories(next);
    const folds=new Map(expanded);
    for(const c of categories)if(!next.some(item=>item.id===c.id))folds.delete('g:'+c.id);
    folds.set('projects',true);
    revealGroup.current='g:'+(target||'');
    folds.set(revealGroup.current,true);
    remember(folds);
  }
  useLayoutEffect(()=>{
    if(!revealGroup.current||!projectList.current)return;
    const index=projects.findIndex(row=>row.key===revealGroup.current);
    revealGroup.current='';
    if(index<0)return;
    const row=projectList.current.querySelector('[aria-posinset="'+(index+1)+'"]');
    if(row)row.scrollIntoView({block:'nearest'});
    // A distant category in the virtual list has no element until scrolled to.
    else projectList.current.scrollTop=index*rowHeight;
  },[projects]);
  const selected=catalog.chatRows.get(view.chatId);
  const projectIndex=useMemo(()=>selected?projects.indexOf(selected):-1,[selected,projects]);
  const pinnedIndex=useMemo(()=>selected?pins.indexOf(selected):-1,[selected,pins]);
  const independentIndex=useMemo(()=>selected?independent.indexOf(selected):-1,[selected,independent]);
  const lastSelection=useRef<string|undefined>(undefined);
  useLayoutEffect(()=>{
    if(!selected){lastSelection.current='';return;}
    const path=JSON.stringify([...selected.parents,selected.key]);
    if(lastSelection.current===path)return;
    const initial=lastSelection.current===undefined;
    lastSelection.current=path;
    // Reveal search results, moves and new chats, but respect a manual fold
    // on reload and do not fight the user's scrolling during catalogue polls.
    const closed=selected.parents.filter(id=>!isOpen(id)&&(!initial||!expanded.has(id)));
    if(closed.length)setExpanded(old=>new Map([...old,...closed.map(id=>[id,true] as const)]));
  },[selected,expanded]);
  const [menu,setMenu]=useState<Menu>();
  const [archiveGroup,setArchiveGroup]=useState<{name:string;chats:WorkspaceChat[]}>();
  // Classify the workspace shown in the tree, even when a chat uses a
  // different execution directory. Independent chats have no project action.
  const menuOwner=menu&&!('category' in menu)&&(menu.chat?menu.chat.workspace_owner_id||menu.chat.project_id:menu.project.id);
  const categoryRoot=menuOwner&&catalog.rootByProject.get(menuOwner);
  const [chatAction,setChatAction]=useState<{action:SidebarChatAction;chat:WorkspaceChat;channel:string;side:View['side']}>();
  const [directoryId,setDirectoryId]=useState('');
  const directory=catalog.byId.get(directoryId);
  const [rename,setRename]=useState<Target>();
  const [remove,setRemove]=useState<Project>();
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
    setMenu(undefined);setChatAction(undefined);setCategoryAction(undefined);setDirectoryId('');setRename(undefined);setRemove(undefined);setArchiveGroup(undefined);setError('');
  },[view.chatId,view.channel,view.side]);
  useLayoutEffect(()=>{if(rename){dialog.current?.showModal();input.current?.select();}},[rename]);
  useLayoutEffect(()=>{if(remove)dialog.current?.showModal();},[remove]);
  useLayoutEffect(()=>{if(archiveGroup)dialog.current?.showModal();},[archiveGroup]);
  const disabled=busy||saving||!!unknown;
  async function organizeMany(chats:WorkspaceChat[],action:'read'|'archive'){
    if(disabled||operation.current||!chats.length)return;
    operation.current=true;setSaving(true);setError('');
    try{
      await coreClient.command('workspace-chat.organize-many',{action,chats:chats.map(chat=>({
        chat_id:chat.id,revision:chat.organize_revision??0
      }))},undefined,owner);
    }catch(e){setError(e instanceof Error?e.message:String(e));}
    finally{operation.current=false;setSaving(false);setArchiveGroup(undefined);refresh();}
  }
  async function save(target:Target,edit:Edit|'remove'){
    if(disabled||operation.current)return;
    operation.current=true;setSaving(true);setError('');
    try{
      const chat=target.chat;
      if(edit==='remove'){
        if(chat||!target.project||draftProject===target.project.id)throw Error('项目有未发送的草稿，请归档。');
        const {id,revision}=target.project;
        await coreClient.command('work.projects-remove',{projects:[{id,revision}],confirm:true},undefined,owner);
        setRemove(undefined);
        onProjectRemoved(id);
      }else if(chat){
        const result=await coreClient.command<{chat:WorkspaceChat}>('workspace-chat.organize',{chat_id:chat.id,revision:chat.organize_revision??0,...edit},undefined,owner);
        onOrganized(result.receipt.chat);
      }else await coreClient.command('work.project-record',{project_id:target.project.id,revision:target.project.revision,...edit},undefined,owner);
      setRename(undefined);
    }catch(e){setError(e instanceof Error?e.message:String(e));}
    finally{operation.current=false;setSaving(false);refresh();}
  }
  function events(target:MenuTarget){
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
  function more(target:MenuTarget){
    const name='category' in target?target.category.name+'分类':target.chat?.title||target.project?.name;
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
        {chat.unread&&<i className="wd-unread" aria-label="未读"/>}
        {working.has(chat.id)&&<i className="wd-chat-working animate-spin" role="img" aria-label="正在工作" title="正在工作"/>}
      </a>{more(target)}
      <button type="button" className="ico wd-row-quick" aria-pressed={!!chat.pinned} disabled={disabled}
        title={chat.pinned?'取消置顶':'置顶'} aria-label={(chat.pinned?'取消置顶':'置顶')+'「'+chat.title+'」'}
        onClick={()=>void save(target,{pinned:!chat.pinned})}><Pin aria-hidden="true"/></button>
    </div>;
  }
  function renderRow(row:NavRow){
    if(row.kind==='chat')return <div style={{paddingInlineStart:row.indent}}>{chatRow(row.chat,catalog.byId.get(row.chat.project_id||''))}</div>;
    if(row.kind==='add')return <button type="button" className="wd-category-add" onClick={()=>setCategoryAction({kind:'edit',category:row.category})}><Plus/>添加项目</button>;
    const open=isOpen(row.key),flip=()=>toggle(row.key);
    const active=!open&&selected?.parents.includes(row.key);
    if(row.kind==='category'){
      const {category,count}=row;
      const title=category?.name||'未分类';
      return <div className="wsrow wd-category-row" data-current={active||undefined} {...category&&events({category})}>
        <button type="button" title={title} aria-label={title} aria-expanded={open} onClick={flip}>
          {open?<ChevronDown/>:<ChevronRight/>}<Layers/><span className="cut">{title}</span><small>{count}</small>
        </button>
        {category&&more({category})}
      </div>;
    }
    if(row.kind==='group')return <button type="button" className="wd-archived" style={{paddingInlineStart:row.indent}}
      onClick={flip} title={row.title} aria-expanded={open}>{open?<ChevronDown/>:<ChevronRight/>}<span className="cut">{row.title}</span></button>;
    const project=row.project,temporary=project.kind==='temporary';
    return <div className="wsrow" data-current={active||undefined} style={{paddingInlineStart:row.indent}} {...events({project})}><button type="button" aria-expanded={open} title={project.name+' · '+project.root} onClick={flip}>
      {open?<ChevronDown/>:<ChevronRight/>}{temporary?<FolderClock/>:<FolderClosed/>}<span className="cut">{project.name}</span>
      {project.pinned&&<Pin className="wd-row-pin" aria-label="已置顶"/>}{temporary&&<small title="临时工作区文件占用">{localSpace(project.local_bytes)}</small>}
    </button>{more({project})}
      <button type="button" className="ico wd-row-quick" title="在这里新建聊天" disabled={disabled}
        aria-label={'在「'+project.name+'」新建聊天'} onClick={()=>onNew(project.id)}><SquarePen aria-hidden="true"/></button>
    </div>;
  }
  function chatActionEntry(label:string,icon:ReactNode,kind:SidebarChatAction){
    return action(label,icon,()=>{if(menu&&'chat' in menu&&menu.chat)setChatAction({action:kind,chat:menu.chat,channel:menu.chat.id===view.chatId?view.channel:menu.chat.last_channel||'group',
      side:!menu.project||menu.project.kind==='pure'?'chat':menu.chat.id===view.chatId?view.side:menu.chat.last_side||'chat'});},disabled);
  }
  function action(label:string,icon:ReactNode,run:()=>void,unavailable=false){
    return <button type="button" role="menuitem" tabIndex={-1} disabled={unavailable} onClick={()=>{setMenu(undefined);menu?.trigger.focus({preventScroll:true});run();}}>{icon}{label}</button>;
  }
  function categoryMenu(category:Category){
    const ids=new Set(category.projects);
    const chats=[...catalog.projectRows,...catalog.pinnedRows].flatMap(row=>{
      if(row.kind!=='chat')return [];
      const owner=row.chat.workspace_owner_id||row.chat.project_id;
      const root=owner&&catalog.rootByProject.get(owner);
      return root&&ids.has(root.id)?[row.chat]:[];
    });
    const unread=chats.filter(chat=>chat.unread);
    const blocked=disabled||!!data.directoryPartial||!categories.includes(category);
    function sortBy(sort:Category['sort']){
      try{organize(categories.map(c=>c===category?{...c,sort}:c),category.id);}
      catch(e){setError(e instanceof Error?e.message:String(e));}
    }
    return <>
      {action('重命名',<Pencil/>,()=>setCategoryAction({kind:'rename',category}))}
      {action('编辑分类',<Layers/>,()=>setCategoryAction({kind:'edit',category}))}
      <details className="wd-sort-options">
        <summary role="menuitem" tabIndex={-1}><ArrowUpDown/>排序方式<ChevronRight/></summary>
        {([['默认顺序',undefined],['最近活动','recent'],['项目名称','name']] as const).map(([label,value])=>
          <button key={label} type="button" role="menuitem" tabIndex={-1} disabled={!categories.includes(category)}
            onClick={()=>{setMenu(undefined);menu?.trigger.focus({preventScroll:true});sortBy(value);}}>
            <Check style={{visibility:category.sort===value?'visible':'hidden'}}/>{label}
          </button>)}
      </details><hr/>
      {action('全部标为已读',<CheckCheck/>,()=>void organizeMany(unread,'read'),blocked||!unread.length)}
      {action('归档聊天',<Archive/>,()=>setArchiveGroup({name:category.name,chats}),blocked||!chats.length)}
      <hr/>
      {action('新建分区',<Plus/>,()=>setCategoryAction({kind:'create'}))}
      {action('移除分区',<X/>,()=>setCategoryAction({kind:'remove',category}))}
    </>;
  }
  function heading(id:string,label:string,count:number){
    const open=isOpen(id);
    return <button type="button" className="wd-nav-toggle" aria-expanded={open} aria-label={label}
      data-current={!open&&selected?.parents.includes(id)||undefined} onClick={()=>toggle(id)}>
      {open?<ChevronDown/>:<ChevronRight/>}<span className="cut">{label}</span><small>{count}</small>
    </button>;
  }
  const foldLabel=canFold?'折叠所有项目':'展开所有项目';
  const issue=<>{error&&<p className={remove?'wd-project-delete-error':'wd-row-error'} role="alert">{error}</p>}{unknown&&<button type="button" className="chip" onClick={async()=>{
    try{const receipt=await coreClient.receipt(unknown);if(receipt.state!=='RECORDED')throw Error('原操作仍待核对');setUnknown('');setError('');setRename(undefined);setRemove(undefined);refresh();}
    catch(e){setError(e instanceof Error?e.message:String(e));}
  }}>核对原操作</button>}</>;
  return <>
    {catalog.pinnedCount>0&&<>
      <div className="wd-nav-heading">{heading('pins','置顶',catalog.pinnedCount)}</div>
      {isOpen('pins')&&<div className="wd-nav-list wd-pin-list" role="region" aria-label="已置顶的项目和聊天"
        style={{flexBasis:'min(36%, '+(pins.length*rowHeight+(pinnedIndex>=0?26:6))+'px)'}}>
        <WorkspaceList items={pins} height={rowHeight} keyOf={row=>row.key} selected={pinnedIndex} render={renderRow}/>
      </div>}
    </>}
    <div className="wd-nav-heading">
      {heading('projects','我的工作区',catalog.rootCount)}
      {projects.length>0&&<button type="button" className="ico" aria-label={foldLabel} title={foldLabel} onClick={foldAll}>
        {canFold?<ChevronsDownUp/>:<ChevronsUpDown/>}
      </button>}
      <button type="button" className="ico" aria-label="新建分类" title="新建分类" aria-haspopup="dialog" onClick={()=>setCategoryAction({kind:'create'})}><ListPlus/></button>
    </div>
    {isOpen('projects')&&<div ref={projectList} className="wd-nav-list wd-project-list" role="region" aria-label="工作区项目">
      {projects.length?<WorkspaceList items={projects} height={rowHeight} keyOf={row=>row.key} selected={projectIndex} render={renderRow}/>
        :<span className="sub wd-independent-empty">暂无项目</span>}
    </div>}
    <div className="wd-nav-heading wd-independent-chats">{heading('standalone','独立聊天',catalog.standaloneCount)}</div>
    {isOpen('standalone')&&<div className="wd-nav-list wd-standalone-list" role="region" aria-label="独立聊天"
      style={{flexBasis:'min(36%, '+(Math.max(1,independent.length)*rowHeight+(independentIndex>=0?26:6))+'px)'}}>
      {independent.length?<WorkspaceList items={independent} height={rowHeight} keyOf={row=>row.key} selected={independentIndex} render={renderRow}/>
        :<span className="sub wd-independent-empty">暂无独立聊天</span>}
    </div>}
    {!rename&&!remove&&issue}
    {menu&&<RowMenu menu={menu} close={()=>setMenu(undefined)}>
      {'category' in menu?categoryMenu(menu.category):<>
      {menu.chat? <>
        {action('在新窗口中打开',<ExternalLink/>,()=>{
          const chat=menu.chat!,href=chat.id===view.chatId?workspaceHref(chat.id,view.channel,view.side):chatHref(chat,menu.project);
          window.open(href,'_blank','noopener');
        })}
      </>:<>
        {!projectArchived(menu.project)&&action('在这里新建聊天',<Plus/>,()=>onNew(menu.project.id),disabled)}
        {hasOverview(menu.project)&&action('项目总览',<ListTree/>,()=>onOverview(menu.project.id))}
        {action('查看工作区',<FolderOpen/>,()=>setDirectoryId(menu.project.id))}
        {action('项目文件',<LibraryBig/>,()=>{location.hash='#resources/library?project_id='+encodeURIComponent(menu.project.id);})}
      </>}
      {categoryRoot&&!projectArchived(categoryRoot)&&action('设置项目分类',<Layers/>,()=>setCategoryAction({kind:'assign',project:categoryRoot}))}
      <hr/>
      {action('重命名',<Pencil/>,()=>{setTitle(menu.chat?.title||menu.project?.name||'');setRename(menu);},disabled)}
      {(menu.chat||menu.project).pinned? action('取消置顶',<PinOff/>,()=>void save(menu,{pinned:false}),disabled):action('置顶',<Pin/>,()=>void save(menu,{pinned:true}),disabled)}
      {menu.chat&&action(menu.chat.unread?'标记为已读':'标记为未读',menu.chat.unread?<Check/>:<Eye/>,()=>void save(menu,{unread:!menu.chat!.unread}),disabled)}
      {menu.chat&&<><hr/>{chatActionEntry('移动到项目',<FolderInput/>,'move')}{chatActionEntry('分区',<ListTree/>,'section')}
        {chatActionEntry('创建聊天分支',<GitBranch/>,'branch')}<hr/>{chatActionEntry('分享',<Share2/>,'share')}{chatActionEntry('复制',<Copy/>,'copy')}</>}
      {(menu.project?.kind==='temporary'||menu.project?.kind==='pure')&&action('转为正式工作区',<FolderOpen/>,()=>onLocation({kind:'migrate',project:menu.project!,chat:menu.chat}),disabled)}
      {!menu.chat&&menu.project.migration_problem&&action('核对并释放原临时文件',<FolderOpen/>,()=>onRelease(menu.project),disabled)}
      {!menu.chat&&<><hr/>
        {!menu.project.archived_by_parent&&action(menu.project.archived?'恢复项目':'归档项目',menu.project.archived?<ArchiveRestore/>:<Archive/>,
          ()=>void save(menu,{archived:!menu.project.archived}),disabled)}
        <ProjectDeleteItem key={menu.project.id} project={menu.project} disabled={disabled} hasDraft={draftProject===menu.project.id}
          choose={()=>{setMenu(undefined);menu.trigger.focus({preventScroll:true});setRemove(menu.project);}}/>
      </>}
      {menu.chat&&<><hr/>{action(menu.chat.archived?'恢复聊天':'归档',menu.chat.archived?<ArchiveRestore/>:<Archive/>,()=>void save(menu,{archived:!menu.chat!.archived}),disabled)}{chatActionEntry('永久删除',<Trash2/>,'delete')}</>}
      </>}
    </RowMenu>}
    {archiveGroup&&<dialog ref={dialog} className="wd-chat-new wd-chat-actions-dialog" aria-label="归档分区聊天"
      onCancel={e=>{if(saving)e.preventDefault();}} onClose={()=>setArchiveGroup(undefined)}>
      <header><h2>归档分区聊天</h2></header>
      <div className="wd-chat-action-body">
        <p>归档「{archiveGroup.name}」下的 {archiveGroup.chats.length} 条聊天？项目会保留，聊天可在设置中恢复。</p>
        <div className="wd-chat-confirm">
          <button type="button" className="chip" disabled={saving} onClick={()=>dialog.current?.close()}>取消</button>
          <button type="button" className="primary" disabled={disabled} onClick={()=>void organizeMany(archiveGroup.chats,'archive')}>确认归档</button>
        </div>
      </div>
    </dialog>}
    {categoryAction&&<CategoryDialog action={categoryAction} categories={categories} roots={catalog.roots} onSave={organize} onClose={()=>setCategoryAction(undefined)}/>}
    {chatAction&&<WorkspaceChatActions key={chatAction.chat.id+chatAction.action} {...chatAction} data={data} onDeleted={onDeleted} onOrganized={onOrganized}
      refresh={refresh} onClose={()=>setChatAction(undefined)}/>}
    {directory&&<ProjectDirectory key={directory.id} project={directory} refresh={refresh} onClose={()=>setDirectoryId('')}/>}
    {remove&&<dialog ref={dialog} className="wd-chat-new wd-chat-actions-dialog" aria-label="删除项目"
      onCancel={e=>{if(saving)e.preventDefault();}} onClose={()=>{setRemove(undefined);setError('');}}>
      <header><h2>删除项目</h2></header>
      <div className="wd-chat-action-body">
        <strong>{remove.name}</strong><small>{remove.root}</small>
        {!error&&<p>只从 Workdesk 移除这个空项目的登记。文件夹和磁盘文件都会保留。</p>}
        {issue}
        {draftProject===remove.id&&<p role="alert">项目有未发送的草稿，请归档。</p>}
        <div className="wd-chat-confirm">
          <button type="button" className="chip" disabled={saving} onClick={()=>dialog.current?.close()}>{error?'关闭':'取消'}</button>
          {!error&&<button type="button" className="wd-danger" disabled={disabled||draftProject===remove.id}
            onClick={()=>void save({project:remove},'remove')}><Trash2/>确认删除项目</button>}
        </div>
      </div>
    </dialog>}
    {rename&&<dialog className="wd-chat-new" ref={dialog} aria-label={rename.chat?'重命名聊天':'重命名项目'} onClose={()=>setRename(undefined)}>
      <form onSubmit={e=>{e.preventDefault();if(title.trim())void save(rename,{title:title.trim()});}}>
        <header><h2>{rename.chat?'重命名聊天':'重命名项目'}</h2><button type="button" className="ico" aria-label="取消重命名" onClick={()=>setRename(undefined)}><X/></button></header>
        <label>{rename.chat?'聊天名称':'项目名称'}<input ref={input} value={title} maxLength={rename.chat?160:100} required onChange={e=>setTitle(e.target.value)}/></label>
        {issue}<button type="submit" className="primary" disabled={disabled||!title.trim()}>保存</button>
      </form>
    </dialog>}
  </>;
}
