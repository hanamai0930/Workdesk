import {useEffect,useRef,useState} from 'react';
import {ArrowLeft,ArrowUpRight,FileText,Folder,PanelRight,Upload,X} from 'lucide-react';
import {downloadBlob,FileButton,FileSurface,FileTools,fileBlob,useFileMenu,type FileActions} from '../components/file-actions';
import {fileSize,inlineFileLimit,uploadWorkspaceFile} from '../components/file-transfer';
import {CoreRequestError,coreClient} from '../core/client';
import {canConvertFile} from '../core/document-form';
import {FilePreview,columnName,type Locator,type WorkspaceFilePreview} from './workspace-preview';

export {encodeWorkspaceFile,uploadWorkspaceFile} from '../components/file-transfer';
export {FileObjectContents,FileSourceSelection,type WorkspaceFilePreview} from './workspace-preview';
type Entry={name:string;file:string;directory:boolean;bytes?:number|null};
export type WorkspaceObjectReference=Locator & {file:string;sha256:string;bytes?:number;storage?:'project'|'retained'|'snapshot';
  version?:{id:string;attempt_id:string;tab:'before'|'after'}};
export type FrozenWorkspaceObject=WorkspaceObjectReference & {text:string;snapshot_id?:string};

export function objectReferenceLabel(value:WorkspaceObjectReference) {
  return value.file+' · '+objectReferenceDetail(value);
}

export function objectReferenceDetail(value:WorkspaceObjectReference) {
  switch(value.kind){
    case 'file':return '完整文件';
    case 'delivery':return '已选交付文件';
    case 'text':return `字符 ${value.start+1}–${value.end}`;
    case 'page':return `第 ${value.page} 页`;
    case 'paragraph':return `第 ${value.paragraph} 段`;
    case 'column':return `${value.sheet?value.sheet+' · ':''}${columnName(value.column-1)} 列`;
    case 'region':return `图像选区`;
    case 'time':return `${value.seconds.toFixed(2)} 秒`;
  }
}

export function downloadWorkspaceFile(preview:WorkspaceFilePreview){
  downloadBlob(fileBlob(preview),preview.file);
}

export function previewActions(ref:FileActions['ref'],route:string,preview?:WorkspaceFilePreview):FileActions{
  const sha256=ref.sha256||preview?.sha256||'';
  return {ref:{...ref,sha256},read:async()=>{
    const complete=preview?.data!==undefined||preview?.kind==='text'&&preview.start===undefined;
    const data=complete&&preview?preview:await coreClient.request<WorkspaceFilePreview>(route);
    if(data.file!==ref.file||sha256&&sha256!==data.sha256)throw Error('文件已变化，请重新查看。');
    return fileBlob(data);
  }};
}

export function projectFile(project:string,file:string,preview?:WorkspaceFilePreview){
  return previewActions({source:'project',project,file},'v1/file-inspect?'+new URLSearchParams({project,file,objects:'1'}),preview);
}

export function versionFile(object:FrozenWorkspaceObject,preview?:WorkspaceFilePreview){
  return previewActions({source:'object',id:object.snapshot_id||'',file:object.file,sha256:object.sha256},
    'v1/workspace-object-version?'+new URLSearchParams({id:object.snapshot_id||''}),preview);
}

export function WorkspaceObjectSource({object}:{object:FrozenWorkspaceObject}) {
  const [open,setOpen]=useState(false);
  const file=versionFile(object);
  const label=objectReferenceLabel(object);
  const {show,menu}=useFileMenu(file,open?undefined:element=>element.click());
  if(!object.snapshot_id)return <blockquote><strong>{label}</strong>{object.text&&<p>{object.text}</p>}</blockquote>;
  return <details className="detailbox wd-chat-file-preview" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary onContextMenu={show}>{label} · 查看引用文件</summary>{menu}
    {object.text&&<blockquote>{object.text}</blockquote>}
    {open&&<FileSurface file={file}>
      <FileTools file={file}/>
      <FilePreview fileRef={file.ref} selected={object}/>
    </FileSurface>}
  </details>;
}

const importCommand='resource-space.import-workspace-file';

function ImportWorkspaceFile({project,file}:{project:string;file:WorkspaceFilePreview}) {
  const owner=JSON.stringify([importCommand,project,file.file,file.sha256]);
  const [pending,setPending]=useState(()=>coreClient.uncertainCommands(owner).find(item=>item.owner===owner&&item.kind===importCommand)?.id);
  const [resource,setResource]=useState<string>();
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState('');
  const active=useRef(false);

  async function save() {
    if(active.current)return;
    active.current=true;setBusy(true);setMessage('');
    try{
      const result=pending?await coreClient.receipt(pending):await coreClient.command<{item:{id:string}}>(importCommand,
        {project_id:project,file:file.file,sha256:file.sha256},undefined,owner);
      if(result.receipt?.item?.id){setPending(undefined);setResource(result.receipt.item.id);}
      else setMessage('原另存操作仍待核对。');
    }catch(cause){
      if(cause instanceof CoreRequestError&&cause.unknown)setPending(cause.commandId);
      setMessage(cause instanceof Error?cause.message:'另存副本失败。');
    }finally{active.current=false;setBusy(false);}
  }

  if(resource)return <a className="chip" href={'#resources/item/'+encodeURIComponent(resource)}>查看收藏副本<ArrowUpRight aria-hidden="true"/></a>;
  return <>
    <button type="button" className="chip" disabled={busy} onClick={()=>void save()}>
      {busy?'正在核对副本…':pending?'核对另存回执':'另存副本到收藏'}
    </button>
    {message&&<p role="status">{message}</p>}
  </>;
}

export function WorkspaceFileSidebar({project,initialFolder='',onClose,onReference,onTarget}:{project:string;initialFolder?:string;onClose:()=>void;
  onReference?:(reference:WorkspaceObjectReference)=>void;onTarget?:(file:string,sha256:string)=>void}) {
  const [folder,setFolder]=useState(initialFolder);
  const [file,setFile]=useState('');
  const [entries,setEntries]=useState<Entry[]>();
  const [preview,setPreview]=useState<WorkspaceFilePreview>();
  const [error,setError]=useState('');
  const [revision,reload]=useState(0);
  const transfer=useRef<AbortController|null>(null);
  const [uploading,setUploading]=useState<{name:string;loaded:number;total:number}>();
  useEffect(()=>()=>transfer.current?.abort(),[]);
  useEffect(()=>{
    if(file)return;
    const controller=new AbortController();
    const signal=controller.signal;
    setError('');setEntries(undefined);
    const route='v1/work-files?'+new URLSearchParams({project,folder});
    void coreClient.request<{files:Entry[]}>(route,{signal})
      .then(result=>{if(!signal.aborted)setEntries(result.files);})
      .catch(cause=>{if(!signal.aborted)setError(cause instanceof Error?cause.message:'读取文件失败。');});
    return ()=>controller.abort();
  },[project,folder,file,revision]);

  async function upload(local:File) {
    if(transfer.current)return;
    const controller=new AbortController();
    transfer.current=controller;
    const signal=controller.signal;
    setError('');
    try{
      const reply=await uploadWorkspaceFile(project,local,{signal,progress:(loaded,total)=>{
        if(!signal.aborted)setUploading({name:local.name,loaded,total});
      }});
      if(!signal.aborted)open(reply.file);
    }catch(cause){if(!signal.aborted)setError(cause instanceof Error?cause.message:'添加文件失败。');}
    finally{transfer.current=null;setUploading(undefined);}
  }
  function open(path:string) {setFile(path);setPreview(undefined);setError('');}
  const actions=projectFile(project,file,preview);
  function documentTool(payload:Record<string,unknown>) {
    window.dispatchEvent(new CustomEvent('workdesk-document-tools',{detail:{project_id:project,...payload}}));
  }

  const detailHref='#resources/library?'+new URLSearchParams({project_id:project,folder});
  return <aside id="workspace-width-target-inspector" className="sidepanel wd-chat-inspector" aria-label="工作侧栏">
    <header className="panelhead"><PanelRight aria-hidden="true"/><span>工作侧栏</span>
      <button type="button" className="ico" aria-label="关闭工作侧栏" onClick={onClose}><X aria-hidden="true"/></button>
    </header>
    <div className="panelbody">
      <div className="row wd-chat-files-head">
        {file?<button type="button" className="chip" onClick={()=>open('')}><ArrowLeft aria-hidden="true"/>返回文件列表</button>:
          <h3>工作区文件</h3>}
        <a className="chip" href={detailHref}>查看全部<ArrowUpRight aria-hidden="true"/></a>
      </div>
      {!file&&<label className="wd-file-import"><Upload size={16} aria-hidden="true"/>添加本机文件
        <input type="file" aria-label="添加本机文件" disabled={!!uploading} onChange={event=>{
          const chosen=event.currentTarget.files?.[0];event.currentTarget.value='';if(chosen)void upload(chosen);
        }}/></label>}
      {uploading&&<div className="wd-preview-range">
        <span role="status">{uploading.name} · {uploading.loaded===uploading.total?'正在核对导入…':fileSize(uploading.loaded)+' / '+fileSize(uploading.total)}</span>
        <progress aria-label="添加文件进度" value={uploading.loaded} max={uploading.total}/>
        {uploading.loaded<uploading.total&&<button type="button" className="chip" onClick={()=>transfer.current?.abort()}>取消导入</button>}
      </div>}
      {!file&&folder&&<button type="button" className="chip" disabled={!!uploading} onClick={()=>setFolder(folder.split('/').slice(0,-1).join('/'))}>
        <ArrowLeft aria-hidden="true"/>上一级
      </button>}
      {error?<p role="alert">{error} <button type="button" className="chip" onClick={()=>reload(value=>value+1)}>重新读取</button></p>:
        file?<FileSurface file={actions} className="detailbox wd-chat-file-preview">
          <h3>{file}</h3>
          <div className="tabline">
            <FileTools file={actions}/>
            {preview?.kind==='pdf'&&<button type="button" className="chip" onClick={()=>documentTool({merge_pdf:file})}>合并 PDF</button>}
            {preview&&canConvertFile(file)&&<button type="button" className="chip" onClick={()=>documentTool({convert_file:{file,sha256:preview.sha256}})}>转换文件格式</button>}
            {preview&&onTarget&&<button type="button" className="chip" onClick={()=>onTarget(file,preview.sha256)}>作为 Work 编辑目标</button>}
            <a className="chip" href={'#resources/library?'+new URLSearchParams({project_id:project,file})}>在资料库中查看<ArrowUpRight aria-hidden="true"/></a>
            {preview&&(preview.bytes||0)<=inlineFileLimit&&<ImportWorkspaceFile key={preview.sha256} project={project} file={preview}/>}
          </div>
          <FilePreview fileRef={{source:'project',project,file}} onPreview={setPreview}
            onReference={preview&&onReference?locator=>onReference({...locator,file,sha256:preview.sha256}):undefined}/>
        </FileSurface>:
          entries?<div className="wd-chat-files-list" inert={!!uploading}>
            {entries.length?entries.map(entry=>entry.directory?
              <button type="button" className="chip" key={entry.file} onClick={()=>setFolder(entry.file)}><Folder aria-hidden="true"/>{entry.name}</button>:
              <FileButton className="chip" key={entry.file} file={projectFile(project,entry.file)} open={()=>open(entry.file)}>
                <FileText aria-hidden="true"/><span>{entry.name}</span>{entry.bytes!=null&&<small>{fileSize(entry.bytes)}</small>}
              </FileButton>):<p>这个文件夹没有可浏览的文件。</p>}
          </div>:<p role="status">正在读取工作区文件…</p>}
    </div>
  </aside>;
}
