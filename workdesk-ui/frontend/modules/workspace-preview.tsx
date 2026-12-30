import {lazy,Suspense,useEffect,useMemo,useRef,useState,type PointerEvent} from 'react';
import {ImageViewport} from '../components/image-viewport';
import type {FileActions} from '../components/file-actions';
import {fileSize,fileStreamURL,inlineFileLimit} from '../components/file-transfer';
import {SafeMarkdown} from '../components/safe-markdown';
import {coreClient} from '../core/client';
import {isMarkdownPath} from './workspace-chat-data';
import './workspace-preview.css';

export type WorkspaceFilePreview={file:string;kind:string;sha256:string;bytes?:number;storage?:'project'|'snapshot'|'retained';content?:string;image?:string;mime?:string;data?:string;
  paragraphs?:string[];sheets?:string[];sheet?:string;columns?:number;rows?:string[][];column?:number;more_columns?:boolean;
  page?:number;pages?:number;start?:number;end?:number;total?:number|null;next_offset?:number;more?:boolean;clipped?:boolean;
  entries?:{name:string;bytes:number;directory:boolean}[];reason?:string;encoding?:string;char_offset?:number};
type Ref=FileActions['ref'];
type Page=WorkspaceFilePreview & {bytes:number};
type Region={x:number;y:number;width:number;height:number};
export type Locator={kind:'file';folder?:string}|{kind:'delivery'}|{kind:'text';start:number;end:number}|{kind:'page';page:number}|{kind:'paragraph';paragraph:number}|
  {kind:'column';sheet:string;column:number}|({kind:'region'}&Region)|{kind:'time';seconds:number};

const PdfPreview=lazy(async()=>({default:(await import('./document-preview')).PdfPreview}));
const SlidesPreview=lazy(async()=>({default:(await import('./slides-preview')).SlidesPreview}));

export function columnName(index:number){
  let name='';
  for(let n=index+1;n>0;n=Math.floor((n-1)/26))name=String.fromCharCode(65+(n-1)%26)+name;
  return name;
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

function MediaObject({preview,url,onSelect,initialTime}:{preview:WorkspaceFilePreview;url?:string;onSelect?:(seconds:number)=>void;initialTime?:number}){
  const media=useRef<HTMLMediaElement>(null);
  const [source,setSource]=useState('');
  const [failed,setFailed]=useState(false);
  useEffect(()=>{
    if(url||!preview.data)return;
    const bytes=Uint8Array.from(atob(preview.data),char=>char.charCodeAt(0));
    const src=URL.createObjectURL(new Blob([bytes],{type:preview.mime}));
    setSource(src);
    return ()=>URL.revokeObjectURL(src);
  },[url,preview.data,preview.mime]);
  const src=url||source;
  const binding={controls:true,preload:'metadata' as const,src,ref:(element:HTMLMediaElement|null)=>{media.current=element;},
    onError:()=>setFailed(true),
    onLoadedMetadata:()=>{if(media.current&&initialTime!==undefined)media.current.currentTime=Math.min(initialTime,media.current.duration);}};
  return <>
    {src&&(preview.mime?.startsWith('audio/')?<audio {...binding}/>:<video {...binding}/>)}
    {failed?<p role="status">无法播放此文件，请检查文件版本或另存后使用兼容的播放器。</p>:
      onSelect&&<button type="button" className="chip" onClick={()=>{if(media.current?.readyState)onSelect(media.current.currentTime);}}>引用当前播放位置</button>}
  </>;
}

function Presentation({url,size}:{url:string;size:number}){
  const [data,setData]=useState<Uint8Array>();
  const [error,setError]=useState('');
  useEffect(()=>{
    const controller=new AbortController();
    async function read(){
      // Only the existing JSZip viewer needs a full (size-limited) package.
      const res=await fetch(url,{signal:controller.signal,cache:'no-store',credentials:'omit'});
      if(!res.ok||size>32*1024*1024||Number(res.headers.get('Content-Length'))!==size){
        controller.abort();
        setError('演示文稿大小或版本已变化，请重新打开。');
        return;
      }
      const bytes=new Uint8Array(await res.arrayBuffer());
      if(bytes.length!==size)throw Error('演示文稿未完整读取。');
      if(!controller.signal.aborted)setData(bytes);
    }
    void read().catch(e=>{if(!controller.signal.aborted)setError(e.message);});
    return ()=>controller.abort();
  },[url,size]);
  return error?<p role="alert">{error}</p>:!data?<p role="status">正在读取演示文稿…</p>:
    <Suspense fallback={<p role="status">正在打开演示文稿…</p>}><SlidesPreview bytes={data}/></Suspense>;
}

function MarkedText({content,start,end}:{content:string;start:number;end:number}){
  const points=[...content];
  return <pre>{points.slice(0,start).join('')}<mark>{points.slice(start,end).join('')}</mark>{points.slice(end).join('')}</pre>;
}

type Selection={onReference?:(locator:Locator)=>void;selected?:Locator};

export function FileObjectContents({preview,fileRef,onReference,onSheet,selected}:Selection & {
  preview:WorkspaceFilePreview;fileRef?:Ref;onSheet?:(sheet:string)=>void}){
  const [source,setSource]=useState(selected?.kind==='text');
  const url=fileRef?fileStreamURL(fileRef):undefined;
  const pdf=useMemo(()=>url?{url}:preview.data,[url,preview.data]);
  const image=url||preview.image;
  const start=preview.start||0,column=preview.column||0,base=preview.char_offset||0;
  const markdown=isMarkdownPath(preview.file);
  const canQuote=!fileRef||(preview.bytes||0)<=inlineFileLimit;
  const select=canQuote?onReference:undefined;
  const canSelectText=select&&(!preview.encoding||preview.encoding==='utf-8');
  return <>
    {preview.kind==='text'&&<>
      {markdown&&<button type="button" className="chip" onClick={()=>setSource(!source)}>{source?'查看排版':'选择原文'}</button>}
      {markdown&&!source?<SafeMarkdown text={preview.content||''}/>:
        canSelectText?<FileSourceSelection key={preview.sha256+':'+start} content={preview.content||''} onSelect={(a,b)=>select({kind:'text',start:base+a,end:base+b})}/>:
          selected?.kind==='text'&&selected.end>base?<MarkedText content={preview.content||''} start={Math.max(0,selected.start-base)} end={selected.end-base}/>:<pre tabIndex={0}>{preview.content}</pre>}
    </>}
    {preview.kind==='image'&&image&&<ImageRegion source={image} name={preview.file} fixed={selected?.kind==='region'?selected:undefined}
      onSelect={select&&/\.(png|jpe?g|gif|webp)$/i.test(preview.file)?region=>select({kind:'region',...region}):undefined}/>}
    {preview.kind==='pdf'&&pdf&&<Suspense fallback={<p role="status">正在打开 PDF…</p>}>
      <PdfPreview source={pdf} name={preview.file} initialPage={selected?.kind==='page'?selected.page:undefined} onReferencePage={select?page=>select({kind:'page',page}):undefined}/>
    </Suspense>}
    {preview.kind==='pptx'&&url&&<Presentation url={url} size={preview.bytes||0}/>}
    {preview.kind==='docx'&&<div aria-label="Word 正文段落">{preview.paragraphs?.map((paragraph,i)=><div className="wd-object-paragraph" data-selected={selected?.kind==='paragraph'&&selected.paragraph===start+i+1} key={i}>
      <p>{paragraph||'（空段落）'}</p>{select&&paragraph&&<button type="button" className="chip" onClick={()=>select({kind:'paragraph',paragraph:start+i+1})}>引用第 {start+i+1} 段</button>}
    </div>)}</div>}
    {preview.kind==='table'&&<>
      {!!preview.sheets?.[0]&&<label>工作表<select value={preview.sheet} onChange={event=>onSheet?.(event.target.value)}>
        {preview.sheets.map(name=><option value={name} key={name}>{name}</option>)}
      </select></label>}
      <div className="wd-object-table" tabIndex={0}><table><thead><tr>
        {Array.from({length:preview.columns||0},(_,i)=>column+i).map(index=><th key={index} scope="col" data-selected={selected?.kind==='column'&&selected.column===index+1}>
          {select&&index<50&&start<100&&!/\.tsv$/i.test(preview.file)?
            <button type="button" className="chip" aria-label={'引用 '+columnName(index)+' 列'} onClick={()=>select({kind:'column',sheet:preview.sheet||'',column:index+1})}>{columnName(index)}</button>:columnName(index)}
        </th>)}</tr></thead><tbody>{preview.rows?.map((row,index)=><tr key={index}>{row.map((cell,i)=><td key={i} data-selected={selected?.kind==='column'&&selected.column===column+i+1}>{cell}</td>)}</tr>)}</tbody></table></div>
    </>}
    {preview.kind==='archive'&&<div className="wd-archive-list" role="region" aria-label="压缩包目录" tabIndex={0}>
      <table><thead><tr><th scope="col">压缩包目录</th><th scope="col">原始大小</th></tr></thead>
        <tbody>{preview.entries?.map((item,i)=><tr key={i}><td><bdi>{item.name}</bdi></td><td>{item.directory?'文件夹':fileSize(item.bytes)}</td></tr>)}</tbody>
      </table>
    </div>}
    {preview.kind==='media'&&<MediaObject preview={preview} url={url} initialTime={selected?.kind==='time'?selected.seconds:undefined}
      onSelect={select&&/\.(mp4|webm|mp3|wav|ogg|m4a)$/i.test(preview.file)?seconds=>select({kind:'time',seconds}):undefined}/>}
    {preview.kind==='binary'&&<p role="status">{preview.reason||'此格式暂时无法预览。'} 可在文件菜单中定位或另存原件。</p>}
  </>;
}

type Query={page:number;column?:number;sheet?:string;offset?:number;focus?:number;source_text?:boolean};
type ViewerProps=Selection & {fileRef:Ref;onPreview?:(value:Page)=>void};

function rangeLabel(data:Page){
  const start=data.start||0;
  if(data.kind==='text'&&(data.pages||1)>1)return '第 '+(1+(data.page||0))+' / '+data.pages+' 段 · '+(start+1)+'–'+data.end+' 字节';
  const count=data.rows?.length??data.paragraphs?.length??data.entries?.length;
  if(count===undefined)return '';
  if(!count)return data.kind==='archive'?'压缩包目录为空。':data.kind==='docx'?'没有可预览的段落。':'没有可预览的行。';
  const unit=data.kind==='table'?'行':data.kind==='docx'?'段':'项';
  return '第 '+(start+1)+'–'+(start+count)+' '+unit+(data.total!=null?'，共 '+data.total+' '+unit:data.more?'，后面还有内容':'，已到末尾');
}

function Reader({fileRef,selected,onReference,onPreview}:ViewerProps){
  const [query,change]=useState<Query>(()=>({
    page:selected?.kind==='paragraph'?Math.floor((selected.paragraph-1)/80):0,
    sheet:selected?.kind==='column'?selected.sheet:undefined,
    focus:selected?.kind==='text'?selected.start:undefined,
    source_text:selected?.kind==='text',
  }));
  const [view,setView]=useState<{page?:Page;error?:string;pending?:boolean}>({});
  const [attempt,retry]=useState(0);
  const pinned=useRef(fileRef),notify=useRef(onPreview);
  const offsets=useRef([0]);
  notify.current=onPreview;
  useEffect(()=>{
    const controller=new AbortController();
    const ref=pinned.current;
    setView(previous=>({page:previous.page,pending:true}));
    void coreClient.request<Page>('v1/workspace-file-info',{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ref,preview:true,...query}),signal:controller.signal,
    }).then(data=>{
      if(controller.signal.aborted)return;
      if(data.file!==ref.file||!Number.isSafeInteger(data.bytes)||data.bytes<0||!/^[a-f0-9]{64}$/i.test(data.sha256)||ref.sha256&&ref.sha256!==data.sha256)
        throw Error('文件已变化，请重新打开。');
      pinned.current={...ref,sha256:data.sha256};
      if(data.next_offset!==undefined)offsets.current[query.page+1]=data.next_offset;
      setView({page:data});notify.current?.(data);
    }).catch(e=>{if(!controller.signal.aborted)setView({error:e.message||'文件预览失败。'});});
    return ()=>controller.abort();
  },[query,attempt]);
  if(view.error)return <p role="alert">{view.error} <button type="button" className="chip" onClick={()=>retry(n=>n+1)}>重试预览</button></p>;
  const data=view.page;
  if(!data)return <p role="status">正在读取文件…</p>;
  const page=data.page??query.page;
  const col=data.column||0;
  const label=rangeLabel(data);
  const go=(n:number)=>change({page:n,column:col,sheet:data.sheet,source_text:query.source_text,
    offset:data.next_offset===undefined?undefined:offsets.current[n]});
  return <div className="wd-file-reader" aria-busy={!!view.pending}>
    <div className="wd-preview-range">
      <small title={'SHA-256 '+data.sha256}>{fileSize(data.bytes)}
        {data.storage==='project'?' · 项目原件':data.storage==='retained'?' · 已留存此版，普通备份仅含记录':data.storage==='snapshot'?' · 文件快照':''}
        {label&&' · '+label}</small>
      {view.pending&&<small role="status">正在读取…</small>}
      {/\.(svg|csv|tsv)$/i.test(data.file)&&<button type="button" className="chip" disabled={view.pending}
        onClick={()=>change({page:0,source_text:!query.source_text})}>{query.source_text?(/\.svg$/i.test(data.file)?'查看图片':'查看表格'):'查看原文'}</button>}
      {data.kind==='binary'&&<button type="button" className="chip" disabled={view.pending} onClick={()=>retry(n=>n+1)}>重试预览</button>}
    </div>
    {(page>0||data.more)&&<nav className="wd-preview-range" aria-label="预览翻页">
      {page>1&&<button type="button" className="chip" disabled={view.pending} onClick={()=>go(0)}>回到开头</button>}
      <button type="button" className="chip" disabled={!page||view.pending} onClick={()=>go(page-1)}>上一页</button>
      <button type="button" className="chip" disabled={!data.more||view.pending} onClick={()=>go(page+1)}>下一页</button>
      {!!data.pages&&page<data.pages-2&&<button type="button" className="chip" disabled={view.pending} onClick={()=>go(data.pages!-1)}>跳到末段</button>}
    </nav>}
    {(col>0||data.more_columns)&&<nav className="wd-preview-range" aria-label="表格列范围">
      <button type="button" className="chip" disabled={!col||view.pending} onClick={()=>change({...query,column:Math.max(0,col-50)})}>向前 50 列</button>
      <button type="button" className="chip" disabled={!data.more_columns||view.pending} onClick={()=>change({...query,column:col+50})}>向后 50 列</button>
    </nav>}
    {data.clipped&&<small>{data.kind==='docx'?'长段落仅显示前 4,000 个字符。':'长单元格仅显示前 200 个字符。'}</small>}
    <FileObjectContents key={[page,data.sheet,col,attempt].join(':')} preview={data} fileRef={pinned.current}
      selected={selected} onReference={onReference} onSheet={sheet=>change({page:0,sheet})}/>
  </div>;
}

export function FilePreview(props:ViewerProps){
  return <Reader key={JSON.stringify([props.fileRef,props.selected])} {...props}/>;
}
