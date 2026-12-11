import {useEffect,useRef,useState} from 'react';
import {Download,FileText,PanelRight,X} from 'lucide-react';
import {coreClient} from '../core/client';
import {downloadWorkspaceFile,FileObjectContents,type WorkspaceFilePreview} from './workspace-file-sidebar';
import './workspace-delivery-preview.css';

type Source={file:string;sha256?:string} & ({team:string;run:string}|{work:string;attempt:string;current?:boolean});
type OpenFile={source:Source;preview?:WorkspaceFilePreview;trigger:HTMLElement};
const readers=new WeakMap<Element,(file:OpenFile)=>void>();

function load(source:Source,signal:AbortSignal,sheet?:string){
  const extra:Record<string,string>=sheet===undefined?{}:{sheet};
  const query='team' in source?'workspace-work-artifact?'+new URLSearchParams({
    item:source.team,run:source.run,file:source.file,sha256:source.sha256||'',...extra
  }):source.current?'workspace-delivery-current?'+new URLSearchParams({
    work_id:source.work,attempt_id:source.attempt,file:source.file
  }):'workspace-work-version?'+new URLSearchParams({
    id:source.work,attempt_id:source.attempt,file:source.file,tab:'after',...extra
  });
  return coreClient.request<WorkspaceFilePreview>('v1/'+query,{signal}).then(value=>{
    if(value.file!==source.file||source.sha256&&value.sha256!==source.sha256)throw Error('交付版本已变化。');
    return value;
  });
}

function Expanded({source,preview}:{source:Source;preview:WorkspaceFilePreview}) {
  const [sheet,setSheet]=useState<string>();
  const [data,setData]=useState(preview);
  const [error,setError]=useState('');
  useEffect(()=>{
    if(sheet===undefined)return;
    const ctl=new AbortController();
    setError('');
    load(source,ctl.signal,sheet).then(file=>{if(!ctl.signal.aborted)setData(file);})
      .catch(e=>{if(!ctl.signal.aborted)setError(e.message);});
    return ()=>ctl.abort();
  },[source,sheet]);
  return <div className="wd-chat-file-preview wd-open-file">
    <button type="button" className="trace" onClick={()=>downloadWorkspaceFile(data)}><Download aria-hidden="true"/>下载此版本</button>
    {error&&<p role="alert">{error}</p>}
    <FileObjectContents preview={data} onSheet={setSheet}/>
  </div>;
}

function ReadOnOpen({source}:{source:Source}){
  const [preview,setPreview]=useState<WorkspaceFilePreview>();
  const [error,setError]=useState('');
  const [attempt,retry]=useState(0);
  useEffect(()=>{
    const controller=new AbortController();
    load(source,controller.signal)
      .then(data=>{if(!controller.signal.aborted)setPreview(data);})
      .catch(reason=>{if(!controller.signal.aborted)setError(reason instanceof Error?reason.message:'无法读取交付文件。');});
    return ()=>controller.abort();
  },[source,attempt]);
  if(preview)return <Expanded source={source} preview={preview}/>;
  if(error)return <p role="alert">{error} <button type="button" className="trace" onClick={()=>{setError('');retry(n=>n+1);}}>重新读取</button></p>;
  return <p role="status">正在读取此版本…</p>;
}

export function DeliveryFileLink(source:Source){
  function open(trigger:HTMLButtonElement){
    const panes=trigger.closest('.panes');
    if(panes)readers.get(panes)?.({source,trigger});
  }
  return <button type="button" className="wd-delivery-file-link" title={source.file} onClick={event=>open(event.currentTarget)}>
    <FileText aria-hidden="true" size={14}/><span>{source.file}</span>
  </button>;
}

export function DeliveryReader(){
  const marker=useRef<HTMLSpanElement>(null);
  const close=useRef<HTMLButtonElement>(null);
  const [file,setFile]=useState<OpenFile>();
  useEffect(()=>{
    const panes=marker.current?.closest('.panes');
    if(!panes)return;
    readers.set(panes,setFile);
    return ()=>{readers.delete(panes);};
  },[]);
  useEffect(()=>{if(file)close.current?.focus({preventScroll:true});},[file]);
  function dismiss(){setFile(undefined);file?.trigger.focus({preventScroll:true});}
  return <><span hidden ref={marker}/>{file&&<aside className="sidepanel wd-chat-inspector wd-reader" aria-label="成果阅读"
    onKeyDown={e=>{if(e.key==='Escape'){e.stopPropagation();dismiss();}}}>
    <header className="panelhead"><PanelRight aria-hidden="true" size={16}/><span>{file.source.file}</span>
      <button type="button" className="ico" ref={close} aria-label="关闭成果阅读" onClick={dismiss}><X/></button></header>
    <div key={JSON.stringify(file.source)} className="panelbody">{file.preview?<Expanded source={file.source} preview={file.preview}/>:<ReadOnOpen source={file.source}/>}</div>
  </aside>}</>;
}

// Files with a useful visual excerpt can be read in place. Source files,
// build scripts and unrecognised formats open on demand in the reader.
const imageFile=/\.(?:png|jpe?g|webp|gif|avif)$/i;
const documentFile=/\.(?:md|markdown|docx|pdf|csv|tsv|xlsx)$/i;
const archiveFile=/\.(?:zip|7z|tar(?:\.gz)?|tgz|gz|rar|msi|exe)$/i;

function DownloadLink({source}:{source:Source}){
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  async function download(){
    setBusy(true);setError('');
    try { downloadWorkspaceFile(await load(source,new AbortController().signal)); }
    catch(e){setError(e instanceof Error?e.message:'读取失败，请重试。');}
    finally {setBusy(false);}
  }
  return <><button className="wd-delivery-file-link" type="button" disabled={busy} onClick={download}>
    <Download aria-hidden="true" size={14}/><span>{busy?'正在读取':'下载'} {source.file}</span>
  </button>{error&&<small role="alert">{error}</small>}</>;
}

export function DeliveryFiles({files,children,versionHref}:{files:Source[];children?:React.ReactNode;versionHref?:string}){
  const primary=files.find(f=>archiveFile.test(f.file));
  if(primary){
    const more=files.filter(f=>f!==primary);
    return <footer className="wd-delivery-packages"><DownloadLink source={primary}/>
      {more.length>0&&<details><summary>其他 {more.length} 个文件</summary><div className="wd-receipt-links">
        {more.map(f=>archiveFile.test(f.file)||('current' in f&&f.current)?<DownloadLink key={f.file} source={f}/>:<DeliveryFileLink key={f.file} {...f}/>)}
      </div></details>}{children}</footer>;
  }
  const featured=files.find(f=>imageFile.test(f.file))??files.find(f=>documentFile.test(f.file));
  const links=files.filter(f=>f!==featured);
  return <>
    {featured&&<LazyFile key={JSON.stringify(featured)} source={featured} versionHref={versionHref}/>}
    {(links.length>0||children)&&<footer>{links.length>0&&<div className="wd-receipt-links" aria-label="交付文件">
      {links.map(source=><DeliveryFileLink key={source.file} {...source}/>)}
    </div>}{children}</footer>}
  </>;
}

export function UnarchivedFiles({work,attempt,files}:{work:string;attempt:string;files:string[]}){
  return <div className="wd-unarchived-files"><small>{files.length?'本轮未保存文件版本，可下载工作区当前文件。':'本轮未保存文件版本。'}</small>
    {files.length>0&&(files.some(name=>archiveFile.test(name))?
      <DeliveryFiles files={files.map(file=>({work,attempt,file,current:true}))}/>:
      files.map(file=><DownloadLink key={file} source={{work,attempt,file,current:true}}/>))}
  </div>;
}

export function DeliveryPreview(props:Source){
  return <LazyFile key={JSON.stringify(props)} source={props}/>;
}

function LazyFile({source:initial,versionHref}:{source:Source;versionHref?:string}){
  const [source]=useState(initial);
  const host=useRef<HTMLElement>(null);
  const [data,setData]=useState<WorkspaceFilePreview>();
  const [problem,setProblem]=useState('');
  const [expanded,setExpanded]=useState(false);
  const [retry,setRetry]=useState(0);
  useEffect(()=>{
    const ctl=new AbortController();
    const observer=new IntersectionObserver(entries=>{
      if(!entries.some(e=>e.isIntersecting))return;
      observer.disconnect();
      load(source,ctl.signal).then(file=>{if(!ctl.signal.aborted)setData(file);})
        .catch(e=>{if(!ctl.signal.aborted)setProblem(e.message);});
    },{rootMargin:'120px'});
    if(host.current)observer.observe(host.current);
    return ()=>{ctl.abort();observer.disconnect();};
  },[source,retry]);
  function open(trigger:HTMLElement){
    const panes=trigger.closest('.panes');
    const read=panes&&!panes.classList.contains('with-inspector')&&readers.get(panes);
    if(read&&data)read({source,preview:data,trigger});
    else setExpanded(!expanded);
  }
  const fragment=data?.kind==='docx'?data.paragraphs?.filter(p=>p.trim()).slice(0,3).join(' '):data?.content;
  return <figure className="wd-delivery-preview" ref={host} aria-label={'预览 '+source.file}>
    {problem&&<div role="status">{problem} <button className="trace" type="button" onClick={()=>{setProblem('');setRetry(retry+1);}}>重新读取</button></div>}
    {data&&<>
      {expanded?<Expanded preview={data} source={source}/>:data.kind==='pdf'?<div className="wd-chat-file-preview wd-inline-pdf"><FileObjectContents preview={data}/></div>:
      data.kind==='table'?<div className="wd-inline-table"><table><tbody>{data.rows?.slice(0,5).map((row,i)=>
        <tr key={i}>{row.slice(0,5).map((cell,j)=><td key={j}>{cell}</td>)}</tr>)}</tbody></table></div>:
      data.kind==='image'?<button className="wd-image-button" type="button" aria-label={'放大 '+source.file} onClick={e=>open(e.currentTarget)}>
        <img src={data.image} alt={source.file}/></button>:fragment?<pre>{fragment.slice(0,480).trim().split(/\r?\n/).slice(0,6).join('\n')}</pre>:null}
      <figcaption>{versionHref?<a href={versionHref}>{source.file}</a>:<span>{source.file}</span>}
        <button className="trace" type="button" onClick={e=>open(e.currentTarget)}><PanelRight aria-hidden="true"/>{expanded?'收起':'展开查看'}</button>
      </figcaption>
    </>}
  </figure>;
}
