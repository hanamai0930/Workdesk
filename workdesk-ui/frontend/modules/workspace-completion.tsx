import {useEffect,useId,useLayoutEffect,useMemo,useRef,useState,type KeyboardEvent} from 'react';
import {CornerDownLeft,ScrollText,X} from 'lucide-react';
import {WorkspaceAvatar} from './workspace-avatar';
import {completeFragment,workspaceCompletion} from './workspace-mentions';
import {capabilityKey,loadWorkspaceSkills,type WorkspaceMethod} from './workspace-methods';
import './workspace-completion.css';

type Skill=Awaited<ReturnType<typeof loadWorkspaceSkills>>[number];
type Suggestion={key:string;label:string;detail?:string;provider?:string;token:string;match?:string;skill?:Skill};
type Props={
  text:string;method?:WorkspaceMethod;allowSkills:boolean;group:boolean;disabled:boolean;
  label:string;placeholder:string;inputRef:(node:HTMLTextAreaElement|null)=>void;
  update:(patch:{text?:string;method?:WorkspaceMethod})=>void;
};

// Keep the native textarea and its IME/selection. A top-layer list can extend
// past a scrollable composer without moving either half of a split view.
export function WorkspaceComposerInput({text,method,allowSkills,group,disabled,label,placeholder,inputRef,update}:Props){
  const field=useRef<HTMLTextAreaElement>(null),panel=useRef<HTMLDivElement>(null);
  const composing=useRef(false),restore=useRef<number|null>(null);
  const [cursor,setCursor]=useState<{value:string;at:number;dismissed?:boolean}>();
  const [tooLong,setTooLong]=useState(false);
  const [index,setIndex]=useState(0);
  const id=useId();
  const query=useMemo(()=>!disabled&&cursor?.value===text&&!cursor.dismissed?workspaceCompletion(text,cursor.at,allowSkills):undefined,
    [disabled,cursor,text,allowSkills]);
  const skillsOpen=query?.kind==='skill';
  const [skills,setSkills]=useState<Skill[]>(),[error,setError]=useState('');
  useEffect(()=>{
    if(!skillsOpen){setSkills(undefined);setError('');return;}
    const controller=new AbortController();
    void loadWorkspaceSkills(controller.signal).then(list=>{
      if(!controller.signal.aborted)setSkills(list);
    },()=>{if(!controller.signal.aborted)setError('无法读取技能，请稍后重试。');});
    return ()=>controller.abort();
  },[skillsOpen]);
  const selected=method?.capabilities||[];
  const suggestions:Suggestion[]=[];
  let title='',notice='';
  if(query?.kind==='partner'){
    title=group&&query.opening?'点名伙伴':'提及伙伴';
    for(const p of query.partners){
      suggestions.push({key:p.provider,provider:p.provider,label:p.display,detail:p.official!==p.display?p.official:undefined,
        token:'@'+p.insert,match:p.match});
    }
  }else if(query?.kind==='command'){
    title='快捷操作';
    suggestions.push({key:'skill',label:'/skill',detail:'选择技能',token:'/skill',match:'skill'});
  }else if(query?.kind==='skill'){
    title='选择技能';
    const chosen=new Set(selected.map(capabilityKey));
    const matches=(skills||[]).filter(s=>!chosen.has(capabilityKey(s))&&s.name.normalize('NFKC').toLowerCase().includes(query.query));
    const names=new Set<string>(),duplicates=new Set<string>();
    for(const item of matches){if(names.has(item.name))duplicates.add(item.name);names.add(item.name);}
    if(selected.length>=30)notice='已选满 30 项，请先移除一项。';
    else if(!matches.length)notice=error||(!skills?'正在读取技能…':!skills.length?'暂无已启用的技能':'没有匹配的未选技能');
    else for(const skill of matches){
      suggestions.push({key:capabilityKey(skill),label:skill.name,detail:duplicates.has(skill.name)?skill.id:undefined,token:'',skill});
    }
  }
  const active=Math.min(index,suggestions.length-1);
  if(tooLong)notice='补全后将超出字数上限，请先缩短正文。';
  const visible=!!query;
  useLayoutEffect(()=>{
    const menu=panel.current,input=field.current;
    if(!visible||!menu||!input)return;
    menu.showPopover();
    function place(){
      if(!menu||!input)return;
      const box=input.getBoundingClientRect(),frame=(input.form||input).getBoundingClientRect();
      const above=frame.top-16,below=innerHeight-frame.bottom-16;
      const up=above>=Math.min(285,menu.scrollHeight)||above>=below;
      menu.style.maxHeight=Math.max(64,up?above:below)+'px';
      menu.style.left=Math.max(8,Math.min(box.left,innerWidth-menu.offsetWidth-8))+'px';
      menu.style.top=Math.max(8,Math.min(innerHeight-menu.offsetHeight-8,up?frame.top-menu.offsetHeight-6:frame.bottom+6))+'px';
    }
    place();
    const resize=new ResizeObserver(place);
    resize.observe(menu);resize.observe(input.form||input);
    window.addEventListener('resize',place);
    return ()=>{resize.disconnect();window.removeEventListener('resize',place);if(menu.isConnected)menu.hidePopover();};
  },[visible]);
  useLayoutEffect(()=>{
    panel.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({block:'nearest'});
  },[active,query]);
  useLayoutEffect(()=>{
    const input=field.current;
    if(input&&restore.current!==null){
      input.focus({preventScroll:true});
      input.setSelectionRange(restore.current,restore.current);
      restore.current=null;
    }
  });
  function track(input:HTMLTextAreaElement){
    if(composing.current||input.selectionStart!==input.selectionEnd||input!==document.activeElement){
      setCursor(undefined);return;
    }
    const at=input.selectionStart,value=input.value;
    if(cursor?.value===value&&cursor.at===at)return;
    setCursor({value,at});
    setIndex(0);setTooLong(false);
  }
  function choose(item:Suggestion){
    const input=field.current;
    if(!query||!input||composing.current||input.value!==text||input.selectionStart!==query.caret||input.selectionEnd!==query.caret)return;
    const {value,position}=completeFragment(text,query,item.token,item.match);
    if(value.length>input.maxLength){setTooLong(true);return;}
    restore.current=position;
    setIndex(0);setTooLong(false);
    setCursor({value,at:position,dismissed:query.kind!=='command'});
    update({text:value,...(item.skill?{method:{...method,capabilities:[...selected,item.skill]}}:{})});
  }
  function keyDown(event:KeyboardEvent<HTMLTextAreaElement>){
    if(composing.current||event.nativeEvent.isComposing||event.nativeEvent.keyCode===229)return;
    const {key,shiftKey,ctrlKey,altKey,metaKey}=event;
    if(query&&key==='Escape'){
      event.preventDefault();event.stopPropagation();setCursor({value:text,at:query.caret,dismissed:true});return;
    }
    if(query&&!shiftKey&&!ctrlKey&&!altKey&&!metaKey){
      if((key==='ArrowUp'||key==='ArrowDown')&&suggestions.length){
        event.preventDefault();
        setIndex((active+suggestions.length+(key==='ArrowUp'?-1:1))%suggestions.length);
        return;
      }
      if(key==='Enter'||key==='Tab'&&active>=0){
        event.preventDefault();
        if(active>=0&&!event.repeat)choose(suggestions[active]);
        return;
      }
    }
    if(key==='Enter'&&!shiftKey){
      event.preventDefault();
      if(!event.repeat&&!query)event.currentTarget.form?.requestSubmit();
    }
  }
  const attached=selected.filter(s=>s.kind==='skill');
  return <>
    {attached.length>0&&<div className="wd-attached-skills" aria-label="已选技能">
      {attached.map(s=><button key={capabilityKey(s)} type="button" aria-label={'移除技能 '+s.name} disabled={!allowSkills||disabled}
        onClick={()=>{
          const capabilities=selected.filter(item=>item!==s);
          update({method:capabilities.length||method?.preset?{...method,capabilities}:undefined});
          field.current?.focus();
        }}><ScrollText/><span className="cut">{s.name}</span><X/></button>)}
    </div>}
    <textarea ref={node=>{field.current=node;inputRef(node);}} value={text} maxLength={16000} aria-label={label}
      aria-autocomplete="list" aria-controls={visible?id:undefined} aria-activedescendant={active>=0?id+'-'+active:undefined}
      title={visible?'↑↓ 选择，Enter 或 Tab 补全，Esc 取消':'Enter 发送，Shift + Enter 换行'}
      rows={2} spellCheck={false} disabled={disabled} placeholder={placeholder}
      onChange={e=>{track(e.currentTarget);update({text:e.currentTarget.value});}}
      onSelect={e=>track(e.currentTarget)} onBlur={()=>setCursor(undefined)}
      onCompositionStart={()=>{composing.current=true;setCursor(undefined);}}
      onCompositionEnd={e=>{composing.current=false;track(e.currentTarget);}} onKeyDown={keyDown}/>
    {query&&<div className="wd-completion" ref={panel} popover="manual" data-kind={query.kind}
      onMouseDown={e=>e.preventDefault()}>
      <div className="wd-completion-heading"><span>{title}</span><small>{active>=0?'↑↓ 选择   ↵ 补全':'Esc 取消'}</small></div>
      <div role="listbox" id={id} aria-label={query.kind==='partner'?'伙伴建议':title}>
        {suggestions.map((item,i)=><button key={item.key} type="button" role="option" id={id+'-'+i}
          aria-selected={i===active} tabIndex={-1} onPointerMove={()=>setIndex(i)} onClick={()=>choose(item)}>
          {item.provider?<WorkspaceAvatar provider={item.provider}/>:<ScrollText aria-hidden="true"/>}
          <span className="cut">{item.label}</span>{item.detail&&<small className="cut">{item.detail}</small>}
          {i===active&&<CornerDownLeft className="wd-completion-enter" aria-hidden="true"/>}
        </button>)}
      </div>
      {notice&&<p role="status">{notice}</p>}
    </div>}
  </>;
}
