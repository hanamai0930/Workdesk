import {Fragment,useEffect,useRef,useState,type CSSProperties,type ReactNode} from 'react';
import {ArrowRightLeft,ArrowUp,FileSpreadsheet,FileText,Folder,PanelRight,Sparkles} from 'lucide-react';
import {coreClient as core} from '../core/client';
import {partnerRunning,partnerStateLabel,type PartnerRun} from '../core/partner-runtime';
import {Template} from '../components/template';
import {SafeMarkdown} from '../components/safe-markdown';
import {isOutputImage,OutputImages,type OutputImage} from '../components/output-images';
import {QuickWorkspace,useQuickWorkspaceView} from './quick-workspace';
import {TaskFilePreview,type ResultFile} from './task-file-preview';
import {independentAppearance} from './independent-work';
import {TurnAccess,WindowPermissionRecovery} from './native-work';
import {TurnModelPicker,partnerName,turnModelName,type TurnConnection} from './task-model-picker';
import type {TaskDetail,Job,Decision,Version,ToolRequest,Delivery,Attempt} from './task-delivery';
import {clipboardScreenshots,ComposerAdd,useTurnFiles} from './task-composer-files';
import {WorkGoalButton} from './work-goal';
import {WorkSources,SourcePreview,emptySources,sourceNote,type Source} from './work-sources';
import {ComputerProposal,ComputerTurn,WindowSelectionRequest,useComputerHistory} from './task-computer';
import {ComputerWindowPicker,type ComputerWindow} from './computer-window-picker';
import {TurnActivity} from './turn-activity';
import {isMaintenanceRequest,MaintenanceReferral,transferUserRequest} from './maintenance-handoff';
import './task-chat.css';

type Snapshot={id:string;task_id:string;attempt_id:string;title:string;revision:string;snapshot_hash:string;snapshot:{spec_hash?:string;manifest:Record<string,{sha256:string}>};
  decision?:{value:string;note:string;command_id:string}};
type Output={key:string;label:string;job?:Job;file?:Version;snapshot?:Snapshot;decision?:Decision};
type Command=(kind:string,payload:Record<string,unknown>,id?:string)=>ReturnType<typeof core.command>;
type Props={detail:TaskDetail;run:PartnerRun&{computer_window?:ComputerWindow|null};jobs:Job[];requests:ToolRequest[];info:Delivery|null;speaker:string;projectName?:string;turnEnded:boolean;
  blocked:boolean;busy:boolean;error:string;pending:{id:string;kind:string}[];refreshKey:number;act:(fn:()=>Promise<void>,recover?:boolean)=>Promise<void>;
  command:Command;approve:(r:ToolRequest)=>Promise<void>;onRunChange:()=>Promise<void>;onDetails:()=>void;onRefresh:()=>void};
const enc=encodeURIComponent;
const fileName=(s:string)=>s.split(/[\\/]/).pop()||s;
const snapshotRef=(s:Snapshot)=>({id:s.id,revision:s.revision,snapshot_hash:s.snapshot_hash});
function Message({name,user=false,children}:{name:string;user?:boolean;children:ReactNode}){
  return <article className={user?'wd-talk-user':'wd-talk-answer'}>{!user&&<span className="wd-talk-avatar" aria-hidden="true"><Sparkles size={15}/></span>}<span className="wk-byline">{name}</span><div className="wd-talk-body">{children}</div></article>;
}
function Text({value}:{value:string}){return <Template html={window.WorkdeskLegacy.markdown(value)}/>;}
function Answer({value,files}:{value:string;files:Map<string,()=>void>}){
  if(value.length<=580)return <SafeMarkdown text={value} fileLinks={files}/>;
  const opening=value.split(/\n\s*\n/)[0].trim();
  const short=opening.length<=300?opening:opening.slice(0,280)+'…';
  return <><SafeMarkdown text={short} fileLinks={files}/><details><summary>查看完整回复</summary><SafeMarkdown text={value} fileLinks={files}/></details></>;
}
function jobFile(job:Job, f:Version, round:number):ResultFile {
  return {name:fileName(f.path),path:f.path,round,sha256:f.sha256,mime:f.mime,source:'job',
    route:'v2/jobs/'+enc(job.id)+'/artifact?'+new URLSearchParams({path:f.path,download:'1'})};
}
function resultFiles(output:Output,round:number,request?:ToolRequest):ResultFile[]{
  if(output.file && output.job){
    const f=output.file, job=output.job;
    const result=jobFile(job,f,round);
    if(/\.(docx|md|html|tex)$/i.test(result.name)){
      const type=/\.(docx|tex)$/i.test(result.name)?'application/pdf':'text/html';
      const rendered=job.artifacts.find(a=>a.source_sha256===f.sha256&&a.mime===type);
      if(rendered)result.rendered=jobFile(job,rendered,round);
    }
    if(/\.pptx$/i.test(result.name)){
      result.pages=job.artifacts.filter(a=>a.source_sha256===f.sha256 && a.mime==='image/png' &&
        typeof a.preview_page==='number' && Number.isSafeInteger(a.preview_page) && a.preview_page>0)
        .map(a=>({page:a.preview_page!, file:jobFile(job,a,round)}));
      const slide=request?.parameters.slide;
      if(typeof slide==='number'&&Number.isInteger(slide)&&slide>0)result.slide=slide;
    }
    return [{...result,outputKey:output.key}];
  }
  const s=output.snapshot;
  return s?Object.entries(s.snapshot.manifest).map(([file,{sha256}])=>({
    name:fileName(file),path:file,round,sha256,source:'snapshot',outputKey:output.key,
    snapshotRef:s.snapshot.spec_hash?{result_id:s.id,snapshot_hash:s.snapshot_hash,task_id:s.task_id,attempt_id:s.attempt_id,spec_hash:s.snapshot.spec_hash}:undefined,
    route:'v1/result-preview?'+new URLSearchParams({id:s.id,snapshot_hash:s.snapshot_hash,file})
  })):[];
}
function mutation(text:string){
  return !/[?？]|^(为什么|请问|能否|是否|如何|怎么|解释|告诉我)|(?:吗|呢)[。！!]?$/u.test(text)&&/^(请|帮我|麻烦|再|请你|我想|我需要|可以)?\s*(?:只|仅)?(把|将|改第|改为|改成|修改|修订|调整|更新|换成|删除|添加|增加|去掉|重做)|^(?:请)?第[零〇一二三四五六七八九十百千两\d]+页[^。！？\n]{0,24}(?:修改|替换|调整)|^[^。！？\n]{1,36}(改成|改为|调成|调整为)/u.test(text);
}
function summary(r:ToolRequest){
  const p=r.parameters;
  const name=typeof p.name==='string'?fileName(p.name):'文档';
  const cells=p.cells&&typeof p.cells==='object'?Object.entries(p.cells):[];
  const officeObject=p.office_object as {kind?:string;index?:number;series?:number;point?:number;value?:number}|undefined;
  const pptEdit = p.format==='pptx' && p.action==='edit';
  const replacement = p.replace && typeof p.replace==='object' ? p.replace as {from?:unknown;to?:unknown} : null;
  return <><p>请求使用文档工具{p.action==='edit'?'修改':'生成'} {name}。</p>
    {pptEdit && <p>{typeof p.slide==='number'?'第 '+p.slide+' 页':'整份演示文稿（含备注）'}{replacement && typeof replacement.from==='string' && typeof replacement.to==='string' && <>：将“{replacement.from}”替换为“{replacement.to}”</>}。</p>}{r.input_files.length>0&&<p>使用材料：{r.input_files.map(v=>typeof v==='string'?fileName(v):typeof v==='object'&&v&&'kind' in v&&v.kind==='job'?'所选成果版本':'所选材料').join('、')}</p>}
    {officeObject&&<p>{officeObject.kind==='picture'?'替换插图 '+officeObject.index:'修改图表 '+officeObject.index+' · 系列 '+officeObject.series+' 的第 '+officeObject.point+' 个值为 '+officeObject.value}</p>}
    {cells.length>0&&<p>{cells.slice(0,6).map(([cell,value])=>cell+' = '+String(value)).join('，')}{cells.length>6?' 等 '+cells.length+' 处':''}</p>}
    <details><summary>本次操作内容</summary><pre>{JSON.stringify(r.parameters,null,2)}</pre></details></>;
}
type TurnMethod={id:string;revision:string;name:string;prompt:string;output:string;enabled:boolean};
export function TaskChat(p:Props){
  const {detail,run,info}=p,{task,attempts}=detail,latest=attempts.at(-1)!;
  const [recordedModel,setRecordedModel]=useState('');
  const reportedModel=run.reported_model || recordedModel;
  const requestedModel=latest.model_configuration?.model||task.spec.model||run.connection_snapshot?.model||run.model;
  const requestName=requestedModel && requestedModel!=='official-default' ? requestedModel : '工作端默认';
  const computer=task.spec.work_mode==='independent'&&task.spec.runtime_mode==='official'&&!task.spec.plan_only;
  function windowFor(attempt:Attempt){
    if(attempt.id===latest.id&&run.computer_window)return run.computer_window;
    const selected=p.requests.find(r=>r.attempt_id===attempt.id&&r.tool_version==='computer/1'&&r.parameters.action==='desktop.select'&&r.state==='SELECTED');
    if(selected?.computer_window)return selected.computer_window;
    if(attempt.baseline&&Object.hasOwn(attempt.baseline,'computer_window'))return attempt.baseline.computer_window||undefined;
    return task.spec.computer_window;
  }
  const boundWindow=windowFor(latest);
  const [nextWindow,setNextWindow]=useState<ComputerWindow|null>();
  const nextWindowTrigger=useRef<HTMLButtonElement>(null),requestWindowTrigger=useRef<HTMLButtonElement>(null);
  const hasComputerHistory=computer&&(task.spec.work_scene==='computer'||attempts.some(a=>!!windowFor(a))||p.requests.some(r=>r.tool_version==='computer/1'));
  const computerStates=['RUNNING','WAITING_INPUT','WAITING_APPROVAL','COMPLETED'];
  const computerHistory=useComputerHistory(task.project_id,task.id,hasComputerHistory,p.refreshKey);
  const [text,setText]=useState(''),[target,setTarget]=useState(''),[askTarget,setAskTarget]=useState(false);
  const [snapshots,setSnapshots]=useState<Snapshot[]>([]),[snapshotError,setSnapshotError]=useState('');
  const [reply,setReply]=useState<Record<string,string>>({});
  const [nextConnection,setNextConnection]=useState<TurnConnection|null>(null);
  const [nextAccess,setNextAccess]=useState('');
  const [methodOptions,setMethodOptions]=useState<TurnMethod[]|null>(null);
  const [methodIds,setMethodIds]=useState<string[]>([]);
  async function loadMethods(){
    const catalog=await core.request<{presets:TurnMethod[]}>('v1/scenes');
    return catalog.presets.filter(m=>m.enabled);
  }
  const attachments=useTurnFiles(task.id,latest.id,task.project_id,p.command,p.act);
  const goalTrigger=useRef<HTMLButtonElement>(null);
  const [preview,setPreview]=useState<ResultFile>();
  const workspaceKey='work:'+task.id+':project:'+task.project_id;
  const workspace=useQuickWorkspaceView(true,workspaceKey);
  const [sources,setSources]=useState(emptySources),[source,setSource]=useState<Source>();
  function openFile(file:ResultFile){setSource(undefined);setPreview(file);workspace.reveal();}
  function openSource(s:Source){setPreview(undefined);setSource(s);workspace.reveal();}
  const log=useRef<HTMLDivElement>(null),stick=useRef(true),input=useRef<HTMLTextAreaElement>(null);
  const live=useRef(true);
  useEffect(()=>{live.current=true;return()=>{live.current=false;};},[]);
  const captured=detail.events?.filter(e=>e.kind==='work_result_captured').length||0;
  useEffect(()=>{
    const ctl=new AbortController();
    core.request<{results:Snapshot[]}>('v1/result-catalog?task='+enc(task.id),{signal:ctl.signal}).then(v=>{
      if(!ctl.signal.aborted){setSnapshots(v.results.filter(s=>s.task_id===task.id));setSnapshotError('');}
    }).catch(()=>{if(!ctl.signal.aborted)setSnapshotError('保存的回复和文件暂时无法读取。');});
    return()=>ctl.abort();
  },[task.id,captured,p.refreshKey,p.turnEnded]);
  const outputs=(id:string):Output[]=>[
    ...p.jobs.filter(j=>j.attempt_id===id).flatMap(j=>(j.artifacts||[]).filter(f=>!f.source_sha256 || !j.artifacts.some(main=>main.sha256===f.source_sha256 && /\.pptx$/i.test(main.path))).map(f=>({key:j.id+'/'+f.sha256+'/'+f.path,
      label:fileName(f.path),job:j,file:f,decision:j.decisions?.filter(d=>d.sha256===f.sha256&&(d.path===f.path||!!f.relative_path&&f.relative_path===d.relative_path)).at(-1)}))),
    ...snapshots.filter(s=>s.attempt_id===id).map(s=>({key:s.id+'/'+s.snapshot_hash,label:Object.keys(s.snapshot.manifest).map(fileName).join('、')||'本轮回复',snapshot:s})),
  ];
  const items=outputs(latest.id);
  const fileItems=items.filter(i=>i.file||Object.keys(i.snapshot?.snapshot.manifest||{}).length);
  const automatic=fileItems.length?fileItems:items;
  const scope={task_id:task.id,attempt_id:latest.id,run_id:run.id,spec_hash:task.spec_hash};
  const ended=p.turnEnded;
  const active=partnerRunning(run.state);
  const selected=items.find(i=>i.key===target);
  const guidance=info?.guidance;
  const nickname=(window as Window & {WorkdeskSettingsPreferences?:{get:()=>{userNickname?:string}}}).WorkdeskSettingsPreferences?.get()?.userNickname||'你';
  const newestComputerJob=computerHistory.entries[0]?.job;
  const pendingOperations=p.requests.filter(r=>r.run_id===run.id&&r.attempt_id===latest.id&&['PENDING','AUTHORIZED'].includes(r.state));
  const windowRequest=pendingOperations.find(r=>r.tool_version==='computer/1'&&r.parameters.action==='desktop.select');
  const proposalState=pendingOperations.map(r=>r.id+r.state).join('|');
  useEffect(()=>{const el=log.current;if(el&&stick.current)el.scrollTop=el.scrollHeight;},[run.output,run.state,latest.id,p.jobs.length,p.requests.length,snapshots.length,guidance?.command_id,proposalState,newestComputerJob?.id,newestComputerJob?.state]);
  const currentCommand=async(kind:string,payload:Record<string,unknown>)=>{await p.command(kind,payload);await p.onRunChange();};
  const modelRecovery=latest.model_recovery===true&&!active&&!ended;
  function chooseModel(choice:TurnConnection){
    if(modelRecovery&&!nextConnection&&!text.trim()){
      const prior=detail.events?.find(e=>e.attempt_id===latest.id&&e.kind==='single_task_continued')?.payload.user_message
        ||detail.events?.find(e=>e.attempt_id===latest.id&&e.kind==='execution_reserved')?.payload.human_note||task.spec.goal;
      setText(prior);
    }
    setNextConnection(choice);
  }
  function send(){
    const content=text.trim();if(!content||p.blocked)return;
    if(transferUserRequest(content,task.title,latest.result?.answer||latest.result?.native_result?.text,'#work/task/'+enc(task.id),latest.id,latest.maintenance_request_id))return;
    if(modelRecovery&&!nextConnection)return;
    const phrase=content.replace(/[。！!\s]+$/u,'');
    if(active&&/^(?:请)?(?:先)?(?:停一下|停止|停止运行|停止当前工作|暂停当前工作)$/u.test(phrase)){
      void p.act(async()=>{await currentCommand('task.stop',{task_id:task.id,attempt_id:latest.id,owner:latest.owner});if(live.current)setText('');});return;
    }
    const accepting=!methodIds.length&&!attachments.files.length&&!sources.local.length&&!sources.public.length&&!sources.bib?.length&&/^(?:我)?(?:确认)?(?:验收通过|验收(?:此|这|这个|该|最新)(?:一)?版(?:本)?|接受(?:此|这|该)版(?:本)?)$/u.test(phrase);
    let chosen=selected;
    if(target&&!chosen){setTarget('');setAskTarget(true);return;}
    if(ended&&!chosen&&(accepting||mutation(content))&&automatic.length){
      const previewed=workspace.open && preview && /\.pptx$/i.test(preview.name) ? preview : undefined;
      chosen=previewed ? automatic.find(i=>i.key===previewed.outputKey) : undefined;
      if(!chosen && (automatic.length>1 || previewed)){setAskTarget(true);return;}
      chosen=chosen || automatic[0];
    }
    if(ended&&chosen&&accepting){accept(chosen,true);return;}
    void p.act(async()=>{
      let instruction=content;
      if(methodIds.length){
        const current=await loadMethods();
        const selectedMethods=methodIds.map(id=>{
          const method=methodOptions?.find(m=>m.id===id);
          if(!method||!current.some(m=>m.id===id&&m.revision===method.revision))
            throw Error('所选方法已更新或停用，请重新打开方法列表。');
          return method;
        });
        instruction+='\n\n本轮采用的方法\n'+selectedMethods.map(m=>m.name+'（'+m.id+' · '+m.revision+'）\n'+m.prompt+'\n'+m.output).join('\n\n');
      }
      if(!ended&&!modelRecovery){
        if(!active||run.state==='STOP_REQUESTED')throw Error('当前运行尚未确认可接续，请先核对原运行。');
        await p.command('work.guidance',{...scope,previous:guidance?.command_id||'',note:guidance?.note?guidance.note+'\n'+instruction:instruction});
      }else{
        let feedback:Record<string,unknown>={};
        if(chosen?.job&&chosen.file){
          const {job,file,decision}=chosen;
          const id=decision?.decision==='revise'&&decision.note===content?decision.command_id:
            (await p.command('tool.decide',{invocation_id:job.id,path:file.path,sha256:file.sha256,confirm:true,decision:'revise',note:content})).command_id;
          feedback={feedback_command_id:id};
        }else if(chosen?.snapshot){
          const s=chosen.snapshot;
          const decided=s.decision?.value==='return'&&s.decision.note===content?s:
            ((await p.command('result.decide',{...snapshotRef(s),decision:'return',note:content,confirm:true})).receipt as {result:Snapshot}).result;
          feedback={feedback_snapshot:snapshotRef(decided)};
        }
        if(!live.current)return;
        await p.command('independent.send',{task_id:task.id,attempt_id:latest.id,owner:latest.owner,goal:instruction+sourceNote(sources),...feedback,
          ...(sources.local.length?{knowledge_citations:sources.local.map(h=>h.citation)}:{}),
          ...(attachments.files.length?{turn_files:attachments.files}:{}),
          ...(nextConnection?{provider:nextConnection.partner_id,connection_id:nextConnection.id,connection_revision:nextConnection.revision,model:nextConnection.model,effort:nextConnection.effort}:{}),
          ...(modelRecovery?{recover_model:true}:{}),
          ...(nextAccess?{access:nextAccess}:{}),...(computer&&nextWindow!==undefined?{computer_window:nextWindow}:{}),
          ...(guidance?.note?{guidance_command_id:guidance.command_id}:{})});
        attachments.clear();
        if(live.current)location.reload();
      }
      if(live.current){setText('');setTarget('');setAskTarget(false);setMethodIds([]);setMethodOptions(null);}
    });
  }
  function accept(i:Output,fromMessage=false){
    void p.act(async()=>{
      if(i.job&&i.file)await p.command('tool.decide',{invocation_id:i.job.id,path:i.file.path,sha256:i.file.sha256,decision:'accept',note:'',confirm:true});
      else if(i.snapshot)await p.command('result.decide',{...snapshotRef(i.snapshot),decision:'accept',note:'',confirm:true});
      if(fromMessage&&live.current){setText('');setTarget('');setAskTarget(false);}
    });
  }
  const missingModel=!!run.error && /No models are available|model catalog is empty/i.test(run.error);
  const state=modelRecovery?'本轮未能使用原型号。请在输入框下方选择型号，确认后可在此任务中重试。':missingModel?'工作端未返回可用型号。':run.state==='FAILED'?'工作端执行失败。':run.state==='FAILED_NO_SEND'?'工作端未能启动。':run.state==='STOP_REQUESTED'?'正在停止这项工作。':run.state.includes('UNKNOWN')?'上次运行缺少完成回执。':
    run.state==='WAITING_APPROVAL'?'正在等你确认本次操作。':run.state==='WAITING_INPUT'?'需要你补充信息。':active?'工作端运行中。':
    ended?(info?.state==='COMPLETED'?'任务已完成。':items.length?'本轮已结束，成果可查看。':'本轮已结束。'):'本次工作已暂停。';
  const missingFile=detail.events?.some(e=>e.kind==='work_result_capture_pending'&&e.attempt_id===latest.id);
  const shortTitle=task.title.split(/[。！？\n]/u).find(part=>part.trim())||task.title;
  return <div className="wd-task-layout" data-expanded={workspace.open&&workspace.expanded}>
    <section className="wd-task-chat" style={independentAppearance(run.partner_id||'') as CSSProperties} aria-label="工作对话" data-partner-work>
    <header><button className="wd-talk-heading-details" type="button" aria-label="任务详情" title="任务详情" onClick={p.onDetails}><Folder size={16}/></button><strong title={task.title}>{shortTitle}</strong>
      <button ref={workspace.toggleRef} className="wd-task-side-toggle" aria-label="工作侧栏" title="工作侧栏" aria-expanded={workspace.open}
        aria-controls="wd-task-side" onClick={workspace.toggle}><PanelRight size={16}/></button></header>
    <aside className="wd-talk-context" aria-label="独立工作信息">
      <span>独立工作</span><dl>
      {(!reportedModel||reportedModel!==requestedModel)&&<div><dt>请求型号</dt><dd>{requestName}</dd></div>}
      <div><dt>执行型号</dt><dd>{reportedModel || '工作端未返回型号'}</dd></div>
      {p.projectName&&<div><dt>项目</dt><dd>{p.projectName}</dd></div>}
      {task.spec.scene_snapshot?.name&&<div><dt>场景</dt><dd>{task.spec.scene_snapshot.name}</dd></div>}</dl>
      <button type="button" onClick={p.onDetails}>任务详情</button>
    </aside>
    <div ref={log} className="wd-talk-scroll" onScroll={e=>{const el=e.currentTarget;stick.current=el.scrollHeight-el.scrollTop-el.clientHeight<64;}}>
    <div className="wd-talk-column">
    <Message name={nickname} user><Text value={detail.events?.find(e=>e.kind==='research_sources_selected'&&e.attempt_id===attempts[0]?.id)?.payload.user_message??task.spec.goal}/></Message>
    {attempts.map((a,n)=>{
      const continuation=detail.events?.find(e=>e.attempt_id===a.id&&e.kind==='single_task_continued')?.payload;
      const recorded=detail.events?.find(e=>e.attempt_id===a.id&&e.kind==='execution_reserved')?.payload.human_note;
      const priorDecision=continuation?.feedback_command_id&&p.jobs.flatMap(j=>j.decisions||[]).find(d=>d.command_id===continuation.feedback_command_id);
      const research=detail.events?.find(e=>e.attempt_id===a.id&&e.kind==='research_sources_selected')?.payload;
      const user=n===0&&research?undefined:research?.user_message??continuation?.user_message??(priorDecision?priorDecision.note:recorded);
      const isLatest=a.id===latest.id,answer=a.result?.answer||a.result?.native_result?.text||(isLatest?(run.output||run.result?.text):'');
      const versions=outputs(a.id);
      const configuration=a.model_configuration, previous=attempts[n-1]?.model_configuration;
      const before=turnModelName(previous?.provider,previous?.model);
      const after=turnModelName(configuration?.provider,configuration?.model);
      const author=partnerName(configuration?.provider||a.result?.partner_id)||(isLatest?p.speaker:'助手');
      const filesByVersion=versions.map(v=>resultFiles(v,n+1,v.job && p.requests.find(r=>r.invocation_id===v.job!.id)));
      const images=new Map<string,OutputImage>();
      for(const {snapshot} of versions){
        if(!snapshot)continue;
        for(const [file,{sha256}] of Object.entries(snapshot.snapshot.manifest)){
          if(isOutputImage(file))images.set(JSON.stringify([file,sha256]),{
            file,sha256,source:'result',id:snapshot.id,snapshot_hash:snapshot.snapshot_hash
          });
        }
      }
      const links=new Map<string,()=>void>(), seen=new Set<string>();
      for(const file of filesByVersion.flat()){
        if(seen.has(file.name))links.delete(file.name);
        else {seen.add(file.name);links.set(file.name,()=>openFile(file));}
      }
      research?.sources?.forEach((s,index)=>links.set('S'+(index+1),()=>openSource(s)));
      return <Fragment key={a.id}>
        {before&&after&&before!==after&&<div className="wd-talk-model-change"><ArrowRightLeft size={13} aria-hidden="true"/><span>模型已从 {before} 更改为 {after}</span></div>}
        {user&&<Message name={nickname} user><Text value={user}/>{continuation?.turn_files?.map(f=><span key={f.file} className="wd-message-file"><FileText size={14}/>{fileName(f.file)}</span>)}</Message>}
        {!!research?.sources?.length&&<div className="wd-talk-sources" aria-label="本轮科研来源">{research.sources.map((s,i)=><button type="button" key={s.citation.source_id+s.citation.locator} onClick={()=>openSource(s)}>S{i+1} · {s.title} · {s.citation.locator}</button>)}</div>}
        {(isLatest || a.result?.partner_run_id) && <TurnActivity key={isLatest ? run.id : a.result!.partner_run_id} runId={isLatest ? run.id : a.result!.partner_run_id!} active={isLatest && active} deferred={!isLatest} onModel={isLatest ? setRecordedModel : undefined}/>}
        {(answer||images.size>0)&&<Message name={author}>{answer&&<Answer value={answer} files={links}/>}
          <OutputImages images={[...images.values()]}/><MaintenanceReferral id={a.maintenance_request_id}/></Message>}
        {p.requests.filter(r=>r.attempt_id===a.id&&r.tool_version==='computer/1'&&r.parameters.action==='desktop.select'&&r.state==='SELECTED'&&r.computer_window)
          .map(r=><p key={r.id}>本轮已选择窗口 · {r.computer_window!.title}（HWND {r.computer_window!.hwnd}）</p>)}
        {computer&&(windowFor(a)||computerHistory.entries.some(e=>e.job.attempt_id===a.id)||task.spec.work_scene==='computer'&&isLatest)&&<ComputerTurn key={a.id+'-'+String(isLatest)} project={task.project_id} task={task.id} attempt={a.id} specHash={task.spec_hash}
          window={windowFor(a)} entries={computerHistory.entries.filter(e=>e.job.attempt_id===a.id)} editable={isLatest&&computerStates.includes(task.state||'')&&computerStates.includes(a.state)&&!a.stop_requested} blocked={p.blocked||!computerHistory.ready}
          onRefresh={computerHistory.refresh} act={p.act} command={p.command}/>}
        {computer&&isLatest&&computerHistory.error&&<p role="alert">{computerHistory.error} <button onClick={computerHistory.refresh}>刷新电脑操作记录</button></p>}
        {versions.map((i,index)=>{
          const accepted=i.decision?.decision==='accept'||i.snapshot?.decision?.value==='accept';
          const returned=i.decision?.decision==='revise'||i.snapshot?.decision?.value==='return';
          const snapshot=i.snapshot;
          const expected=i.job&&p.requests.find(r=>r.invocation_id===i.job!.id)?.parameters.expected;
          const checkedValues=i.job?.checks?.some(c=>c.kind==='关键值'&&c.state==='PASSED'&&c.sha256===i.file?.sha256)&&expected&&typeof expected==='object'
            ?Object.entries(expected).slice(0,4).map(([cell,v])=>cell+' = '+String(v)).join('，'):'';
          return <article key={i.key} className="wd-talk-delivery" aria-label="本轮成果"><div className="wd-talk-artifact">
            {filesByVersion[index].length?filesByVersion[index].map(file=><button type="button" key={file.route} className="wd-talk-file-link"
              data-preview-file={file.name} title={'预览 '+file.path} onClick={()=>openFile(file)}>{/\.(xlsx|csv)$/i.test(file.name)?<FileSpreadsheet size={18}/>:<FileText size={18}/>}<span>{file.name}</span></button>):<strong>{i.label}</strong>}
            <small>第 {n+1} 轮 · {accepted?'已验收':returned?'已退回':'待验收'}</small></div>
            {checkedValues&&<p>文件已核对：{checkedValues}。</p>}
            {snapshot&&!Object.keys(snapshot.snapshot.manifest).length&&!answer&&<details><summary>查看回复</summary><Text value={String((snapshot.snapshot as {answer?:string}).answer||'已保存回复记录。')}/></details>}
            {isLatest&&ended&&<><button disabled={p.blocked} onClick={()=>{setTarget(i.key);setAskTarget(false);input.current?.focus();}}>修改此版</button>
              {!accepted&&<button disabled={p.blocked} onClick={()=>accept(i)}>验收此版</button>}</>}
          </article>;
        })}
      </Fragment>;
    })}
    {pendingOperations.map(r=>r.tool_version==='computer/1'&&r.parameters.action==='desktop.select'?<Message key={r.id} name={p.speaker}>
      <WindowSelectionRequest disabled={p.blocked} triggerRef={r===windowRequest?requestWindowTrigger:undefined}
        onConfirm={win=>void p.act(async()=>{await p.command('tool.select-window',{request_id:r.id,computer_window:win},r.command_id);await p.onRunChange();})}
        onReject={()=>void p.act(()=>currentCommand('document.reject',{request_id:r.id}))}/>
    </Message>:<Message key={r.id} name={p.speaker}>
      {r.tool_version==='computer/1'?<ComputerProposal parameters={r.parameters} target={r.computer_window||boundWindow} entries={computerHistory.entries}/>:summary(r)}
      <button disabled={p.blocked} onClick={()=>void p.act(()=>p.approve(r))}>{r.state==='AUTHORIZED'?'执行已授权操作':'允许本次操作'}</button>{r.state==='PENDING'&&<button disabled={p.blocked} onClick={()=>void p.act(()=>currentCommand('document.reject',{request_id:r.id}))}>拒绝</button>}
    </Message>)}
    {active&&run.pending_requests?.map(r=><Message key={r.id} name={p.speaker}><p>{r.message||'工作端需要你的确认。'}</p>
      {r.kind==='approval'?<>{!!(r.details||r.params||r.native)&&<details><summary>本次操作内容</summary><pre>{JSON.stringify(r.details||r.params||r.native,null,2)}</pre></details>}{['allow','deny'].map(d=><button key={d} disabled={p.blocked} onClick={()=>void p.act(()=>currentCommand('partner.approve',{run_id:run.id,request_id:r.id,decision:d}))}>{d==='allow'?'允许本次操作':'拒绝'}</button>)}</>:<>
        {Array.isArray(r.options)?<select aria-label="选择回答" value={reply[r.id]||''} onChange={e=>setReply({...reply,[r.id]:e.target.value})}><option value="">请选择</option>{r.options.filter(x=>x&&typeof x.value==='string').map(x=><option key={x.value} value={x.value}>{x.label}</option>)}</select>:<input type={r.sensitive?'password':'text'} aria-label="补充回答" value={reply[r.id]||''} onChange={e=>setReply({...reply,[r.id]:e.target.value})}/>}
        <button disabled={p.blocked||!reply[r.id]?.trim()} onClick={()=>void p.act(async()=>{await currentCommand('partner.input',{run_id:run.id,request_id:r.id,text:reply[r.id].trim()});if(live.current)setReply(v=>({...v,[r.id]:''}));})}>回答</button></>}
    </Message>)}
    {guidance?.note&&<Message name={nickname} user><p>{guidance.note}</p><small>已留给下一回合</small><button disabled={p.blocked} onClick={()=>void p.act(()=>currentCommand('work.guidance',{...scope,previous:guidance.command_id,note:''}))}>撤回</button></Message>}
    {(!ended||run.error||missingFile||(!items.length&&!run.output&&!latest.result?.answer))&&<Message name="Workdesk"><p role="status">{state}</p>{run.error&&<details><summary>查看中断说明</summary>{run.error}</details>}
      {computer&&run.partner_id==='codex'&&run.connection_id&&/官方生效文件权限与本次选择不符/.test(run.error||'')&&task.spec.access!=='computer_only'&&
        <WindowPermissionRecovery connectionId={run.connection_id}/>}
      {run.state.includes('UNKNOWN')&&<button disabled={p.busy} onClick={()=>void p.act(()=>currentCommand('partner.reconcile',{run_id:run.id}),true)}>核对运行状态</button>}
      {missingFile&&<p>交付文件读取失败。<a href={'#results/'+enc(task.id)}>查看已保存成果</a></p>}
    </Message>}</div></div>
    <div className="wd-talk-compose">{p.pending.length>0&&<p>有操作尚待确认。{p.pending.map(c=><button key={c.id} disabled={p.busy} onClick={()=>void p.act(async()=>{const v=await core.receipt(c.id);if(v.state!=='RECORDED')throw Error('上次操作的结果仍未确认。');attachments.apply(c.kind,v.receipt);if(c.kind==='independent.send')attachments.clear();await p.onRunChange();if(live.current&&c.kind==='independent.send')location.reload();},true)}>核对原操作</button>)}</p>}
      {(p.error||snapshotError)&&<p role="alert">{p.error||snapshotError} <button onClick={p.onRefresh}>刷新</button></p>}
      {askTarget&&<label>请选择本轮要处理的成果：<select value={target} onChange={e=>{setTarget(e.target.value);setAskTarget(false);input.current?.focus();}}><option value="">选择文件</option>{items.map(i=><option key={i.key} value={i.key}>{i.label}</option>)}</select></label>}
      {selected&&<div>正在修改 {selected.label} <button onClick={()=>setTarget('')}>取消选择</button></div>}
      {ended&&<WorkSources project={task.project_id} choices={sources} onChange={setSources} disabled={p.blocked}/>}
      <button type="button" disabled={p.blocked} onClick={()=>{if(methodOptions){setMethodOptions(null);setMethodIds([]);}else void p.act(async()=>{const choices=await loadMethods();if(live.current)setMethodOptions(choices);});}}>{methodOptions?'取消方法选择':'选择本轮方法'}</button>
      {methodOptions&&<fieldset disabled={p.blocked}><legend>{active?'下一回合采用的方法':'本轮采用的方法'}</legend>
        {methodOptions.length===0&&<p>没有已启用的方法。</p>}
        {methodOptions.map(m=><label key={m.id}><input type="checkbox" checked={methodIds.includes(m.id)} onChange={e=>{const checked=e.target.checked;setMethodIds(prev=>checked?[...prev,m.id]:prev.filter(id=>id!==m.id));}}/>{m.name}</label>)}
        <small>发送所选版本的提示词与输出要求。工具沿用当前任务的授权。</small></fieldset>}
      <WorkGoalButton taskId={task.id} triggerRef={goalTrigger}/>
      {computer&&ended&&<ComputerWindowPicker triggerRef={nextWindowTrigger} menuOnly value={nextWindow===undefined?boundWindow:nextWindow||undefined}
        disabled={p.blocked} onChange={win=>setNextWindow(win||null)} focusAfterClose={()=>input.current?.focus()}/>}
      {computer&&ended&&nextWindow===null&&<small>下一轮由工作端按需请求选窗。</small>}
      <form className="wk-composer" onDragOver={e=>{if(e.dataTransfer.types.includes('Files'))e.preventDefault();}}
        onDrop={e=>{if(e.dataTransfer.types.includes('Files')){e.preventDefault();if(ended&&!p.blocked)attachments.upload(Array.from(e.dataTransfer.files));}}} onSubmit={e=>{e.preventDefault();send();}}>
        {attachments.files.length>0&&<div className="wd-compose-files">{attachments.files.map(f=><span key={f.file} title={f.file}><FileText size={15}/>{fileName(f.file)}<button type="button" disabled={p.blocked} aria-label={'移除 '+fileName(f.file)} onClick={()=>attachments.remove(f.file)}>×</button></span>)}</div>}
        <textarea ref={input} onPaste={ended&&!p.blocked?e=>clipboardScreenshots(e,attachments.upload):undefined} rows={2} aria-label="工作消息" placeholder="继续对话…" value={text} onChange={e=>setText(e.target.value)} onKeyDown={e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.nativeEvent.isComposing){e.preventDefault();send();}}}/>
        <div className="wd-talk-actions"><ComposerAdd project={task.project_id} disabled={p.blocked} attachDisabled={!ended} onGoal={()=>goalTrigger.current?.click()}
          onWindow={computer?()=>{(windowRequest?requestWindowTrigger:nextWindowTrigger).current?.click();}:undefined} windowDisabled={!ended&&!windowRequest}
          upload={attachments.upload} select={attachments.select}/>{active&&<button type="button" disabled={p.blocked||run.state==='STOP_REQUESTED'} onClick={()=>void p.act(()=>currentCommand('task.stop',{task_id:task.id,attempt_id:latest.id,owner:latest.owner}))}>停止</button>}
        <TurnAccess spec={task.spec} run={run} choice={nextAccess} onChoose={setNextAccess} disabled={p.blocked||!ended}/>
        <TurnModelPicker run={run} choice={nextConnection} onChoose={chooseModel} disabled={p.blocked||(!ended&&!modelRecovery)} recover={modelRecovery}
          currentModel={requestedModel} currentEffort={latest.model_configuration?.effort||task.spec.effort} binding={task.spec.partner_connection}/>
        <button className="wk-send" aria-label={modelRecovery?'使用所选型号重试':'发送工作消息'} title={modelRecovery?'使用所选型号重试':undefined}
          disabled={p.blocked||!text.trim()||(!isMaintenanceRequest(text)&&((!active&&!ended&&!(modelRecovery&&nextConnection))||run.state==='STOP_REQUESTED'))}><ArrowUp size={18}/></button></div>
      </form>
    </div>
  </section>
  <aside id="wd-task-side" ref={workspace.panelRef} className="wd-task-side" aria-label="工作侧栏" hidden={!workspace.open}>
    <QuickWorkspace stateKey={workspaceKey} projectId={task.project_id} onClose={workspace.close}
      expanded={workspace.expanded} onToggleExpanded={workspace.toggleExpanded}
      preview={source?{request:source,name:source.title,onClose:()=>setSource(undefined),body:<SourcePreview key={JSON.stringify(source.citation)} source={source}/>} : preview && {request:preview,name:preview.name,onClose:()=>setPreview(undefined),
        body:<TaskFilePreview key={preview.route+preview.sha256} file={preview} blocked={p.blocked}
          onRun={ended&&/\.(py|cjs)$/i.test(preview.name)&&preview.snapshotRef?.attempt_id===latest.id&&preview.snapshotRef.spec_hash===task.spec_hash&&items.some(i=>i.key===preview.outputKey&&i.snapshot?.decision?.value!=='return')?async()=>{
            let invocation:string|undefined;
            await p.act(async()=>{const ref=preview.snapshotRef!;
              const grant=await p.command('tool.authorize',{project_id:task.project_id,task_id:task.id,attempt_id:latest.id,spec_hash:task.spec_hash,confirm:true,tool_version:'computer/1',
                parameters:{action:'terminal.run',path:preview.path,source_sha256:preview.sha256,result_id:ref.result_id,snapshot_hash:ref.snapshot_hash,args:[]}});
              const job=await p.command('tool.run',{authorization_id:(grant.receipt as {authorization_id:string}).authorization_id});invocation=(job.receipt as {invocation_id:string}).invocation_id;});
            return invocation;
          }:undefined} onRevisePage={ended && !p.blocked && items.some(i=>i.key===preview.outputKey) ? page=>{
          setTarget(preview.outputKey!);setAskTarget(false);
          setText(draft=>draft.trim()?draft+'（第 '+page+' 页）':'请修改第 '+page+' 页：');
          if(workspace.expanded)workspace.toggleExpanded();input.current?.focus();
        }:undefined}/>}}/>
  </aside></div>;
}
