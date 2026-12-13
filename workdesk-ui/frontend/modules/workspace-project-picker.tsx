import {useEffect,useId,useLayoutEffect,useRef,useState,type KeyboardEvent} from 'react';
import {Check,ChevronDown,FolderClosed,FolderPlus,MessageSquare,Search} from 'lucide-react';
import type {Project} from './workspace-chat-data';

type Props={
  projects:Project[];
  intended:string|null;
  disabled:boolean;
  select:(id:string|null)=>void;
  create:()=>void;
};

export function WorkspaceProjectPicker({projects,intended,disabled,select,create}:Props) {
  const trigger=useRef<HTMLButtonElement>(null);
  const panel=useRef<HTMLDivElement>(null);
  const search=useRef<HTMLInputElement>(null);
  const id=useId();
  const [open,setOpen]=useState(false);
  const [query,setQuery]=useState('');
  const choices=projects.filter(p=>p.kind!=='pure'&&!p.directory_execution_only);
  const current=choices.find(p=>p.id===intended);
  const keyword=query.trim().toLocaleLowerCase();
  const names=new Set<string>(),duplicates=new Set<string>();
  for(const project of choices){
    if(names.has(project.name))duplicates.add(project.name);
    names.add(project.name);
  }
  const rows=keyword?choices.filter(p=>[p.name,p.root].some(text=>text.toLocaleLowerCase().includes(keyword))):choices;
  const label=current?.name||(intended?'项目已不可用，请重新选择':'不在项目中聊天');

  useLayoutEffect(()=>{
    if(!open||!panel.current||!trigger.current)return;
    const menu=panel.current,anchor=trigger.current;
    function place() {
      const box=anchor.getBoundingClientRect(),gap=6,edge=10;
      const above=box.top-gap-edge,below=innerHeight-box.bottom-gap-edge;
      const up=above>=Math.min(345,menu.scrollHeight)||above>=below;
      menu.style.maxHeight=Math.max(80,up?above:below)+'px';
      menu.style.left=Math.max(edge,Math.min(box.left,innerWidth-menu.offsetWidth-edge))+'px';
      menu.style.top=(up?box.top-gap-menu.offsetHeight:box.bottom+gap)+'px';
    }
    place();
    const resize=new ResizeObserver(place);resize.observe(menu);
    window.addEventListener('resize',place);
    window.addEventListener('scroll',place,true);
    search.current?.focus({preventScroll:true});
    menu.querySelector<HTMLElement>('.wd-project-list [aria-pressed="true"]')?.scrollIntoView({block:'nearest'});
    return ()=>{
      resize.disconnect();
      window.removeEventListener('resize',place);
      window.removeEventListener('scroll',place,true);
    };
  },[open]);
  useEffect(()=>{if(disabled)panel.current?.hidePopover();},[disabled]);
  function close() {
    panel.current?.hidePopover();
    trigger.current?.focus({preventScroll:true});
  }
  function choose(value:string|null) {
    close();select(value);
  }
  function keydown(event:KeyboardEvent) {
    if(event.nativeEvent.isComposing)return;
    if(event.key==='Escape'){
      event.preventDefault();event.stopPropagation();close();return;
    }
    const inSearch=event.target===search.current;
    if(inSearch&&event.key==='Enter'){
      event.preventDefault();
      if(rows[0])choose(rows[0].id);
      return;
    }
    const buttons=Array.from(panel.current!.querySelectorAll<HTMLButtonElement>('button'));
    const i=buttons.indexOf(document.activeElement as HTMLButtonElement);
    if(event.key==='Tab'){
      if(inSearch&&event.shiftKey||i===buttons.length-1&&!event.shiftKey)panel.current?.hidePopover();
      return;
    }
    if(event.key==='ArrowDown'||event.key==='ArrowUp'||(!inSearch&&['Home','End'].includes(event.key))){
      event.preventDefault();
      const next=event.key==='ArrowDown'?i+1:event.key==='ArrowUp'?i-1:event.key==='Home'?0:buttons.length-1;
      if(next===-1||next===buttons.length)search.current?.focus();
      else buttons[next<0?buttons.length-1:next]?.focus();
    }
  }
  return <>
    <button type="button" className="wd-draft-project" ref={trigger} aria-label="聊天所属项目" aria-describedby={id+'-current'}
      aria-controls={id} aria-haspopup="dialog" aria-expanded={open} disabled={disabled} title={current?.root||label}
      popoverTarget={id} onClick={()=>setQuery('')}>
      <FolderClosed aria-hidden="true"/><span id={id+'-current'}>{label}</span><ChevronDown aria-hidden="true"/>
    </button>
    <div className="wd-project-picker" id={id} popover="auto" role="dialog" aria-label="选择聊天项目" ref={panel}
      onToggle={event=>setOpen(event.newState==='open')} onKeyDown={keydown}>
      <label><Search aria-hidden="true"/><input type="search" aria-label="搜索项目" placeholder="搜索项目" value={query}
        ref={search} onChange={event=>setQuery(event.target.value)} autoComplete="off"/></label>
      <div className="wd-project-list">
        {!rows.length&&<p role="status">{keyword?'没有匹配的项目':'暂无项目'}</p>}
        {open&&rows.map(p=><button type="button" key={p.id} aria-pressed={p.id===intended} title={p.root} onClick={()=>choose(p.id)}>
          <FolderClosed aria-hidden="true"/><span>{p.name}
            {duplicates.has(p.name)&&<small>{p.root}</small>}
          </span>{p.id===intended&&<Check aria-hidden="true"/>}
        </button>)}
      </div>
      <footer>
        <button type="button" onClick={()=>{close();create();}}><FolderPlus aria-hidden="true"/><span>新建项目</span></button>
        <button type="button" aria-pressed={intended===null} onClick={()=>choose(null)}><MessageSquare aria-hidden="true"/>
          <span>不在项目中聊天</span>{intended===null&&<Check aria-hidden="true"/>}</button>
      </footer>
    </div>
  </>;
}
