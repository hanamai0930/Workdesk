import {useEffect, useRef, useState} from 'react';
import JSZip from 'jszip';
import {elements, xmlPart} from './office-preview-xml';
import type {PDFDocumentProxy} from 'pdfjs-dist';

export type DocumentSource = Uint8Array<ArrayBuffer> | string;
const bytesOf=(source:DocumentSource)=>typeof source==='string'?Uint8Array.from(atob(source),v=>v.charCodeAt(0)):source;

export function WordPreview({source}:{source:DocumentSource}) {
  const [pdf,setPdf]=useState<Uint8Array<ArrayBuffer>>();
  const [fallback,setFallback]=useState('');
  const [error,setError]=useState('');
  useEffect(()=>{
    const ctl=new AbortController();setPdf(undefined);setError('');setFallback('');
    async function convert(){
      let encoded:string;
      if(typeof source==='string')encoded=source;
      else {
        const chunks:string[]=[];
        for(let i=0;i<source.length;i+=32768)chunks.push(String.fromCharCode(...source.subarray(i,i+32768)));
        encoded=btoa(chunks.join(''));
      }
      const response=await fetch('api/docx-layout-preview',{method:'POST',signal:ctl.signal,headers:{'Content-Type':'application/json'},body:JSON.stringify({data:encoded})});
      if(response.ok&&response.headers.get('Content-Type')?.startsWith('application/pdf')){
        const rendered=new Uint8Array(await response.arrayBuffer());if(!ctl.signal.aborted)setPdf(rendered);return;
      }
      const reply=await response.json();
      if(!response.ok||reply.format!=='text')throw Error(reply.error||'无法生成分页预览。');
      if(!ctl.signal.aborted)setFallback(reply.reason);
    }
    convert().catch(e=>{if(!ctl.signal.aborted)setError(String(e.message||e));});return ()=>ctl.abort();
  },[source]);
  if(pdf)return <PdfPreview source={pdf} name="Word 分页"/>;
  if(fallback)return <><p>{fallback}</p><WordTextPreview source={source}/></>;
  return error?<p role="alert">{error}</p>:<p role="status">正在生成 Word 分页预览…</p>;
}

function WordTextPreview({source}:{source:DocumentSource}) {
  const [body,setBody]=useState<Element>();
  const [error,setError]=useState('');
  useEffect(()=>{
    let live=true;setBody(undefined);setError('');
    async function open(){
      const zip=await JSZip.loadAsync(bytesOf(source));
      const xml=await xmlPart(zip,'word/document.xml');
      const root=elements(xml,'body')[0];
      if(!root)throw Error('文档缺少正文。');
      if(live)setBody(root);
    }
    open().catch(e=>{if(live)setError(e.message);});return ()=>{live=false;};
  },[source]);
  function paragraph(p:Element){
    return Array.from(p.getElementsByTagNameNS('*','*')).map(node=>{
      if(node.localName==='t')return node.textContent||'';
      if(node.localName==='tab')return '\t';
      if(node.localName==='br'||node.localName==='cr')return '\n';
      return '';
    }).join('');
  }
  return error?<p role="alert">{error}</p>:!body?<p role="status">正在读取 Word 文档…</p>:
    <div className="wd-word-preview" aria-label="Word 正文预览"><small>正文预览</small>{Array.from(body.children).map((block,i)=>{
      if(block.localName==='p')return <p key={i}>{paragraph(block)||'\u00a0'}</p>;
      if(block.localName==='tbl')return <div className="wk-quick-file-table" tabIndex={0} key={i}><table><tbody>{Array.from(block.children).filter(r=>r.localName==='tr').map((r,j)=><tr key={j}>{Array.from(r.children).filter(c=>c.localName==='tc').map((c,k)=><td key={k}>{elements(c,'p').map(paragraph).join('\n')}</td>)}</tr>)}</tbody></table></div>;
      return null;
    })}</div>;
}

export function PdfPreview({source,name,onReferencePage,initialPage}:{source:DocumentSource|{url:string};name:string;onReferencePage?:(page:number)=>void;initialPage?:number}) {
  const [doc,setDoc]=useState<PDFDocumentProxy>();
  const [page,setPage]=useState(1);
  const [width,setWidth]=useState(0);
  const [error,setError]=useState('');
  const host=useRef<HTMLDivElement>(null),canvas=useRef<HTMLCanvasElement>(null);
  useEffect(()=>{
    const el=host.current;if(!el)return;
    const observer=new ResizeObserver(([entry])=>setWidth(Math.floor(entry.contentRect.width)));
    observer.observe(el);return ()=>observer.disconnect();
  },[]);
  useEffect(()=>{
    let live=true,close:(()=>void)|undefined;
    setDoc(undefined);setPage(1);setError('');
    async function open(){
      const [pdf,worker]=await Promise.all([import('pdfjs-dist'),import('pdfjs-dist/build/pdf.worker.min.mjs?url')]);
      if(!live)return;
      pdf.GlobalWorkerOptions.workerSrc=worker.default;
      const input=typeof source==='object'&&'url' in source
        ?{url:source.url,disableStream:true,disableAutoFetch:true,rangeChunkSize:256*1024}
        :{data:bytesOf(source as DocumentSource).slice()};
      const loading=pdf.getDocument({...input,isEvalSupported:false,useSystemFonts:true,useWasm:false});
      close=()=>{void loading.destroy();};
      const loaded=await loading.promise;
      if(live){setPage(Math.min(loaded.numPages,Math.max(1,initialPage||1)));setDoc(loaded);}
    }
    open().catch(e=>{if(live)setError(String(e.message||e));});return ()=>{live=false;close?.();};
  },[source,initialPage]);
  useEffect(()=>{
    const el=canvas.current;if(!doc||!width||!el)return;
    let live=true,cancel:(()=>void)|undefined;
    async function paint(){
      const sheet=await doc!.getPage(page);if(!live)return;
      const unit=sheet.getViewport({scale:1});
      const scale=Math.min(width/unit.width,2,Math.sqrt(6_000_000/(unit.width*unit.height)));
      const viewport=sheet.getViewport({scale});
      el!.width=Math.ceil(viewport.width);el!.height=Math.ceil(viewport.height);
      const drawing=sheet.render({canvas:el!,viewport});cancel=()=>drawing.cancel();
      await drawing.promise;
    }
    setError('');paint().catch(e=>{if(live)setError(String(e.message||e));});
    return ()=>{live=false;cancel?.();};
  },[doc,page,width]);
  return <div className="wd-pdf-preview" ref={host} aria-label={name+' PDF 预览'}>
    {doc&&<div className="wd-pdf-navigation"><button type="button" disabled={page===1} onClick={()=>setPage(n=>n-1)}>上一页</button><span>{page} / {doc.numPages}</span><button type="button" disabled={page===doc.numPages} onClick={()=>setPage(n=>n+1)}>下一页</button></div>}
    {doc&&!error&&onReferencePage&&<button type="button" className="chip" onClick={()=>onReferencePage(page)}>引用第 {page} 页</button>}
    {error?<p role="alert">{error}</p>:!doc?<p role="status">正在读取 PDF…</p>:null}
    <canvas ref={canvas} hidden={!doc||!!error} aria-label={'第 '+page+' 页'}/>
  </div>;
}
