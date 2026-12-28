import {useEffect,useId,useImperativeHandle,useLayoutEffect,useMemo,useRef,useState,type KeyboardEvent,type Ref} from 'react';
import {CornerDownLeft,MessageSquare,ScrollText,Sparkles,X} from 'lucide-react';
import {WorkspaceAvatar} from './workspace-avatar';
import {completeFragment,workspaceCompletion} from './workspace-mentions';
import {capabilityKey,workspaceSkillOptions,workspacePromptOptions,type WorkspaceMethod} from './workspace-methods';
import {deleteUnit,matchingChats,removeTag,wordAt,type ComposerEdit,type ComposerUnit} from './workspace-units';
import type {CapturedQuote,WorkspaceChat} from './workspace-chat-data';
import './workspace-completion.css';

type Skills=Awaited<ReturnType<typeof workspaceSkillOptions>>;
type Prompts=Awaited<ReturnType<typeof workspacePromptOptions>>;
type Suggestion={key:string;label:string;detail?:string;provider?:string;token:string;match?:string;skill?:Skills[number]['value'];chat?:WorkspaceChat;preset?:Prompts[number]};
export type ComposerHandle={mention:()=>void;replace:(start:number,caret:number,quotes:CapturedQuote[])=>void};
type Props={
  ref?:Ref<ComposerHandle>;installed:readonly string[];destination:string;units?:ComposerUnit[];quotes:CapturedQuote[];chats:WorkspaceChat[];project:string|null;work:boolean;allowChat:boolean;
  chooseChat:(chat:WorkspaceChat,start:number,caret:number)=>void;
  text:string;method?:WorkspaceMethod;allowSkills:boolean;group:boolean;disabled:boolean;
  label:string;placeholder:string;inputRef:(node:HTMLTextAreaElement|null)=>void;
  update:(patch:{text?:string;method?:WorkspaceMethod;quotes?:CapturedQuote[]},edit?:ComposerEdit)=>void;
};

// Keep the native textarea and its IME/selection. A top-layer list can extend
// past a scrollable composer without moving either half of a split view.
export function WorkspaceComposerInput({ref,installed,destination,units,quotes,chats,project,work,allowChat,chooseChat,text,method,allowSkills,group,disabled,label,placeholder,inputRef,update}:Props){
  const field=useRef<HTMLTextAreaElement>(null),panel=useRef<HTMLDivElement>(null);
  const composing=useRef(false),restore=useRef<number|null>(null);
  const [cursor,setCursor]=useState<{value:string;at:number;dismissed?:boolean}>();
  const [tooLong,setTooLong]=useState(false);
  const [index,setIndex]=useState(0);
  const id=useId();
  // Preserve textarea focus when a new draft receives its permanent chat id.
  useLayoutEffect(()=>{setCursor(undefined);restore.current=null;},[destination]);
  const query=useMemo(()=>!disabled&&cursor?.value===text&&!cursor.dismissed&&!wordAt(units,text,cursor.at)?
    workspaceCompletion(text,cursor.at,allowSkills,allowChat,installed):undefined,[disabled,cursor,text,units,allowSkills,allowChat,installed]);
  const skillsOpen=query?.kind==='skill'||query?.kind==='command',promptsOpen=query?.kind==='prompt';
  const [skills,setSkills]=useState<Skills>(),[prompts,setPrompts]=useState<Prompts>(),[error,setError]=useState('');
  useEffect(()=>{
    setSkills(undefined);setPrompts(undefined);setError('');
    if(!skillsOpen&&!promptsOpen)return;
    const controller=new AbortController();
    const {signal}=controller;
    const task=skillsOpen?workspaceSkillOptions(signal).then(list=>{if(!signal.aborted)setSkills(list);}):
      workspacePromptOptions(signal,work).then(list=>{if(!signal.aborted)setPrompts(list);});
    void task.catch(()=>{if(!signal.aborted)setError('无法读取，请稍后重试。');});
    return ()=>controller.abort();
  },[skillsOpen,promptsOpen,work]);
  const selected=method?.capabilities||[];
  const suggestions:Suggestion[]=[];
  let title='',notice='';
  if(query?.kind==='partner'){
    title=group&&query.opening?'点名伙伴':'提及伙伴';
    for(const p of query.partners){
      suggestions.push({key:p.provider,provider:p.provider,label:p.display,detail:p.official!==p.display?p.official:undefined,
        token:'@'+p.insert,match:p.match});
    }
  }else if(query?.kind==='chat'){
    title='引用聊天';
    const recent=matchingChats(chats,project,query.query);
    for(const chat of recent.slice(0,60))suggestions.push({key:chat.id,label:chat.title,chat,token:''});
    if(!recent.length)notice=project?'当前项目没有匹配的聊天':'没有匹配的独立聊天';
    else if(recent.length>60)notice='输入更多字可缩小范围。';
  }else if(query?.kind==='prompt'){
    title='调用提示词';
    for(const preset of prompts||[]){
      if(!preset.label.normalize('NFKC').toLowerCase().includes(query.query))continue;
      const isCurrent=preset.id===method?.preset?.id&&preset.revision===method.preset.revision;
      suggestions.push({key:preset.id,label:preset.name,detail:[preset.detail,isCurrent?'已选':''].filter(Boolean).join(' · '),token:'',preset});
    }
    if(!suggestions.length)notice=error||(!prompts?'正在读取提示词…':!prompts.length?'暂无适用于此处的提示词预设':'没有匹配的提示词');
  }else if(query&&skillsOpen){
    title='选择技能';
    if(query.kind==='command')suggestions.push({key:'skill',label:'/skill',detail:'筛选技能',token:'/skill',match:'skill'});
    const chosen=new Set(selected.map(capabilityKey));
    const matches=(skills||[]).filter(({value,description})=>!chosen.has(capabilityKey(value))&&
      (value.name+' '+(description||'')).normalize('NFKC').toLowerCase().includes(query.query));
    const names=new Set<string>(),duplicates=new Set<string>();
    for(const {value:item} of matches){if(names.has(item.name))duplicates.add(item.name);names.add(item.name);}
    if(selected.length>=30)notice='已选满 30 项，请先移除一项。';
    else if(!matches.length)notice=error||(!skills?'正在读取技能…':!skills.length?'暂无已启用的技能':'没有匹配的未选技能');
    else for(const {value:skill,description} of matches){
      suggestions.push({key:capabilityKey(skill),label:skill.name,detail:duplicates.has(skill.name)?skill.id:description,token:'',skill});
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
  function replace(patch:Parameters<Props['update']>[0],position:number,edit:ComposerEdit={},dismissed=true){
    restore.current=position;
    setIndex(0);setTooLong(false);
    setCursor({value:patch.text??text,at:position,dismissed});
    update(patch,{...edit,caret:position});
  }
  useImperativeHandle(ref,()=>({
    mention(){
      const input=field.current;
      if(!input||disabled)return;
      const left=text.slice(0,input.selectionStart),right=text.slice(input.selectionEnd);
      const prefix=left+(!left||/\s$/.test(left)?'':' ')+'@';
      const value=prefix+right;
      if(value.length<=input.maxLength)replace({text:value},prefix.length,{},false);
    },
    replace(start,caret,quotes){
      const {value,position}=completeFragment(text,{start,caret},'');
      replace({text:value,quotes},position);
    },
  }));
  function choose(item:Suggestion){
    const input=field.current;
    if(!query||!input||composing.current||input.value!==text||input.selectionStart!==query.caret||input.selectionEnd!==query.caret)return;
    if(item.chat){
      setCursor(undefined);chooseChat(item.chat,query.start,query.caret);return;
    }
    const {value,position}=completeFragment(text,query,item.token,item.match);
    if(value.length>input.maxLength){setTooLong(true);return;}
    const preset=item.preset;
    const patch=item.skill?{method:{...method,capabilities:[...selected,item.skill]}}:
      preset?{method:{...method,preset:{id:preset.id,revision:preset.revision}}}:{};
    replace({text:value,...patch},position,{word:item.token,presetName:preset?.label},item.token!=='/skill');
  }
  function keyDown(event:KeyboardEvent<HTMLTextAreaElement>){
    if(composing.current||event.nativeEvent.isComposing||event.nativeEvent.keyCode===229)return;
    const {key,shiftKey,ctrlKey,altKey,metaKey}=event;
    const input=event.currentTarget;
    const start=input.selectionStart,end=input.selectionEnd;
    if(key==='Backspace'||key==='Delete'){
      const result=deleteUnit({text,quotes,method,units},start,end,key==='Backspace');
      if(result){event.preventDefault();replace(result.patch,result.caret);return;}
    }
    if(!shiftKey&&!ctrlKey&&!altKey&&!metaKey&&start===end&&(key==='ArrowLeft'||key==='ArrowRight')){
      const word=wordAt(units,text,start+Number(key==='ArrowRight'));
      if(word){
        event.preventDefault();const at=key==='ArrowLeft'?word.start:word.end;
        input.setSelectionRange(at,at);setCursor(undefined);return;
      }
    }
    if(query&&key==='Escape'){
      event.preventDefault();event.stopPropagation();setCursor({value:text,at:query.caret,dismissed:true});return;
    }
    if(query&&!shiftKey&&!ctrlKey&&!altKey&&!metaKey){
      if((key==='ArrowUp'||key==='ArrowDown')&&suggestions.length){
        event.preventDefault();
        setIndex((active+suggestions.length+(key==='ArrowUp'?-1:1))%suggestions.length);
        return;
      }
      if((key==='Enter'||key==='Tab')&&active>=0){
        event.preventDefault();
        if(!event.repeat)choose(suggestions[active]);
        return;
      }
    }
    if(key==='Enter'&&!shiftKey){
      event.preventDefault();
      if(event.repeat)return;
      if(query){
        // A literal slash or hash can finish normal prose. Dismiss the
        // unmatched suggestion first so this Enter never sends a draft.
        if(active<0)setCursor({value:text,at:query.caret,dismissed:true});
        return;
      }
      event.currentTarget.form?.requestSubmit();
    }
  }
  const attached=units?.filter(unit=>unit.kind==='prompt'||unit.kind==='skill')||[];
  return <>
    {attached.length>0&&<div className="wd-attached-skills" aria-label="已选技能和提示词">
      {attached.map(unit=>{
        if(unit.kind==='word')return null;
        const prompt=unit.kind==='prompt';
        const name=prompt?unit.name||'提示词预设':selected.find(item=>capabilityKey(item)===unit.key)?.name;
        return name&&<button key={unit.key} type="button" aria-label={(prompt?'移除提示词 ':'移除技能 ')+name} disabled={!allowSkills||disabled}
          onClick={()=>{update(removeTag({text,method,quotes},unit));field.current?.focus();}}>
          <span className="cut">{prompt?'~':'/'}{name}</span><X/></button>;
      })}
    </div>}
    <textarea ref={node=>{field.current=node;inputRef(node);}} value={text} maxLength={16000} aria-label={label}
      aria-autocomplete="list" aria-controls={visible?id:undefined} aria-activedescendant={active>=0?id+'-'+active:undefined}
      title={visible?'↑↓ 选择，Enter 或 Tab 补全，Esc 取消':'Enter 发送，Shift + Enter 换行'}
      rows={2} spellCheck={false} disabled={disabled} placeholder={placeholder}
      onChange={e=>{track(e.currentTarget);update({text:e.currentTarget.value},{caret:e.currentTarget.selectionStart});}}
      onSelect={e=>track(e.currentTarget)} onBlur={()=>setCursor(undefined)}
      onCompositionStart={()=>{composing.current=true;setCursor(undefined);}}
      onCompositionEnd={e=>{composing.current=false;track(e.currentTarget);}} onKeyDown={keyDown}/>
    {query&&<div className="wd-completion" ref={panel} popover="manual" data-kind={query.kind}
      onMouseDown={e=>e.preventDefault()}>
      <div className="wd-completion-heading"><span>{title}</span><small>{active>=0?'↑↓ 选择   ↵ 补全':'Esc 取消'}</small></div>
      <div role="listbox" id={id} aria-label={query.kind==='partner'?'伙伴建议':title}>
        {suggestions.map((item,i)=><button key={item.key} type="button" role="option" id={id+'-'+i}
          aria-selected={i===active} tabIndex={-1} onPointerMove={()=>setIndex(i)} onClick={()=>choose(item)}>
          {item.provider?<WorkspaceAvatar provider={item.provider}/>:item.chat?<MessageSquare aria-hidden="true"/>:item.skill?<Sparkles aria-hidden="true"/>:<ScrollText aria-hidden="true"/>}
          <span className="cut">{item.label}</span>{item.detail&&<small className="cut">{item.detail}</small>}
          {i===active&&<CornerDownLeft className="wd-completion-enter" aria-hidden="true"/>}
        </button>)}
      </div>
      {notice&&<p role="status">{notice}</p>}
    </div>}
  </>;
}
