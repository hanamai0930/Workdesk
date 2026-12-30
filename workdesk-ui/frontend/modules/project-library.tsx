import {useEffect,useState,useSyncExternalStore} from 'react';
import {ChevronRight,Download,FileText,Folder,History,RefreshCw,Search} from 'lucide-react';
import {Button} from '../components/ui/button';
import {coreClient} from '../core/client';
import {FileAnchor,FileSurface,FileTools} from '../components/file-actions';
import {canConvertFile} from "../core/document-form";
import {projectFile,downloadWorkspaceFile} from './workspace-file-sidebar';
import {fileSize as formatSize,inlineFileLimit,uploadWorkspaceFile} from '../components/file-transfer';
import {FilePreview,type WorkspaceFilePreview} from './workspace-preview';
import type {Project} from './workspace-chat-data';
import './project-library.css';

type Entry={file:string;name:string;directory:boolean;bytes:number|null};
type Snapshot={kind:string;name:string;source:string;task_id?:string;bytes:number;sha256:string;at:number;
  version:{kind:string;source:string;entry:string;sha256:string}};
type MaterialPage={materials:Snapshot[];cursor:string;has_more:boolean};
const href=(project_id:string,params:Record<string,string>={})=>'#resources/library?'+new URLSearchParams({project_id,...params});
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

// A picker can span directories. Keep in-flight imports and selections with the
// exact project even if the user changes routes while the OS dialog is open.
type Pick={files:string[];busy:string;error:string;saved:number;cancel?:()=>void};
type SavedPick={id:string;revision:string;created:number;selected:{file:string;bytes:number;sha256:string}[]};
const picks=new Map<string,Pick>();
const listeners=new Set<()=>void>();
const emptyPick:Pick={files:[],busy:'',error:'',saved:0};
function subscribe(fn:()=>void){listeners.add(fn);return ()=>{listeners.delete(fn);};}
function pickFor(project:string){return picks.get(project)||emptyPick;}
function amend(project:string,values:Partial<Pick>){
  picks.set(project,{...pickFor(project),...values});
  listeners.forEach(notify=>notify());
}
function toggle(project:string,file:string){
  const {busy,files}=pickFor(project);
  if(!busy)amend(project,{error:'',files:files.includes(file)?files.filter(f=>f!==file):[...files,file]});
}
function Picker({project,refresh}:{project:string;refresh:()=>void}){
  const [showSaved,setSaved]=useState(false);
  const pick=useSyncExternalStore(subscribe,()=>pickFor(project));
  async function act(label:string,action:()=>Promise<void>){
    if(pickFor(project).busy)return;
    amend(project,{busy:label,error:''});
    try{await action();}catch(e){amend(project,{error:message(e)});}
    finally{amend(project,{busy:'',cancel:undefined});}
  }
  async function save(){
    await coreClient.command('file.selection-save',{project_id:project,files:pick.files});
    amend(project,{files:[],saved:pick.saved+1});setSaved(true);
  }
  async function add(items:File[]){
    const controller=new AbortController(),{signal}=controller;
    const total=items.reduce((sum,item)=>sum+item.size,0);
    const issues:string[]=[];
    amend(project,{cancel:()=>controller.abort()});
    try{
      for(const [index,item] of items.entries()){
        if(signal.aborted)break;
        try{
          const {file}=await uploadWorkspaceFile(project,item,{signal,stream:total>4*inlineFileLimit,
            progress:(loaded,size)=>amend(project,{busy:'正在导入 '+(index+1)+'/'+items.length+' · '+item.name+' · '+formatSize(loaded)+' / '+formatSize(size)})});
          amend(project,{files:[...new Set([...pickFor(project).files,file])]});
        }catch(error){
          if(!signal.aborted)issues.push(item.name+' · '+message(error));
          if(coreClient.uncertainCommands().length)break;
        }
      }
      if(signal.aborted)issues.push('已停止导入，已复制到项目的文件仍保留。');
      if(issues.length)amend(project,{error:issues.join('　')});
    }finally{refresh();}
  }
  function draft(row:SavedPick){
    const origin=location.hash;
    return act('正在创建草稿…',async()=>{
      const {receipt}=await coreClient.command<{draft:{id:string}}>('file.selection-draft',{id:row.id,revision:row.revision});
      if(location.hash===origin)location.hash='#work/draft/'+encodeURIComponent(receipt.draft.id);
    });
  }
  return <div className="pl-picker">
    <div className="pl-tools">
      <label className="pl-import">添加本机文件<input type="file" multiple disabled={!!pick.busy}
        aria-label="添加本机文件" onChange={e=>{
          const items=Array.from(e.currentTarget.files||[]);e.currentTarget.value='';
          if(items.length)void act('正在导入所选文件…',()=>add(items));
        }}/></label>
      <Button variant="outline" size="sm" aria-expanded={showSaved} onClick={()=>setSaved(v=>!v)}>已保存的清单</Button>
      {pick.files.length>0&&<>
        <Button size="sm" disabled={!!pick.busy} onClick={()=>void act('正在保存…',save)}>保存清单（{pick.files.length}）</Button>
        <Button variant="ghost" size="sm" disabled={!!pick.busy} onClick={()=>amend(project,{files:[],error:''})}>清空选择</Button>
      </>}
    </div>
    <p className="pl-note">导入副本保存到项目的 workdesk-inputs 文件夹。</p>
    {pick.busy&&<p role="status">{pick.busy} {pick.cancel&&<Button size="sm" variant="outline" onClick={pick.cancel}>取消导入</Button>}</p>}
    {pick.error&&<p className="wd-resource-error" role="alert">{pick.error}</p>}
    {pick.files.length>0&&<details><summary>查看所选路径</summary>{pick.files.map(f=><label key={f}>
      <input type="checkbox" checked disabled={!!pick.busy} onChange={()=>toggle(project,f)}/> {f}</label>)}</details>}
    {showSaved&&<SavedPicks project={project} pick={pick} draft={draft}/>}
  </div>;
}
function SavedPicks({project,pick,draft}:{project:string;pick:Pick;draft:(r:SavedPick)=>void}){
  const saved=useListing<{selections:SavedPick[]}>('v1/file-selections?'+new URLSearchParams({project}),pick.saved);
  return !saved?<p role="status">读取清单中…</p>:saved.error?<p role="alert">{saved.error}</p>:
    !saved.data?.selections.length?<p>尚未保存清单。可勾选不同目录中的文件后保存。</p>:
    <ul className="pl-list">{saved.data.selections.map(r=><li key={r.id}><div>
      <details><summary>{r.selected.length} 个文件 · {new Date(r.created*1000).toLocaleString()}</summary>
        {r.selected.map(f=><p key={f.file} title={f.sha256}>{f.file} · {formatSize(f.bytes)}</p>)}
      </details>
      <Button variant="outline" size="sm" disabled={!!pick.busy} onClick={()=>draft(r)}>用于新工作草稿</Button>
    </div></li>)}</ul>;
}

function CurrentFolder({project,folder,revision}:{project:string;folder:string;revision:number}) {
  const pick=useSyncExternalStore(subscribe,()=>pickFor(project));
  const [query,setQuery]=useState('');
  const content=useListing<{files:Entry[];limited:boolean}>('v1/work-files?'+new URLSearchParams({project,folder}),revision);
  if(!content)return <p role="status">正在读取目录…</p>;
  if(!content.data)return <p className="wd-resource-error" role="alert">{content.error}</p>;
  const files=content.data.files.filter(row=>matches(row.name,query));
  return <>
    <div className="pl-tools"><Filter value={query} onChange={setQuery} label="搜索当前目录"/>
      <span role="status">{files.length} 项</span></div>
    {content.data.limited&&<p role="status">此目录只列出前 500 项，搜索范围限于已列出的内容。</p>}
    <ul aria-label="项目文件" aria-busy={content.refreshing} className="pl-list">{files.map(row=><li key={row.file} className="pl-entry">
      {!row.directory&&<input type="checkbox" aria-label={'选择 '+row.name} disabled={!!pick.busy}
        checked={pick.files.includes(row.file)} onChange={()=>toggle(project,row.file)}/>}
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
  const [openError,setOpenError]=useState('');
  function tools(params:object){
    window.dispatchEvent(new CustomEvent('workdesk-document-tools',{detail:{project_id:project,...params}}));
  }
  const [preview,setPreview]=useState<WorkspaceFilePreview>();
  const actions=projectFile(project,file,preview);
  return <section className="pl-preview" aria-label="当前项目文件">
    <header>
      <h2>{file.split('/').at(-1)}</h2>
      <FileTools file={actions} label="下载文件"/>
      {preview&&<>
      <Button variant="outline" size="sm" onClick={async()=>{
        setOpenError('');
        try{await coreClient.request('open-project-file',{method:'POST',headers:{'Content-Type':'application/json'},
          body:JSON.stringify({project_id:project,file,sha256:preview.sha256})});}catch(e){setOpenError(message(e));}
      }}>在本机打开</Button>
      {preview.kind==='pdf'&&<Button variant="outline" size="sm" onClick={()=>tools({merge_pdf:file})}>合并 PDF</Button>}
      {canConvertFile(file)&&<Button variant="outline" size="sm" onClick={()=>tools({convert_file:{file,sha256:preview.sha256}})}>转换文件格式</Button>}
      </>}
    </header>
    {openError&&<p role="alert">{openError}</p>}
    <FileSurface file={actions}>
      <FilePreview key={revision} fileRef={projectFile(project,file).ref} onPreview={setPreview}/>
    </FileSurface>
  </section>;
}

const kinds:Record<string,string>={reply:'任务回复',selection:'选定材料',input:'工具输入',previous_result:'修订所用成果',result:'任务成果',job:'工具成果'};
type Comparison={identical:boolean;mode:string;start_line:number;versions:{name:string;bytes:number}[];
  left_lines:number;right_lines:number;left_excerpt:string[];right_excerpt:string[]};
function Snapshots({project}:{project:string}) {
  const [query,setQuery]=useState('');
  const [cursor,setCursor]=useState('0');
  const [selected,select]=useState<string[]>([]);
  const [comparison,setComparison]=useState<Comparison>();
  const [scope,setScope]=useState('delivery');
  const [rows,setRows]=useState<Snapshot[]>([]);
  const [busy,setBusy]=useState('');
  const [error,setError]=useState('');
  const base='v2/projects/'+encodeURIComponent(project)+'/';
  const [revision,retry]=useState(0);
  const page=useListing<MaterialPage>(base+'materials?'+new URLSearchParams({limit:'100',cursor}),revision);
  useEffect(()=>{
    if(page?.data){
      const loaded=page.data.materials;
      setRows(prev=>[...new Map([...prev,...loaded].map(row=>[JSON.stringify(row.version),row])).values()]);
    }
  },[page?.data]);
  async function process(refs:string[],compare=false) {
    const origin=location.hash;
    if(!refs.length||refs.length>32||busy)return;
    setBusy(compare?'compare':refs.length===1?refs[0]:'export');setError('');setComparison(undefined);
    try{
      if(compare){
        const result=await coreClient.request<Comparison>(base+'compare?'+new URLSearchParams({left:refs[0],right:refs[1]}));
        if(location.hash===origin)setComparison(result);
      }else{
        const query=new URLSearchParams({encoding:'base64'});
        refs.forEach(ref=>query.append('version',ref));
        const archive=await coreClient.request<{data:string}>(base+'export?'+query);
        const name=refs.length===1?rows.find(r=>JSON.stringify(r.version)===refs[0])?.name:undefined;
        if(location.hash===origin)downloadWorkspaceFile({file:(name||'项目材料与成果')+'.zip',kind:'binary',mime:'application/zip',data:archive.data,sha256:''});
      }
    }catch(cause){setError(message(cause));}finally{setBusy('');}
  }
  const visible=rows.filter(row=>(scope==='all'||row.kind==='job'||row.kind==='result')&&matches(row.name,query));
  return <>
    <div className="pl-tools"><Filter value={query} onChange={setQuery} label="搜索已加载的文件"/>
      <select aria-label="材料范围" value={scope} onChange={e=>{setScope(e.target.value);select([]);setComparison(undefined);}}>
        <option value="delivery">交付文件</option><option value="all">全部材料与回复</option>
      </select><span role="status">{visible.length} 项</span></div>
    {!!selected.length&&<div className="pl-tools">
      <Button size="sm" variant="outline" disabled={!!busy||selected.length!==2} onClick={()=>void process(selected,true)}>比较两个文件</Button>
      <Button size="sm" disabled={!!busy} onClick={()=>void process(selected)}>导出选定文件（{selected.length}）</Button>
      <Button size="sm" variant="ghost" disabled={!!busy} onClick={()=>{select([]);setComparison(undefined);}}>清空选择</Button>
    </div>}
    {busy&&<p role="status">{busy==='compare'?'正在比较…':'正在准备导出…'}</p>}
    {comparison&&<div className="pl-comparison" role="status">
      <strong>{comparison.identical?'文件内容一致':'文件内容有变化'}</strong>
      {comparison.versions.map((v,i)=><div key={i}>{v.name} · {formatSize(v.bytes)}
        {!comparison.identical&&comparison.mode==='text'&&<pre>从第 {comparison.start_line} 行起，变化范围 {i?comparison.right_lines:comparison.left_lines} 行（最多展示 80 行）{'\n'}
          {(i?comparison.right_excerpt:comparison.left_excerpt).join('\n')}</pre>}
      </div>)}
    </div>}
    <p className="pl-note">按交付记录查找文件。下载前会核对内容，文件已变化时请在项目文件中查看。</p>
    {error&&<p className="wd-resource-error" role="alert">{error}</p>}
    <ul className="pl-list" aria-label="交付文件">{visible.map(row=><li key={JSON.stringify(row.version)}>
      <div className="pl-snapshot">
        <input type="checkbox" aria-label={'选择 '+row.name} checked={selected.includes(JSON.stringify(row.version))}
          disabled={!!busy||selected.length>=32&&!selected.includes(JSON.stringify(row.version))} onChange={e=>{
            const ref=JSON.stringify(row.version);select(e.target.checked?[...selected,ref]:selected.filter(r=>r!==ref));setComparison(undefined);
          }}/>
        <History aria-hidden="true"/>
        <div className="pl-snapshot-info">
          <strong>{row.name}</strong>
          <details>
            <summary>
              <small>{kinds[row.kind]||'材料'} · {new Date(row.at*1000).toLocaleString()} · {formatSize(row.bytes)}</small>
              <span><ChevronRight aria-hidden="true"/>查看来源</span>
            </summary>
            <div className="pl-source">
              {row.task_id?<a href={(row.kind==='result'?'#results/':'#work/task/')+encodeURIComponent(row.task_id)}>查看来源任务</a>:<p>工具交付</p>}
              <p><b>SHA-256</b> <code>{row.sha256}</code></p>
            </div>
          </details>
        </div>
        <Button type="button" size="sm" variant="outline" disabled={!!busy} onClick={()=>void process([JSON.stringify(row.version)])}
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
      <div><h1>项目文件</h1><p>文件保留在项目原目录。</p></div>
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
        {!file&&<Picker key={project.id} project={project.id} refresh={()=>refresh(n=>n+1)}/>}
        {file?<CurrentFile key={route+catalog.revision} project={project.id} file={file} revision={catalog.revision}/>:<CurrentFolder key={route} project={project.id} folder={folder} revision={catalog.revision}/>}
      </>}
    </>}
  </div>;
}
