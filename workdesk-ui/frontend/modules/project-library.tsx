import {useEffect,useState} from 'react';
import {ChevronRight,Download,FileText,Folder,History,RefreshCw,Search} from 'lucide-react';
import {Button} from '../components/ui/button';
import {coreClient} from '../core/client';
import {FileAnchor,FileSurface} from '../components/file-actions';
import {projectFile,FileObjectContents,downloadWorkspaceFile,type WorkspaceFilePreview} from './workspace-file-sidebar';
import type {Project} from './workspace-chat-data';
import './project-library.css';

type Entry={file:string;name:string;directory:boolean;bytes:number|null};
type Snapshot={kind:string;name:string;source:string;task_id?:string;bytes:number;sha256:string;at:number;
  version:{kind:string;source:string;entry:string;sha256:string}};
type MaterialPage={materials:Snapshot[];cursor:string;has_more:boolean};
const href=(project_id:string,params:Record<string,string>={})=>'#resources/library?'+new URLSearchParams({project_id,...params});
const formatSize=(bytes:number)=>bytes<1024?bytes+' B':bytes<1048576?(bytes/1024).toFixed(1)+' KB':(bytes/1048576).toFixed(1)+' MB';
const matches=(name:string,query:string)=>name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());
const message=(e:unknown)=>e instanceof Error?e.message:'读取资料失败。';

function useListing<T>(url:string,revision:number) {
  const [state,setState]=useState<{url:string;revision:number;data?:T;error?:string}>();
  useEffect(()=>{
    const ctl=new AbortController();
    coreClient.request<T>(url,{signal:ctl.signal})
      .then(data=>{if(!ctl.signal.aborted)setState({url,revision,data});})
      .catch(error=>{if(!ctl.signal.aborted)setState({url,revision,error:message(error)});});
    return ()=>ctl.abort();
  },[url,revision]);
  // Keep the current controls and filter during an explicit refresh of this URL only.
  return state?.url===url?{...state,refreshing:state.revision!==revision}:undefined;
}

function Filter({value,onChange,label}:{value:string;onChange:(s:string)=>void;label:string}) {
  return <label className="wd-resource-search"><Search size={16} aria-hidden="true"/>
    <input type="search" value={value} aria-label={label} placeholder={label} onChange={event=>onChange(event.target.value)}/>
  </label>;
}

function CurrentFolder({project,folder,revision}:{project:string;folder:string;revision:number}) {
  const [query,setQuery]=useState('');
  const content=useListing<{files:Entry[];limited:boolean}>('v1/work-files?'+new URLSearchParams({project,folder}),revision);
  if(!content)return <p role="status">正在读取目录…</p>;
  if(!content.data)return <p className="wd-resource-error" role="alert">{content.error}</p>;
  const files=content.data.files.filter(row=>matches(row.name,query));
  return <>
    <div className="pl-tools"><Filter value={query} onChange={setQuery} label="搜索当前目录"/>
      <span role="status">{files.length} 项</span></div>
    {content.data.limited&&<p role="status">此目录只列出前 500 项，搜索范围限于已列出的内容。</p>}
    <ul aria-label="项目文件" aria-busy={content.refreshing} className="pl-list">{files.map(row=><li key={row.file}>
      {row.directory?<a href={href(project,{folder:row.file})}>
        <Folder aria-hidden="true"/><span>{row.name}</span><small>文件夹</small>
      </a>:<FileAnchor href={href(project,{file:row.file})} file={projectFile(project,row.file)}>
        <FileText aria-hidden="true"/><span>{row.name}</span><small>{row.bytes===null?'':formatSize(row.bytes)}</small>
      </FileAnchor>}
    </li>)}</ul>
    {!files.length&&<p role="status">{query?'没有匹配的文件或文件夹。':'此目录暂无可浏览的文件。'}</p>}
  </>;
}

function CurrentFile({project,file,revision}:{project:string;file:string;revision:number}) {
  const [sheet,setSheet]=useState<string>();
  const content=useListing<WorkspaceFilePreview & {bytes:number}>('v1/file-inspect?'+new URLSearchParams({
    project,file,objects:'1',...(sheet===undefined?{}:{sheet}),
  }),revision);
  if(!content)return <p role="status">正在打开文件…</p>;
  const preview=content.data;
  if(!preview||preview.file!==file)return <p className="wd-resource-error" role="alert">{content.error||'文件路径已变化，请返回目录重新选择。'}</p>;
  return <section className="pl-preview" aria-label="当前项目文件" aria-busy={content.refreshing}>
    <header>
      <h2>{file.split('/').at(-1)}</h2>
      <span title={'SHA-256 '+preview.sha256}>{formatSize(preview.bytes)}</span>
      {(preview.data!==undefined||preview.kind==='text')&&
        <Button type="button" variant="outline" size="sm" disabled={content.refreshing} onClick={()=>downloadWorkspaceFile(preview)}><Download/>下载文件</Button>}
    </header>
    <FileSurface file={projectFile(project,file,preview)}>
      <FileObjectContents key={preview.sha256} preview={preview} onSheet={setSheet}/>
    </FileSurface>
  </section>;
}

function Snapshots({project}:{project:string}) {
  const [query,setQuery]=useState('');
  const [cursor,setCursor]=useState('0');
  const [rows,setRows]=useState<Snapshot[]>([]);
  const [busy,setBusy]=useState('');
  const [error,setError]=useState('');
  const base='v2/projects/'+encodeURIComponent(project)+'/';
  const [revision,retry]=useState(0);
  const page=useListing<MaterialPage>(base+'materials?'+new URLSearchParams({limit:'100',cursor}),revision);
  useEffect(()=>{
    if(page?.data){
      // Materials may also contain replies, original inputs and selections. Only list saved outputs.
      const snapshots=page.data.materials.filter(row=>row.kind==='result'||row.kind==='job');
      setRows(prev=>[...new Map([...prev,...snapshots].map(row=>[JSON.stringify(row.version),row])).values()]);
    }
  },[page]);
  async function download(row:Snapshot) {
    const origin=location.hash;
    setBusy(JSON.stringify(row.version));setError('');
    try{
      const archive=await coreClient.request<{data:string}>(base+'export?'+new URLSearchParams({version:JSON.stringify(row.version),encoding:'base64'}));
      if(location.hash===origin)downloadWorkspaceFile({file:row.name+'.zip',kind:'binary',mime:'application/zip',data:archive.data,sha256:''});
    }catch(cause){setError(message(cause));}finally{setBusy('');}
  }
  const visible=rows.filter(row=>matches(row.name,query));
  return <>
    <div className="pl-tools"><Filter value={query} onChange={setQuery} label="搜索已加载的交付文件"/>
      <span role="status">{visible.length} 项</span></div>
    <p className="pl-note">按交付记录查找文件。下载前会核对内容，文件已变化时请在项目文件中查看。</p>
    {error&&<p className="wd-resource-error" role="alert">{error}</p>}
    <ul className="pl-list" aria-label="交付文件">{visible.map(row=><li key={JSON.stringify(row.version)}>
      <div className="pl-snapshot">
        <History aria-hidden="true"/>
        <div className="pl-snapshot-info">
          <strong>{row.name}</strong>
          <details>
            <summary>
              <small>{row.kind==='result'?'任务成果':'工具成果'} · {new Date(row.at*1000).toLocaleString()} · {formatSize(row.bytes)}</small>
              <span><ChevronRight aria-hidden="true"/>查看来源</span>
            </summary>
            <div className="pl-source">
              {row.task_id?<a href={(row.kind==='result'?'#results/':'#work/task/')+encodeURIComponent(row.task_id)}>查看来源任务</a>:<p>工具交付</p>}
              <p><b>SHA-256</b> <code>{row.sha256}</code></p>
            </div>
          </details>
        </div>
        <Button type="button" size="sm" variant="outline" disabled={!!busy} onClick={()=>void download(row)}
          title="下载 ZIP" aria-label={busy===JSON.stringify(row.version)?'正在打包…':'下载 ZIP'}>
          <Download/><span>{busy===JSON.stringify(row.version)?'正在打包…':'下载 ZIP'}</span>
        </Button>
      </div>
    </li>)}</ul>
    {!page?<p role="status">正在读取交付文件…</p>:page.error?
      <div className="wd-resource-error" role="alert">{page.error}<Button onClick={()=>retry(n=>n+1)}>重试</Button></div>:<>
        {!visible.length&&<p role="status">{query?'已加载的文件中没有匹配项。':page.data?.has_more?'本页没有交付文件。':'项目暂无交付文件。'}</p>}
        {page.data?.has_more&&<Button variant="outline" onClick={()=>setCursor(page.data!.cursor)}>加载更多</Button>}
      </>}
  </>;
}

export function ProjectLibrary({route}:{route:string}) {
  const params=new URLSearchParams(route.split('?')[1]);
  const [revision,refresh]=useState(0);
  const catalog=useListing<{projects:Project[]}>('v1/workspace-chats?scope=projects',revision);
  const projects=catalog?.data?.projects.filter(p=>p.kind!=='pure'&&!p.directory_execution_only)||[];
  // An incomplete deep link must never open a same-named file in another project.
  const id=params.get('project_id')??(params.has('file')||params.has('folder')?undefined:projects[0]?.id);
  const names=new Map<string,number>();
  for(const p of projects)names.set(p.name,(names.get(p.name)||0)+1);
  const project=projects.find(p=>p.id===id);
  const file=params.get('file')||'';
  const folder=file?file.split('/').slice(0,-1).join('/'):params.get('folder')||'';
  const segments=folder?folder.split('/'):[];
  const versions=params.get('versions')==='1';
  return <div className="wd-resource-content wd-project-library">
    <header className="wd-resource-header">
      <div><h1>资料库</h1><p>文件保留在项目原目录。</p></div>
      <Button type="button" variant="outline" size="sm" disabled={!catalog||catalog.refreshing} onClick={()=>refresh(n=>n+1)}><RefreshCw/>{catalog?.refreshing?'刷新中…':'刷新'}</Button>
    </header>
    {!catalog?<p role="status">正在读取项目…</p>:catalog.error?<p className="wd-resource-error" role="alert">{catalog.error}</p>:
      !projects.length?<div className="wd-resource-empty"><h2>暂无可浏览的项目</h2><a href="#workspace">前往工作区新建项目</a></div>:<>
      <div className="wd-resource-toolbar">
        <select aria-label="选择项目" value={project?.id||''} title={project?.root}
          onChange={event=>{location.hash=href(event.target.value,versions?{versions:'1'}:{});}}>
          {!project&&<option value="" disabled>请重新选择项目</option>}
          {projects.map(p=><option key={p.id} value={p.id}>{p.name}{(names.get(p.name)||0)>1?' · '+p.root:''}</option>)}
        </select>
        {project&&<nav aria-label="项目文件与交付">
          <a aria-current={versions?undefined:'page'} href={href(project.id)}>项目文件</a>
          <a aria-current={versions?'page':undefined} href={href(project.id,{versions:'1'})}>交付文件</a>
        </nav>}
      </div>
      {!project?<p role="alert">此项目已不可用，请重新选择。</p>:versions?<Snapshots key={project.id+":"+catalog.revision} project={project.id}/>:<>
        {(file||folder)&&<nav className="pl-path" aria-label="项目目录">
          <a href={href(project.id)} title={project.root}><Folder aria-hidden="true"/>{project.name}</a>
          {segments.map((part,index)=><span key={index}><ChevronRight aria-hidden="true"/>
            <a href={href(project.id,{folder:segments.slice(0,index+1).join('/')})}>{part}</a>
          </span>)}
        </nav>}
        {file?<CurrentFile key={route} project={project.id} file={file} revision={catalog.revision}/>:<CurrentFolder key={route} project={project.id} folder={folder} revision={catalog.revision}/>}
      </>}
    </>}
  </div>;
}
