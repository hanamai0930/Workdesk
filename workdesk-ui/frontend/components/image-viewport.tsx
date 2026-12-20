import {useLayoutEffect,useRef,useState} from 'react';
import {Minus,Plus} from 'lucide-react';
import './image-viewport.css';

type View={scale:number;x:number;y:number;fit:boolean};
const initial:View={scale:1,x:0,y:0,fit:true};
const clamp=(value:number,limit:number)=>Math.max(-limit,Math.min(limit,value));
const bounded=(v:View,width:number,height:number,img:HTMLImageElement):View=>{
  // Keep part of the picture in reach, including when a fitted image is dragged.
  const edge=(area:number,pixels:number)=>(area+pixels)/2-Math.min(48,pixels/2,area/2);
  return {...v,x:clamp(v.x,edge(width,img.naturalWidth*v.scale)),y:clamp(v.y,edge(height,img.naturalHeight*v.scale))};
};

export function ImageViewport({src,name}:{src:string;name:string}){
  const canvas=useRef<HTMLDivElement>(null);
  const picture=useRef<HTMLImageElement>(null);
  const drag=useRef<{pointer:number;x:number;y:number}|null>(null);
  const [view,setView]=useState(initial);
  const [size,setSize]=useState('');
  const [failed,setFailed]=useState(false);
  function reset(fit=true){
    const area=canvas.current!,img=picture.current!;
    if(!img?.naturalWidth||!area.clientWidth||!area.clientHeight)return;
    const scale=fit?Math.min(1,area.clientWidth/img.naturalWidth,area.clientHeight/img.naturalHeight):1;
    setView({...initial,scale,fit});
  }
  function zoom(factor:number,x=0,y=0){
    const img=picture.current!,area=canvas.current!;
    if(!img?.naturalWidth)return;
    const w=area.clientWidth,h=area.clientHeight;
    const min=Math.min(.05,w/img.naturalWidth,h/img.naturalHeight);
    setView(prev=>{
      const scale=Math.min(16,Math.max(min,prev.scale*factor));
      const move=(offset:number,point:number)=>point+(offset-point)*scale/prev.scale;
      return bounded({x:move(prev.x,x),y:move(prev.y,y),scale,fit:false},w,h,img);
    });
  }
  useLayoutEffect(()=>{
    const area=canvas.current!;
    const observer=new ResizeObserver(()=>{
      const img=picture.current;
      if(!img?.naturalWidth||!area.clientWidth||!area.clientHeight)return;
      const w=area.clientWidth,h=area.clientHeight;
      setView(prev=>prev.fit?{...initial,scale:Math.min(1,w/img.naturalWidth,h/img.naturalHeight)}:bounded(prev,w,h,img));
    });
    observer.observe(area);
    function wheel(event:WheelEvent){
      event.preventDefault();event.stopPropagation();
      if(!event.deltaY)return;
      const box=area.getBoundingClientRect();
      const delta=event.deltaY*(event.deltaMode===1?24:event.deltaMode===2?box.height:1);
      zoom(Math.exp(-clamp(delta,240)*.0018),event.clientX-box.left-box.width/2,event.clientY-box.top-box.height/2);
    }
    area.addEventListener('wheel',wheel,{passive:false});
    return ()=>{observer.disconnect();area.removeEventListener('wheel',wheel);};
  },[]);
  return <div className="wd-image-viewport">
    <div ref={canvas} tabIndex={0} className="wd-output-canvas" aria-label="图片内容，滚轮缩放，按住左键拖动"
      onKeyDown={event=>{
        if(event.key==='+'||event.key==='=')zoom(1.2);
        else if(event.key==='-')zoom(1/1.2);
        else if(event.key==='0')reset();
        else return;
        event.preventDefault();event.stopPropagation();
      }}
      onPointerDown={event=>{
        if(event.button!==0||!event.isPrimary||!picture.current?.naturalWidth)return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current={pointer:event.pointerId,x:event.clientX-view.x,y:event.clientY-view.y};
      }}
      onPointerMove={event=>{
        const start=drag.current;
        if(!start||start.pointer!==event.pointerId||!(event.buttons&1))return;
        const img=picture.current!,area=event.currentTarget;
        const x=event.clientX-start.x,y=event.clientY-start.y;
        setView(prev=>bounded({...prev,x,y,fit:false},area.clientWidth,area.clientHeight,img));
      }}
      onLostPointerCapture={()=>{drag.current=null;}}>
      {failed?<span role="status">图片暂时无法预览</span>:<img src={src} ref={picture} alt={name}
        draggable={false} onError={()=>setFailed(true)}
        onLoad={({currentTarget:img})=>{setSize(img.naturalWidth+' × '+img.naturalHeight);reset();}}
        style={{maxWidth:'none',maxHeight:'none',visibility:size?'visible':'hidden',
          transform:'translate(-50%, -50%) translate('+view.x+'px,'+view.y+'px) scale('+view.scale+')'}}/>}
    </div>
    <div className="wd-image-controls">
      <small>{size}</small>
      <button type="button" title="缩小" aria-label="缩小" onClick={()=>zoom(1/1.2)}><Minus size={15}/></button>
      <output aria-label="缩放比例">{size?(view.scale<.1?Number((view.scale*100).toFixed(1)):Math.round(view.scale*100))+'%':'—'}</output>
      <button type="button" title="放大" aria-label="放大" onClick={()=>zoom(1.2)}><Plus size={15}/></button>
      <button type="button" onClick={()=>reset(!view.fit)}>{view.fit?'原始大小':'适合窗口'}</button>
    </div>
  </div>;
}
