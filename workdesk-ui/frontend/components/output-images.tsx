import {useEffect, useRef, useState} from 'react';
import {X} from 'lucide-react';
import './output-images.css';

type UnitSource = {source:'unit'; item:string; run:string; version:string};
type ResultSource = {source:'result'; id:string; snapshot_hash:string};
export type OutputImage = (UnitSource | ResultSource) & {file:string; sha256:string};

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
  } else return '';
  return 'api/output-image?' + query;
}

function Image({src, name, lazy = false}:{src:string; name:string; lazy?:boolean}) {
  const [failed, setFailed] = useState(false);
  return failed ? <span role="status">图片暂时无法预览</span>
    : <img src={src} alt={name} loading={lazy ? 'lazy' : 'eager'} decoding="async" onError={() => setFailed(true)}/>;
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
      return <button key={src} className="wd-output-thumbnail" type="button" aria-haspopup="dialog"
        aria-label={'放大图片 ' + name} title={name} onClick={event => {
          trigger.current = event.currentTarget;
          setActualSize(false);
          setView({src,name});
        }}><Image src={src} name={name} lazy/></button>;
    })}
    {view && <dialog ref={dialog} className="wd-output-viewer" aria-label={'图片预览 ' + view.name}
      onClose={() => {
        setView(undefined);
        trigger.current?.focus();
      }}>
      <header>
        <strong title={view.name}>{view.name}</strong>
        <button type="button" onClick={() => setActualSize(!actualSize)}>{actualSize ? '适合窗口' : '原始大小'}</button>
        <button type="button" aria-label="关闭图片预览" onClick={() => dialog.current?.close()}><X size={18}/></button>
      </header>
      <div className="wd-output-canvas" data-actual-size={actualSize} tabIndex={0} aria-label="图片内容">
        <Image key={view.src} src={view.src} name={view.name}/>
      </div>
    </dialog>}
  </div>;
}
