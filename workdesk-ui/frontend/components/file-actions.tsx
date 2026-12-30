import {useLayoutEffect,useRef,useState,type ComponentProps,type MouseEvent} from 'react';
import {createPortal} from 'react-dom';
import {Download,Ellipsis} from 'lucide-react';
import {coreClient} from '../core/client';
import {fileInfo,filePackURL,fileSize,fileStreamURL,inlineFileLimit,streamable} from './file-transfer';
import './file-actions.css';

export type FileActions={
  ref:Record<string,string> & {file:string;source:string};
  read:()=>Promise<Blob>;
  pack?:()=>Promise<void>;
  quote?:()=>void;
};
type Content={data?:string;mime?:string;content?:string};
type Picker=(options:{suggestedName:string})=>Promise<FileSystemFileHandle>;
type Item={label:string;run:()=>Promise<void>|void;divider?:boolean};
const basename=(value:string)=>value.split('/').at(-1)||'文件';
const raster=/\.(png|jpe?g|gif|webp)$/i;
const external=/\.(png|jpe?g|gif|webp|txt|md|pdf|csv|docx|xlsx|pptx|mp3|wav|ogg|mp4|webm)$/i;
const executable=/\.(exe|msi|dll|com|scr|lnk|sys|apk)$/i;
const text=/\.(txt|md|markdown|csv|tsv|json|jsonl|ya?ml|xml|toml|ini|log|html?|css|[jt]sx?|py|cpp|h|c|cs|go|java|rb|rs|sql|sh|bat|cmd|ps1|svg)$/i;

export function fileBlob(data:Content){
  if(data.data!==undefined)return new Blob([Uint8Array.from(atob(data.data),c=>c.charCodeAt(0))],{type:data.mime||'application/octet-stream'});
  if(data.content!==undefined)return new Blob([data.content],{type:'text/plain;charset=utf-8'});
  throw Error('文件内容不可用，请重新查看。');
}

export function downloadBlob(blob:Blob,name:string){
  const link=document.createElement('a');
  const url=URL.createObjectURL(blob);
  link.href=url;link.download=basename(name);link.click();
  window.setTimeout(()=>URL.revokeObjectURL(url),30000);
}

function downloadURL(url:string,name:string){
  const link=document.createElement('a');
  link.href=url;
  link.download=name;
  link.click();
}

async function checkedRef(ref:FileActions['ref'],signal?:AbortSignal){
  if(ref.sha256)return ref;
  const {sha256}=await fileInfo(ref,signal);
  return {...ref,sha256};
}

async function fetchFile(url:string,signal?:AbortSignal){
  const response=await fetch(url,{cache:'no-store',credentials:'omit',signal});
  if(!response.ok){
    const issue=await response.json().catch(()=>null);
    throw Error(issue?.error||'无法读取文件，请重新核对版本。');
  }
  if(!response.body)throw Error('文件内容不可用，请重新查看。');
  return response;
}

function transferNotice(name:string,controller:AbortController){
  const panel=document.createElement('div');
  panel.className='wd-file-notice wd-saving-file';panel.popover='manual';
  const label=document.createElement('span');
  label.setAttribute('role','status');label.textContent='准备保存 '+name;
  const cancel=document.createElement('button');
  cancel.type='button';cancel.textContent='取消保存';
  cancel.onclick=()=>{controller.abort();cancel.disabled=true;};
  panel.append(label,cancel);
  (document.querySelector('dialog:modal')||document.body).append(panel);
  panel.showPopover();
  return {remove:()=>panel.remove(),report:(written:number,total:number)=>{
    label.textContent=name+' · '+fileSize(written)+(total?' / '+fileSize(total):'');
  }};
}

// A native browser download owns its own progress, cancellation and temporary
// file. When given a save handle, pipe the body to disk and commit only on EOF.
async function saveStream(name:string,choose:boolean,url:(signal?:AbortSignal)=>Promise<string>){
  const picker=(window as Window & {showSaveFilePicker?:Picker}).showSaveFilePicker;
  if(!choose||!picker)return downloadURL(await url(),name);
  const handle=await picker.call(window,{suggestedName:name});
  if((await handle.getFile()).size)throw Error('目标文件已有内容，请使用新文件名。');
  const controller=new AbortController(),{signal}=controller;
  const panel=transferNotice(name,controller);
  try{
    const response=await fetchFile(await url(signal),signal);
    const total=Number(response.headers.get('content-length'));
    let written=0,last=0;
    const meter=new TransformStream<Uint8Array,Uint8Array>({
      transform(chunk,target){
        written+=chunk.byteLength;
        const now=performance.now();
        if(now-last>100||written===total){panel.report(written,total);last=now;}
        target.enqueue(chunk);
      },
      flush(){if(total&&written!==total)throw Error('文件未完整传输，请重试。');}
    });
    const writable=await handle.createWritable();
    await response.body!.pipeThrough(meter).pipeTo(writable,{signal});
    notice('已另存 '+name);
  }finally{controller.abort();panel.remove();}
}

export async function savePack(ref:Record<string,string>){
  return saveStream('工作目录.zip',false,async()=>filePackURL(ref));
}

async function save(file:FileActions,choose=true){
  const name=basename(file.ref.file);
  if(streamable(file.ref))return saveStream(name,choose,async signal=>fileStreamURL(await checkedRef(file.ref,signal),true));
  const picker=(window as Window & {showSaveFilePicker?:Picker}).showSaveFilePicker;
  const handle=choose&&picker?await picker.call(window,{suggestedName:name}):undefined;
  if(handle&&(await handle.getFile()).size)throw Error('目标文件已有内容，请使用新文件名。');
  const blob=await file.read();
  if(!handle)return downloadBlob(blob,name);
  const stream=await handle.createWritable();
  try {await stream.write(blob);await stream.close();}
  catch(error){await stream.abort().catch(()=>{});throw error;}
}

async function desktop(file:FileActions,action:'path'|'reveal'|'open'|'choose'){
  const ref=streamable(file.ref)?await checkedRef(file.ref):{...file.ref};
  if(!ref.sha256){
    // The directory listing and unsaved Work files only carry a name until read.
    const hash=await crypto.subtle.digest('SHA-256',await (await file.read()).arrayBuffer());
    ref.sha256=Array.from(new Uint8Array(hash),n=>n.toString(16).padStart(2,'0')).join('');
  }
  const result=await coreClient.request<{path?:string;copy:boolean}>('workspace-file-action',{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action,ref})
  });
  if(action==='path'&&result.path)await navigator.clipboard.writeText(result.path);
  if(action==='path')notice(result.copy?'已复制本地副本路径':'已复制路径');
  else if(result.copy)notice('已使用此版本的本地副本');
}

// Never copy a shortened preview as the actual contents of a large file.
async function clipboardBlob(file:FileActions){
  if(!streamable(file.ref))return file.read();
  const response=await fetchFile(fileStreamURL(await checkedRef(file.ref)));
  const size=response.headers.get('content-length');
  if(!size||!Number.isSafeInteger(Number(size))||Number(size)>inlineFileLimit){
    await response.body?.cancel();
    throw Error('文件较大，请使用「另存为」或「复制路径」。');
  }
  return response.blob();
}

async function png(blob:Blob){
  if(blob.type==='image/png')return blob;
  const image=await createImageBitmap(blob);
  try{
    if(image.width*image.height>32000000)throw Error('图片过大，请另存为原文件。');
    const canvas=document.createElement('canvas');
    canvas.width=image.width;canvas.height=image.height;
    canvas.getContext('2d')!.drawImage(image,0,0);
    return await new Promise<Blob>((resolve,reject)=>canvas.toBlob(b=>b?resolve(b):reject(Error('图片复制失败。'))));
  }finally{image.close();}
}

function notice(message:string){
  const item=document.createElement('div');
  item.className='wd-file-notice';item.popover='manual';item.setAttribute('role','status');
  item.textContent=message;
  (document.querySelector('dialog:modal')||document.body).append(item);
  item.showPopover();
  setTimeout(()=>item.remove(),3400);
}

async function invoke(action:Item['run']){
  try {await action();}
  catch(error){
    if(error instanceof DOMException&&error.name==='AbortError')return;
    notice(error instanceof Error?error.message:'文件操作未完成，请重试。');
  }
}

function options(file:FileActions,open?:()=>void){
  const name=file.ref.file;
  const items:Item[]=[];
  if(open)items.push({label:raster.test(name)?'打开原图':'打开文件',run:open});
  if(external.test(name))items.push({label:'在默认应用中打开',run:()=>desktop(file,'open')},
    {label:'打开方式…',run:()=>desktop(file,'choose')});
  items.push({label:'另存为…',divider:!!items.length,run:()=>save(file)},
    {label:'下载副本',run:()=>save(file,false)});
  if(file.pack)items.push({label:'打包下载',run:file.pack});
  items.push({label:'复制路径',divider:true,run:()=>desktop(file,'path')});
  if(raster.test(name))items.push({label:'复制图像',run:async()=>{
    await navigator.clipboard.write([new ClipboardItem({'image/png':clipboardBlob(file).then(png)})]);
    notice('已复制图像');
  }});
  if(text.test(name))items.push({label:'复制文件内容',run:async()=>{
    const data=await (await clipboardBlob(file)).arrayBuffer();
    await navigator.clipboard.writeText(new TextDecoder('utf-8',{fatal:true}).decode(data));
    notice('已复制文件内容');
  }});
  if(file.quote)items.push({label:'引用这条消息',run:file.quote});
  items.push({label:'在资源管理器中显示',divider:true,run:()=>desktop(file,'reveal')});
  return items;
}

type Position={x:number;y:number;trigger:HTMLElement};
function Menu({items,at,close}:{items:Item[];at:Position;close:()=>void}){
  const ref=useRef<HTMLDivElement>(null);
  useLayoutEffect(()=>{
    const panel=ref.current!;
    panel.showPopover();
    panel.style.left=Math.max(6,Math.min(at.x,innerWidth-panel.offsetWidth-6))+'px';
    panel.style.top=Math.max(6,Math.min(at.y,innerHeight-panel.offsetHeight-6))+'px';
    panel.querySelector('button')?.focus({preventScroll:true});
    const dismiss=()=>{if(!panel.matches(':popover-open'))close();};
    panel.addEventListener('toggle',dismiss);
    window.addEventListener('resize',close);
    return ()=>{
      panel.removeEventListener('toggle',dismiss);
      window.removeEventListener('resize',close);
      panel.hidePopover();
    };
  },[at]);
  return createPortal(<div className="wd-file-menu" role="menu" aria-label="文件操作" popover="auto" ref={ref}
    onClick={e=>e.stopPropagation()} onContextMenu={e=>{e.preventDefault();e.stopPropagation();}}
    onKeyDown={e=>{
      e.stopPropagation();
      if(e.key==='Escape'||e.key==='Tab'){
        e.preventDefault();close();at.trigger.focus({preventScroll:true});return;
      }
      const buttons=Array.from(e.currentTarget.querySelectorAll('button'));
      const index=buttons.indexOf(document.activeElement as HTMLButtonElement);
      const next=({ArrowDown:index+1,ArrowUp:index-1,Home:0,End:buttons.length-1} as Record<string,number>)[e.key];
      if(next!==undefined){e.preventDefault();buttons[(next+buttons.length)%buttons.length].focus();}
    }}>
    {items.map(item=><button key={item.label} type="button" role="menuitem" tabIndex={-1} data-divider={item.divider}
      onClick={()=>{close();void invoke(item.run);}}>{item.label}</button>)}
  </div>,at.trigger.closest('dialog')||document.body);
}

export function useFileMenu(file:FileActions,open?:(element:HTMLElement)=>void){
  const [at,setAt]=useState<Position>();
  function show(event:MouseEvent<HTMLElement>){
    event.preventDefault();event.stopPropagation();
    const trigger=event.currentTarget;
    const rect=trigger.getBoundingClientRect();
    const pointer=event.type==='contextmenu'&&(event.clientX||event.clientY);
    setAt({trigger,x:pointer?event.clientX:rect.left,y:pointer?event.clientY:rect.bottom});
  }
  return {show,menu:at&&<Menu at={at} items={options(file,open?()=>open(at.trigger):undefined)} close={()=>setAt(undefined)}/>};
}

export function FileAnchor({file,href,children}:{file:FileActions;href:string;children:React.ReactNode}){
  const locate=executable.test(file.ref.file);
  const {show,menu}=useFileMenu(file,locate?undefined:()=>{location.hash=href;});
  return <><a href={href} onContextMenu={show} onClick={event=>{
    if(locate){event.preventDefault();void invoke(()=>desktop(file,'reveal'));}
  }}>{children}</a>{menu}</>;
}

export function FileButton({file,open,directDownload=false,...props}:Omit<ComponentProps<'button'>,'onClick'|'onContextMenu'> & {
  file:FileActions;open:(element:HTMLElement)=>void;directDownload?:boolean;
}){
  const locate=executable.test(file.ref.file);
  const {show,menu}=useFileMenu(file,locate?undefined:open);
  const [busy,setBusy]=useState(false);
  return <><button type="button" {...props} disabled={busy||props.disabled} onContextMenu={show}
    onClick={event=>{
      if(!directDownload)return locate?void invoke(()=>desktop(file,'reveal')):open(event.currentTarget);
      setBusy(true);
      void invoke(async()=>{
        await save(file,false);
        notice('已请求下载 '+basename(file.ref.file));
      }).finally(()=>setBusy(false));
    }}/>{menu}</>;
}

export function FileSurface({file,children,className}:{file:FileActions;children:React.ReactNode;className?:string}){
  const {show,menu}=useFileMenu(file);
  return <div className={className} onContextMenu={event=>{
    if((event.target as HTMLElement).closest('input,textarea,select,[contenteditable=true]'))return;
    show(event);
  }}>{children}{menu}</div>;
}

export function FileTools({file,label='另存为'}:{file:FileActions;label?:string}){
  const {show,menu}=useFileMenu(file);
  const [busy,setBusy]=useState(false);
  return <span className="wd-file-tools">
    <button type="button" className="wd-save-image" title={label} disabled={busy} aria-label={label}
      onClick={()=>{setBusy(true);void invoke(()=>save(file)).finally(()=>setBusy(false));}}>
      <Download size={15} aria-hidden="true"/><span>{busy?'保存中…':label}</span>
    </button>
    <button type="button" aria-label="更多文件操作" title="更多文件操作" aria-haspopup="menu" onClick={show} onContextMenu={show}>
      <Ellipsis size={17} aria-hidden="true"/>
    </button>{menu}
  </span>;
}
