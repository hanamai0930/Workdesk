import {useLayoutEffect,useRef,useState} from 'react';
import {Folder,FolderOpen,FolderPlus,X} from 'lucide-react';
import {coreClient} from '../core/client';
import {workspaceHref,type Project,type ProjectDirectoryEntry} from './workspace-chat-data';

export function ProjectDirectory({project,refresh,onClose}:{project:Project;refresh:()=>void;onClose:()=>void}){
  const dialog=useRef<HTMLDialogElement>(null);
  const lock=useRef(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const owner='workspace-directory:'+project.id;
  const pending=()=>coreClient.uncertainCommands(owner).find(c=>c.kind==='workspace-location.directory')?.id;
  const [unknown,setUnknown]=useState(pending);
  const [picking,setPicking]=useState(false);
  const directories=project.directories||[{id:'primary',path:project.root,primary:true}];
  const formal=!project.kind||project.kind==='formal';
  useLayoutEffect(()=>{dialog.current?.showModal();},[]);
  async function perform(action:()=>Promise<void>){
    if(lock.current)return;
    lock.current=true;setBusy(true);setError('');
    try{await action();}
    catch(e){setError(e instanceof Error?e.message:String(e));}
    finally{setUnknown(pending());setBusy(false);lock.current=false;}
  }
  async function changeDirectory(edit:{action:'add';path:string}|{action:'remove';directory_id:string}){
    try{
      await coreClient.command('workspace-location.directory',{project_id:project.id,revision:project.revision,...edit},undefined,owner);
    }finally{refresh();}
  }
  function add(){
    void perform(async()=>{
      const original=location.href;
      setPicking(true);
      try{
        const result=await coreClient.request<{path:string|null}>('pick-directory',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
        if(result.path&&dialog.current?.open&&location.href===original)await changeDirectory({action:'add',path:result.path});
      }finally{setPicking(false);}
    });
  }
  function open(entry:ProjectDirectoryEntry){
    void perform(async()=>{
      await coreClient.request('open-project-directory',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({project:project.id,...(!entry.primary?{directory:entry.id}:{})})});
    });
  }
  function startWork(entry:ProjectDirectoryEntry){
    void perform(async()=>{
      const result=await coreClient.command<{id:string;channel:string}>('workspace-location.directory',{
        project_id:project.id,revision:project.revision,action:'work',directory_id:entry.id
      },undefined,owner);
      refresh();
      if(dialog.current?.open){
        dialog.current.close();
        location.hash=workspaceHref(result.receipt.id,result.receipt.channel,'work');
      }
    });
  }
  return <dialog ref={dialog} className="wd-chat-new wd-project-directory" aria-label="工作区目录" onClose={onClose}>
    <header><h2>工作区目录</h2><button type="button" className="ico" aria-label="关闭工作区目录" onClick={()=>dialog.current?.close()}><X/></button></header>
    <div className="wd-directory-body"><strong>{project.name}</strong>
      <ul aria-label="项目文件夹">{directories.map(entry=>{
        const name=entry.path.split(/[\\/]/).filter(Boolean).at(-1)||entry.path;
        return <li key={entry.id}>
          <Folder aria-hidden="true"/><div><span className="wd-directory-name">{name}</span>{entry.primary&&<small>主目录</small>}<p>{entry.path}</p>
            {formal&&<button className="wd-directory-work" type="button" disabled={busy||!!unknown} onClick={()=>startWork(entry)}>在此发起任务</button>}
          </div>
          <button type="button" className="ico" disabled={busy} title="在资源管理器中打开" aria-label={'在资源管理器中打开 '+entry.path} onClick={()=>open(entry)}><FolderOpen/></button>
          {!entry.primary&&<button type="button" className="ico" disabled={busy||!!unknown} title="从项目移除此文件夹" aria-label={'从项目移除 '+entry.path}
            onClick={()=>void perform(()=>changeDirectory({action:'remove',directory_id:entry.id}))}><X/></button>}
        </li>;
      })}</ul>
      {formal&&<button className="chip wd-add-directory" type="button" disabled={busy||!!unknown} onClick={add}><FolderPlus size={16}/>{picking?'正在选择文件夹…':'添加文件夹'}</button>}
      {error&&<p role="alert">{error}</p>}{unknown&&<button className="chip" type="button" disabled={busy} onClick={()=>void perform(async()=>{
        const result=await coreClient.receipt(unknown);
        if(result.state!=='RECORDED')throw Error('目录操作仍待核对。');refresh();
        if(result.receipt?.id&&dialog.current?.open){dialog.current.close();location.hash=workspaceHref(result.receipt.id,result.receipt.channel||'group','work');}
      })}>核对原操作</button>}
    </div>
  </dialog>;
}
