import {useEffect, useState} from 'react';
import JSZip from 'jszip';
import {elements, xmlPart} from './office-preview-xml';
import {readResult, type ResultFile} from './task-file-preview';

async function readDeck(bytes: Uint8Array) {
  const limit = '这份演示文稿超过文字预览范围。';
  if (bytes.length > 32 * 1024 * 1024) throw Error(limit);
  const zip = await JSZip.loadAsync(bytes);
  if (Object.keys(zip.files).length > 8192) throw Error(limit);
  const [presentation, rels] = await Promise.all([
    xmlPart(zip, 'ppt/presentation.xml'), xmlPart(zip, 'ppt/_rels/presentation.xml.rels')
  ]);
  const base = new URL('https://package.invalid/ppt/presentation.xml');
  const paths = new Map<string, string>();
  for (const rel of elements(rels, 'Relationship')) {
    if (rel.getAttribute('TargetMode') === 'External' || !rel.getAttribute('Type')?.endsWith('/slide')) continue;
    const path = new URL(rel.getAttribute('Target') || '', base);
    if (path.origin === base.origin && !path.search && !path.hash)
      paths.set(rel.getAttribute('Id') || '', decodeURIComponent(path.pathname.slice(1)));
  }
  const list = presentation.documentElement.children;
  const idList = Array.from(list).find(e => e.localName === 'sldIdLst');
  const slides = Array.from(idList?.children || []).filter(e => e.localName === 'sldId').map(e => {
    const id = Array.from(e.attributes).find(a=>a.localName==='id' && a.namespaceURI?.endsWith('/relationships'));
    const path = id && paths.get(id.value);
    if (!path) throw Error('演示文稿缺少页面关系。');
    return path;
  });
  if (!slides.length || slides.length > 2048) throw Error(limit);
  return {zip, slides};
}

export function SlidesPreview({file, bytes, onRevisePage}: {
  file?:ResultFile; bytes:Uint8Array; onRevisePage?: (page:number)=>void;
}) {
  const [deck,setDeck]=useState<Awaited<ReturnType<typeof readDeck>>>();
  const [deckError,setDeckError]=useState('');
  const [page,setPage]=useState(file?.slide || file?.pages?.[0]?.page || 1);
  const [view,setView]=useState<{page:number;url?:string;text?:string[];error?:string}>();
  const render=file?.pages?.find(item=>item.page===page)?.file;
  useEffect(()=>{
    let active=true;
    readDeck(bytes).then(value=>{if(active)setDeck(value);},e=>{if(active)setDeckError(e.message);});
    return ()=>{active=false;};
  },[bytes]);
  useEffect(()=>{
    const ctl=new AbortController();
    let url='';
    async function load(){
      if(render){
        const data=await readResult(render,ctl.signal);
        if(ctl.signal.aborted)return;
        url=URL.createObjectURL(new Blob([data.bytes],{type:'image/png'}));
        setView({page,url});
      }else if(deck){
        const part=deck.slides[page-1];
        if(!part)throw Error('此版本没有所选页面。');
        const xml=await xmlPart(deck.zip,part);
        const text=elements(xml,'p').map(p=>elements(p,'t').map(t=>t.textContent).join('')).filter(Boolean);
        if(!ctl.signal.aborted)setView({page,text});
      }
    }
    load().catch(e=>{if(!ctl.signal.aborted)setView({page,error:e.message});});
    return ()=>{ctl.abort();if(url)URL.revokeObjectURL(url);};
  },[deck,page,render]);
  const options=deck?deck.slides.map((_,i)=>i+1):Array.from(new Set([page,...(file?.pages||[]).map(item=>item.page)])).sort((a,b)=>a-b);
  const current=view?.page===page?view:undefined;
  return <div className="wd-slide-preview" aria-label="演示文稿预览">
    <div className="wd-slide-controls"><select aria-label="选择幻灯片" value={page} onChange={e=>setPage(Number(e.target.value))}>
      {options.map(n=><option value={n} key={n}>第 {n} 页</option>)}</select>
      {deck&&<span>共 {deck.slides.length} 页</span>}
      {onRevisePage&&<button type="button" onClick={()=>onRevisePage(page)}>修改第 {page} 页</button>}</div>
    {current?.url?<img src={current.url} alt={'第 '+page+' 页'}/>:
      current?.text?<><p>本页文字预览</p>{current.text.length?current.text.map((s,i)=><p key={i}>{s}</p>):<p>此页没有可提取的文字。</p>}</>:
      <p role="status">{current?.error || deckError || '正在读取此页…'}</p>}
  </div>;
}
