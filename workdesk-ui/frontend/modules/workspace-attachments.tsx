import {useEffect,useRef,useState} from 'react';
import {createPortal} from 'react-dom';
import {ChevronDown,ChevronLeft,ChevronRight,File as GenericFile,FileArchive,FileAudio,FileCode,FileImage,
  FileSpreadsheet,FileText,FileVideo,Folder,Maximize2,Presentation,X} from 'lucide-react';
import {FileSurface,FileTools,useFileMenu} from '../components/file-actions';
import {fileSize,inlineFileLimit} from '../components/file-transfer';
import {isOutputImage} from '../components/output-images';
import {coreClient} from '../core/client';
import {FilePreview} from './workspace-preview';
import {objectReferenceDetail,versionFile,
  type FrozenWorkspaceObject as Reference,type WorkspaceFilePreview,type WorkspaceObjectReference} from './workspace-file-sidebar';
import './workspace-attachments.css';

const basename=(file:string)=>file.split('/').at(-1)||file;
const displayPath=(file:string)=>file.replace(/^workdesk-inputs\/[^/]+\//,'');
const storageLabel=(item:WorkspaceObjectReference)=>item.storage==='project'?'引用原件 · 仅保存在项目原位置':
  item.storage==='retained'?'已保留此版 · 不含在常规备份中':item.storage==='snapshot'?'已保留此版':'';
const metadata=(item:WorkspaceObjectReference)=>[item.bytes!=null&&fileSize(item.bytes),storageLabel(item)].filter(Boolean).join(' · ');
const formats=[
  [/\.(docx?|odt|rtf)$/i,FileText,'Word 文档','word'],
  [/\.pdf$/i,FileText,'PDF 文档','pdf'],
  [/\.(xlsx?|csv|tsv|ods)$/i,FileSpreadsheet,'电子表格','sheet'],
  [/\.(pptx?|odp)$/i,Presentation,'演示文稿','slides'],
  [/\.(md|markdown|txt|log)$/i,FileText,'文本文档','text'],
  [/\.(zip|rar|7z|tar|gz)$/i,FileArchive,'压缩文件','archive'],
  [/\.(py|css|[jt]sx?|json|html?|xml|go|rs|c|cpp|java|sh|sql)$/i,FileCode,'代码','code'],
  [/\.(wav|flac|mp3|m4a|ogg)$/i,FileAudio,'音频','audio'],
  [/\.(mp4|mov|webm|mkv)$/i,FileVideo,'视频','video'],
] as const;
function fileType(name:string){
  if(isOutputImage(name))return {Icon:FileImage,label:'图片',tone:'photo'};
  if(/\.(svg|avif|bmp|tiff?)$/i.test(name))return {Icon:FileImage,label:'图片',tone:'file'};
  const format=formats.find(([pattern])=>pattern.test(name));
  return format?{Icon:format[1],label:format[2],tone:format[3]}:{Icon:GenericFile,label:'文件',tone:'file'};
}

export function DraftFileBadge({name,local}:{name:string;local?:File}){
  const canvas=useRef<HTMLCanvasElement>(null);
  const [shown,setShown]=useState<File>();
  const {Icon,tone}=fileType(name);
  useEffect(()=>{
    if(!local||local.size>inlineFileLimit||!isOutputImage(local.name)||!window.createImageBitmap)return;
    let cancelled=false;
    // A small local bitmap stays in the draft. No upload or persistent URL is needed.
    createImageBitmap(local,{resizeWidth:96,resizeQuality:'medium'}).then(bitmap=>{
      try{
        const ctx=canvas.current?.getContext('2d');
        if(cancelled||!ctx)return;
        const edge=Math.min(bitmap.width,bitmap.height);
        ctx.drawImage(bitmap,(bitmap.width-edge)/2,(bitmap.height-edge)/2,edge,edge,0,0,72,72);
        setShown(local);
      }finally{bitmap.close();}
    }).catch(()=>{/* Keep the file type when the browser cannot decode a thumbnail. */});
    return ()=>{cancelled=true;};
  },[local]);
  return <span className="wd-file-badge" data-tone={tone} aria-hidden="true">
    {local&&tone==='photo'&&<canvas ref={canvas} width="72" height="72" hidden={shown!==local}/>}
    {(!local||shown!==local)&&<Icon/>}
  </span>;
}

// Truncate only the leading span so the last part (often a revision number) and extension stay readable.
type DraftFileNameProps={name:string}&({object:WorkspaceObjectReference;local?:never}|{local:string;object?:never});
export function DraftFileName({name,object,local}:DraftFileNameProps){
  const ext=name.match(/\.[a-z0-9_-]{1,10}$/i)?.[0]||'';
  const stem=Array.from(name.slice(0,name.length-ext.length));
  const split=stem.length-Math.min(4,Math.floor(stem.length/2));
  const origin=object?.version?(object.version.tab==='before'?'原文件':'交付文件'):
    object?.kind==='delivery'?'交付文件':'项目文件';
  const source=object?[origin,object.file!==name&&object.file,object.kind!=='delivery'&&objectReferenceDetail(object),
    object.storage==='project'?'引用原件':object.storage==='snapshot'?'发送时保留此版':'',object.sha256.slice(0,8)].filter(Boolean).join(' · '):local;
  return <details className="wd-draft-name">
    <summary title={name+' · '+source} aria-label={'文件信息 '+name}>
      <span className="wd-draft-label"><span className="cut">{stem.slice(0,split).join('')}</span><span>{stem.slice(split).join('')+ext}</span></span>
      <ChevronDown aria-hidden="true"/>
    </summary>
    <div>{source}</div>
  </details>;
}

function SnapshotThumbnail({object}:{object:Reference}){
  const box=useRef<HTMLSpanElement>(null);
  const [src,setSrc]=useState('');
  const [failed,setFailed]=useState(false);
  const {snapshot_id:id,file,sha256}=object;
  useEffect(()=>{
    if(!id||!box.current)return;
    const controller=new AbortController();
    const observer=new IntersectionObserver(entries=>{
      if(!entries.some(e=>e.isIntersecting)||controller.signal.aborted)return;
      observer.disconnect();
      const params=new URLSearchParams({id,thumbnail:'1'});
      coreClient.request<WorkspaceFilePreview>('v1/workspace-object-version?'+params,{signal:controller.signal})
        .then(value=>{
          if(controller.signal.aborted)return;
          if(value.file!==file||value.sha256!==sha256||value.kind!=='image'||!value.image)throw Error();
          setSrc(value.image);
        }).catch(()=>{if(!controller.signal.aborted)setFailed(true);});
    },{rootMargin:'160px 0px'});
    observer.observe(box.current);
    return ()=>{observer.disconnect();controller.abort();};
  },[id,file,sha256]);
  return <span className="wd-ref-picture" ref={box}>
    {src&&!failed?<img src={src} alt={basename(file)} decoding="async" onError={()=>setFailed(true)}/>:
      <><FileImage aria-hidden="true"/>{failed&&<small>缩略图不可用</small>}</>}
    <Maximize2 className="wd-ref-zoom" aria-hidden="true"/>
  </span>;
}

type Open=(object:Reference,trigger:HTMLElement)=>void;
function ReferenceTile({object,open,folder}:{object:Reference;open:Open;folder?:string}){
  const {file,kind}=object;
  const {Icon,label,tone}=fileType(file);
  const name=basename(file);
  const photo=tone==='photo'&&(object.bytes??0)<=inlineFileLimit;
  const detail=kind==='file'?label:objectReferenceDetail(object);
  const relative=folder?file.slice(folder.length+1):displayPath(file);
  const title=[relative,detail,metadata(object),object.sha256&&'SHA-256 '+object.sha256.slice(0,8)].filter(Boolean).join(' · ');
  const {show,menu}=useFileMenu(versionFile(object),element=>open(object,element));
  if(!object.snapshot_id)return <blockquote><strong>{title}</strong>{object.text&&<div>{object.text}</div>}</blockquote>;
  return <>
    <button type="button" className={photo?'wd-ref-photo':'wd-ref-file'} aria-haspopup="dialog" title={title}
      aria-label={(photo?'预览图片 ':'查看文件 ')+relative+(kind==='file'?'':' · '+detail)}
      onClick={event=>open(object,event.currentTarget)} onContextMenu={show}>
      {photo?<><SnapshotThumbnail object={object}/><span className="cut">{name}{kind==='region'?' · 选区':''}</span></>:
        <><span className="wd-file-badge" data-tone={tone}><Icon aria-hidden="true"/></span>
          <span className="wd-ref-label"><strong className="cut">{name}</strong>
            <small className="cut">{metadata(object)||(folder&&relative!==name?relative:detail)}</small></span></>}
    </button>{menu}
  </>;
}

function VersionPanel({object,close}:{object:Reference;close:()=>void}){
  const file=versionFile(object);
  return <>
    <header>
      <div className="wd-ref-label" title={displayPath(object.file)}>
        <strong className="cut">{basename(object.file)}</strong>
        <small className="cut" title={metadata(object)}>{[object.kind==='file'?'引用文件':objectReferenceDetail(object),metadata(object)].filter(Boolean).join(' · ')}</small>
      </div>
      <FileTools file={file}/>
      <button type="button" aria-label="关闭预览" onClick={close}><X/></button>
    </header>
    <div className="wd-ref-content">
      {object.text&&<blockquote>{object.text}</blockquote>}
      <FileSurface file={file}><FilePreview fileRef={file.ref} selected={object}/></FileSurface>
    </div>
  </>;
}

function ReferenceViewer({object,images,select,dismiss}:{object:Reference;images:Reference[];select:(object:Reference)=>void;dismiss:()=>void}){
  const dialog=useRef<HTMLDialogElement>(null);
  useEffect(()=>{dialog.current?.showModal();},[]);
  const index=images.indexOf(object);
  const gallery=index>=0&&images.length>1;
  function step(delta:number){select(images[(index+delta+images.length)%images.length]);}
  return <dialog ref={dialog} className="wd-reference-viewer wd-chat-file-preview" aria-label={'引用文件 '+basename(object.file)}
    onClose={dismiss} onKeyDown={event=>{
      if(!gallery||event.defaultPrevented||event.target instanceof HTMLInputElement)return;
      if(event.key==='ArrowLeft'||event.key==='ArrowRight'){event.preventDefault();step(event.key==='ArrowLeft'?-1:1);}
    }}>
    <VersionPanel key={object.snapshot_id+':'+index} object={object} close={()=>dialog.current?.close()}/>
    {gallery&&<footer>
      <button type="button" aria-label="上一张" onClick={()=>step(-1)}><ChevronLeft/></button>
      <span aria-live="polite">{index+1} / {images.length}</span>
      <button type="button" aria-label="下一张" onClick={()=>step(1)}><ChevronRight/></button>
    </footer>}
  </dialog>;
}

// Only group an explicit folder selection. A shared parent alone is not a folder reference.
function groupReferences(objects:Reference[]){
  const items:(Reference|{directory:string;files:Reference[]})[]=[];
  const folders=new Map<string,Reference[]>();
  for(const object of objects){
    if(object.kind!=='file'||!object.folder){items.push(object);continue;}
    let files=folders.get(object.folder);
    if(!files){
      files=[];
      folders.set(object.folder,files);
      items.push({directory:object.folder,files});
    }
    files.push(object);
  }
  return items;
}

export function ChatAttachments({objects}:{objects:Reference[]}){
  const [view,setView]=useState<{index:number;host:Element;trigger:HTMLElement}>();
  const open:Open=(object,trigger)=>{
    const host=trigger.closest('.workspace-frame');
    if(host)setView({index:objects.indexOf(object),host,trigger});
  };
  const items=groupReferences(objects);
  const images=objects.filter(object=>object.snapshot_id&&isOutputImage(object.file)&&(object.bytes??0)<=inlineFileLimit);
  const gallery=items.every(item=>!('directory' in item)&&images.includes(item));
  const columns=items.length===1?1:items.length===2||items.length===4?2:3;
  return <div className="wd-references" role="group" aria-label="引用的文件" data-columns={gallery?columns:undefined}>
    {items.map((item,index)=>'directory' in item?
      <details className="wd-ref-folder" key={item.directory}>
        <summary className="wd-ref-file" title={item.directory}>
          <span className="wd-file-badge" data-tone="folder"><Folder aria-hidden="true"/></span>
          <span className="wd-ref-label"><strong className="cut">{basename(item.directory)}</strong>
            <small>{item.files.length} 个文件</small></span>
          <ChevronDown aria-hidden="true"/>
        </summary>
        <div className="wd-ref-children">
          {item.files.map(object=><ReferenceTile key={object.file} object={object} folder={item.directory} open={open}/>)}
        </div>
      </details>:
      <ReferenceTile key={item.snapshot_id+':'+index} object={item} open={open}/>)}
    {view&&objects[view.index]&&createPortal(<ReferenceViewer object={objects[view.index]} images={images}
      select={object=>setView({...view,index:objects.indexOf(object)})}
      dismiss={()=>{setView(undefined);view.trigger.focus({preventScroll:true});}}/>,view.host)}
  </div>;
}
