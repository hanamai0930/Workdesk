import { lazy, Suspense, useEffect, useState } from 'react';
import {CodePreview,type CodeData} from './code-preview';
import { Download } from 'lucide-react';
import { coreClient } from '../core/client';
import { PreviewContents } from './quick-files';

const WorkbookPreview = lazy(async () => ({ default: (await import('./workbook-preview')).WorkbookPreview }));

const SlidesPreview = lazy(async () => ({ default: (await import('./slides-preview')).SlidesPreview }));

export type ResultFile = {
  name: string; path: string; round: number; route: string; sha256: string;
  snapshotRef?:{result_id:string;snapshot_hash:string;task_id:string;attempt_id:string;spec_hash:string};
  source: 'job' | 'snapshot'; mime?: string; outputKey?: string; rendered?: ResultFile; slide?: number; pages?: { page: number; file: ResultFile }[];
};
type ReadFile = { bytes: Uint8Array<ArrayBuffer>; mime: string; code?:CodeData };

export async function readResult(file: ResultFile, signal: AbortSignal): Promise<ReadFile> {
  let code:CodeData|undefined;
  let bytes: Uint8Array<ArrayBuffer>;
  let mime = file.mime || 'application/octet-stream';
  if (file.source === 'job') {
    const response = await fetch('api/' + file.route, { signal, cache: 'no-store', credentials: 'omit',
      headers: { Accept: 'application/octet-stream', Range: 'bytes=0-' } });
    if (!response.ok) throw Error('此版本暂时无法读取。');
    bytes = new Uint8Array(await response.arrayBuffer());
  } else {
    const result = await coreClient.request<{ data: string; sha256: string; mime?: string; kind?: string; image?: string } & CodeData>(file.route, { signal });
    if (result.sha256 !== file.sha256) throw Error('文件与所选版本不一致。');
    if(Array.isArray(result.code_runs))code=result;
    bytes = Uint8Array.from(atob(result.data), char => char.charCodeAt(0));
    const imageType = result.kind === 'image' && result.image?.match(/^data:(image\/(?:png|jpeg|gif|webp));base64,/i)?.[1];
    mime = result.mime || imageType || mime;
  }
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), byte => byte.toString(16).padStart(2, '0')).join('');
  if (digest !== file.sha256) throw Error('文件与所选版本不一致。');
  return { bytes, mime, code };
}

type Loaded = ReadFile & { url: string; text?: string };
function RenderedDocument({file}:{file:ResultFile}){
  const [view,setView]=useState<{url?:string;bytes?:Uint8Array<ArrayBuffer>;error?:string}>({});
  useEffect(()=>{
    const controller=new AbortController();let url='';
    setView({});
    readResult(file,controller.signal).then(result=>{
      if(controller.signal.aborted)return;
      url=URL.createObjectURL(new Blob([result.bytes],{type:file.mime}));
      setView({url,bytes:result.bytes});
    }).catch(e=>{if(!controller.signal.aborted)setView({error:String(e)});});
    return ()=>{controller.abort();if(url)URL.revokeObjectURL(url);};
  },[file.route,file.sha256,file.mime]);
  if(view.error)return <p role="alert">{view.error}</p>;
  if(!view.url)return <p role="status">正在读取排版预览…</p>;
  return file.mime==='text/html'?<iframe title="排版预览" sandbox="" src={view.url}/>:<PreviewContents name={file.name} value={{kind:'pdf',buffer:view.bytes}} pdf={view.url}/>;
}
export function TaskFilePreview({ file, onRevisePage,onRun,blocked=false }: { file: ResultFile; onRun?:()=>Promise<string|undefined>; blocked?:boolean; onRevisePage?: (page:number)=>void }) {
  const [loaded, setLoaded] = useState<Loaded>();
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const workbook = /\.xlsx$/i.test(file.name);
  useEffect(() => {
    const controller = new AbortController();
    let url = '';
    setLoaded(undefined);
    setError('');
    readResult(file, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      url = URL.createObjectURL(new Blob([result.bytes], { type: result.mime }));
      let text: string | undefined;
      if (!workbook && !/^(image\/|application\/pdf)/i.test(result.mime)) {
        // Decode a bounded sample. Binary files retain the download action.
        const sample = result.bytes.subarray(0, 410000);
        if (!sample.includes(0)) {
          try { text = new TextDecoder('utf-8', { fatal: true }).decode(sample, { stream: sample.length < result.bytes.length }); }
          catch { /* This is not a UTF-8 document. */ }
        }
      }
      setLoaded({ ...result, url, text });
    }).catch(e => { if (!controller.signal.aborted) setError(e instanceof Error ? e.message : '读取成果失败。'); });
    return () => { controller.abort(); if (url) URL.revokeObjectURL(url); };
  }, [file, retry, workbook]);
  const image = loaded && /^image\/(png|jpeg|gif|webp)$/.test(loaded.mime);
  return <section className="wd-file-preview" aria-label="文件预览">
    <header><span>第 {file.round} 轮</span>{loaded && <a href={loaded.url} download={file.name}><Download size={14}/>下载原件</a>}</header>
    {error ? <p role="alert">{error} <button type="button" onClick={() => setRetry(n => n + 1)}>重试</button></p> :
      !loaded ? <p role="status">正在读取文件…</p> :
      /\.pptx$/i.test(file.name) ? <Suspense fallback={<p role="status">正在打开演示文稿…</p>}><SlidesPreview bytes={loaded.bytes} file={file} onRevisePage={onRevisePage}/></Suspense> :
      file.rendered && !/\.(md|markdown)$/i.test(file.name) ? <RenderedDocument file={file.rendered}/> :
      workbook ? <Suspense fallback={<p role="status">正在打开工作簿…</p>}><WorkbookPreview bytes={loaded.bytes}/></Suspense> :
      <div className="wk-quick-file-preview">{loaded.code&&<CodePreview file={file} data={loaded.code} start={onRun} blocked={blocked}/>}<PreviewContents name={file.name} pdf={loaded.url}
        value={image ? { kind: 'image', image: loaded.url } : /\.docx$/i.test(file.name) ? {kind:'docx',buffer:loaded.bytes} : (loaded.mime === 'application/pdf'||/\.pdf$/i.test(file.name)) ? { kind: 'pdf',buffer:loaded.bytes } :
          loaded.text !== undefined ? { kind: 'text', content: loaded.text } : { kind: 'binary' }}/></div>}
  </section>;
}
