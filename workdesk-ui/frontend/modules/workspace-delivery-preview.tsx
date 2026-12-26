import {useEffect,useLayoutEffect,useRef,useState} from 'react';
import {FileText,PanelRight,X} from 'lucide-react';
import {coreClient} from '../core/client';
import {fileBlob,FileButton,FileSurface,FileTools,useFileMenu,type FileActions} from '../components/file-actions';
import {FileObjectContents,type WorkspaceFilePreview} from './workspace-file-sidebar';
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
    if(value.file!==source.file||source.sha256&&value.sha256!==source.sha256)throw Error('交付文件已变化，请查看项目文件。');
    return value;
  });
}

function actions(source:Source,data?:WorkspaceFilePreview):FileActions{
  const identity:Record<string,string>&{source:string}='team' in source?{source:'team',team:source.team,run:source.run}:
    {source:source.current?'unarchived':'work',work:source.work,attempt:source.attempt};
  return {ref:{...identity,file:source.file,sha256:data?.sha256||source.sha256||''},
    read:async()=>fileBlob(data||await load(source,new AbortController().signal))};
}

function Expanded({source,preview,modal}:{source:Source;preview:WorkspaceFilePreview;modal?:boolean}) {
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
  const file=actions(source,data);
  return <FileSurface className="wd-chat-file-preview wd-open-file" file={file}>
    {!modal&&<FileTools file={file}/>}
    {error&&<p role="alert">{error}</p>}
    <FileObjectContents preview={data} onSheet={setSheet}/>
  </FileSurface>;
}

function ReadOnOpen({source,modal}:{source:Source;modal?:boolean}){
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
  if(preview)return <Expanded source={source} preview={preview} modal={modal}/>;
  if(error)return <p role="alert">{error} <button type="button" className="trace" onClick={()=>{setError('');retry(n=>n+1);}}>重新读取</button></p>;
  return <p role="status">正在读取文件…</p>;
}

function useReader(source:Source,preview?:WorkspaceFilePreview){
  const [trigger,setTrigger]=useState<HTMLElement>();
  const dialog=useRef<HTMLDialogElement>(null);
  useEffect(()=>{if(trigger)dialog.current?.showModal();},[trigger]);
  function open(element:HTMLElement){
    const panes=element.closest('.panes');
    const reader=panes&&!panes.classList.contains('with-inspector')&&readers.get(panes);
    if(reader&&preview?.kind!=='image'&&!element.closest('dialog'))reader({source,preview,trigger:element});
    else setTrigger(element);
  }
  const modal=trigger&&<dialog ref={dialog} className="wd-result-viewer" aria-label={'预览 '+source.file}
    onClose={()=>{setTrigger(undefined);trigger.focus({preventScroll:true});}}>
    <header><strong title={source.file}>{source.file}</strong>
      <FileTools file={actions(source,preview)}/>
      <button type="button" className="ico" aria-label="关闭文件预览" onClick={()=>dialog.current?.close()}><X/></button>
    </header>
    <div className="wd-result-contents">
      {preview?<Expanded source={source} preview={preview} modal/>:<ReadOnOpen source={source} modal/>}
    </div>
  </dialog>;
  return {open,modal};
}

export function DeliveryFileLink(source:Source){
  const {open,modal}=useReader(source);
  return <><FileButton className="wd-delivery-file-link" title={source.file} file={actions(source)} open={open}>
    <FileText aria-hidden="true" size={14}/><span>{source.file}</span>
  </FileButton>{modal}</>;
}

export function DeliveryReader({onOpenChange}:{onOpenChange:(open:boolean)=>void}){
  const marker=useRef<HTMLSpanElement>(null);
  const close=useRef<HTMLButtonElement>(null);
  const [file,setFile]=useState<OpenFile>();
  const open=!!file;
  useLayoutEffect(()=>{
    if(!open)return;
    onOpenChange(true);
    return ()=>onOpenChange(false);
  },[open,onOpenChange]);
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

export function DeliveryFiles({files,children,versionHref}:{files:Source[];children?:React.ReactNode;versionHref?:string}){
  const primary=files.find(f=>archiveFile.test(f.file));
  if(primary){
    const more=files.filter(f=>f!==primary);
    return <footer className="wd-delivery-packages"><DeliveryFileLink {...primary}/>
      {more.length>0&&<details><summary>其他 {more.length} 个文件</summary><div className="wd-receipt-links">
        {more.map(f=><DeliveryFileLink key={f.file} {...f}/>)}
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
  return <div className="wd-unarchived-files"><small>{files.length?'原回复中的文件链接，仅供参考。':'原回复含有文件链接，当前无法在工作区打开。'}</small>
    {files.length>0&&(files.some(name=>archiveFile.test(name))?
      <DeliveryFiles files={files.map(file=>({work,attempt,file,current:true}))}/>:
      files.map(file=><DeliveryFileLink key={file} work={work} attempt={attempt} file={file} current/>))}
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
  const {open,modal}=useReader(source,data);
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
  const file=actions(source,data);
  const {show,menu}=useFileMenu(file,data?open:undefined);
  const fragment=data?.kind==='docx'?data.paragraphs?.filter(p=>p.trim()).slice(0,3).join(' '):data?.content;
  return <><figure className="wd-delivery-preview" ref={host} aria-label={'预览 '+source.file} onContextMenu={show}>{menu}
    {problem&&<div role="status">{problem} <button className="trace" type="button" onClick={()=>{setProblem('');setRetry(retry+1);}}>重新读取</button></div>}
    {data&&<>
      {data.kind==='pdf'?<div className="wd-chat-file-preview wd-inline-pdf"><FileObjectContents preview={data}/></div>:
      data.kind==='table'?<div className="wd-inline-table"><table><tbody>{data.rows?.slice(0,5).map((row,i)=>
        <tr key={i}>{row.slice(0,5).map((cell,j)=><td key={j}>{cell}</td>)}</tr>)}</tbody></table></div>:
      data.kind==='image'?<FileButton className="wd-image-button" aria-label={'放大 '+source.file} file={file} open={open}>
        <img src={data.image} alt={source.file}/></FileButton>:fragment?<pre>{fragment.slice(0,480).trim().split(/\r?\n/).slice(0,6).join('\n')}</pre>:null}
      {data.kind!=='image'&&<figcaption>
        {versionHref?<a href={versionHref}>{source.file}</a>:<FileButton file={file} className="wd-delivery-file-link" open={open}>{source.file}</FileButton>}
        <button className="trace" type="button" onClick={e=>open(e.currentTarget)}><PanelRight aria-hidden="true"/>展开查看</button>
      </figcaption>}
    </>}
  </figure>{modal}</>;
}
