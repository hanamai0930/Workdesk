import {useEffect,useLayoutEffect,useRef,useState} from 'react';
import {Archive,Check,ChevronRight,Copy,Download,Folder,GitBranch,Link,Plus,Trash2,X} from 'lucide-react';
import {coreClient} from '../core/client';
import {projectArchived,roomName,workspaceHref,type ChatRead,type WorkspaceChat,type Side} from './workspace-chat-data';
import {workspaceReference} from './workspace-chat-link';

export type SidebarChatAction='move'|'section'|'branch'|'share'|'copy'|'delete';
const titles={move:'移动到项目',section:'分区',branch:'创建聊天分支',share:'分享聊天',copy:'复制',delete:'永久删除聊天'};
type Props={action:SidebarChatAction;chat:WorkspaceChat;channel:string;side:Side;data:ChatRead;onOrganized:(chat:WorkspaceChat)=>void;onDeleted:(id:string)=>void;onClose:()=>void;refresh:()=>void};
type Receipt={id?:string;channel?:string;side?:Side;rooms_removed?:number;chat?:WorkspaceChat};
type Transcript={markdown:string;channels?:string[]};

export function WorkspaceChatActions({action,chat,channel,side,data,onOrganized,onDeleted,onClose,refresh}:Props){
  const ref=useRef<HTMLDialogElement>(null),lock=useRef(false);
  const [error,setError]=useState(''),[busy,setBusy]=useState(false);
  const [creating,setCreating]=useState(false),[name,setName]=useState('');
  const [branchTarget,setBranchTarget]=useState('');
  const owner='workspace-chat-action:'+chat.id;
  const [pending,setPending]=useState(()=>coreClient.uncertainCommands(owner)[0]?.id);
  const [transcript,setTranscript]=useState<Transcript>(),[reload,setReload]=useState(0),[expanded,setExpanded]=useState(false);
  const markdown=transcript?.markdown;
  const transcriptPath='v1/workspace-chats-transcript?id='+encodeURIComponent(chat.id);
  const latest=data.chats.find(c=>c.id===chat.id);
  const sourceProject=data.projects.find(p=>p.id===chat.project_id);
  const targets=data.projects.filter(p=>!projectArchived(p)&&!p.directory_execution_only&&p.id!==chat.project_id&&p.kind!=='pure');
  const sections=data.sections||[...new Set(data.chats.flatMap(c=>c.section?[c.section]:[]))];
  useLayoutEffect(()=>{ref.current?.showModal();},[]);
  useEffect(()=>{
    if(action!=='share')return;
    const controller=new AbortController();
    coreClient.request<Transcript>(transcriptPath,{signal:controller.signal})
      .then(result=>{if(!controller.signal.aborted)setTranscript(result);})
      .catch(e=>{if(!controller.signal.aborted)setError(e instanceof Error?e.message:String(e));});
    return ()=>controller.abort();
  },[action,transcriptPath,reload]);
  function done(kind:string,receipt:Receipt){
    if(kind==='workspace-chat.organize'&&receipt.chat)onOrganized(receipt.chat);
    if(kind==='workspace-chat.delete')onDeleted(chat.id);
    refresh();
    if(!ref.current?.open)return;
    if(kind==='workspace-chat.branch'&&receipt.id)location.hash=workspaceHref(receipt.id,receipt.channel||channel,receipt.side||side);
    ref.current.close();
  }
  async function run(job:()=>Promise<void>){
    if(lock.current)return;
    lock.current=true;setBusy(true);setError('');
    try{await job();}
    catch(e){setError(e instanceof Error?e.message:String(e));}
    finally{lock.current=false;setBusy(false);setPending(coreClient.uncertainCommands(owner)[0]?.id);}
  }
  function submit(kind:string,fields:Record<string,unknown>,moveTarget=''){
    if(!latest||pending)return;
    void run(async()=>{
      try{
        const result=await coreClient.command<Receipt>(kind,{chat_id:chat.id,revision:chat.organize_revision??0,...fields},undefined,owner);
        done(kind,result.receipt);
      }catch(e){
        if(moveTarget&&e instanceof Error&&e.message.includes('此聊天关联原项目的任务、材料或交接记录')){
          setBranchTarget(moveTarget);return;
        }
        refresh();throw e;
      }
    });
  }
  const branch=(id:string|null)=>submit('workspace-chat.branch',{channel,side,project_id:id});
  const section=(value:string)=>submit('workspace-chat.organize',{section:value});
  function copy(value?:string){void run(async()=>{
    const text=value??(await coreClient.request<Transcript>(transcriptPath)).markdown;
    if(!ref.current?.open)return;
    await navigator.clipboard.writeText(text);
    ref.current?.close();
  });}
  function download(){
    if(markdown===undefined)return;
    const href=URL.createObjectURL(new Blob([markdown],{type:'text/markdown;charset=utf-8'}));
    const a=document.createElement('a');a.href=href;a.download=(chat.title.replace(/[<>:"/\\|?*\x00-\x1F]/g,'_').slice(0,110)||'聊天记录')+'.md';a.click();
    window.setTimeout(()=>URL.revokeObjectURL(href),1000);ref.current?.close();
  }
  const blocked=busy||!!pending||!latest;
  function projectChoice(id:string,label:string){
    const target=data.projects.find(p=>p.id===id);
    return <button key={id} className="wd-chat-choice" type="button" title={target?.root} disabled={blocked} onClick={()=>{
      if(action==='branch')branch(id);else submit('workspace-chat.organize',{sidebar_project_id:id},id);
    }}><Folder/><span>{label}{data.projects.filter(p=>p.name===target?.name).length>1&&<small>{target?.root}</small>}</span><ChevronRight/></button>;
  }
  return <dialog ref={ref} className="wd-chat-new wd-chat-actions-dialog" aria-label={titles[action]} onClose={onClose}>
    <header><h2>{titles[action]}</h2><button type="button" className="ico" aria-label="关闭" onClick={()=>ref.current?.close()}><X/></button></header>
    <div className="wd-chat-action-body">
      <strong>{chat.title}</strong>
      {(action==='move'||action==='branch')&&(!branchTarget?<div className="wd-chat-choices">
        {action==='branch'&&chat.project_id&&projectChoice(chat.project_id,'当前项目 · '+(sourceProject?.name||''))}
        {action==='branch'&&!chat.project_id&&<button className="wd-chat-choice" type="button" disabled={blocked} onClick={()=>branch(null)}>不在项目中聊天</button>}
        {targets.map(p=>projectChoice(p.id,p.name))}
        {action==='move'&&!targets.length&&<p>当前没有其他可选项目。</p>}
      </div>:<><p>这条聊天关联了原项目的记录。可在「{data.projects.find(p=>p.id===branchTarget)?.name}」创建分支，原聊天及关联资料保留。</p>
        <button type="button" className="primary" disabled={blocked} onClick={()=>branch(branchTarget)}><GitBranch/>在目标项目创建分支</button>
        <button type="button" className="chip" onClick={()=>setBranchTarget('')}>重新选择项目</button></>)}
      {action==='section'&&<div className="wd-chat-choices">
        {['',...sections.filter(Boolean)].map(s=><button className="wd-chat-choice" type="button" key={s} disabled={blocked}
          onClick={()=>{if(s===(chat.section||''))ref.current?.close();else section(s);}}><span>{s||'无分区'}</span>{s===(chat.section||'')&&<Check/>}</button>)}
        {creating?<form onSubmit={e=>{e.preventDefault();if(name.trim())section(name.trim());}}>
          <label>分区名称<input autoFocus maxLength={60} value={name} onChange={e=>setName(e.target.value)}/></label>
          <button type="submit" className="primary" disabled={blocked||!name.trim()}>创建并移入</button>
        </form>:<button className="wd-chat-choice" type="button" disabled={blocked} onClick={()=>setCreating(true)}><Plus/>新建分区</button>}
      </div>}
      {action==='copy'&&<div className="wd-chat-choices">
        <button className="wd-chat-choice" type="button" disabled={busy} onClick={()=>copy(chat.title)}><Copy/>复制聊天名称</button>
        <button className="wd-chat-choice" type="button" disabled={busy} onClick={()=>copy(workspaceReference(chat.id,channel,side))}><Link/><span>复制聊天引用<small>按 Ctrl+K 粘贴引用可定位到这条聊天</small></span></button>
        <button className="wd-chat-choice" type="button" disabled={busy} onClick={()=>copy()}><Archive/>复制会话内容</button>
      </div>}
      {action==='share'&&<><p>导出这条聊天的 Chat 和 Work 记录，包含有记录的群聊和伙伴私聊。</p>
        {transcript?.channels&&<small>{transcript.channels.length?'本次包含 '+transcript.channels.map(id=>roomName(id)+(id==='group'?'':' 私聊')).join('、'):'此聊天暂无频道记录。'}</small>}
        {markdown!==undefined&&<><pre className="wd-share-preview" aria-label="分享内容预览">{expanded?markdown:markdown.slice(0,420)}</pre>
          {markdown.length>420&&<button className="chip" type="button" aria-expanded={expanded} onClick={()=>setExpanded(v=>!v)}>{expanded?'收起全文':'展开全文'}</button>}</>}
        <button className="primary" type="button" disabled={markdown===undefined} onClick={download}><Download/>导出分享副本</button></>}
      {action==='delete'&&<><p>将永久删除这条聊天的频道消息和聊天级约定。独立任务记录、执行审计和磁盘文件会保留。</p>
        <div className="wd-chat-confirm"><button type="button" className="chip" onClick={()=>ref.current?.close()}>取消</button>
          <button type="button" className="wd-danger" disabled={blocked} onClick={()=>submit('workspace-chat.delete',{confirm:true})}><Trash2/>确认永久删除</button></div></>}
      {error&&<p role="alert">{error}</p>}
      {action==='share'&&markdown===undefined&&(error?<button className="chip" type="button" onClick={()=>{setError('');setReload(v=>v+1);}}>重新读取会话</button>:<small role="status">正在读取会话…</small>)}
      {pending&&<button className="chip" disabled={busy} onClick={()=>void run(async()=>{
        const result=await coreClient.receipt(pending);if(result.state!=='RECORDED')throw Error('原操作仍待核对。');done(result.kind,result.receipt);
      })}>核对原操作</button>}
    </div>
  </dialog>;
}
