import {useEffect, useRef, useState, type FormEvent} from 'react';
import {FolderOpen, X} from 'lucide-react';
import {Button} from '../components/ui/button';
import type {ChatRead, Project, Side} from './workspace-chat-data';

type CreationKind = 'existing' | 'formal' | 'temporary' | 'pure';
export type LocationInput = {kind:'formal'|'temporary'|'pure'; name?:string; root?:string};
export type ChatCreation = {project_id:string|null; title:string; location?:LocationInput;
  handoff?:{chat_id:string;channel:string;side:Side;revision:number;note:string;work_id?:string}};
export type LocationDialog = {kind:'create'} | {kind:'migrate'; project:Project; chat?:{id:string;title:string}};
export type MigrationInput = {project_id:string;name:string;root:string;chat_id?:string};

type CommandState = {
  busy:boolean;
  pending:string[];
  check:(commandId:string)=>void;
  error:string;
};

export function localSpace(bytes:number|null|undefined) {
  if(bytes==null)return '—';
  const unit=bytes>=1048576?'MB':bytes>=1024?'KB':'B';
  const count=unit==='MB'?bytes/1048576:unit==='KB'?bytes/1024:bytes;
  return new Intl.NumberFormat('zh-CN',{maximumFractionDigits:1}).format(count)+' '+unit;
}

function Directory({value,onChange,disabled,projects=[]}:{
  value:string;onChange:(directory:string)=>void;disabled:boolean;projects?:Project[];
}) {
  const [picking,setPicking]=useState(false);
  const [error,setError]=useState('');
  const choices=projects.filter(project=>!project.kind||project.kind==='formal');
  async function choose() {
    setPicking(true);setError('');
    try {
      const result=await fetch('api/pick-directory',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
      const response=await result.json();
      if(!result.ok)throw Error(response.error||'目录选择未完成。');
      if(response.path)onChange(response.path);
    }catch(error){setError(error instanceof Error?error.message:String(error));}
    finally{setPicking(false);}
  }
  return <>
    <label>正式目录<input required value={value} onChange={event=>onChange(event.target.value)} disabled={disabled} placeholder="输入目录路径或选择目录"/></label>
    <div className="workspace-location-actions">
      <Button variant="outline" type="button" disabled={picking||disabled} onClick={()=>void choose()}><FolderOpen/>选择目录</Button>
      {!!choices.length&&<label>已有正式工作区<select value={choices.find(project=>project.root===value)?.id||''} disabled={disabled} onChange={event=>{
        const project=choices.find(item=>item.id===event.target.value);
        if(project)onChange(project.root);
      }}>
        <option value="">选择工作区</option>
        {choices.map(project=><option key={project.id} value={project.id}>{project.name}</option>)}
      </select></label>}
    </div>
    {error&&<p role="alert">{error}</p>}
  </>;
}

function Receipt({pending,check,error,busy}:CommandState) {
  return <>
    {error&&<p role="alert">{error}</p>}
    {pending.map(id=><Button key={id} type="button" disabled={busy} variant="outline" onClick={()=>check(id)}>
      核对原操作 · {id.slice(0,8)}
    </Button>)}
  </>;
}

export function InitialChat({data,onCreate,...state}:{data?:ChatRead;onCreate:(request:ChatCreation)=>void}&CommandState) {
  const dialog=useRef<HTMLDialogElement>(null);
  const projects=data?.projects.filter(item=>item.kind!=='pure')||[];
  const [project,setProject]=useState('');
  const [kind,setKind]=useState<CreationKind>('existing');
  const [title,setTitle]=useState('');
  const [name,setName]=useState('');
  const [root,setRoot]=useState('');
  const selected=projects.some(value=>value.id===project)?project:projects.some(value=>value.id===data?.chat?.project_id)
    ?data!.chat!.project_id:projects[0]?.id||'';
  const location=kind==='existing'&&!selected?'temporary':kind;
  useEffect(()=>{
    function open(event?:Event) {
      const projectId=(event as CustomEvent<string>|undefined)?.detail;
      if(projectId){setProject(projectId);setKind('existing');}
      delete document.body.dataset.workspaceCreateRequested;
      if(!dialog.current?.open)dialog.current?.showModal();
    }
    window.addEventListener('workdesk-new-workspace-chat',open);
    if(document.body.dataset.workspaceCreateRequested)open();
    return ()=>window.removeEventListener('workdesk-new-workspace-chat',open);
  },[]);
  const valid=!!title.trim()&&(location!=='formal'||!!root.trim());
  function submit(event:FormEvent) {
    event.preventDefault();
    if(!valid||state.busy||state.pending.length)return;
    const chatTitle=title.trim();
    if(location==='existing')onCreate({project_id:selected,title:chatTitle});
    else if(location==='pure')onCreate({project_id:null,title:chatTitle,location:{kind:location}});
    else onCreate({project_id:null,title:chatTitle,location:{kind:location,name:name.trim()||chatTitle,
      ...(location==='formal'?{root:root.trim()}:{})}});
  }
  return <dialog className="wd-chat-new" ref={dialog} aria-label="新建聊天">
    <form onSubmit={submit}>
      <header><h2>新建聊天</h2><Button type="button" size="icon-sm" variant="ghost" aria-label="关闭新建聊天" onClick={()=>dialog.current?.close()}><X/></Button></header>
      <label>聊天标题<input autoFocus value={title} onChange={event=>setTitle(event.target.value)} maxLength={100} required/></label>
      <label>工作位置<select value={location} onChange={event=>setKind(event.target.value as CreationKind)}>
        {!!projects.length&&<option value="existing">使用已有工作区</option>}
        <option value="formal">选择或新建正式工作目录</option>
        <option value="temporary">应用内临时工作区</option>
        <option value="pure">仅保存到资料空间</option>
      </select></label>
      {location==='existing'&&<label>工作区<select value={selected} onChange={event=>setProject(event.target.value)} required>
        {projects.map(value=><option key={value.id} value={value.id}>{value.name}</option>)}
      </select></label>}
      {(location==='formal'||location==='temporary')&&<label>工作区名称<input value={name} onChange={event=>setName(event.target.value)} maxLength={100} placeholder={title||'沿用聊天标题'}/></label>}
      {location==='formal'&&<Directory value={root} onChange={setRoot} disabled={state.busy}/>}
      <Receipt {...state}/>
      <Button type="submit" disabled={state.busy||!!state.pending.length||!valid}>建立聊天</Button>
    </form>
  </dialog>;
}

export function WorkspaceLocationDialog({action,projects,onClose,onSubmit,...state}:{
  action:LocationDialog;projects:Project[];onClose:()=>void;
  onSubmit:(payload:{kind:'formal'|'temporary';name:string;root?:string}|MigrationInput)=>void;
}&CommandState) {
  const dialog=useRef<HTMLDialogElement>(null);
  const promote=action.kind==='migrate'?action.project:undefined;
  const chat=action.kind==='migrate'?action.chat:undefined;
  const [kind,setKind]=useState<'formal'|'temporary'>('formal');
  const [name,setName]=useState(chat?.title||promote?.name||'');
  const [root,setRoot]=useState('');
  const title=promote?'转为正式工作区':'新建工作区';
  const valid=!!name.trim()&&(kind==='temporary'||!!root.trim());
  useEffect(()=>{if(!dialog.current?.open)dialog.current?.showModal();},[]);
  function submit(event:FormEvent) {
    event.preventDefault();
    if(!valid||state.busy||state.pending.length)return;
    if(promote)onSubmit({project_id:promote.id,name:name.trim(),root:root.trim(),...(chat?{chat_id:chat.id}:{})});
    else onSubmit({kind,name:name.trim(),...(kind==='formal'?{root:root.trim()}:{})});
  }
  return <dialog className="wd-chat-new" ref={dialog} aria-label={title} onClose={onClose}>
    <form onSubmit={submit}>
      <header><h2>{title}</h2><Button type="button" size="icon-sm" variant="ghost" aria-label={'关闭'+title} onClick={onClose}><X/></Button></header>
      <label>工作区名称<input autoFocus value={name} onChange={event=>setName(event.target.value)} maxLength={100} required/></label>
      {!promote&&<label>工作位置<select value={kind} onChange={event=>setKind(event.target.value as 'formal'|'temporary')}>
        <option value="formal">选择或新建正式工作目录</option><option value="temporary">应用内临时工作区</option>
      </select></label>}
      {kind==='formal'&&<Directory value={root} onChange={setRoot} disabled={state.busy} projects={promote?projects:undefined}/>}
      {promote&&<p>{chat?'聊天与关联文件移入正式目录。其他聊天共用的文件仍从原临时工作区访问。':'本地文件 '+localSpace(promote.local_bytes)+'。'}
        聊天、任务和交付版本沿用原链接。选择已登记的正式工作区时，在其目录内创建专用子目录。</p>}
      <Receipt {...state}/>
      <Button type="submit" disabled={!valid||state.busy||!!state.pending.length}>{promote?'确认转入':'建立工作区'}</Button>
    </form>
  </dialog>;
}
