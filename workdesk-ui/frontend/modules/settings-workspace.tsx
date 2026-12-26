import {useEffect,useLayoutEffect,useMemo,useRef,useState} from 'react';
import {Folder,MessageSquare,RefreshCw} from 'lucide-react';
import {coreClient} from '../core/client';
import {workspaceHref,projectArchived,type WorkspaceChat,type Project,type WorkspaceSpaceRead} from './workspace-chat-data';
import {WorkspaceSpaceManagement} from './workspace-location-dialogs';
import './settings-workspace.css';

type Directory={projects:Project[];chats:WorkspaceChat[]};
const errorText=(error:unknown)=>error instanceof Error?error.message:String(error);

function useScope<T>(scope:'archives'|'space'){
  const [data,setData]=useState<T>();
  const [revision,setRevision]=useState(0);
  const [loading,setLoading]=useState(true);
  const [error,setError]=useState('');
  useEffect(()=>{
    const controller=new AbortController();
    setLoading(true);setError('');
    void coreClient.request<T>('v1/workspace-chats?scope='+scope,{signal:controller.signal})
      .then(value=>{if(!controller.signal.aborted)setData(value);})
      .catch(reason=>{if(!controller.signal.aborted)setError(errorText(reason));})
      .finally(()=>{if(!controller.signal.aborted)setLoading(false);});
    return ()=>controller.abort();
  },[scope,revision]);
  const refresh=()=>setRevision(n=>n+1);
  const button=<button type="button" disabled={loading} onClick={refresh}><RefreshCw size={14}/>{loading?'读取中':'刷新'}</button>;
  return {data,loading,refresh,button,error};
}

export function LocalWorkspaceStorage(){
  const {data,button,refresh,error}=useScope<{space:WorkspaceSpaceRead}>('space');
  return <div className="wd-workspace-settings">
    <header><h2>当前资料库和临时工作区</h2>{button}</header>
    {error&&<p role="alert">{error}</p>}
    {data&&<WorkspaceSpaceManagement data={data.space} onRefresh={refresh}/>}
  </div>;
}

type Group={project?:Project;name:string;id:string;restore?:Project;chats:WorkspaceChat[]};

function groupArchives(data?:Directory){
  const groups=new Map<string,Group>();
  if(!data)return [];
  const byId=new Map(data.projects.map(p=>[p.id,p]));
  function get(project?:Project){
    const id=project?.id||'standalone';
    let group=groups.get(id);
    if(!group){
      let restore=project&&projectArchived(project)?project:undefined;
      const seen=new Set<string>();
      // Keep independent archive flags. Restore the outer project first.
      while(restore?.archived_by_parent&&restore.parent_id&&!seen.has(restore.id)){
        seen.add(restore.id);restore=byId.get(restore.parent_id);
      }
      group={project,name:project?.name||'无项目',id,restore,chats:[]};
      groups.set(id,group);
    }
    return group;
  }
  for(const p of data.projects)if(p.archived&&p.kind!=='pure')get(p);
  for(const chat of data.chats){
    const project=byId.get(chat.workspace_owner_id||chat.project_id||'');
    get(project?.kind==='pure'?undefined:project).chats.push(chat);
  }
  return [...groups.values()];
}

function DeleteChatDialog({chat,onClose,onDelete,busy}:{chat:WorkspaceChat;onClose:()=>void;onDelete:()=>void;busy:boolean}){
  const ref=useRef<HTMLDialogElement>(null);
  useLayoutEffect(()=>{if(!ref.current?.open)ref.current?.showModal();},[]);
  return <dialog className="wd-archive-delete" aria-label="永久删除聊天" ref={ref}
    onCancel={event=>{if(busy)event.preventDefault();}} onClose={onClose}>
    <h2>永久删除「{chat.title}」？</h2>
    <p>将删除这条聊天的全部频道消息和聊天级约定，无法撤销。独立任务记录、执行审计和磁盘文件会保留。</p>
    <footer><button type="button" disabled={busy} onClick={onClose}>取消</button>
      <button type="button" className="wd-archive-danger" disabled={busy} onClick={onDelete}>确认永久删除</button>
    </footer>
  </dialog>;
}

const archiveOwner='settings-workspace-archive';
export function ArchivedWorkspace(){
  const {data,loading,refresh,button,error}=useScope<Directory>('archives');
  const [query,setQuery]=useState(''),[filter,setFilter]=useState('all'),[projectId,setProjectId]=useState('');
  const [deleting,setDeleting]=useState<WorkspaceChat>();
  const [busy,setBusy]=useState(false),[message,setMessage]=useState(''),[problem,setProblem]=useState('');
  const [limits,setLimits]=useState<Record<string,number>>({});
  const locked=useRef(false);
  const groups=useMemo(()=>groupArchives(data),[data]);
  const pending=coreClient.uncertainCommands(archiveOwner)[0]?.id;
  const disabled=busy||loading||!!pending||!!error;
  const selected=groups.some(group=>group.id===projectId)?projectId:'';
  const matches=useMemo(()=>{
    const term=query.trim().toLocaleLowerCase();
    return groups.flatMap(group=>{
      if(selected&&group.id!==selected)return [];
      if(filter==='projects'&&!group.restore)return [];
      const projectMatches=group.name.toLocaleLowerCase().includes(term);
      const chats=group.chats.filter(chat=>(filter!=='individual'||chat.archived)&&
        (projectMatches||chat.title.toLocaleLowerCase().includes(term)));
      return chats.length||(group.restore&&projectMatches&&filter!=='individual')?[{...group,chats}]:[];
    });
  },[groups,query,filter,selected]);
  async function perform(job:()=>Promise<unknown>,success:string){
    if(locked.current)return;
    locked.current=true;setBusy(true);setMessage('');setProblem('');
    try{await job();setMessage(success);}
    catch(reason){setProblem(errorText(reason));}
    finally{locked.current=false;setBusy(false);setDeleting(undefined);refresh();}
  }
  function restoreProject(project:Project){
    void perform(()=>coreClient.command('work.project-record',{project_id:project.id,revision:project.revision,
      archived:false},undefined,archiveOwner),'已恢复项目「'+project.name+'」。单独归档的聊天仍在这里。');
  }
  function updateChat(chat:WorkspaceChat,remove:boolean){
    const payload={chat_id:chat.id,revision:chat.organize_revision??0};
    void perform(()=>remove
      ?coreClient.command('workspace-chat.delete',{...payload,confirm:true},undefined,archiveOwner)
      :coreClient.command('workspace-chat.organize',{...payload,archived:false},undefined,archiveOwner),
      remove?'聊天已删除。':'聊天已恢复到原来的位置。');
  }
  return <div className="wd-workspace-settings">
    <div className="wd-archive-tools">
      <input type="search" aria-label="搜索已归档的聊天与项目" value={query} placeholder="搜索聊天或项目" onChange={e=>setQuery(e.target.value)}/>
      <select value={filter} aria-label="归档方式" onChange={e=>setFilter(e.target.value)}>
        <option value="all">全部归档</option><option value="individual">单独归档的聊天</option><option value="projects">已归档项目</option>
      </select>
      <select value={selected} aria-label="按项目筛选" onChange={e=>setProjectId(e.target.value)}>
        <option value="">所有项目</option>
        {groups.map(group=><option key={group.id} value={group.id}>{group.name}</option>)}
      </select>{button}
    </div>
    {(error||problem)&&<p role="alert">{error||problem}</p>}
    {message&&<p role="status">{message}</p>}
    {pending&&<button type="button" disabled={busy} onClick={()=>void perform(async()=>{
      const receipt=await coreClient.receipt(pending);
      if(receipt.state!=='RECORDED')throw Error('原操作仍待核对。');
    },'已核对原操作。')}>核对原操作</button>}
    {!loading&&!error&&!matches.length&&<p className="wd-settings-empty">{groups.length?'没有符合条件的归档。':'暂无归档的聊天或项目。'}</p>}
    {matches.map(group=>{
      const restore=group.restore,limit=limits[group.id]||20;
      return <section className="wd-archive-group" key={group.id} aria-label={group.name}>
        <header>{group.project?<Folder size={16}/>:<MessageSquare size={16}/>}<h2>{group.name}</h2>
          <small>{group.chats.length} 个聊天</small>
          {restore&&<button type="button" disabled={disabled} onClick={()=>restoreProject(restore)}>
            {restore.id===group.id?'恢复项目':'恢复上级项目「'+restore.name+'」'}</button>}
        </header>
        {restore&&group.chats.some(chat=>chat.archived)&&<small>恢复项目后，可以单独恢复其中的已归档聊天。</small>}
        {group.chats.slice(0,limit).map(chat=><div className="wd-archive-item" key={chat.id}>
          <div><a href={workspaceHref(chat.id,chat.last_channel,chat.last_side||'chat')}>{chat.title}</a>
            <small>{new Date(chat.updated*1000).toLocaleString('zh-CN',{hour12:false})}{restore&&chat.archived?' · 单独归档':''}</small>
          </div>
          {chat.archived&&!restore&&<button type="button" disabled={disabled} onClick={()=>updateChat(chat,false)}>取消归档</button>}
          {chat.archived&&<button type="button" className="wd-archive-danger" disabled={disabled} onClick={()=>setDeleting(chat)}>删除</button>}
        </div>)}
        {group.chats.length>limit&&<button type="button" onClick={()=>setLimits(old=>({...old,[group.id]:limit+20}))}>显示更多聊天</button>}
      </section>;
    })}
    {deleting&&<DeleteChatDialog chat={deleting} busy={busy} onClose={()=>setDeleting(undefined)} onDelete={()=>updateChat(deleting,true)}/>}
  </div>;
}
