import {createContext,useContext,useEffect,useLayoutEffect,useMemo,useRef,useState,type ReactNode} from 'react';
import {Code2,Download,FileText,Globe,Image as ImageIcon,Package,Play,X} from 'lucide-react';
import {coreClient} from '../core/client';
import {FileObjectContents,downloadWorkspaceFile,type WorkspaceFilePreview} from './workspace-file-sidebar';
import type {Message} from './workspace-chat-data';
import './workspace-handoff.css';

type FileEntry={file:string;sha256:string;bytes:number;inherited?:boolean;preview?:boolean};
type Listing={version:string;root:string;files:FileEntry[];previews?:FileEntry[]};
type Preview=WorkspaceFilePreview & {page_path?:string};
type Index={files:FileEntry[];previews:FileEntry[];mentioned:Set<FileEntry>;lookup:(path:string)=>FileEntry|undefined;scan:(text:string)=>IterableIterator<RegExpMatchArray>};
type Access=Index & {open:(entry:FileEntry)=>void;query:string};
const Context=createContext<Access|null>(null);
export const useHandoff=()=>useContext(Context);
const pictures=/\.(png|jpe?g|webp|gif)$/i;
const sites=/\.html?$/i;
const programs=/\.exe$/i;
const books=/\.(md|markdown|pdf|docx|csv|xlsx|txt)$/i;
const basename=(file:string)=>file.split('/').at(-1)!;
const slash=(s:string)=>s.replaceAll('\\','/');
const normal=(s:string)=>slash(s).toLowerCase();
const api='v1/workspace-work-handoff?';
const failure=(e:unknown)=>e instanceof Error?e.message:'读取交付文件失败。';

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
    add(directory+'/'+item.file,item);
    add(list.root+'/'+item.file,item);
    add(basename(item.file),item);
  }
  function lookup(value:string){
    let name=slash(value.trim());
    try{name=decodeURIComponent(name);}catch{return;}
    if(/^file:\/\/\/[a-z]:\//i.test(name))name=name.slice(8);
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
  if(data.file!==entry.file||data.sha256!==entry.sha256)throw Error('交付文件版本不一致。');
  return data;
}

export function HandoffLink({entry,children,lead=false}:{entry:FileEntry;children?:ReactNode;lead?:boolean}){
  const access=useHandoff();
  const Icon=lead&&sites.test(entry.file)?Play:icon(entry.file);
  return <button type="button" role="link" className="wd-file-ref" title={entry.file}
    onClick={()=>access?.open(entry)}><Icon size={14} aria-hidden="true"/>{children||entry.file}</button>;
}

function Picture({entry}:{entry:FileEntry}){
  const {query,open}=useHandoff()!;
  const [src,setSrc]=useState('');
  const [problem,setProblem]=useState('');
  useEffect(()=>{
    const ctl=new AbortController();
    load(query,entry,ctl.signal).then(data=>{
      if(!ctl.signal.aborted)setSrc(data.image||'');
    }).catch(e=>{if(!ctl.signal.aborted)setProblem(failure(e));});
    return ()=>ctl.abort();
  },[query,entry]);
  return <button type="button" className="wd-result-picture" data-preview={entry.preview} title={entry.file}
    aria-label={'查看图片 '+entry.file} onClick={()=>open(entry)}>
    {src?<img src={src} alt={entry.file}/>:<span>{problem||'读取图片…'}</span>}
    <span>{entry.preview?'实测预览 · '+entry.file.replace(/^\d+-|\.png$/gi,''):(entry.inherited?'沿用图片 · ':'')+basename(entry.file)}</span>
  </button>;
}

function PackageLink({query,version}:{query:string;version:string}){
  const [busy,setBusy]=useState(false);
  const [problem,setProblem]=useState('');
  async function save(){
    setBusy(true);setProblem('');
    try{
      const archive=await coreClient.request<Preview & {version:string}>(query+'&mode=zip');
      if(archive.version!==version||!archive.data)throw Error('交付版本不一致。');
      downloadWorkspaceFile(archive);
    }catch(e){setProblem(failure(e));}finally{setBusy(false);}
  }
  return <><button type="button" className="wd-file-ref" disabled={busy} onClick={save}>
    <Download size={14} aria-hidden="true"/>{busy?'正在打包…':'打包下载'}</button>{problem&&<small role="alert">{problem}</small>}</>;
}

function Links({version}:{version:string}){
  const {files,previews,query,mentioned}=useHandoff()!;
  const byDepth=[...files].sort((a,b)=>a.file.split('/').length-b.file.split('/').length);
  const home=byDepth.find(f=>/(^|\/)index\.html?$/i.test(f.file))||byDepth.find(f=>sites.test(f.file));
  const program=[...mentioned].find(f=>programs.test(f.file)&&!f.inherited);
  const doc=byDepth.filter(f=>books.test(f.file)).sort((a,b)=>
    Number(!!a.inherited)-Number(!!b.inherited)||Number(mentioned.has(b))-Number(mentioned.has(a))||
    a.file.split('/').length-b.file.split('/').length||
    Number(/(readme|使用指南)\.md$/i.test(b.file))-Number(/(readme|使用指南)\.md$/i.test(a.file)))[0];
  const photos=previews.length?[]:byDepth.filter(f=>pictures.test(f.file)).sort((a,b)=>Number(a.inherited)-Number(b.inherited)).slice(0,3);
  const images=previews.length?previews:photos;
  const featured=[...new Set([home,program,doc].filter((x):x is FileEntry=>!!x))];
  if(!featured.length&&!photos.length)featured.push(...byDepth.slice(0,2));
  return <div className="wd-handoff-files" aria-label="本次成果">
    <div className="wd-handoff-row">
      {featured.map(f=><HandoffLink key={f.file} entry={f} lead>{sites.test(f.file)?'打开 '+f.file:f.file}</HandoffLink>)}
      {files.length>1&&<PackageLink query={query} version={version}/>}
    </div>
    {images.length>0&&<div className="wd-result-pictures">
      {images.map(file=><Picture key={file.file} entry={file}/>)}
    </div>}
    {files.length>featured.length+photos.length&&<details>
      <summary>查看全部 {files.length} 个文件</summary>
      <div className="wd-handoff-list">{files.map(entry=><HandoffLink key={entry.file} entry={entry}/>)}</div>
    </details>}
  </div>;
}

function Viewer({entry,version,onClose}:{entry:FileEntry;version:string;onClose:()=>void}){
  const {query,files}=useHandoff()!;
  const dialog=useRef<HTMLDialogElement>(null);
  const [data,setData]=useState<Preview>();
  const [sheet,setSheet]=useState<string>();
  const [error,setError]=useState('');
  const [source,setSource]=useState(false);
  const [attempt,retry]=useState(0);
  useLayoutEffect(()=>{
    const box=dialog.current!;
    box.showModal();
    return ()=>box.close();
  },[]);
  useEffect(()=>{
    const ctl=new AbortController();
    setError('');
    load(query,entry,ctl.signal,sheet).then(value=>{if(!ctl.signal.aborted)setData(value);})
      .catch(e=>{if(!ctl.signal.aborted)setError(failure(e));});
    return ()=>ctl.abort();
  },[query,entry,sheet,attempt]);
  const page=sites.test(entry.file)&&data?.page_path?.startsWith('/handoff-preview/')?data.page_path:'';
  const Icon=icon(entry.file);
  return <dialog className="wd-result-viewer" ref={dialog} aria-label={'预览 '+entry.file}
    onCancel={e=>{e.preventDefault();onClose();}} onClick={e=>{if(e.target===dialog.current)onClose();}}>
    <header><Icon aria-hidden="true" size={17}/><strong title={entry.file}>{entry.file}</strong>
      {page&&<button className="trace" type="button" onClick={()=>setSource(!source)}>{source?'返回网页':'查看源码'}</button>}
      {data&&<button className="trace" type="button" onClick={()=>downloadWorkspaceFile(data)}>下载文件</button>}
      <button className="ico" type="button" onClick={onClose} aria-label="关闭文件预览"><X/></button>
    </header>
    <div className="wd-chat-file-preview wd-result-contents" data-web={!!page&&!source}>
      {programs.test(entry.file)&&files.length>1&&<div>
        <p>程序可能需要同一版本中的其他文件。建议打包下载，完整解压后再双击 {entry.file}。</p>
        <PackageLink query={query} version={version}/>
      </div>}
      {error?<p role="alert">{error} <button type="button" className="trace" onClick={()=>retry(n=>n+1)}>重新读取</button></p>:
        !data?<p role="status">正在读取此版本…</p>:page&&!source?
        <iframe title={'网页预览 '+entry.file} sandbox="allow-scripts" referrerPolicy="no-referrer" src={page}/>:
        data.kind==='image'?<img alt={entry.file} src={data.image}/>:
        <FileObjectContents preview={data} onSheet={setSheet}/>}
    </div>
  </dialog>;
}

export function Handoff({message,children}:{message:Message;children:ReactNode}){
  const {version,directory}=message.handoff!;
  const {chat_id,channel}=message.location!;
  const query=api+new URLSearchParams({chat_id,channel,reply_id:message.id,version:version!});
  const marker=useRef<HTMLDivElement>(null);
  const [result,setResult]=useState<Listing>();
  const [entry,open]=useState<FileEntry>();
  const [error,setError]=useState('');
  const [attempt,retry]=useState(0);
  useEffect(()=>{
    let live=true;
    const observer=new IntersectionObserver(entries=>{
      if(!entries.some(i=>i.isIntersecting))return;
      observer.disconnect();
      requestListing(query).then(value=>{
        if(value.version!==version)throw Error('文件列表与交付版本不符。');
        if(live)setResult(value);
      }).catch(e=>{if(live)setError(failure(e));});
    },{rootMargin:'240px'});
    // Resolve inline links as soon as any part of a long reply is visible.
    observer.observe(marker.current!.closest('.msg')||marker.current!);
    return ()=>{live=false;observer.disconnect();};
  },[query,version,attempt]);
  const access=useMemo(()=>result?{...index(result,directory!,message.text),open,query}:null,[result,directory,message.text,query]);
  return <Context.Provider value={access}>
    {children}
    <div ref={marker} className="wd-handoff">
      {access&&<Links version={version!}/>}
      {error&&<small role="status">{error} <button type="button" className="trace" onClick={()=>{setError('');retry(n=>n+1);}}>重新读取</button></small>}
    </div>
    {entry&&access&&<Viewer key={entry.file} entry={entry} version={version!} onClose={()=>open(undefined)}/>}
  </Context.Provider>;
}
