import {LiveReference} from './workspace-reference';
import {useEffect,useRef,useState} from 'react';
import {coreClient as core} from '../core/client';
import {KitTool,destinations,kitEvent,type Kit,type SavedKit} from './workspace-kit';
import './workspace-kit.css';
type Tab={hash:string;title:string};
type Reading={element:string;top:number;start?:number;end?:number;focus?:string};

function pageTitle(hash:string){
 return document.querySelector('#main h1,#main h2')?.textContent?.trim().slice(0,48)||destinations[hash]||hash.slice(1);
}
export function WorkspaceViews(){
 const [kit,setKit]=useState<Kit>(),[open,setOpen]=useState(false),[focus,setFocus]=useState(false),[tabs,setTabs]=useState<Tab[]>([]),[pin,setPin]=useState<{title:string;text:string;hash:string}>();
 const [tool,setTool]=useState(''),[width,setWidth]=useState(34);
 const reading=useRef(new Map<string,Reading>()),route=useRef(location.hash);
 const panel=kit?.panels.find(x=>x.enabled&&x.id===tool);
 useEffect(()=>{
  let active=true,changed=false;
  if(!document.documentElement.dataset.workdeskChannel)return;
  async function load(){const identity=core.identity()||await core.loadIdentity();if(!active||identity.core_engine!=='go'||identity.protocol<2)return;
   const v=await core.request<SavedKit>('v2/workspace-kit');if(active&&!changed)setKit(v.package);}
  load().catch(()=>{});
  function reload(e:Event){changed=true;setKit((e as CustomEvent<SavedKit>).detail.package);}
  window.addEventListener(kitEvent,reload);return ()=>{active=false;window.removeEventListener(kitEvent,reload);};
 },[]);
 useEffect(()=>{
  const r=document.documentElement;
  if(!kit)return;
  r.style.fontSize=kit.size===16?'':kit.size+'px';
  r.dataset.kitFont=kit.font;r.dataset.kitDensity=kit.density;
  function key(e:KeyboardEvent){if(!e.altKey||!e.shiftKey||e.ctrlKey||e.metaKey||e.repeat)return;
   const l=kit?.links.find(x=>x.key&&e.code==='Digit'+x.key);if(l){e.preventDefault();location.hash=l.route;}}
  window.addEventListener('keydown',key);
  return ()=>{r.style.fontSize='';delete r.dataset.kitFont;delete r.dataset.kitDensity;window.removeEventListener('keydown',key);};
 },[kit]);
 useEffect(()=>{
  const selectors=['.wk-thread','#main','.wk-conversation','.aui-thread-viewport','[data-radix-scroll-area-viewport]'];
  const remember=(e:Event)=>{const el=e.target;if(!(el instanceof HTMLElement)||!el.closest('#main'))return;
   const selector=selectors.find(s=>el.matches(s));
   const current=reading.current.get(route.current)||{element:'#main',top:0};
   if(selector)reading.current.set(route.current,{...current,element:selector,top:el.scrollTop});
   if(el instanceof HTMLTextAreaElement&&el.id)reading.current.set(route.current,{...current,start:el.selectionStart,end:el.selectionEnd,focus:el.id});
  };
  const main=document.getElementById('main')!;
  let stop=()=>{};
  const changed=()=>{
   stop();
   const hash=route.current=location.hash;
   const saved=reading.current.get(hash);
   if(!saved||(!saved.top&&!saved.focus))return;
   const pos=saved;
   // Restore only after this page can display the saved position. A user
   // interaction always wins, including during a slow response.
   let frame=0;
   const observer=new MutationObserver(schedule);
   const events=['wheel','pointerdown','keydown','touchstart'];
   const cancel=()=>{
    observer.disconnect();cancelAnimationFrame(frame);clearTimeout(timeout);
    for(const name of events)document.removeEventListener(name,cancel,true);
   };
   const timeout=window.setTimeout(cancel,3000);
   stop=cancel;
   function schedule(){
    cancelAnimationFrame(frame);
    frame=requestAnimationFrame(()=>{
     if(location.hash!==hash||!main.isConnected)return cancel();
     const el=pos.element==='#main'?main:main.querySelector(pos.element);
     if(!el||el.scrollHeight-el.clientHeight+1<pos.top)return;
     el.scrollTop=pos.top;
     if(pos.focus&&pos.start!=null){
      const input=document.getElementById(pos.focus);
      if(!(input instanceof HTMLTextAreaElement)||!main.contains(input))return;
      input.setSelectionRange(pos.start,pos.end??pos.start);
     }
     cancel();
    });
   }
   for(const name of events)document.addEventListener(name,cancel,{capture:true,passive:true});
   observer.observe(main,{childList:true,subtree:true});
   schedule();
  };
  document.addEventListener('scroll',remember,true);document.addEventListener('select',remember,true);
  window.addEventListener('workdesk:route-commit',changed);
  return ()=>{stop();document.removeEventListener('scroll',remember,true);document.removeEventListener('select',remember,true);window.removeEventListener('workdesk:route-commit',changed);};
 },[]);
 useEffect(()=>{document.body.toggleAttribute('data-kit-focus',focus);return ()=>document.body.removeAttribute('data-kit-focus');},[focus]);
 useEffect(()=>{document.documentElement.style.setProperty('--kit-pane-width',width+'vw');return ()=>{document.documentElement.style.removeProperty('--kit-pane-width');};},[width]);
 function pinPage(){
  const selected=window.getSelection()?.toString().trim();
  const text=selected||document.querySelector<HTMLElement>('#main')?.innerText||'';
  setTool('');setPin({text:text.slice(0,32768),title:pageTitle(location.hash),hash:location.hash});setOpen(false);
 }
 return <div className="wd-workspace-views"><button aria-expanded={open} onClick={()=>setOpen(!open)}>工作台视图</button>
 {focus&&<button onClick={()=>setFocus(false)}>退出聚焦</button>}
 {kit?.links.map(x=><a key={x.route} href={x.route} title={x.key?'Alt + Shift + '+x.key:undefined}>{destinations[x.route]}</a>)}
 {tabs.map(t=><span key={t.hash}><a href={t.hash}>{t.title}</a><button aria-label={'关闭标签 '+t.title} onClick={()=>setTabs(tabs.filter(x=>x!==t))}>×</button></span>)}
 {open&&<div className="wd-kit-menu">
 <button onClick={()=>{const hash=location.hash||'#chat';if(!tabs.some(t=>t.hash===hash))setTabs([...tabs,{hash,title:pageTitle(hash)}]);setOpen(false);}}>固定当前标签</button>
 <button onClick={pinPage}>分屏对照当前页或选区</button><button onClick={()=>{setFocus(!focus);setOpen(false);}}>{focus?'退出聚焦':'聚焦当前页'}</button>
 {kit?.panels.filter(p=>p.enabled).map(p=><button key={p.id} onClick={()=>{setTool(p.id);setPin(undefined);setOpen(false);}}>{p.title}</button>)}
 <a href="#settings/extensions" onClick={()=>setOpen(false)}>配置个人工作台</a></div>}
 {(pin||panel)&&<aside className="wd-kit-pane" style={{width:width+'vw'}} aria-label="对照面板"><button onClick={()=>{setPin(undefined);setTool('');}}>关闭面板</button>
 <label>宽度<input type="range" min={22} max={65} value={width} onChange={e=>setWidth(Number(e.target.value))}/></label>
 {pin?<><h3>{pin.title}</h3><a href={pin.hash}>打开来源页</a>{/^#(?:work\/task\/|chat\/)[a-zA-Z0-9:_%-]+$/.test(pin.hash)?<LiveReference hash={pin.hash}/>:<><p>固定时的文本</p><pre>{pin.text}</pre></>}</>:panel&&<KitTool key={panel.id} panel={panel}/>}</aside>}
 </div>;
}
