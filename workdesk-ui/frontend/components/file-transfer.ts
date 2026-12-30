import {coreClient,CoreRequestError} from '../core/client';

export const inlineFileLimit=8*1024*1024;
export const fileSize=(size:number)=>size<1024?size+' B':size<1048576?Math.ceil(size/1024)+' KB':
  size<1073741824?(size/1048576).toFixed(1)+' MB':(size/1073741824).toFixed(2)+' GB';
export type TransferOptions={signal?:AbortSignal;progress?:(loaded:number,total:number)=>void;stream?:boolean};
export type Upload={name:string;data:string;upload_id?:never}|{name:string;upload_id:string;data?:never};
type FileInfo={file:string;sha256:string;bytes:number};
export const streamable=(ref:Record<string,string>)=>['project','work','object','handoff','unarchived','result','preview','team','unit'].includes(ref.source);
export const fileStreamURL=(ref:Record<string,string>,download=false)=>
  'api/v1/workspace-file-stream?ref='+encodeURIComponent(JSON.stringify(ref))+(download?'&download=1':'');
export const filePackURL=(ref:Record<string,string>)=>
  'api/v1/workspace-file-pack?ref='+encodeURIComponent(JSON.stringify(ref));

// Data for an explicit destination belongs to this request. In particular it
// must not generate a second browser download or expose a path to the server.
export async function workspaceContents(ref:Record<string,string>,signal?:AbortSignal,pack=false){
  const response=await fetch('api/v1/workspace-file-'+(pack?'pack':'stream'),{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(ref),
    cache:'no-store',credentials:'omit',signal
  });
  if(response.status!==200||!response.body||response.headers.get('content-type')!=='application/octet-stream'){
    const issue=response.headers.get('content-type')?.includes('application/json')?await response.json().catch(()=>null):null;
    throw Error(issue?.error||'没有收到文件内容，请重试另存为。');
  }
  return response;
}

export async function writeWorkspaceFile(handle:FileSystemFileHandle,ref:Record<string,string>,pack:boolean,
  signal:AbortSignal,report:(written:number,total:number)=>void){
  const response=await workspaceContents(ref,signal,pack);
  const total=Number(response.headers.get('content-length'));
  if(!pack&&(!response.headers.has('content-length')||!Number.isSafeInteger(total)||total<0))
    throw Error('未能核对文件大小，请重新打开原件。');
  // Browser response chunks can be just a few KiB. Group them before
  // crossing into the file system, with backpressure from the destination.
  const blockSize=1024*1024;
  let written=0,last=0,used=0;
  let block:Uint8Array|undefined;
  const meter=new TransformStream<Uint8Array,Uint8Array>({
    transform(chunk,target){
      written+=chunk.byteLength;
      if(block&&used+chunk.byteLength>blockSize){
        target.enqueue(block.subarray(0,used));
        block=undefined;used=0;
      }
      if(chunk.byteLength>=blockSize)target.enqueue(chunk);
      else{
        block??=new Uint8Array(Math.min(blockSize,total||blockSize));
        block.set(chunk,used);
        used+=chunk.byteLength;
      }
      const now=performance.now();
      if(now-last>100||written===total){report(written,total);last=now;}
    },
    flush(target){
      if((pack&&!written)||((!pack||total>0)&&written!==total))throw Error('文件未完整传输，请重试。');
      if(block&&used)target.enqueue(block.subarray(0,used));
    }
  });
  signal.throwIfAborted();
  if((await handle.getFile()).size)throw Error('目标文件已有内容，请使用新文件名。');
  const writable=await handle.createWritable();
  await response.body!.pipeThrough(meter).pipeTo(writable,{signal});
}

export async function fileInfo(ref:Record<string,string>,signal?:AbortSignal){
  const info=await coreClient.request<FileInfo>('v1/workspace-file-info',{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ref}),signal
  });
  if(info.file!==ref.file||!Number.isSafeInteger(info.bytes)||info.bytes<0||
    !/^[a-f0-9]{64}$/i.test(info.sha256)||ref.sha256&&ref.sha256!==info.sha256)throw Error('文件已变化，请重新查看。');
  return info;
}

export function cancelUpload(upload_id:string){
  return coreClient.request('v1/workspace-upload-cancel',{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({upload_id})
  }).catch(()=>{/* Expiration also removes unclaimed uploads if the connection has gone away. */});
}

// Send the File itself. In particular, no conversion through a string, ArrayBuffer
// or a JSON command for an entire large file. A receipt only names a staged file.
function stage(local:File,{signal,progress}:TransferOptions){
  return new Promise<Upload>((resolve,reject)=>{
    const xhr=new XMLHttpRequest();
    const abort=()=>xhr.abort();
    xhr.open('POST','api/v1/workspace-upload?name='+encodeURIComponent(local.name));
    xhr.responseType='json';
    xhr.setRequestHeader('Content-Type','application/octet-stream');
    xhr.upload.onprogress=e=>progress?.(Math.min(e.loaded,local.size),local.size);
    xhr.onload=()=>{
      const result=xhr.response;
      if(xhr.status<200||xhr.status>=300)return reject(Error(result?.error||'导入失败，请检查可用空间。'));
      if(!result?.upload_id||typeof result.upload_id!=='string'||result.bytes!==local.size||
          !/^[a-f0-9]{64}$/i.test(result.sha256))return reject(Error('导入回执不完整，请重新选择。'));
      resolve({name:local.name,upload_id:result.upload_id});
    };
    xhr.onabort=()=>reject(new DOMException('已取消导入。','AbortError'));
    xhr.onerror=xhr.ontimeout=()=>reject(Error('无法传输文件，请检查本机服务和文件是否仍可读。'));
    xhr.onloadend=()=>signal?.removeEventListener('abort',abort);
    signal?.throwIfAborted();
    signal?.addEventListener('abort',abort,{once:true});
    xhr.send(local);
  });
}

export async function encodeWorkspaceFile(local:File,options:TransferOptions={}):Promise<Upload>{
  if(!Number.isSafeInteger(local.size)||local.size<=0)throw Error('请选择非空文件。');
  const {signal,progress}=options;
  signal?.throwIfAborted();
  progress?.(0,local.size);
  if(options.stream||local.size>inlineFileLimit)return stage(local,options);
  const data=await new Promise<string>((resolve,reject)=>{
    const reader=new FileReader();
    const abort=()=>reader.abort();
    reader.onload=()=>resolve(String(reader.result).split(',')[1]);
    reader.onerror=()=>reject(Error('无法读取文件，请移除后重新选择。'));
    reader.onabort=()=>reject(new DOMException('已取消导入。','AbortError'));
    reader.onloadend=()=>signal?.removeEventListener('abort',abort);
    signal?.addEventListener('abort',abort,{once:true});
    reader.readAsDataURL(local);
  });
  progress?.(local.size,local.size);
  return {name:local.name,data};
}

export async function uploadWorkspaceFile(project:string,local:File,options:TransferOptions={}){
  const item=await encodeWorkspaceFile(local,options);
  try{
    options.signal?.throwIfAborted();
    // A submitted project import is a command. Never abort it or discard its
    // receipt, even if the user cancels the remainder of a multi-file send.
    const {receipt}=await coreClient.command<FileInfo>('work.upload',{project_id:project,...item});
    if(typeof receipt?.file!=='string'||!receipt.file||!/^[a-f0-9]{64}$/i.test(receipt.sha256))
      throw Error('已提交文件，请在文件列表核对上传回执。');
    if(item.upload_id)void cancelUpload(item.upload_id);
    return receipt;
  }catch(error){
    if(item.upload_id&&!(error instanceof CoreRequestError&&error.unknown))void cancelUpload(item.upload_id);
    throw error;
  }
}
