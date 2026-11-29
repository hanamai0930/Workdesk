import {useState,type ReactNode} from 'react';
import {type Manifest,type Version} from './coordination-types';

export function saveBlob(blob:Blob,filename:string){
  const url=URL.createObjectURL(blob);
  const a=document.createElement('a');
  a.href=url;a.download=filename;a.click();
  setTimeout(()=>URL.revokeObjectURL(url),30000);
}
export async function versionPackage(project:string,versions:Version[],signal?:AbortSignal){
  const q=new URLSearchParams({encoding:'base64'});
  versions.forEach(v=>q.append('version',JSON.stringify(v)));
  const response=await fetch('api/v2/projects/'+encodeURIComponent(project)+'/export?'+q,{cache:'no-store',credentials:'omit',signal});
  if(!response.ok){const error=await response.json().catch(()=>({}));throw Error(error.error||'成果版本导出失败。');}
  const {mime,bytes,data}=await response.json();
  if(mime!=='application/zip'||!Number.isSafeInteger(bytes)||bytes<=0||typeof data!=='string'||data.length!==4*Math.ceil(bytes/3))throw Error('未收到完整的项目导出包。');
  const binary=atob(data);
  if(binary.length!==bytes)throw Error('项目导出包字节数不符。');
  const archive=new Uint8Array(bytes);
  for(let i=0;i<bytes;i++)archive[i]=binary.charCodeAt(i);
  return new Blob([archive],{type:mime});
}
export function ExportVersion({project,version,children}:{project:string;version:Version;children:ReactNode}){
  const [busy,setBusy]=useState(false),[error,setError]=useState('');
  async function download(){
    setBusy(true);setError('');
    try{saveBlob(await versionPackage(project,[version]),'Workdesk-成果版本.zip');}
    catch(e){setError(e instanceof Error?e.message:'下载失败。');}
    finally{setBusy(false);}
  }
  return <><button type="button" disabled={busy} onClick={()=>void download()}>{children}</button>{error&&<small role="alert">{error}</small>}</>;
}
export function ExportManifest({project,manifest}:{project:string;manifest:Manifest}){
  const [busy,setBusy]=useState(false),[error,setError]=useState('');
  async function download(){
    setBusy(true);setError('');
    try{
      const {default:JSZip}=await import('jszip');
      const bundle=new JSZip();
      const files=[];
      // Export each exact version under the project's existing per-file size limit.
      for(const [idx,m] of manifest.entries.entries()){
        const signed=await versionPackage(project,[m.version]);
        const zip=await JSZip.loadAsync(await signed.arrayBuffer());
        const entries=zip.file(/^files\//).filter(f=>!f.dir);
        if(entries.length!==1)throw Error('交付版缺少项目文件。');
        const name='files/'+String(idx+1).padStart(3,'0')+'/'+entries[0].name.split('/').pop();
        bundle.file(name,await entries[0].async('uint8array'));
        files.push({node_id:m.node_id,version:m.version,archive_path:name});
      }
      bundle.file('manifest.json',JSON.stringify(manifest,null,2));
      bundle.file('archive-index.json',JSON.stringify(files,null,2));
      if(manifest.report_markdown)bundle.file('项目交付说明.md',manifest.report_markdown);
      saveBlob(await bundle.generateAsync({type:'blob'}),'Workdesk-项目交付.zip');
    }catch(e){setError(e instanceof Error?e.message:'交付包下载失败。');}
    finally{setBusy(false);}
  }
  return <><button type="button" disabled={busy} onClick={()=>void download()}>{busy?'正在准备交付包…':'下载整份交付包'}</button>{error&&<p role="alert">{error}</p>}</>;
}
