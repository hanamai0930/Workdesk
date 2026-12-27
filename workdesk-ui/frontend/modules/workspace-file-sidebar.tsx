import {lazy,Suspense,useEffect,useRef,useState,type PointerEvent} from 'react';
import {ArrowLeft,ArrowUpRight,FileText,Folder,PanelRight,Upload,X} from 'lucide-react';
import {ImageViewport} from '../components/image-viewport';
import {downloadBlob,FileButton,FileSurface,FileTools,fileBlob,useFileMenu,type FileActions} from '../components/file-actions';
import {SafeMarkdown} from '../components/safe-markdown';
import {CoreRequestError,coreClient} from '../core/client';
import {canConvertFile} from '../core/document-form';
import {isMarkdownPath} from './workspace-chat-data';

type Entry={name:string;file:string;directory:boolean};
export async function encodeWorkspaceFile(local:File){
  if(!local.size||local.size>8*1024*1024)throw Error('请选择 1 字节至 8 MB 的文件。');
  const data=await new Promise<string>((resolve,reject)=>{
    const reader=new FileReader();
    reader.onload=()=>resolve(String(reader.result).split(',')[1]);
    reader.onerror=reader.onabort=()=>reject(Error('无法读取「'+local.name+'」，请移除后重新选择。'));
    reader.readAsDataURL(local);
  });
  return {name:local.name,data};
}
export async function uploadWorkspaceFile(project:string,local:File){
  const reply=await coreClient.command<{file:string;sha256:string;bytes:number}>('work.upload',{project_id:project,...await encodeWorkspaceFile(local)});
  if(typeof reply.receipt?.file!=='string')throw Error('已提交文件，请在文件列表核对上传回执。');
  return reply.receipt;
}
export type WorkspaceFilePreview={file:string;kind:string;sha256:string;content?:string;image?:string;mime?:string;data?:string;
  paragraphs?:string[];sheets?:string[];sheet?:string;columns?:number;rows?:string[][]};
type Region={x:number;y:number;width:number;height:number};
type Locator={kind:'file';folder?:string}|{kind:'delivery'}|{kind:'text';start:number;end:number}|{kind:'page';page:number}|{kind:'paragraph';paragraph:number}|
  {kind:'column';sheet:string;column:number}|({kind:'region'}&Region)|{kind:'time';seconds:number};
export type WorkspaceObjectReference=Locator & {file:string;sha256:string;version?:{id:string;attempt_id:string;tab:'before'|'after'}};
export type FrozenWorkspaceObject=WorkspaceObjectReference & {text:string;snapshot_id?:string};
const PdfPreview=lazy(async()=>({default:(await import('./document-preview')).PdfPreview}));

const columnName=(index:number)=>index<26?String.fromCharCode(65+index):'A'+String.fromCharCode(65+index-26);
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

export function FileSourceSelection({content,onSelect}:{content:string;onSelect:(start:number,end:number)=>void}) {
  const root=useRef<HTMLPreElement>(null);
  const [range,setRange]=useState<[number,number]>();
  const selectionError=range&&range[1]-range[0]>4000;
  useEffect(()=>{
    function read(){
      const selection=getSelection(),node=root.current?.firstChild;
      if(!selection?.rangeCount||!node)return;
      const selected=selection.getRangeAt(0);
      if(selected.startContainer!==node||selected.endContainer!==node)return;
      if(selected.collapsed){setRange(undefined);return;}
      const start=[...content.slice(0,selected.startOffset)].length;
      const end=start+[...content.slice(selected.startOffset,selected.endOffset)].length;
      setRange([start,end]);
    }
    document.addEventListener('selectionchange',read);
    return ()=>document.removeEventListener('selectionchange',read);
  },[content]);
  return <>
    <pre ref={root} tabIndex={0} aria-label="文件原文">{content}</pre>
    {range&&<button type="button" className="chip" disabled={!!selectionError} onClick={()=>onSelect(...range)}>引用选中文本</button>}
    {selectionError&&<p role="status">一次可引用最多 4000 个字符。</p>}
  </>;
}

function ImageRegion({source,name,onSelect,fixed}:{source:string;name:string;onSelect?:(region:Region)=>void;fixed?:Region}) {
  const origin=useRef<{x:number;y:number}|null>(null);
  const [region,setRegion]=useState<Region|undefined>(fixed);
  const [drawing,setDrawing]=useState(false);
  function point(event:PointerEvent<HTMLImageElement>) {
    const bounds=event.currentTarget.getBoundingClientRect();
    const within=(value:number)=>Math.max(0,Math.min(value,1));
    return {x:within((event.clientX-bounds.x)/bounds.width),y:within((event.clientY-bounds.y)/bounds.height)};
  }
  function update(event:PointerEvent<HTMLImageElement>) {
    if(!origin.current)return;
    const start=origin.current,end=point(event);
    const value={x:Math.min(start.x,end.x),y:Math.min(start.y,end.y),width:Math.abs(start.x-end.x),height:Math.abs(start.y-end.y)};
    setRegion(value);
  }
  return <>
    {onSelect&&<button type="button" className="chip" aria-pressed={drawing} onClick={()=>{setDrawing(!drawing);setRegion(undefined);}}>框选图像区域</button>}
    {!drawing&&!region?<div className="wd-panel-image"><ImageViewport src={source} name={name}/></div>:
    <div className="wd-image-region" data-drawing={drawing}>
      <img src={source} alt={name} draggable={false}
        onPointerDown={event=>{if(drawing&&event.button===0){origin.current=point(event);event.currentTarget.setPointerCapture(event.pointerId);update(event);}}}
        onPointerMove={update} onPointerUp={event=>{update(event);origin.current=null;}}
        onPointerCancel={()=>{origin.current=null;setRegion(undefined);}}/>
      {region&&<span aria-hidden="true" style={{left:100*region.x+'%',top:100*region.y+'%',width:100*region.width+'%',height:100*region.height+'%'}}/>}
    </div>}
    {onSelect&&region&&region.width>0&&region.height>0&&<button type="button" className="chip" onClick={()=>onSelect?.(region)}>引用图像选区</button>}
  </>;
}

function MediaObject({preview,onSelect,initialTime}:{preview:WorkspaceFilePreview;onSelect?:(seconds:number)=>void;initialTime?:number}) {
  const media=useRef<HTMLMediaElement>(null);
  const [source,setSource]=useState('');
  useEffect(()=>{
    if(!preview.data)return;
    const bytes=Uint8Array.from(atob(preview.data),char=>char.charCodeAt(0));
    const url=URL.createObjectURL(new Blob([bytes],{type:preview.mime}));
    setSource(url);
    return ()=>URL.revokeObjectURL(url);
  },[preview.data,preview.mime]);
  const binding={controls:true,preload:'metadata' as const,src:source,ref:(element:HTMLMediaElement|null)=>{media.current=element;},
    onLoadedMetadata:()=>{if(media.current&&initialTime!==undefined)media.current.currentTime=Math.min(initialTime,media.current.duration);}};
  return <>
    {source&&(preview.mime?.startsWith('audio/')?<audio {...binding}/>:<video {...binding}/>)}
    {onSelect&&<button type="button" className="chip" onClick={()=>{if(media.current?.readyState)onSelect(media.current.currentTime);}}>引用当前播放位置</button>}
  </>;
}

export function FileObjectContents({preview,onReference,onSheet,selected}:{preview:WorkspaceFilePreview;
  onReference?:(locator:Locator)=>void;onSheet?:(sheet:string)=>void;selected?:Locator}) {
  const [source,setSource]=useState(selected?.kind==='text');
  function select(locator:Locator){onReference?.(locator);}
  return <>
    {preview.kind==='text'&&<>
      {isMarkdownPath(preview.file)&&<button type="button" className="chip" onClick={()=>setSource(!source)}>{source?'查看排版':'选择原文'}</button>}
      {isMarkdownPath(preview.file)&&!source?<SafeMarkdown text={preview.content||''}/>:
        onReference?<FileSourceSelection key={preview.sha256} content={preview.content||''} onSelect={(start,end)=>select({kind:'text',start,end})}/>:
          selected?.kind==='text'?<MarkedText content={preview.content||''} start={selected.start} end={selected.end}/>:<pre>{preview.content}</pre>}
    </>}
    {preview.kind==='image'&&preview.image&&<ImageRegion source={preview.image} name={preview.file} fixed={selected?.kind==='region'?selected:undefined}
      onSelect={onReference?region=>select({kind:'region',...region}):undefined}/>}
    {preview.kind==='pdf'&&preview.data&&<Suspense fallback={<p role="status">正在打开 PDF…</p>}>
      <PdfPreview source={preview.data} name={preview.file} initialPage={selected?.kind==='page'?selected.page:undefined} onReferencePage={onReference?page=>select({kind:'page',page}):undefined}/>
    </Suspense>}
    {preview.kind==='docx'&&<div aria-label="Word 正文段落">{preview.paragraphs?.map((paragraph,i)=><div className="wd-object-paragraph" data-selected={selected?.kind==='paragraph'&&selected.paragraph===i+1} key={i}>
      <p>{paragraph||'（空段落）'}</p>{onReference&&paragraph&&<button type="button" className="chip" onClick={()=>select({kind:'paragraph',paragraph:i+1})}>引用第 {i+1} 段</button>}
    </div>)}</div>}
    {preview.kind==='table'&&<>
      {!!preview.sheets?.[0]&&<label>工作表<select value={preview.sheet} onChange={event=>onSheet?.(event.target.value)}>
        {preview.sheets.map(name=><option value={name} key={name}>{name}</option>)}
      </select></label>}
      <div className="wd-object-table"><table><thead><tr>{Array.from({length:preview.columns||0},(_,index)=><th key={index} scope="col" data-selected={selected?.kind==='column'&&selected.column===index+1}>
        {onReference?<button type="button" className="chip" aria-label={'引用 '+columnName(index)+' 列'} onClick={()=>select({kind:'column',sheet:preview.sheet||'',column:index+1})}>{columnName(index)}</button>:columnName(index)}
      </th>)}</tr></thead><tbody>{preview.rows?.map((row,index)=><tr key={index}>{row.map((cell,i)=><td key={i} data-selected={selected?.kind==='column'&&selected.column===i+1}>{cell}</td>)}</tr>)}</tbody></table></div>
    </>}
    {preview.kind==='media'&&<MediaObject preview={preview} initialTime={selected?.kind==='time'?selected.seconds:undefined} onSelect={onReference?seconds=>select({kind:'time',seconds}):undefined}/>}
    {preview.kind==='binary'&&<p>此格式暂时无法预览。右键可在资源管理器中显示，或另存副本。</p>}
  </>;
}

function MarkedText({content,start,end}:{content:string;start:number;end:number}) {
  const points=[...content];
  return <pre>{points.slice(0,start).join('')}<mark>{points.slice(start,end).join('')}</mark>{points.slice(end).join('')}</pre>;
}

export function downloadWorkspaceFile(preview:WorkspaceFilePreview){
  downloadBlob(fileBlob(preview),preview.file);
}

export function previewActions(ref:FileActions['ref'],route:string,preview?:WorkspaceFilePreview):FileActions{
  return {ref:{...ref,sha256:preview?.sha256||ref.sha256||''},read:async()=>{
    const data=preview||await coreClient.request<WorkspaceFilePreview>(route);
    if(data.file!==ref.file||ref.sha256&&ref.sha256!==data.sha256)throw Error('文件已变化，请重新查看。');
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

export function useObjectPreview(object:FrozenWorkspaceObject,open:boolean){
  const [sheet,setSheet]=useState(object.kind==='column'?object.sheet:undefined);
  const [preview,setPreview]=useState<WorkspaceFilePreview>();
  const [error,setError]=useState('');
  useEffect(()=>{
    if(!open||!object.snapshot_id)return;
    const ctl=new AbortController();
    setPreview(undefined);setError('');
    const params=new URLSearchParams({id:object.snapshot_id,...(sheet?{sheet}:{})});
    coreClient.request<WorkspaceFilePreview>('v1/workspace-object-version?'+params,{signal:ctl.signal})
      .then(value=>{if(ctl.signal.aborted)return;
        if(value.sha256!==object.sha256||value.file!==object.file)throw Error('原文件已变化，请重新引用。');
        setPreview(value);
      }).catch(cause=>{if(!ctl.signal.aborted)setError(cause.message);});
    return ()=>ctl.abort();
  },[object.snapshot_id,object.file,object.sha256,sheet,open]);
  return {file:versionFile(object,preview),preview,error,setSheet};
}

export function WorkspaceObjectSource({object}:{object:FrozenWorkspaceObject}) {
  const [open,setOpen]=useState(false);
  const {file,preview,error,setSheet}=useObjectPreview(object,open);
  const label=objectReferenceLabel(object);
  const {show,menu}=useFileMenu(file,open?undefined:element=>element.click());
  if(!object.snapshot_id)return <blockquote><strong>{label}</strong>{object.text&&<p>{object.text}</p>}</blockquote>;
  return <details className="detailbox wd-chat-file-preview" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary onContextMenu={show}>{label} · 查看引用文件</summary>{menu}
    {object.text&&<blockquote>{object.text}</blockquote>}
    {error?<p role="alert">{error}</p>:open&&(!preview?<p role="status">正在读取引用文件…</p>:<>
      <FileSurface file={file}>
        <FileTools file={file}/>
        <FileObjectContents preview={preview} onSheet={setSheet} selected={object}/>
      </FileSurface>
    </>)}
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
  const [sheet,setSheet]=useState<string>();
  const [uploading,setUploading]=useState(false);
  useEffect(()=>{
    const controller=new AbortController();
    const signal=controller.signal;
    setError('');setEntries(undefined);setPreview(undefined);
    const route=file?'file-inspect?'+new URLSearchParams({project,file,objects:'1',...(sheet!==undefined?{sheet}:{})}):'work-files?'+new URLSearchParams({project,folder});
    const request=file
      ? coreClient.request<WorkspaceFilePreview>('v1/'+route,{signal}).then(result=>{if(!signal.aborted)setPreview(result);})
      : coreClient.request<{files:Entry[]}>('v1/'+route,{signal}).then(result=>{if(!signal.aborted)setEntries(result.files);});
    void request.catch(cause=>{if(!signal.aborted)setError(cause instanceof Error?cause.message:'读取文件失败。');});
    return ()=>controller.abort();
  },[project,folder,file,revision,sheet]);

  async function upload(local:File) {
    setUploading(true);setError('');
    try{
      open((await uploadWorkspaceFile(project,local)).file);
    }catch(error){setError(error instanceof Error?error.message:'添加文件失败。');}
    finally{setUploading(false);}
  }
  function open(path:string) {setFile(path);setSheet(undefined);}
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
        <input type="file" aria-label="添加本机文件" disabled={uploading} onChange={event=>{
          const chosen=event.currentTarget.files?.[0];event.currentTarget.value='';if(chosen)void upload(chosen);
        }}/></label>}
      {!file&&folder&&<button type="button" className="chip" onClick={()=>setFolder(folder.split('/').slice(0,-1).join('/'))}>
        <ArrowLeft aria-hidden="true"/>上一级
      </button>}
      {error?<p role="alert">{error} <button type="button" className="chip" onClick={()=>reload(value=>value+1)}>重新读取</button></p>:
        file?(preview?<FileSurface file={actions} className="detailbox wd-chat-file-preview">
          <h3>{preview.file}</h3>
          <div className="tabline">
            <FileTools file={actions}/>
            {preview.kind==='pdf'&&<button type="button" className="chip" onClick={()=>documentTool({merge_pdf:preview.file})}>合并 PDF</button>}
            {canConvertFile(preview.file)&&<button type="button" className="chip" onClick={()=>documentTool({convert_file:{file:preview.file,sha256:preview.sha256}})}>转换文件格式</button>}
            {onTarget&&<button type="button" className="chip" onClick={()=>onTarget(preview.file,preview.sha256)}>作为 Work 编辑目标</button>}
            {preview.file===file&&<>
              <a className="chip" href={'#resources/library?'+new URLSearchParams({project_id:project,file})}>在资料库中查看<ArrowUpRight aria-hidden="true"/></a>
              <ImportWorkspaceFile key={JSON.stringify([project,preview.file,preview.sha256])} project={project} file={preview}/>
            </>}
          </div>
          <FileObjectContents key={preview.sha256} preview={preview} onSheet={setSheet}
            onReference={onReference?locator=>onReference({...locator,file:preview.file,sha256:preview.sha256}):undefined}/>
        </FileSurface>:<p role="status">正在读取文件…</p>):
          entries?<div className="wd-chat-files-list">
            {entries.length?entries.map(entry=>entry.directory?
              <button type="button" className="chip" key={entry.file} onClick={()=>setFolder(entry.file)}><Folder aria-hidden="true"/>{entry.name}</button>:
              <FileButton className="chip" key={entry.file} file={projectFile(project,entry.file)} open={()=>open(entry.file)}>
                <FileText aria-hidden="true"/>{entry.name}
              </FileButton>):<p>这个文件夹没有可浏览的文件。</p>}
          </div>:<p role="status">正在读取工作区文件…</p>}
    </div>
  </aside>;
}
