import {useEffect, useRef, useState} from 'react';
import {X} from 'lucide-react';
import {FileButton,FileSurface,FileTools,type FileActions} from './file-actions';
import {ImageViewport} from './image-viewport';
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

export function OutputImages({images,quote}:{images?:readonly OutputImage[];quote?:()=>void}) {
  const thumbnails = [...new Map((images || []).map(image => [imageUrl(image), image])).entries()]
    .filter(([src]) => !!src).slice(0,12);
  const [view,setView]=useState<{src:string;name:string;file:FileActions}>();
  const dialog=useRef<HTMLDialogElement>(null);
  const trigger=useRef<HTMLElement>(null);
  useEffect(()=>{
    const panel=dialog.current;
    if(view&&panel&&!panel.open)panel.showModal();
  },[view]);
  if(!thumbnails.length)return null;
  return <div className="wd-output-images" aria-label="图片成果">
    {thumbnails.map(([src,image])=>{
      const name=image.file.split('/').at(-1)||image.file;
      const file:FileActions={ref:{...Object.fromEntries(new URLSearchParams(src.split('?')[1])),source:image.source,file:image.file},quote,read:async()=>{
        const response=await fetch(src);
        if(!response.ok||!response.headers.get('Content-Type')?.startsWith('image/'))throw Error('读取原图失败，请重试。');
        return response.blob();
      }};
      return <div key={src} className="wd-output-item" data-native={image.source==='native'}>
        <FileButton className="wd-output-thumbnail" aria-haspopup="dialog" aria-label={'放大图片 '+name} title={name}
          file={file} open={button=>{trigger.current=button;setView({src,name,file:{...file,quote:undefined}});}}>
          <img src={src} alt={name} loading="lazy" decoding="async"/>
        </FileButton>
      </div>;
    })}
    {view&&<dialog ref={dialog} className="wd-output-viewer" aria-label={'图片预览 '+view.name}
      onClose={()=>{setView(undefined);trigger.current?.focus({preventScroll:true});}}>
      <header>
        <strong title={view.name}>{view.name}</strong>
        <FileTools file={view.file}/>
        <button type="button" aria-label="关闭图片预览" onClick={()=>dialog.current?.close()}><X size={18}/></button>
      </header>
      <FileSurface className="wd-output-surface" file={view.file}>
        <ImageViewport src={view.src} name={view.name}/>
      </FileSurface>
    </dialog>}
  </div>;
}
