import {lazy,Suspense,useEffect,useState} from 'react';
import JSZip from 'jszip';
import {versionPackage} from './coordination-export';
import {type Material} from './coordination-types';

const Slides=lazy(async()=>({default:(await import('../modules/slides-preview')).SlidesPreview}));
const Workbook=lazy(async()=>({default:(await import('../modules/workbook-preview')).WorkbookPreview}));
type Props={project:string;row:Material};
type Loaded={bytes:Uint8Array<ArrayBuffer>;url:string;mime?:string;text?:string};
function mimeFor(name:string){
  const ext=name.toLowerCase().split('.').pop()||'';
  return ({png:'image/png',jpeg:'image/jpeg',jpg:'image/jpeg',webp:'image/webp',gif:'image/gif',pdf:'application/pdf'} as Record<string,string>)[ext];
}
export default function VersionPreview({project,row}:Props){
  const [loaded,setLoaded]=useState<Loaded>(),[error,setError]=useState('');
  const base='v2/projects/'+encodeURIComponent(project)+'/',ref=JSON.stringify(row.version);
  useEffect(()=>{
    const ctl=new AbortController();
    let url='';
    async function read(){
      const blob=await versionPackage(project,[row.version],ctl.signal);
      const zip=await JSZip.loadAsync(await blob.arrayBuffer());
      const files=zip.file(/^files\//).filter(entry=>!entry.dir);
      if(files.length!==1)throw Error('项目导出缺少所选文件。');
      const bytes=new Uint8Array(await files[0].async('arraybuffer'));
      const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('');
      if(hash!==row.version.sha256)throw Error('文件摘要与交付清单不一致。');
      if(ctl.signal.aborted)return;
      const mime=mimeFor(row.name),sample=bytes.subarray(0,65536);
      let text:string|undefined;
      if(!mime&&!sample.includes(0)){
        try{text=new TextDecoder('utf-8',{fatal:true}).decode(sample,{stream:sample.length<bytes.length});}catch{/* Native download remains available. */}
      }
      url=URL.createObjectURL(new Blob([bytes],{type:mime||'application/octet-stream'}));
      setLoaded({bytes,mime,text,url});
    }
    void read().catch(e=>{if(!ctl.signal.aborted)setError(e.message);});
    return ()=>{ctl.abort();if(url)URL.revokeObjectURL(url);};
  },[base,ref,row.name,row.version.sha256]);
  return <section className="dt-preview"><h4>{row.name}</h4>
    {error?<p role="alert">{error}</p>:!loaded?<p role="status">正在核对交付文件…</p>:<>
      <a href={loaded.url} download={row.name}>下载已核对原件</a>
      {loaded.mime?.startsWith('image/')?<img src={loaded.url} alt={row.name}/>:loaded.mime==='application/pdf'?<iframe title={row.name} src={loaded.url}/>:
        /\.pptx$/i.test(row.name)?<Suspense fallback="正在打开演示文稿…"><Slides bytes={loaded.bytes} file={{name:row.name,path:row.name,route:'',round:1,sha256:row.version.sha256,source:'snapshot'}}/></Suspense>:
        /\.xlsx$/i.test(row.name)?<Suspense fallback="正在打开工作簿…"><Workbook bytes={loaded.bytes}/></Suspense>:
        loaded.text!==undefined?<><pre>{loaded.text}</pre>{loaded.bytes.length>65536&&<small>显示前 64 KiB。</small>}</>:<p>可下载原件，在对应应用中打开。</p>}
    </>}
  </section>;
}
