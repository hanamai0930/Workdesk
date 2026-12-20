import {useEffect, useRef, useState} from 'react';
import {Download, X} from 'lucide-react';
import './output-images.css';

type UnitSource = {source:'unit'; item:string; run:string; version:string};
type ResultSource = {source:'result'; id:string; snapshot_hash:string};
type NativeSource = {source:'native'; scope:'room'|'work'; owner:string; entry:string};
export type OutputImage = (UnitSource | ResultSource | NativeSource) & {file:string; sha256:string};

export const isOutputImage = (file:string) => /\.(png|jpe?g|gif|webp)$/i.test(file);

function imageUrl(image:OutputImage) {
  if (!image || typeof image.file !== 'string' || !isOutputImage(image.file) ||
      !/^[0-9a-f]{64}$/.test(image.sha256)) return '';
  const query = new URLSearchParams({source:image.source, file:image.file, sha256:image.sha256});
  if (image.source === 'unit') {
    query.set('item', image.item);
    query.set('run', image.run);
    query.set('version', image.version);
  } else if (image.source === 'result') {
    query.set('id', image.id);
    query.set('snapshot_hash', image.snapshot_hash);
  } else if (image.source === 'native') {
    query.set('scope', image.scope);
    query.set('owner', image.owner);
    query.set('entry', image.entry);
  } else return '';
  return 'api/output-image?' + query;
}

function Image({src, name, lazy = false, onSize}:{src:string; name:string; lazy?:boolean; onSize?:(value:string)=>void}) {
  const [failed, setFailed] = useState(false);
  return failed ? <span role="status">图片暂时无法预览</span>
    : <img src={src} alt={name} loading={lazy ? 'lazy' : 'eager'} decoding="async" onError={() => setFailed(true)}
      onLoad={({currentTarget:img})=>onSize?.(img.naturalWidth+' × '+img.naturalHeight)}/>;
}

type SavePicker = (options:{suggestedName:string})=>Promise<FileSystemFileHandle>;
function SaveImage({src,name}:{src:string;name:string}) {
  const [busy,setBusy]=useState(false);
  const [problem,setProblem]=useState('');
  async function save() {
    setBusy(true);setProblem('');
    try {
      const picker=(window as Window & {showSaveFilePicker?:SavePicker}).showSaveFilePicker;
      const handle=picker?await picker.call(window,{suggestedName:name}):undefined;
      const response=await fetch(src);
      if(!response.ok||!response.headers.get('Content-Type')?.startsWith('image/'))throw Error();
      const blob=await response.blob();
      if(handle){
        const stream=await handle.createWritable();
        try {await stream.write(blob);await stream.close();}
        catch(error){await stream.abort().catch(()=>{});throw error;}
      }else{
        const url=URL.createObjectURL(blob);
        const link=document.createElement('a');
        link.href=url;link.download=name;link.click();
        setTimeout(()=>URL.revokeObjectURL(url),30000);
      }
    } catch(error) {
      if(!(error instanceof DOMException && error.name==='AbortError'))setProblem('图片保存失败，请重试。');
    } finally {setBusy(false);}
  }
  return <>{problem&&<small role="status">{problem}</small>}
    <button type="button" className="wd-save-image" title="另存为" aria-label={busy?'保存中…':'另存为'} disabled={busy} onClick={save}>
      <Download size={14} aria-hidden="true"/><span>{busy?'保存中…':'另存为'}</span></button></>;
}

function Thumbnail({src,name,native,open}:{src:string;name:string;native:boolean;open:(button:HTMLButtonElement)=>void}) {
  const [size,setSize]=useState('');
  return <div className="wd-output-item" data-native={native}>
    <button type="button" className="wd-output-thumbnail" aria-haspopup="dialog"
      aria-label={'放大图片 ' + name} title={name} onClick={event=>open(event.currentTarget)}>
      <Image src={src} name={name} lazy onSize={setSize}/>
    </button>
    {native&&<div className="wd-output-caption"><span>{size}</span><SaveImage src={src} name={name}/></div>}
  </div>;
}

export function OutputImages({images}:{images?:readonly OutputImage[]}) {
  const thumbnails = [...new Map((images || []).map(image => [imageUrl(image), image])).entries()]
    .filter(([src]) => !!src).slice(0,12);
  const [view, setView] = useState<{src:string; name:string}>();
  const [actualSize, setActualSize] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const panel = dialog.current;
    if (view && panel && !panel.open) panel.showModal();
  }, [view]);
  if (!thumbnails.length) return null;
  return <div className="wd-output-images" aria-label="图片成果">
    {thumbnails.map(([src, image]) => {
      const name = image.file.split('/').at(-1) || image.file;
      return <Thumbnail key={src} src={src} name={name} native={image.source==='native'} open={button=>{
          trigger.current = button;
          setActualSize(false);
          setView({src,name});
        }}/>;
    })}
    {view && <dialog ref={dialog} className="wd-output-viewer" aria-label={'图片预览 ' + view.name}
      onClose={() => {
        setView(undefined);
        trigger.current?.focus();
      }}>
      <header>
        <strong title={view.name}>{view.name}</strong>
        <SaveImage src={view.src} name={view.name}/>
        <button type="button" onClick={() => setActualSize(!actualSize)}>{actualSize ? '适合窗口' : '原始大小'}</button>
        <button type="button" aria-label="关闭图片预览" onClick={() => dialog.current?.close()}><X size={18}/></button>
      </header>
      <div className="wd-output-canvas" data-actual-size={actualSize} tabIndex={0} aria-label="图片内容">
        <Image key={view.src} src={view.src} name={view.name}/>
      </div>
    </dialog>}
  </div>;
}
