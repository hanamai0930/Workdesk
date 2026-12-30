import {useEffect,useId,useLayoutEffect,useRef,useState,type DragEvent,type KeyboardEvent} from 'react';
import {ArrowLeft,Check,ChevronRight,FileText,Folder,FolderPlus,MessageSquare,Quote,Search,Sparkles,Upload,X,type LucideIcon} from 'lucide-react';
import {coreClient} from '../core/client';
import {partnerIds} from '../lib/partner-labels';
import {messageAuthor,quoteRange,roomName,type CapturedQuote,type ChatRead,type WorkspaceChat} from './workspace-chat-data';
import {capabilityKey,workspaceSkillOptions,type WorkspaceMethod} from './workspace-methods';
import type {WorkspaceObjectReference} from './workspace-file-sidebar';
import {cancelUpload,encodeWorkspaceFile,fileSize,inlineFileLimit,uploadWorkspaceFile,type Upload as UploadedFile} from '../components/file-transfer';
import {matchingChats} from './workspace-units';
import './workspace-picker.css';

type Category='all'|'chat'|'skill'|'file';
type Directory={files:{file:string;name:string;directory:boolean;bytes:number|null}[];limited?:boolean};
type FileVersion=Pick<WorkspaceObjectReference,'file'|'sha256'|'bytes'|'storage'>;
export type LocalAttachment={file:File;project:string|null};
export type AttachmentProgress={name:string;index:number;loaded:number;total:number};
const uploaded=new WeakMap<LocalAttachment,WorkspaceObjectReference>();
export const projectCopy=(item:LocalAttachment)=>uploaded.get(item);
export const attachmentBytes=(files:LocalAttachment[])=>files.reduce((size,item)=>size+item.file.size,0);
export const streamAttachments=(files:LocalAttachment[],project:string|null)=>
  files.some(({file})=>file.size>inlineFileLimit)||attachmentBytes(files)>(project?4:1)*inlineFileLimit;
export const objectWire=(objects:WorkspaceObjectReference[])=>objects.map(({bytes,storage,...object})=>object);

export function checkAttachments(files:LocalAttachment[],references:number,project:string|null){
  if(files.length+references>8)return '每条消息最多添加 8 个文件或文件引用。';
  if(!project&&references)return '独立聊天的本机附件不能和项目文件引用一起发送。';
  if(files.some(item=>item.project!==project))return '聊天所属项目已变化，请移除本机附件后重新添加。';
  if(files.some(({file})=>!Number.isSafeInteger(file.size)||file.size<=0))return '请选择非空文件。';
  return '';
}

// Keep native File handles in the draft. Only an explicit send can copy files into a project.
export async function prepareAttachments(files:LocalAttachment[],objects:WorkspaceObjectReference[],project:string|null,
  signal:AbortSignal,report:(info:AttachmentProgress)=>void){
  const issue=checkAttachments(files,objects.length,project);
  if(issue)throw Error(issue);
  const total=attachmentBytes(files);
  // A large project file uses its own stream. Only switch the whole selection
  // when the aggregate exceeds the corresponding inline channel's limit.
  const stream=total>(project?4:1)*inlineFileLimit;
  const references=objectWire(objects),local_files:UploadedFile[]=[];
  let completed=0,name='';
  try{
    for(const [index,item] of files.entries()){
      signal.throwIfAborted();
      name=item.file.name;
      const progress=(n:number)=>report({name,index,loaded:completed+n,total});
      if(!project)local_files.push(await encodeWorkspaceFile(item.file,{stream,signal,progress}));
      else{
        let reference=uploaded.get(item);
        if(!reference){
          const {file,sha256}=await uploadWorkspaceFile(project,item.file,{stream,signal,progress});
          reference={kind:'file',file,sha256};
          uploaded.set(item,reference);
        }
        references.push(reference);
      }
      completed+=item.file.size;
    }
    signal.throwIfAborted();
    return project?{object_references:references}:{local_files};
  }catch(error){
    for(const item of local_files)if(item.upload_id)void cancelUpload(item.upload_id);
    const copied=files.filter(item=>uploaded.has(item)).length;
    const reason=signal.aborted?'已取消发送。':'「'+name+'」'+errorText(error);
    throw Error(reason+'草稿已保留。'+(copied?'已复制到项目的 '+copied+' 个文件仍保留，重试时复用。':''));
  }
}

export function chatFileDrop(add?: (files:File[],folders?:string[])=>void){
  function accept(event:DragEvent<HTMLElement>){
    if(!event.dataTransfer.types.includes('Files'))return false;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect=add?'copy':'none';
    return true;
  }
  return {
    onDragOverCapture(event:DragEvent<HTMLElement>){
      if(accept(event)&&add)event.currentTarget.dataset.fileDrop='true';
    },
    onDragLeaveCapture(event:DragEvent<HTMLElement>){
      if(!(event.relatedTarget instanceof Node&&event.currentTarget.contains(event.relatedTarget)))
        delete event.currentTarget.dataset.fileDrop;
    },
    onDropCapture(event:DragEvent<HTMLElement>){
      delete event.currentTarget.dataset.fileDrop;
      if(!accept(event)||!add)return;
      const data=event.dataTransfer;
      const entries=Array.from(data.items).filter(item=>item.kind==='file');
      const folders:string[]=[],files:File[]=[];
      for(const item of entries){
        const entry=item.webkitGetAsEntry?.();
        if(entry?.isDirectory){folders.push(entry.name);continue;}
        const file=item.getAsFile();
        if(file)files.push(file);
      }
      add(entries.length?files:Array.from(data.files),folders);
    },
  };
}
export type PickerAction={label:string;icon:LucideIcon;hint?:string;shortcut?:string;run:()=>void};
type Row=PickerAction & {key:string;group?:string;title?:string;next?:boolean;selected?:boolean};
type Props={
  startChat?:WorkspaceChat;
  startFiles:boolean;project:string|null;projectName?:string;chats:WorkspaceChat[];chatId:string;channel:string;
  method?:WorkspaceMethod;objects:WorkspaceObjectReference[];quotes:CapturedQuote[];allowSkills:boolean;allowReferences:boolean;
  actions:PickerAction[];chooseProject?:()=>void;
  localFiles?:{count:number;independent:boolean;add:(files:File[])=>void};
  update:(patch:{method?:WorkspaceMethod;quotes?:CapturedQuote[];objects?:WorkspaceObjectReference[]})=>void;
  dismiss:(focus:boolean)=>void;
};
const tabs:Record<Category,string>={all:'全部',chat:'聊天',skill:'技能',file:'文件'};
const normalize=(value:string)=>value.normalize('NFKC').toLowerCase().trim();
const errorText=(error:unknown)=>error instanceof Error?error.message:'读取失败，请重试。';
const readDirectory=(url:string,signal:AbortSignal)=>coreClient.request<Directory>(url,{signal});
const readConversation=(url:string,signal:AbortSignal)=>coreClient.request<ChatRead>(url,{signal});
const readSkills=(_:string,signal:AbortSignal)=>workspaceSkillOptions(signal);

// Treat the source as part of the result. A late reply from the previous
// channel/folder must never be offered under the new title.
function useSource<T>(url:string,read:(url:string,signal:AbortSignal)=>Promise<T>){
  const [value,set]=useState<{url:string;data?:T;error?:string}>();
  useEffect(()=>{
    if(!url){set(undefined);return;}
    const controller=new AbortController(),signal=controller.signal;
    read(url,signal).then(data=>{if(!signal.aborted)set({url,data});},
      reason=>{if(!signal.aborted)set({url,error:errorText(reason)});});
    return ()=>controller.abort();
  },[url,read]);
  return value?.url===url?value:undefined;
}

export function WorkspacePicker({startFiles,startChat,project,projectName,chats,chatId,channel,method,objects,quotes,allowSkills,allowReferences,actions,chooseProject,update,dismiss,localFiles}:Props){
  const root=useRef<HTMLDivElement>(null),search=useRef<HTMLInputElement>(null),local=useRef<HTMLInputElement>(null);
  const id=useId();
  const [tab,setTab]=useState<Category>(startChat?'chat':startFiles?'file':'all');
  const [query,setQuery]=useState(''),[index,setIndex]=useState(0);
  const [source,setSource]=useState<{chat:WorkspaceChat;channel:string}|undefined>(()=>startChat&&({
    chat:startChat,channel:startChat.id===chatId?channel:startChat.last_channel||'group',
  }));
  const [picked,setPicked]=useState<CapturedQuote[]>([]);
  const [folder,setFolder]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState('');
  const q=normalize(query);
  const matches=(text:string)=>normalize(text).includes(q);
  const all=tab==='all',searchAll=all&&!!q;
  const skills=useSource(allowSkills&&(tab==='skill'||searchAll)?'skills':'',readSkills);
  const directory=useSource(project&&allowReferences&&(tab==='file'||searchAll)?
    'v1/work-files?'+new URLSearchParams({project,folder}):'',readDirectory);
  const conversation=useSource(source?'v1/workspace-chats?'+new URLSearchParams({id:source.chat.id,channel:source.channel,scope:'room'}):'',readConversation);
  const dismissRef=useRef(dismiss);
  dismissRef.current=dismiss;

  useLayoutEffect(()=>{
    const menu=root.current!,form=menu.closest('form')!;
    menu.showPopover();
    function place(){
      const box=form.getBoundingClientRect();
      menu.style.width=Math.min(innerWidth-16,Math.max(292,box.width))+'px';
      const above=box.top-15,below=innerHeight-box.bottom-15,up=above>=below;
      menu.style.maxHeight=Math.max(100,Math.min(380,up?above:below))+'px';
      menu.style.left=Math.max(8,Math.min(box.left,innerWidth-menu.offsetWidth-8))+'px';
      menu.style.top=Math.max(8,up?box.top-menu.offsetHeight-7:box.bottom+7)+'px';
    }
    function outside(event:Event){
      const node=event.target;
      if(node instanceof Element&&!menu.contains(node)&&!form.querySelector('.wd-picker-trigger')?.contains(node))dismissRef.current(false);
    }
    place();
    const resize=new ResizeObserver(place);
    resize.observe(form);resize.observe(menu);
    window.addEventListener('resize',place);
    document.addEventListener('click',outside,true);
    search.current?.focus({preventScroll:true});
    return ()=>{
      resize.disconnect();window.removeEventListener('resize',place);
      document.removeEventListener('click',outside,true);
      if(menu.isConnected)menu.hidePopover();
    };
  },[]);
  function reset(){
    setIndex(0);setQuery('');setError('');
    search.current?.focus({preventScroll:true});
  }
  function go(target:Category,path='',where?:typeof source){
    setTab(target);setFolder(path);setSource(where);setPicked([]);reset();
  }
  function back(){
    if(source)go('chat');
    else if(folder)go('file',folder.split('/').slice(0,-1).join('/'));
    else if(!all&&!startChat)go('all');
    else dismiss(true);
  }
  async function attach(item:string,sourceFolder?:string){
    if(!project||busy)return;
    const staged=localFiles?.count||0;
    if(objects.length+staged>=8){setError('最多引用 8 个文件对象，请先移除一项。');return;}
    setError('');setBusy(true);
    try{
      const files=(await coreClient.command<{selected:FileVersion[]}>('work.files-select',{project_id:project,files:[item],purpose:'reference'})).receipt.selected;
      if(!files?.length)throw Error('此处没有可引用的文件。');
      if(!files.every(f=>typeof f.file==='string'&&/^[a-f0-9]{64}$/i.test(f.sha256)))throw Error('文件缺少版本信息，请重新选择。');
      const names=new Set(files.map(file=>file.file));
      const retained=objects.filter(obj=>obj.kind!=='file'||!names.has(obj.file));
      if(retained.length+files.length+staged>8)throw Error('选中了 '+files.length+' 个文件，每条消息最多引用 8 项。请进入文件夹单独选择。');
      const additions=files.map(({file,sha256,storage,bytes})=>{
        // Picking the same file again updates its version without splitting a selected folder.
        const previous=objects.find(ref=>ref.kind==='file'&&ref.file===file);
        const folder=sourceFolder||(previous?.kind==='file'?previous.folder:undefined);
        return {kind:'file' as const,file,sha256,storage,bytes,...(folder?{folder}:{})};
      });
      if(root.current?.isConnected){update({objects:[...retained,...additions]});dismiss(true);}
    }catch(reason){setError(errorText(reason));}finally{setBusy(false);}
  }

  const rows:Row[]=[];
  const notices:string[]=[];
  const group=(name:string)=>all?name:undefined;
  if(all){
    const quick:Row[]=[];
    for(const action of actions)quick.push({...action,key:action.label,run:()=>{dismiss(false);action.run();}});
    if(chooseProject)quick.push({key:'project',icon:Folder,label:'在项目中工作',hint:projectName||'为新聊天选择项目',next:true,run:()=>{dismiss(false);chooseProject();}});
    rows.push(...quick.filter(row=>matches(row.label+' '+(row.hint||'')+' '+(row.shortcut||''))));
  }
  if(allowReferences&&(searchAll||tab==='chat')&&!source){
    const recent=matchingChats(chats,project,q);
    for(const chat of recent){
      const room=chat.id===chatId?channel:chat.last_channel||'group';
      rows.push({key:'chat:'+chat.id,group:group('聊天'),icon:MessageSquare,label:chat.title,
        hint:chat.id===chatId?'当前聊天':roomName(room),next:true,run:()=>go('chat','',{chat,channel:room})});
    }
    if(!all&&!recent.length)notices.push(q?'没有匹配的聊天':project?'这个项目还没有聊天':'还没有独立聊天');
  }
  if(source){
    if(!conversation)notices.push('正在读取消息…');
    else if(conversation.error)notices.push(conversation.error);
    else if(conversation.data?.chat?.project_id!==project)notices.push('聊天所属项目已变化，请重新选择。');
    else{
      const chosen=new Set(picked.map(quote=>quote.message_id));
      for(const msg of (conversation.data.room?.messages||[]).slice().reverse()){
        if(!msg.text?.trim()||!msg.text_sha256||q&&!matches(msg.text+' '+messageAuthor(msg)))continue;
        const key=msg.id,already=quotes.some(value=>value.message_id===key&&value.revision===msg.revision&&value.text===msg.text);
        rows.push({key,icon:Quote,label:msg.text.slice(0,240),title:msg.text,hint:already?'已引用':messageAuthor(msg),selected:already||chosen.has(key),run:()=>{
          if(already)return;
          setError('');
          if(chosen.has(key)){setPicked(picked.filter(value=>value.message_id!==key));return;}
          const quote={...quoteRange(msg),chat_id:source.chat.id,channel:source.channel,side:msg.location?.side||'chat'};
          const next=[...quotes,...picked,quote];
          if(next.length>12||next.reduce((n,item)=>n+item.end-item.start,0)>100000){setError('最多引用 12 条消息，共 10 万字。');return;}
          setPicked([...picked,quote]);
        }});
      }
      if(!rows.length)notices.push(q?'没有匹配的消息':'这里还没有可引用的消息，可以切换群聊或私聊。');
    }
  }
  if(allowSkills&&(searchAll||tab==='skill')){
    if(!skills)notices.push('正在读取技能…');
    else if(skills.error)notices.push(skills.error);
    else{
      const selected=method?.capabilities||[],chosen=new Set(selected.map(capabilityKey));
      const available=skills.data||[];
      const names=new Set<string>(),duplicates=new Set<string>();
      for(const {value} of available){if(names.has(value.name))duplicates.add(value.name);names.add(value.name);}
      for(const {value:skill,description} of available){
        const key=capabilityKey(skill);
        if(!matches([skill.name,skill.id,description].join(' ')))continue;
        const hint=duplicates.has(skill.name)?skill.id:description;
        rows.push({key,group:group('技能'),icon:Sparkles,label:skill.name,title:description||skill.name,hint:chosen.has(key)?'已添加':hint,selected:chosen.has(key),run:()=>{
          if(chosen.has(key)){dismiss(true);return;}
          if(selected.length>=30){setError('已选满 30 项，请先移除一项。');return;}
          update({method:{...method,capabilities:[...selected,skill]}});dismiss(true);
        }});
      }
      if(!all&&!rows.length)notices.push(q?'没有匹配的技能':'暂无已启用的技能，可在工具扩展中启用。');
    }
  }
  if(allowReferences&&(tab==='file'||searchAll)){
    if(localFiles&&!folder&&(q?matches('导入本机文件'):!all)){
      rows.push({key:'upload',icon:Upload,label:'导入本机文件',hint:localFiles.independent?'发送后保留此版':'发送时复制到项目并引用',run:()=>local.current?.click()});
    }
    if(!project){
      if(!all){
        if(chooseProject)rows.push({key:'project',icon:FolderPlus,label:'选择项目',hint:'从项目中选择文件',next:true,run:()=>{dismiss(false);chooseProject();}});
        if(!localFiles)notices.push(chooseProject?'选择项目后就能引用文件，草稿文字会保留。':'请在左侧右键点击这条聊天，选择「移动到项目」后再引用文件。');
      }
    }else{
      if(!all&&!q){
        if(folder)rows.push({key:'folder',icon:FolderPlus,label:'引用此文件夹',hint:'包含子文件夹，最多 8 个文件',run:()=>void attach(folder,folder)});
      }
      if(!directory)notices.push('正在读取文件…');
      else if(directory.error)notices.push(directory.error);
      else{
        const files=directory.data?.files.filter(file=>matches(file.name))||[];
        for(const entry of files){
          const {file,directory:dir,name,bytes}=entry;
          rows.push({key:'file:'+file,group:group('文件和文件夹'),icon:dir?Folder:FileText,label:name,title:file,next:dir,
            hint:dir?'文件夹':bytes==null?'':fileSize(bytes)+(bytes>inlineFileLimit?' · 引用原件':''),run:()=>dir?go('file',file):void attach(file)});
        }
        if(!all&&!files.length)notices.push(q?'当前文件夹中没有匹配项':'当前文件夹为空');
        if(directory.data?.limited)notices.push('仅显示当前目录的前 500 项。');
      }
    }
  }
  const active=Math.min(index,rows.length-1);
  const current=rows[active]?.key;
  useLayoutEffect(()=>{
    const list=root.current?.querySelector('.wd-pick-list');
    if(!list)return;
    if(active<=0)list.scrollTop=0;
    else list.querySelector('[data-active="true"]')?.scrollIntoView({block:'nearest'});
  },[active,current,query,tab,folder,source]);
  function confirmQuotes(){
    if(picked.length){update({quotes:[...quotes,...picked]});dismiss(true);}
  }
  function keyboard(event:KeyboardEvent){
    if(event.nativeEvent.isComposing)return;
    if(event.ctrlKey&&event.key.toLowerCase()==='u'&&allowReferences){
      event.preventDefault();if(!busy&&!startChat)go('file');return;
    }
    if(source&&event.key==='Enter'&&event.ctrlKey){event.preventDefault();confirmQuotes();return;}
    if(event.key==='Escape'){
      event.preventDefault();event.stopPropagation();
      if(query)reset();else back();
      return;
    }
    if(event.target!==search.current)return;
    if(event.key==='ArrowDown'||event.key==='ArrowUp'){
      event.preventDefault();
      if(rows.length)setIndex((active+(event.key==='ArrowDown'?1:-1)+rows.length)%rows.length);
    }else if(event.key==='Enter'){
      event.preventDefault();event.stopPropagation();
      if(!busy&&!event.repeat)rows[active]?.run();
    }
  }
  const placeholder=source?'搜索这段聊天的消息':tab==='chat'?'搜索聊天名称':tab==='skill'?'搜索技能':tab==='file'?'搜索当前文件夹':'搜索聊天、技能、文件和文件夹';
  return <div className="wd-picker" popover="manual" role="dialog" aria-label="添加到输入框" ref={root} onKeyDown={keyboard}>
    <div className="wd-pick-search">
      {source||folder?<button type="button" aria-label="返回上一级" onClick={back}><ArrowLeft/></button>:<Search/>}
      <input type="text" ref={search} role="searchbox" aria-label={placeholder} placeholder={placeholder} value={query}
        aria-controls={id} aria-activedescendant={active>=0?id+'-'+active:undefined}
        onChange={event=>{setQuery(event.target.value);setIndex(0);setError('');}}/>
      <button type="button" aria-label="关闭选择器" onClick={()=>dismiss(true)}><X/></button>
    </div>
    {!startChat&&<div className="wd-pick-tabs" role="group" aria-label="选择类别">
      {(Object.keys(tabs) as Category[]).map(key=>(key==='all'||(key==='skill'?allowSkills:allowReferences))&&
        <button type="button" key={key} aria-pressed={tab===key} disabled={busy} title={{chat:'引用聊天 · #',skill:'选择技能 · /',file:'文件和文件夹 · Ctrl+U',all:'全部操作'}[key]} onClick={()=>go(key)}>{tabs[key]}</button>)}
    </div>}
    {(source||tab==='file'&&project||tab==='chat')&&<div className="wd-pick-path">
      <span className="cut" title={source?.chat.title||folder}>{source?.chat.title||folder||projectName||'独立聊天'}</span>
      {source?<select aria-label="选择聊天频道" value={source.channel} onChange={event=>go('chat','',{...source,channel:event.target.value})}>
        {['group',...partnerIds].map(key=><option key={key} value={key}>{roomName(key)}</option>)}
      </select>:<small>{tab==='chat'?'最近聊天 · 选择后引用消息':'引用资料'}</small>}
    </div>}
    <input type="file" multiple={!!localFiles} hidden ref={local} aria-label="选择本机文件" onChange={event=>{
      const selected=Array.from(event.currentTarget.files||[]);event.currentTarget.value='';
      if(!selected.length)return;
      if(localFiles){dismiss(true);localFiles.add(selected);}
    }}/>
    <div id={id} className="wd-pick-list">
      {rows.map(({key,icon:Icon,group,label,hint,shortcut,selected,title,next,run},i)=>
        <div key={key}>
          {group&&group!==rows[i-1]?.group&&<div className="wd-pick-group">{group}</div>}
          <button type="button" className="wd-pick-row" id={id+'-'+i} title={title||label} aria-label={label} aria-pressed={selected}
            data-active={i===active} data-message={!!source} disabled={busy} onClick={run} onPointerMove={()=>{if(active!==i)setIndex(i);}}>
            <Icon aria-hidden="true"/><span className="wd-pick-label">{label}</span>
            {hint&&<small className="cut">{hint}</small>}
            {selected?<Check className="wd-pick-check"/>:shortcut?<kbd>{shortcut}</kbd>:next?<ChevronRight className="wd-pick-chevron"/>:null}
          </button>
        </div>)}
      {!rows.length&&!notices.length&&<p role="status">没有匹配项</p>}
      {notices.map(note=><p key={note} role="status">{note}</p>)}
    </div>
    {(busy||error)&&<p role={error?'alert':'status'}>{error||'正在准备文件…'}</p>}
    {source&&<div className="wd-pick-confirm"><span>{picked.length?'Ctrl + Enter 确认':'只添加选中的消息'}</span>
      <button type="button" disabled={!picked.length} onClick={confirmQuotes}>
        引用所选{picked.length?' · '+picked.length:''}
      </button></div>}
  </div>;
}
