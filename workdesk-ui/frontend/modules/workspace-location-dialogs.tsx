import {useEffect, useRef, useState, type FormEvent} from 'react';
import {FolderOpen, X} from 'lucide-react';
import {Button} from '../components/ui/button';
import type {ChatRead, Project, Side, SpaceConfiguration, WorkspaceSpaceRead} from './workspace-chat-data';
import {coreClient} from '../core/client';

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
  const unit=bytes>=1073741824?'GiB':bytes>=1048576?'MB':bytes>=1024?'KB':'B';
  const count=unit==='GiB'?bytes/1073741824:unit==='MB'?bytes/1048576:unit==='KB'?bytes/1024:bytes;
  return new Intl.NumberFormat('zh-CN',{maximumFractionDigits:1}).format(count)+' '+unit;
}

const spaceLabels = {available:'空间充足',warning:'接近上限',blocked:'已暂停新增文件作业',unknown:'部分占用待核对'};
const volumeLabels = {available:'空间充足',warning:'剩余空间较少',blocked:'已暂停较大的写入',unknown:'剩余空间无法读取'};
const configurationFields: Record<keyof SpaceConfiguration,string> = {
  warning_gib:'临时空间预警',
  limit_gib:'临时空间上限',
  volume_warning_gib:'磁盘余量提醒',
  volume_reserve_gib:'磁盘保留余量',
};
const spaceOperation = 'workspace-space';
type SpaceFile = {file:string;bytes:number;selection:string;can_move:boolean;references:string[];reclaimable_bytes:number};
type SpaceFileRead = {files:SpaceFile[];moves:{file:string;target:string;state:'COPIED'|'MOVED';problem?:string}[]};

export function WorkspaceSpaceDialog({data,onClose,onRefresh,onMigrate}:{
  data:WorkspaceSpaceRead;onClose:()=>void;onRefresh?:()=>void;onMigrate?:(id:string)=>void;
}) {
  const dialog=useRef<HTMLDialogElement>(null);
  const [config,setConfig]=useState(data.configuration);
  const [busy,setBusy]=useState(false);
  const [feedback,setFeedback]=useState('');
  const [error,setError]=useState('');
  const [listing,setListing]=useState<{projectId:string;contents:SpaceFileRead}>();
  const [moving,setMoving]=useState<SpaceFile>();
  const [destination,setDestination]=useState('');
  const pending=coreClient.uncertainCommands().filter(command=>command.owner===spaceOperation);
  useEffect(()=>{if(!dialog.current?.open)dialog.current?.showModal();},[]);
  async function perform(action:()=>Promise<string>) {
    if(busy)return;
    setBusy(true);setError('');setFeedback('');
    try {setFeedback(await action());onRefresh?.();}
    catch(reason){setError(reason instanceof Error?reason.message:String(reason));}
    finally{setBusy(false);}
  }
  async function readFiles(projectId:string) {
    const contents=await coreClient.request<SpaceFileRead>('v1/workspace-space-files?'+new URLSearchParams({project_id:projectId}));
    setListing({projectId,contents});
  }
  return <dialog className="wd-chat-new" ref={dialog} aria-label="本地空间" onClose={onClose}>
    <form onSubmit={event=>{
      event.preventDefault();
      if(!pending.length&&!moving)void perform(async()=>{
        await coreClient.command('workspace-location.space-configure',config,undefined,spaceOperation);
        return '空间阈值已保存。';
      });
    }}>
      <header><h2>本地空间</h2><Button type="button" size="icon-sm" variant="ghost" aria-label="关闭本地空间" onClick={onClose}><X/></Button></header>
      <p>临时工作区 {localSpace(data.used_bytes)} / {data.configuration.limit_gib} GiB · {spaceLabels[data.state]}</p>
      {data.volumes.map(volume=><p key={volume.label}>{volume.label} 剩余 {localSpace(volume.free_bytes)} · {volumeLabels[volume.state]}</p>)}
      {data.projects.length>0&&<details open><summary>工作区占用排行</summary>
        <ul>{data.projects.map(project=><li key={project.id}>
          <strong>{project.name}</strong> · {localSpace(project.bytes)}{project.removed?' · 已移出列表':''}
          <div>目录 {localSpace(project.folder_bytes)} · 归档版本和引用 {localSpace(project.asset_bytes)}</div>
          <div title={project.root}>{project.root}</div>
          {!project.removed&&<div className="workspace-location-actions">
            <Button type="button" variant="outline" size="sm" disabled={busy} onClick={()=>void perform(async()=>{
              setMoving(undefined);setDestination('');
              await readFiles(project.id);
              return '';
            })}>查看文件和引用</Button>
            {onMigrate&&<Button type="button" variant="outline" size="sm" onClick={()=>onMigrate(project.id)}>转为正式工作区</Button>}
          </div>}
          {listing?.projectId===project.id&&<div className="workspace-space-listing">
            {!listing.contents.files.length&&<p>没有需要查看的项目文件。</p>}
            {listing.contents.files.map(file=><div key={file.file}>
              <strong>{file.file}</strong> · {localSpace(file.bytes)}
              <p>{file.references.length?'关联记录 · '+file.references.join('、'):file.can_move?
                '移出后减少临时额度占用 '+localSpace(file.reclaimable_bytes):'有在途运行或待核对状态'}</p>
              {file.can_move&&<Button type="button" variant="outline" size="sm" disabled={busy||!!pending.length}
                onClick={()=>{setMoving(file);setDestination('');}}>移出文件</Button>}
            </div>)}
            {moving&&<section aria-label="确认移出文件">
              <p>把「{moving.file}」保存到接收目录并校验后，再释放原位置。同一磁盘只释放临时额度。恢复时将文件复制回上面的工作区相对路径。</p>
              <Directory label="接收目录" value={destination} onChange={setDestination} disabled={busy}/>
              <Button type="button" variant="outline" disabled={busy||!!pending.length||!destination.trim()}
                onClick={()=>void perform(async()=>{
                  const {receipt}=await coreClient.command<{target:string}>('workspace-location.relocate-unused',
                    {project_id:project.id,file:moving.file,directory:destination.trim(),selection:moving.selection,confirm:true},
                    undefined,spaceOperation);
                  setMoving(undefined);
                  await readFiles(project.id);
                  return '已保存副本到 '+receipt.target+'。请查看原位置释放状态。';
                })}>确认移出</Button>
              <Button type="button" variant="ghost" onClick={()=>setMoving(undefined)}>取消</Button>
            </section>}
            {!!listing.contents.moves.length&&<details><summary>已保存的外部副本</summary>
              {listing.contents.moves.map((move,index)=><p key={move.file+':'+index}>
                {move.file} · {move.state==='MOVED'?'原位置已释放':'原位置保留待核对'} · {move.target}
                {move.problem?' · '+move.problem:''}
              </p>)}
            </details>}
          </div>}
        </li>)}</ul>
      </details>}
      <details><summary>其他存储</summary>
        <p>记录数据库 {localSpace(data.records_bytes)}，其中资料空间文件 {localSpace(data.resources_bytes)}，回收站文件 {localSpace(data.trash_bytes)}。</p>
        <p>备份 {localSpace(data.backups_bytes)}。正式目录文件由对应磁盘计量。</p>
      </details>
      <p>安全清理回收已确认退出并可重新生成的输入副本。原稿、交付文件和引用版本由用户保留或转为正式。</p>
      <div className="workspace-location-actions">
        <Button type="button" variant="outline" disabled={busy||!!pending.length} onClick={()=>void perform(async()=>{
          const result=await coreClient.command<{reclaimed_bytes:number}>('workspace-location.reclaim-cache',{},undefined,spaceOperation);
          return result.receipt.reclaimed_bytes ? '已释放 '+localSpace(result.receipt.reclaimed_bytes)+'。' : '当前没有可安全释放的输入副本。';
        })}>安全清理</Button>
        <a href="#settings/storage" onClick={onClose}>本地存储与恢复</a>
      </div>
      <details><summary>调整阈值</summary>
        {(Object.keys(configurationFields) as (keyof SpaceConfiguration)[]).map(key=><label key={key}>
          {configurationFields[key]}（GiB）<input type="number" value={config[key]} min={1} max={4096} required
            onChange={event=>setConfig({...config,[key]:Number(event.target.value)})}/>
        </label>)}
        <Button type="submit" disabled={busy||!!pending.length||!!moving}>保存阈值</Button>
      </details>
      {feedback&&<p role="status">{feedback}</p>}
      {error&&<p role="alert">{error}</p>}
      {pending.map(command=><Button key={command.id} type="button" variant="outline" disabled={busy} onClick={()=>void perform(async()=>{
        const result=await coreClient.receipt(command.id);
        return result.state==='RECORDED'?'已找到原操作回执。':'原操作回执仍待核对。';
      })}>核对原操作 · {command.id.slice(0,8)}</Button>)}
    </form>
  </dialog>;
}

function Directory({value,onChange,disabled,projects=[],label='正式目录'}:{
  value:string;onChange:(directory:string)=>void;disabled:boolean;projects?:Project[];label?:string;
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
    <label>{label}<input required value={value} onChange={event=>onChange(event.target.value)} disabled={disabled} placeholder="输入目录路径或选择目录"/></label>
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
