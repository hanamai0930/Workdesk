import {createContext,useContext,useEffect,useLayoutEffect,useMemo,useRef,useState,type ReactNode} from 'react';
import {Code2,Download,FileText,Globe,Image as ImageIcon,Package,Play,X} from 'lucide-react';
import {coreClient} from '../core/client';
import {FileButton,FileSurface,FileTools,fileBlob,savePack,type FileActions} from '../components/file-actions';
import {fileSize,inlineFileLimit} from '../components/file-transfer';
import {FilePreview} from './workspace-preview';
import type {WorkspaceFilePreview} from './workspace-file-sidebar';
import type {Message} from './workspace-chat-data';
import './workspace-handoff.css';

type FileEntry={file:string;declared?:boolean;sha256:string;bytes:number;inherited?:boolean;preview?:boolean;checking?:boolean;progress?:number;error?:string};
type Listing={version:string;root:string;files:FileEntry[];previews?:FileEntry[];standalone?:boolean};
type Preview=WorkspaceFilePreview & {page_path?:string};
type Index={files:FileEntry[];previews:FileEntry[];mentioned:Set<FileEntry>;lookup:(path:string)=>FileEntry|undefined;scan:(text:string)=>IterableIterator<RegExpMatchArray>};
type Access=Index & {open:(entry:FileEntry)=>void;query:string;standalone?:boolean;refresh:()=>void};
const Context=createContext<Access|null>(null);
export const useHandoff=()=>useContext(Context);
const pictures=/\.(png|jpe?g|webp|gif|svg|bmp|tiff?|avif)$/i;
const sites=/\.html?$/i;
const books=/\.(md|markdown|pdf|docx|csv|xlsx|txt)$/i;
const basename=(file:string)=>file.split('/').at(-1)!;
const slash=(s:string)=>s.replaceAll('\\','/');
const normal=(s:string)=>slash(s).toLowerCase();
const api='v1/workspace-work-handoff?';
const failure=(e:unknown)=>e instanceof Error?e.message:'读取交付文件失败。';
const ready=(entry:FileEntry)=>!entry.checking&&!entry.error&&/^[a-f0-9]{64}$/i.test(entry.sha256);
const info=(entry:FileEntry)=>[entry.file,entry.bytes!=null&&fileSize(entry.bytes),entry.sha256&&'SHA-256 '+entry.sha256.slice(0,8)].filter(Boolean).join(' · ');

function icon(file:string){
  return pictures.test(file)?ImageIcon:sites.test(file)?Globe:books.test(file)?FileText:
    /\.(zip|7z|tar|gz|rar)$/i.test(file)?Package:Code2;
}

// No path from prose is ever passed to the filesystem. All keys resolve back
// to a previously listed, version-bound entry. Reject ambiguous short names.
function index(list:Listing,directory:string,body:string):Index {
  const names=new Map<string,FileEntry|null>();
  const literal=new Set<string>();
  const sample=normal(body);
  const add=(name:string,file:FileEntry)=>{
    const key=normal(name);
    names.set(key,names.has(key)&&names.get(key)!==file?null:file);
    if(sample.includes(key))literal.add(key);
  };
  for(const item of list.files){
    add(item.file,item);
    add('./'+item.file,item);
    if(directory)add(directory+'/'+item.file,item);
    add(list.root+'/'+item.file,item);
    if(!list.standalone)add(basename(item.file),item);
  }
  function lookup(value:string){
    let name=slash(value.trim());
    try{name=decodeURIComponent(name);}catch{return;}
    if(/^file:\/\/\/[a-z]:\//i.test(name))name=name.slice(8);
    if(/^\/[a-z]:\//i.test(name))name=name.slice(1);
    if(!name||name.startsWith('//')||name.split('/').includes('..'))return;
    return names.get(normal(name))||undefined;
  }
  // Match only literal names present in this reply. Avoid matching the tail
  // of an unrelated path, a URL, an email or a longer filename.
  const options=[...literal].filter(k=>names.get(k)).sort((a,b)=>b.length-a.length)
    .map(s=>s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'));
  const pattern=options.length?new RegExp('(?<![a-z0-9_.:/%@?=+~-])(?:'+options.join('|')+')(?![a-z0-9_:/%@?=+~-]|\\.[a-z0-9_])','gi'):null;
  const scan=(text:string)=>slash(text).matchAll(pattern||/(?!)/g);
  const mentioned=new Set<FileEntry>();
  for(const hit of scan(body)){
    const entry=lookup(hit[0]);
    if(entry)mentioned.add(entry);
  }
  // Markdown destinations may have percent-encoded spaces and non-ASCII names.
  for(const hit of body.matchAll(/\]\(<?([^)>\n]+)>?\)/g)){
    const entry=lookup(hit[1]);
    if(entry)mentioned.add(entry);
  }
  return {files:list.files,previews:(list.previews||[]).map(img=>({...img,preview:true})),mentioned,lookup,scan};
}

const pending=new Map<string,Promise<Listing>>();
function requestListing(query:string){
  const existing=pending.get(query);
  if(existing)return existing;
  const result=coreClient.request<Listing>(query).finally(()=>pending.delete(query));
  pending.set(query,result);
  return result;
}

async function load(query:string,entry:FileEntry,signal:AbortSignal,sheet?:string){
  const file=new URLSearchParams({file:entry.file,sha256:entry.sha256,...(entry.preview?{mode:'preview'}:{}),...(sheet===undefined?{}:{sheet})});
  const data=await coreClient.request<Preview>(query+'&'+file,{signal});
  if(data.file!==entry.file||data.sha256!==entry.sha256)throw Error('交付文件已变化。');
  return data;
}

function useFile(entry:FileEntry,data?:Preview):FileActions{
  const {query,files,standalone}=useHandoff()!;
  const identity=Object.fromEntries(new URLSearchParams(query.slice(api.length)));
  return {
    ref:{...identity,file:entry.file,sha256:entry.sha256,source:entry.preview?'preview':'handoff'},
    read:async()=>fileBlob(data||await load(query,entry,new AbortController().signal)),
    bytes:entry.bytes,
    pack:!standalone&&files.length>1&&files.every(ready)?choose=>savePack({...identity,source:'handoff'},choose):undefined
  };
}

export function HandoffLink({entry,children,lead=false,download=false}:{entry:FileEntry;children?:ReactNode;lead?:boolean;download?:boolean}){
  const access=useHandoff();
  const file=useFile(entry);
  const Icon=download?Download:lead&&sites.test(entry.file)?Play:icon(entry.file);
  if(!ready(entry))return <span className="wd-file-unavailable" title={info(entry)}>
    {children||entry.file} · {entry.bytes!=null&&fileSize(entry.bytes)+' · '}
    {entry.checking?'正在校验 '+Math.max(0,Math.min(100,Math.floor(entry.progress||0)))+'%':<>
      {entry.error||'文件版本无法核对'} <button type="button" className="trace" onClick={access?.refresh}>重新取件</button></>}
  </span>;
  return <FileButton role="link" className="wd-file-ref" title={info(entry)} file={file} directDownload={download}
    open={()=>access?.open(entry)}><Icon size={14} aria-hidden="true"/>{children||entry.file}
    {!children&&entry.bytes!=null&&<small> · {fileSize(entry.bytes)}</small>}</FileButton>;
}

function Picture({entry,alt}:{entry:FileEntry;alt?:string}){
  const {query,open}=useHandoff()!;
  const [src,setSrc]=useState('');
  const [problem,setProblem]=useState('');
  const file=useFile(entry);
  useEffect(()=>{
    const ctl=new AbortController();
    setSrc('');setProblem('');
    load(query,entry,ctl.signal).then(data=>{
      if(!data.image)throw Error('无法预览这张图片。');
      if(!ctl.signal.aborted)setSrc(data.image);
    }).catch(e=>{if(!ctl.signal.aborted)setProblem(failure(e));});
    return ()=>ctl.abort();
  },[query,entry.file,entry.sha256,entry.preview]);
  const picture=<FileButton file={file} className="wd-result-picture" data-preview={entry.preview} title={entry.file}
    aria-label={'查看图片 '+entry.file} open={()=>open(entry)}>
    {src&&!problem?<img src={src} alt={alt||entry.file} onError={()=>setProblem('无法预览这张图片。')}/>:<span>{problem||'读取图片…'}</span>}
  </FileButton>;
  if(alt===undefined)return picture;
  return <span className="wd-inline-picture">{picture}
    <span className="wd-picture-caption"><span title={entry.file}>{entry.file}</span><FileTools file={file}/></span>
  </span>;
}

export function ReplyFile({name,alt,download,children}:{name:string;alt?:string;download?:boolean;children?:ReactNode}){
  const access=useHandoff();
  const entry=access?.files.find(f=>f.file===name);
  if(!entry)return <span>{children}</span>;
  // A declared project image already has a thumbnail in the delivery strip.
  if(alt!==undefined&&pictures.test(name)&&(!entry.declared||access?.standalone)&&ready(entry)&&entry.bytes<=inlineFileLimit)
    return <Picture entry={entry} alt={alt}/>;
  return <HandoffLink entry={entry} download={download}>{children}</HandoffLink>;
}

function Links(){
  const {files,previews,mentioned,standalone}=useHandoff()!;
  const [expanded,setExpanded]=useState(false);
  const declared=files.filter(f=>standalone||f.declared);
  const visible=files.filter(f=>!mentioned.has(f)&&(standalone||f.declared||!ready(f)));
  const images=(previews.length?previews:declared.filter(f=>pictures.test(f.file)&&(!standalone||!mentioned.has(f))))
    .filter(f=>ready(f)&&f.bytes<=inlineFileLimit).slice(0,3);
  if(standalone&&!visible.length&&!images.length)return null;
  return <div className="wd-handoff-files" aria-label="本步文件">
    {visible.length>0&&<div className="wd-handoff-row">
      {visible.map(f=><HandoffLink key={f.file} entry={f} lead/>)}
    </div>}
    {images.length>0&&<div className="wd-result-pictures">
      {images.map(file=><Picture key={file.file} entry={file}/>)}
    </div>}
    {!standalone&&(files.length>1||!declared.length)&&<details onToggle={event=>setExpanded(event.currentTarget.open)}>
      <summary>工作目录 · {files.length} 个文件</summary>
      {expanded&&<div className="wd-handoff-list">{files.map(entry=><HandoffLink key={entry.file} entry={entry}/>)}</div>}
    </details>}
  </div>;
}

function Viewer({entry,onClose}:{entry:FileEntry;onClose:()=>void}){
  const {query,standalone}=useHandoff()!;
  const dialog=useRef<HTMLDialogElement>(null);
  const [page,setPage]=useState('');
  const [showPage,setShowPage]=useState(false);
  useLayoutEffect(()=>{
    const box=dialog.current!;
    box.showModal();
    return ()=>box.close();
  },[]);
  useEffect(()=>{
    // Only a registered handoff page can offer the sandboxed HTML view.
    // Do not execute the page as a side effect of inspecting its source.
    if(standalone||!sites.test(entry.file)||entry.bytes>inlineFileLimit)return;
    const ctl=new AbortController();
    load(query,entry,ctl.signal).then(value=>{
      if(!ctl.signal.aborted&&value.page_path?.startsWith('/handoff-preview/'))setPage(value.page_path);
    }).catch(()=>{/* Source and file actions remain available independently. */});
    return ()=>ctl.abort();
  },[query,entry,standalone]);
  const file=useFile(entry);
  const Icon=icon(entry.file);
  return <dialog className="wd-result-viewer" ref={dialog} aria-label={'预览 '+entry.file}
    onCancel={e=>{e.preventDefault();onClose();}} onClick={e=>{if(e.target===dialog.current)onClose();}}>
    <header><Icon aria-hidden="true" size={17}/><strong title={info(entry)}>{entry.file}</strong>
      {entry.bytes!=null&&<small>{fileSize(entry.bytes)}</small>}
      {page&&<button className="trace" type="button" onClick={()=>setShowPage(!showPage)}>{showPage?'查看源码':'预览网页'}</button>}
      <FileTools file={file}/>
      <button className="ico" type="button" onClick={onClose} aria-label="关闭文件预览"><X/></button>
    </header>
    <FileSurface file={file} className={'wd-chat-file-preview wd-result-contents'+(page&&showPage?' wd-result-web':'')}>
      {page&&showPage?
        <iframe title={'网页预览 '+entry.file} sandbox="allow-scripts" referrerPolicy="no-referrer" src={page}/>:
        <FilePreview fileRef={file.ref}/>}
    </FileSurface>
  </dialog>;
}

export function Handoff({message,children}:{message:Message;children:ReactNode}){
  const version=message.chat_files_version||message.handoff!.version!;
  const directory=message.handoff?.directory||'';
  const {chat_id,channel}=message.location!;
  const query=api+new URLSearchParams({chat_id,channel,reply_id:message.id,version});
  const marker=useRef<HTMLDivElement>(null);
  const [result,setResult]=useState<Listing>();
  const [entry,open]=useState<FileEntry>();
  const [error,setError]=useState('');
  const [attempt,retry]=useState(0);
  useEffect(()=>{
    let live=true,visible=false,busy=false,finished=false,delay=850;
    let timer:number|undefined;
    function refresh(){
      if(!live||!visible||busy||finished)return;
      busy=true;
      requestListing(query).then(value=>{
        if(value.version!==version)throw Error('文件列表与交付文件不符。');
        if(value.standalone&&!value.files.length)throw Error('原回复中的文件已变化或无法读取。');
        if(!live)return;
        setResult(value);
        if(value.files.some(file=>file.checking)){
          timer=window.setTimeout(refresh,delay);
          delay=Math.min(4500,Math.ceil(delay*1.35));
        }else{finished=true;observer.disconnect();}
      }).catch(e=>{if(live){setError(failure(e));finished=true;observer.disconnect();}}).finally(()=>{busy=false;});
    }
    const observer=new IntersectionObserver(entries=>{
      visible=entries.some(i=>i.isIntersecting);
      window.clearTimeout(timer);
      if(visible)refresh();
    },{rootMargin:'240px'});
    // Resolve inline links as soon as any part of a long reply is visible.
    observer.observe(marker.current!.closest('.msg')||marker.current!);
    return ()=>{live=false;window.clearTimeout(timer);observer.disconnect();};
  },[query,version,attempt]);
  const access=useMemo(()=>result?{...index(result,directory,message.text),open,query,standalone:result.standalone,
    refresh:()=>{setError('');retry(n=>n+1);}}:null,[result,directory,message.text,query]);
  return <Context.Provider value={access}>
    {children}
    <div ref={marker} className="wd-handoff">
      {access&&<Links/>}
      {error&&<small role="status">{error} <button type="button" className="trace" onClick={()=>{setError('');retry(n=>n+1);}}>重新读取</button></small>}
    </div>
    {entry&&access&&<Viewer key={entry.file} entry={entry} onClose={()=>open(undefined)}/>}
  </Context.Provider>;
}
