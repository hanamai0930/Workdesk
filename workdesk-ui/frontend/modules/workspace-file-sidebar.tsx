import {useEffect,useState} from 'react';
import {ArrowLeft,ArrowUpRight,FileText,Folder,PanelRight,X} from 'lucide-react';
import {SafeMarkdown} from '../components/safe-markdown';
import {coreClient} from '../core/client';
import {isMarkdownPath} from './workspace-chat-data';

type Entry={name:string;file:string;directory:boolean};
type Preview={file:string;kind:string;sha256:string;content?:string;image?:string};

export function WorkspaceFileSidebar({project,onClose}:{project:string;onClose:()=>void}) {
  const [folder,setFolder]=useState('');
  const [file,setFile]=useState('');
  const [entries,setEntries]=useState<Entry[]>();
  const [preview,setPreview]=useState<Preview>();
  const [error,setError]=useState('');
  const [revision,reload]=useState(0);
  useEffect(()=>{
    const controller=new AbortController();
    const signal=controller.signal;
    setError('');setEntries(undefined);setPreview(undefined);
    const route=file?'file-inspect?'+new URLSearchParams({project,file}):'work-files?'+new URLSearchParams({project,folder});
    const request=file
      ? coreClient.request<Preview>('v1/'+route,{signal}).then(result=>{if(!signal.aborted)setPreview(result);})
      : coreClient.request<{files:Entry[]}>('v1/'+route,{signal}).then(result=>{if(!signal.aborted)setEntries(result.files);});
    void request.catch(cause=>{if(!signal.aborted)setError(cause instanceof Error?cause.message:'读取文件失败。');});
    return ()=>controller.abort();
  },[project,folder,file,revision]);

  const detailHref='#files/'+encodeURIComponent(project);
  return <aside className="sidepanel wd-chat-inspector" aria-label="工作侧栏">
    <header className="panelhead"><PanelRight aria-hidden="true"/><span>工作侧栏</span>
      <button type="button" className="ico" aria-label="关闭工作侧栏" onClick={onClose}><X aria-hidden="true"/></button>
    </header>
    <div className="panelbody">
      <div className="row wd-chat-files-head">
        {file?<button type="button" className="chip" onClick={()=>setFile('')}><ArrowLeft aria-hidden="true"/>返回文件列表</button>:
          <h3>工作区文件</h3>}
        <a className="chip" href={detailHref}>查看全部<ArrowUpRight aria-hidden="true"/></a>
      </div>
      {!file&&folder&&<button type="button" className="chip" onClick={()=>setFolder(folder.split('/').slice(0,-1).join('/'))}>
        <ArrowLeft aria-hidden="true"/>上一级
      </button>}
      {error?<p role="alert">{error} <button type="button" className="chip" onClick={()=>reload(value=>value+1)}>重新读取</button></p>:
        file?(preview?<section className="detailbox wd-chat-file-preview">
          <h3>{preview.file}</h3>
          {preview.kind==='text'?(isMarkdownPath(preview.file)?<SafeMarkdown text={preview.content||''}/>:<pre>{preview.content}</pre>):
            preview.kind==='image'&&preview.image?<img src={preview.image} alt={preview.file}/>:
            preview.kind==='pdf'?<>
              <button type="button" className="chip" onClick={()=>window.dispatchEvent(new CustomEvent('workdesk-document-tools',{
                detail:{project_id:project,merge_pdf:preview.file},
              }))}>合并 PDF</button>
              <iframe title="PDF 文件预览" src={'api/file-preview?'+new URLSearchParams({
                project,file:preview.file,sha256:preview.sha256,
              })}/>
            </>:
            <p>可在「文件与版本」查看文件信息。</p>}
        </section>:<p role="status">正在读取文件…</p>):
          entries?<div className="wd-chat-files-list">
            {entries.length?entries.map(entry=><button type="button" className="chip" key={entry.file} onClick={()=>
              entry.directory?setFolder(entry.file):setFile(entry.file)}>
              {entry.directory?<Folder aria-hidden="true"/>:<FileText aria-hidden="true"/>}{entry.name}
            </button>):<p>这个文件夹没有可浏览的文件。</p>}
          </div>:<p role="status">正在读取工作区文件…</p>}
    </div>
  </aside>;
}
