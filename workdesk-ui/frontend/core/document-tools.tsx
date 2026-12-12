import {useEffect, useRef, useState} from 'react';
import {coreClient as core, CoreRequestError} from './client';
import {DocumentForm, type DocumentInput, type Capability, type VersionTemplate, type ResourceVersionRef, templateFormat} from './document-form';
import './document-tools.css';

type ConversionSource = {file:string;sha256:string;ref?:ResourceVersionRef};
type ResourcePDF = {file:string;title?:string;ref:ResourceVersionRef};
type ResourceMerge = {source:ResourcePDF;choices:ResourcePDF[]};
type Target = {project_id:string; project_root?:string; task_id?:string; compose?:(text:string)=>void; subject?:string;projectOnly?:boolean; merge_pdf?:string; convert_file?:ConversionSource; resource_merge?:ResourceMerge; focus_job?:string};
type Binding = {task_id:string; attempt_id:string; spec_hash:string; title:string};
type Artifact = {path:string; relative_path?:string; sha256:string; bytes:number; mime:string};
type Decision = {path:string; sha256:string; decision:string; note?:string};
type Job = {id:string; state:string; project_id:string; task_id?:string; attempt_id?:string; authorization_id?:string;
  tool_version:string; artifacts?:Artifact[]; checks?:unknown; decisions?:Decision[]; summary?:string; error?:string; input_versions?:unknown};
const stateNames:Record<string,string>={QUEUED:'排队中',RUNNING:'运行中',COMPLETED:'已完成',FAILED:'失败',CANCELLED:'已取消',STOP_REQUESTED:'正在停止',STOP_UNKNOWN:'停止待核对',ORPHANED_UNKNOWN:'重启后待核对'};
const active = (job:Job)=>['QUEUED','RUNNING','STOP_REQUESTED'].includes(job.state);
const reason = (e:unknown)=>e instanceof Error ? e.message : '操作失败，请核对原记录。';
const baseName = (p:string)=>p.split(/[\\/]/).pop() || p;
const artifactUrl = (id:string,file:Artifact)=>'api/v2/jobs/'+encodeURIComponent(id)+'/artifact?'+new URLSearchParams({path:file.path,download:'1'});
const conversionFormats = {pdf:'PDF',docx:'Word 文档',md:'Markdown',html:'HTML'} as const;

function ConversionForm({source,disabled,submit,capabilities}:{source:ConversionSource;disabled:boolean;
  submit:(input:DocumentInput)=>void;capabilities:Record<string,Capability>}) {
  type Format=keyof typeof conversionFormats;
  const from=source.file.split('.').at(-1)?.toLowerCase()||'';
  const choices=(Object.keys(conversionFormats) as Format[]).filter(value=>value!==(from==='markdown'?'md':from));
  const [format,setFormat]=useState<Format>(choices[0]);
  const [basename,setBasename]=useState(baseName(source.file).replace(/\.[^.]+$/,'')+'-转换');
  const [error,setError]=useState('');
  const name=basename.trim()+'.'+format;
  const officePdf=(from==='docx'||from==='pptx')&&format==='pdf';
  const missingOffice=officePdf&&capabilities[from]?.operations?.render_pages===false;
  const dependencyMissing=missingOffice||capabilities[format]?.ready===false||(from==='pptx'&&capabilities.pptx?.ready===false);
  return <form onSubmit={event=>{
    event.preventDefault();setError('');
    if(!basename.trim()||/[\\/:*?"<>|]/.test(basename)||name.length>140){setError('请输入普通文件名，格式后缀会自动添加。');return;}
    if(!dependencyMissing)submit({files:[source.ref||source.file],parameters:{action:'convert',format,name,source_format:from,expected_input_sha256:source.sha256}});
  }}><fieldset disabled={disabled}>
    <label>源文件<output>{source.file}</output></label>
    <small>SHA-256 {source.sha256}</small>
    <div className="dt-cols"><label>保存格式<select value={format} onChange={event=>setFormat(event.target.value as Format)}>
      {choices.map(value=><option value={value} key={value}>{conversionFormats[value]}</option>)}
    </select></label><label>输出文件名<input required value={basename} onChange={event=>setBasename(event.target.value)}/></label></div>
    <p>{officePdf?'使用本机 Office 转换器导出原版式。':from==='pptx'?'按幻灯片顺序提取文字和表格正文。':
      from==='csv'?(format==='html'?'读取 UTF-8 CSV 并输出 HTML 表格。':'读取 UTF-8 CSV 并转换数据正文。'):'转换可读取的正文，扫描件可先做 OCR。'}</p>
    {error&&<p role="alert">{error}</p>}
    {dependencyMissing&&<p role="status">{missingOffice?'当前实例缺少 Office 页面渲染组件。':'当前实例缺少所需的文档组件。'}</p>}
    <button type="submit" disabled={dependencyMissing}>确认转换并登记作业</button>
  </fieldset></form>;
}

function ResourceMergeForm({merge,disabled,submit}:{merge:ResourceMerge;disabled:boolean;submit:(input:DocumentInput)=>void}) {
  const [selected,setSelected]=useState<ResourcePDF[]>([]),[choice,setChoice]=useState(''),[basename,setBasename]=useState('合并文件');
  const remaining=merge.choices.filter(file=>!selected.some(other=>other.ref.source===file.ref.source));
  const candidate=remaining.find(file=>file.ref.source===choice);
  const name=basename.trim()+'.pdf';
  const validName=!!basename.trim()&&!/[\\/:*?"<>|]/.test(basename)&&name.length<=140;
  return <form onSubmit={event=>{
    event.preventDefault();
    if(validName&&selected.length)submit({files:[merge.source,...selected].map(file=>file.ref),parameters:{action:'edit',format:'pdf',name}});
  }}><fieldset disabled={disabled}>
    <ol aria-label="合并顺序"><li>{merge.source.file}</li>{selected.map(file=><li key={file.ref.source}>{file.file}{' '}
      <button type="button" aria-label={'移除 '+file.file} onClick={()=>setSelected(previous=>previous.filter(item=>item!==file))}>移除</button>
    </li>)}</ol>
    {remaining.length>0&&<><label>添加其他 PDF 资料<select value={choice} onChange={event=>setChoice(event.target.value)}>
      <option value="">请选择 PDF</option>{remaining.map(file=><option key={file.ref.source} value={file.ref.source}>
        {file.title&&file.title!==file.file?file.title+' · ':''}{file.file}
      </option>)}</select></label>
      <button type="button" disabled={!candidate||selected.length>=15} onClick={()=>{
        if(candidate){setSelected([...selected,candidate]);setChoice('');}
      }}>追加到合并顺序</button></>}
    {!selected.length&&!remaining.length&&<p>资料空间至少要有两份 PDF 才能合并。</p>}
    <label>输出文件名<input required value={basename} onChange={event=>setBasename(event.target.value)}/></label>
    <button type="submit" disabled={!validName||!selected.length}>确认合并并登记作业</button>
  </fieldset></form>;
}

export function ArtifactPreview({job,file,onClose}:{job:string;file:Artifact;onClose:()=>void}){
  const [body,setBody]=useState(''),[error,setError]=useState(''),[blob,setBlob]=useState('');
  const mime=file.mime.split(';')[0];
  const renderedHtml=mime==='text/html'&&file.relative_path==='results/'+job+'/preview/index.html'&&/[\\/]preview[\\/]index\.html$/i.test(file.path);
  const binary=['image/png','image/jpeg','application/pdf'].includes(mime);
  useEffect(()=>{
    const ctl=new AbortController();let url='';
    (async()=>{
      const res=await fetch(artifactUrl(job,file),{signal:ctl.signal,cache:'no-store'});
      if(!res.ok)throw Error('成果版本读取失败，请重新核对。');
      if(binary){const data=await res.blob();if(!ctl.signal.aborted){url=URL.createObjectURL(new Blob([data],{type:mime}));setBlob(url);}}
      else{const text=await res.text();if(!ctl.signal.aborted)setBody(text.slice(0,64000));}
    })().catch(e=>{if(!ctl.signal.aborted)setError(reason(e));});
    return ()=>{ctl.abort();if(url)URL.revokeObjectURL(url);};
  },[job,file.path,file.sha256,mime,binary]);
  return <div className="dt-preview"><button type="button" onClick={onClose}>收起预览</button>
    {error?<p role="alert">{error}</p>:blob?(mime==='application/pdf'?<iframe title={baseName(file.path)} src={blob}/>:<img alt={baseName(file.path)} src={blob}/>)
      :renderedHtml&&body?<iframe sandbox="" title="排版预览" srcDoc={'<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; form-action \'none\'; base-uri \'none\'">'+body}/>
      :<pre>{body||'正在读取预览…'}</pre>}</div>;
}

const suggestions=[
  ['整理成表格','把本轮结果整理成 Excel，保留单位和来源，核对关键数值并交付新文件。'],
  ['统一格式','统一本轮文档的标题、编号和图注格式，保留正文与数据，另存新版本并说明改动。'],
  ['核对文档','核对本轮交付文档的数据、单位和引用，列出问题及其位置，先不修改原文件。']
];
export default function DocumentTools({context,onClose}:{context:Target;onClose:()=>void}){
  const [contexts,setContexts]=useState<Binding[]>([]),[attempt,setAttempt]=useState('');
  const [ready,setReady]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
  const [catalog,setCatalog]=useState<{capabilities?:Record<string,Capability>;probe_state?:string}>({});
  const [version,refresh]=useState(0),[jobs,setJobs]=useState<Job[]>([]),[unknown,setUnknown]=useState('');
  const [historyCount,showMore]=useState(20),[more,setMore]=useState(false);
  const [focusId,setFocusId]=useState(context.focus_job||''),[focusJob,setFocusJob]=useState<Job|null>(null);
  const [template,setTemplate]=useState<VersionTemplate|null>(null);
  const formArea=useRef<HTMLDivElement>(null);
  const [preview,setPreview]=useState<{job:string;file:Artifact}|null>(null);
  const [decision,setDecision]=useState<{job:string;file:Artifact;value:'accept'|'revise'}|null>(null),[note,setNote]=useState('');
  const alive=useRef(true),lock=useRef(false);
  const binding=contexts.find(c=>c.attempt_id===attempt);
  const taskId=context.task_id||binding?.task_id;
  useEffect(()=>{
    alive.current=true;
    const ctl=new AbortController();
    (async()=>{
      const identity=await core.loadIdentity(ctl.signal);
      if(identity.core_engine!=='go'||identity.protocol!==2)throw Error('此实例尚未启用文档工具。');
      const [catalog,{contexts:all}]=await Promise.all([
        core.request<{tools:Array<{tool_version:string;worker_present:boolean;capabilities?:Record<string,Capability>;probe_state?:string}>}>('v2/tools',{signal:ctl.signal}),
        context.project_id?core.request<{contexts:Binding[]}>('v2/tool-contexts?'+new URLSearchParams({project_id:context.project_id}),{signal:ctl.signal}):{contexts:[]}
      ]);
      if(ctl.signal.aborted)return;
      const documentTool=catalog.tools.find(t=>t.tool_version==='document/1');
      if(!documentTool?.worker_present)throw Error('此实例的文档执行器尚未就绪。');
      setCatalog(documentTool);
      const valid=context.task_id?all.filter(c=>c.task_id===context.task_id):all;
      setContexts(valid);if(context.task_id&&valid.length)setAttempt(valid[0].attempt_id);
      setUnknown(core.uncertainCommands().find(c=>c.kind.startsWith('tool.'))?.id||'');setReady(true);
    })().catch(e=>{if(!ctl.signal.aborted)setError(reason(e));});
    return ()=>{alive.current=false;ctl.abort();};
  },[context.project_id,context.task_id]);
  useEffect(()=>{
    const ctl=new AbortController();let timer:ReturnType<typeof setTimeout>;
    async function poll(){
      try{
        const query=new URLSearchParams({limit:'50',...(context.project_id?{project_id:context.project_id}:{resource_only:'1'})});
        if(taskId)query.set('task_id',taskId);
        const rows:Job[]=[];let hasMore=false;
        do{
          const data=await core.request<{jobs:Job[];has_more?:boolean;cursor?:string}>('v2/jobs?'+query,{signal:ctl.signal});
          rows.push(...data.jobs.filter(j=>j.tool_version==='document/1'));
          hasMore=!!data.has_more && !!data.cursor && String(data.cursor)!==query.get('cursor');
          if(hasMore)query.set('cursor',String(data.cursor));
        }while(hasMore&&rows.length<historyCount);
        let current:Job|null=null;
        if(focusId)current=await core.request<Job>('v2/jobs/'+encodeURIComponent(focusId),{signal:ctl.signal});
        if(ctl.signal.aborted)return;
        setJobs(rows.slice(0,historyCount));setMore(rows.length>historyCount||hasMore);
        setFocusJob(current&&current.project_id===context.project_id&&(!taskId||current.task_id===taskId)?current:null);
        if(rows.some(active)||(current&&active(current)))timer=setTimeout(poll,1600);
      }catch(e){if(!ctl.signal.aborted)setError(reason(e));}
    }
    if(ready)void poll();
    return ()=>{ctl.abort();clearTimeout(timer);};
  },[context.project_id,taskId,ready,version,historyCount,focusId]);
  async function perform(action:()=>Promise<string>){
    if(lock.current)return;
    lock.current=true;setBusy(true);setError('');setNotice('');
    try{const msg=await action();if(alive.current){setNotice(msg);refresh(n=>n+1);}}
    catch(e){if(alive.current){setError(reason(e));if(e instanceof CoreRequestError&&e.unknown)setUnknown(e.commandId||'');}}
    finally{lock.current=false;if(alive.current)setBusy(false);}
  }
  function submit(input:DocumentInput){
    void perform(async()=>{
      if(context.task_id&&!binding)throw Error('当前任务没有可绑定的执行尝试。');
      const {receipt}=await core.command('tool.authorize',{project_id:context.project_id,tool_version:'document/1',
        input_files:input.files,parameters:input.parameters,confirm:true,
        ...(binding?{task_id:binding.task_id,attempt_id:binding.attempt_id,spec_hash:binding.spec_hash}:{})});
      if(!receipt?.authorization_id)throw Error('授权回执缺少身份，请核对原操作。');
      if(!alive.current)return '';
      const run=await core.command('tool.run',{authorization_id:receipt.authorization_id});
      if(!run.receipt?.invocation_id)throw Error('运行回执缺少作业身份，请核对记录。');
      if(alive.current)setFocusId(run.receipt.invocation_id);
      return '已登记文档作业 '+run.receipt.invocation_id;
    });
  }
  const blocked=busy||!!unknown||!ready;
  const list=focusJob?[focusJob,...jobs.filter(j=>j.id!==focusJob.id)]:jobs;
  const [projectOnly,setProjectOnly]=useState(false);
  if(projectOnly)return <DocumentTools context={{project_id:context.project_id,project_root:context.project_root,projectOnly:true}} onClose={onClose}/>;
  const manual=(
    <>{context.project_id&&<label>关联任务<select disabled={blocked} value={attempt} onChange={e=>{setAttempt(e.target.value);setFocusId(context.focus_job||'');setFocusJob(null);setJobs([]);setDecision(null);setPreview(null);setTemplate(null);}}>
      {!context.task_id&&<option value="">仅关联当前项目</option>}
      {context.task_id&&!contexts.length&&<option value="">当前任务暂无可绑定的尝试</option>}
      {contexts.map(c=><option key={c.attempt_id} value={c.attempt_id}>{Array.from(c.title||c.task_id).slice(0,18).join('')} · {c.attempt_id.slice(0,8)}</option>)}</select></label>}
    <div ref={formArea}>{context.convert_file&&!template?
      <ConversionForm source={context.convert_file} disabled={blocked||!!context.task_id&&!binding} submit={submit} capabilities={catalog.capabilities||{}}/>:
      context.resource_merge?<><ResourceMergeForm merge={context.resource_merge} disabled={blocked||catalog.capabilities?.pdf?.ready===false} submit={submit}/>
        {catalog.capabilities?.pdf?.ready===false&&<p role="status">当前实例缺少 PDF 文档组件。</p>}</>:
      <DocumentForm key={template?template.ref.source+':'+template.ref.entry+':'+template.ref.sha256:'manual'} template={template} clearTemplate={()=>setTemplate(null)} disabled={blocked||!!context.task_id&&!binding} submit={submit} capabilities={catalog.capabilities||{}} checked={catalog.probe_state==='CHECKED'} mergePdf={context.merge_pdf}/>}</div></>
  );
  return <section className="dt-panel">
    <header><h2>{context.convert_file?'转换文件格式':context.resource_merge?'合并 PDF':context.focus_job?'文档作业详情':'文档工具'}</h2><button onClick={onClose}>关闭</button></header>
    <p className="dt-root" title={context.project_root}>{context.subject||context.project_root||'资料空间'}</p>
    {(!context.focus_job||template)&&(context.convert_file||context.merge_pdf||context.resource_merge||template?
      manual:<>
    {context.compose&&<div className="dt-suggestions">
      <strong>带回原对话，发送前可改</strong>
      <div className="dt-actions">{suggestions.map(([label,text])=><button key={label} type="button"
        onClick={()=>{onClose();context.compose?.(text);}}>{label}</button>)}</div>
    </div>}
      {ready&&context.task_id&&!contexts.length?
        <p className="dt-unbound">此任务无法关联手动作业。<button type="button" disabled={blocked} onClick={()=>setProjectOnly(true)}>以项目单独操作</button></p>:
    <details className="dt-manual" open={context.projectOnly}><summary>手动指定文档操作</summary>{manual}</details>}</>)}
    {error&&<p role="alert">{error}</p>}{notice&&<p role="status">{notice}</p>}
    {unknown&&<p>待核对操作 <code>{unknown}</code> <button disabled={busy} onClick={()=>perform(async()=>{
      const r=await core.receipt(unknown);if(r.state!=='RECORDED')return '原操作仍待核对。';
      if(alive.current)setUnknown(core.uncertainCommands().find(c=>c.kind.startsWith('tool.'))?.id||'');
      return '原操作回执已取得，请核对作业记录。';
    })}>查询原回执</button></p>}
    <header><h3>文档作业与成果</h3><button disabled={!ready||busy} onClick={()=>refresh(n=>n+1)}>刷新</button></header>
    {ready&&!list.length&&<p>暂无文档作业。</p>}
    {(context.focus_job?(focusJob?[focusJob]:[]):list).map(job=><article key={job.id}><header><strong>{stateNames[job.state]||job.state}</strong>
      {active(job)&&job.state!=='STOP_REQUESTED'&&<button disabled={blocked} onClick={()=>perform(async()=>{await core.command('tool.cancel',{invocation_id:job.id});return '已登记停止请求。';})}>停止作业</button>}</header>
      {job.error&&<p role="alert">{job.error}</p>}{job.summary&&<p>{job.summary}</p>}
      <details><summary>授权与执行记录</summary><dl>
        {[['作业',job.id],['授权',job.authorization_id],['项目',job.project_id],['任务',job.task_id],['执行尝试',job.attempt_id]].map(([k,v])=>v&&<div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
        {!!job.input_versions&&<pre>{JSON.stringify(job.input_versions,null,2)}</pre>}</details>
      {Array.isArray(job.checks)&&job.checks.length>0&&<details open={job.checks.some(check=>check.state==='FAILED')}><summary>版本检查（{job.checks.length} 项）</summary><ul>{job.checks.map((check,i)=><li key={i}>
        {check.detail||check.kind} · {({PASSED:'通过',FAILED:'未通过',PENDING:'待检查',SKIPPED:'已跳过'} as Record<string,string>)[check.state]||check.state}
      </li>)}</ul></details>}
      {job.artifacts?.map((file,index)=><div className="dt-file" key={file.path}><strong>{baseName(file.path)}</strong>
        <small>{file.bytes.toLocaleString()} 字节 · SHA-256 {file.sha256.slice(0,12)}</small>
        <div className="dt-actions"><a href={artifactUrl(job.id,file)} download>下载</a>
        {/^(text\/|application\/(pdf|json)|image\/(png|jpeg))/.test(file.mime)&&<button onClick={()=>setPreview({job:job.id,file})}>预览</button>}
        {context.project_id&&templateFormat(file.path)&&<button disabled={blocked} onClick={()=>{
          const format=templateFormat(file.path);if(!format)return;
          setTemplate({name:baseName(file.path),format,ref:{kind:'job',source:job.id,entry:String(index),sha256:file.sha256}});
          setError('');setNotice('');formArea.current?.scrollIntoView({block:'start'});
        }}>以此版本继续修改</button>}
        {(['accept','revise'] as const).map(value=><button key={value} disabled={blocked} onClick={()=>{setNote('');setDecision({job:job.id,file,value});}}>{value==='accept'?'验收':'退回修改'}</button>)}</div>
        {job.decisions?.filter(d=>d.path===file.path&&d.sha256===file.sha256).map((d,i)=><p key={i}>{d.decision==='accept'?'已验收':'已退回'}{d.note&&' · '+d.note}</p>)}
        {preview?.job===job.id&&preview.file.path===file.path&&<ArtifactPreview key={file.sha256} job={job.id} file={file} onClose={()=>setPreview(null)}/>}
        {decision?.job===job.id&&decision.file.path===file.path&&<form onSubmit={e=>{e.preventDefault();void perform(async()=>{
          await core.command('tool.decide',{invocation_id:job.id,path:file.path,sha256:decision.file.sha256,decision:decision.value,note,confirm:true});
          if(alive.current)setDecision(null);return '已记录该版本的验收意见。';
        });}}><label>版本意见<input value={note} maxLength={500} onChange={e=>setNote(e.target.value)}/></label>
          <button disabled={blocked}>{decision.value==='accept'?'确认验收此版本':'确认退回此版本'}</button> <button type="button" onClick={()=>setDecision(null)}>取消</button></form>}
      </div>)}</article>)}
    {more&&!context.focus_job&&<button onClick={()=>showMore(n=>n+20)}>更多作业</button>}
  </section>;
}
