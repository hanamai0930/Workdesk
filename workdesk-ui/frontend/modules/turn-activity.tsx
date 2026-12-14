import {memo, useCallback, useEffect, useLayoutEffect, useRef, useState} from 'react';
import {ArrowRightLeft, Brain, Cable, ChevronRight, CircleAlert, ClipboardList, MessageSquareText, RefreshCw, Wrench} from 'lucide-react';
import {coreClient} from '../core/client';
import './turn-activity.css';

type Step = {id:string; label?:string; state:string; text?:string; append?:boolean; stream?:string; kind?:string; at?:number};
type ActivityPage = {steps:Step[]; reported_model?:string; upstream_model?:boolean; cursor:number; has_more:boolean};
type Props = {runId:string; active:boolean; deferred?:boolean; onModel?:(name:string)=>void};
const states:Record<string,string> = {
  accepted:'已接收，待下一步采用', not_applied:'本轮结束前未采用', unknown:'回执待核对',
  running:'执行中', in_progress:'执行中', pending:'等待执行', received:'已接收', completed:'已完成',
  retrying:'重试中', failed:'失败', cancelled:'已取消', ended:'已结束',
};
const kinds={
  thinking:['思考摘要',Brain], progress:['进度',MessageSquareText], tool:['工具',Wrench],
  connection:['连接',Cable], retry:['重试',RefreshCw], plan:['计划',ClipboardList], handoff:['交接',ArrowRightLeft],
} as const;
const liveStates=new Set(['running','in_progress','pending','retrying']);
const clock=new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',second:'2-digit'});

// A pending reply can remount as a history card. Retain only UI metadata,
// never message text, cursors or model observations outside the mounted run.
const recent=new Map<string,{count:number;collapsed:boolean}>();
function remember(key:string,count:number,collapsed:boolean){
  recent.delete(key);
  recent.set(key,{count,collapsed});
  if(recent.size>64)recent.delete(recent.keys().next().value!);
}

function kindOf(step:Step){
  if(step.kind&&Object.hasOwn(kinds,step.kind))return step.kind as keyof typeof kinds;
  if(step.state==='retrying')return 'retry';
  if(step.label==='思考过程'||step.label==='思考摘要')return 'thinking';
  return step.kind?'progress':'tool';
}
function stepLabel(step:Step){
  return step.label==='思考过程'?'思考摘要':step.label||kinds[kindOf(step)][0];
}
function stepState(step:Step,active:boolean){
  return !active&&liveStates.has(step.state)?'ended':step.state;
}
function stateText(state:string){return Object.hasOwn(states,state)?states[state]:state;}
function streaming(step:Step,latest:boolean){
  return liveStates.has(step.state)||latest&&step.state==='received'&&!!step.append;
}

const ActivityStep=memo(function ActivityStep({step,index,active,latest,width,expanded,toggle}:{
  step:Step;index:number;active:boolean;latest:boolean;width:number;expanded:boolean;toggle:(id:string)=>void;
}){
  const kind=kindOf(step),label=stepLabel(step),state=stepState(step,active);
  const live=active&&streaming(step,latest);
  const [type,Icon]=kinds[kind];
  const name=useRef<HTMLSpanElement>(null),preview=useRef<HTMLSpanElement>(null);
  const [long,setLong]=useState(false);
  useLayoutEffect(()=>{
    const el=preview.current,title=name.current;
    if(el)el.scrollLeft=live?el.scrollWidth:0;
    setLong(!!(el&&el.scrollWidth>el.clientWidth||title&&title.scrollWidth>title.clientWidth||step.text?.includes('\n')));
  },[label,state,step.text,live,width]);
  const canOpen=long||expanded;
  const time=step.at&&Number.isFinite(step.at)&&Math.abs(step.at)<8.64e12?clock.format(step.at*1000):'';
  return <li data-step-state={state} data-step-kind={kind} data-live={live||undefined}>
    <button className="wd-activity-row" type="button" disabled={!canOpen} aria-expanded={canOpen?expanded:undefined}
      title={[type,label,stateText(state),time].filter(Boolean).join(' · ')}
      aria-label={canOpen?(expanded?'收起':'展开')+'第 '+(index+1)+' 步 · '+label+' · '+stateText(state):undefined}
      onClick={()=>toggle(step.id)}>
      <Icon aria-hidden="true"/>
      <span className="wd-activity-name" ref={name}>{label}</span>
      <span className="wd-activity-state">{state==='failed'&&<CircleAlert aria-hidden="true"/>}{stateText(state)}</span>
      {step.text&&<span className="wd-activity-preview" ref={preview}>{step.text}</span>}
      <ChevronRight className="wd-activity-arrow" aria-hidden="true"/>
    </button>
    {expanded&&<div className="wd-activity-body" tabIndex={0}>
      <strong>{label}{time?' · '+time:''}</strong>{step.text&&<>{'\n'}{step.text}</>}
    </div>}
  </li>;
});

export function TurnActivity(props:Props){
  const identity=coreClient.identity();
  const key=JSON.stringify([identity?.instance_id,identity?.process_instance,props.runId]);
  return <RunActivity key={key} cacheKey={key} {...props}/>;
}

function RunActivity({runId,active,deferred,onModel,cacheKey}:Props&{cacheKey:string}){
  const [initial]=useState(()=>recent.get(cacheKey));
  const cursor=useRef(0);
  const upstreamModel=useRef(false);
  const entries=useRef(new Map<string,Step>());
  const lastStream=useRef<{id:string;name:string} | null>(null);
  const [steps,setSteps]=useState<Step[]>([]);
  const [current,setCurrent]=useState<Step>();
  const [loaded,setLoaded]=useState(false);
  const [error,setError]=useState('');
  const [retry,setRetry]=useState(0);
  const [collapsed,setCollapsed]=useState(initial?.collapsed||false);
  const [review,setReview]=useState(false);
  const open=active?!collapsed:review;
  useLayoutEffect(()=>{if(active)setReview(false);},[active]);
  const wasActive=useRef(active);
  const load=active||!deferred||open||wasActive.current;
  const onReport=useRef(onModel);
  useLayoutEffect(()=>{onReport.current=onModel;},[onModel]);
  useEffect(()=>{
    if(!load)return;
    if(active)wasActive.current=true;
    const ctl=new AbortController();
    let timer:ReturnType<typeof setTimeout>;
    async function refresh(){
      try{
        const page=await coreClient.request<ActivityPage>(
          'v2/partner-runs/'+encodeURIComponent(runId)+'/events?view=activity&after='+cursor.current,
          {signal:ctl.signal},
        );
        if(ctl.signal.aborted)return;
        if(page.reported_model&&(page.upstream_model||!upstreamModel.current)){
          upstreamModel.current=!!page.upstream_model;
          onReport.current?.(page.reported_model);
        }
        let last:Step|undefined;
        if(page.has_more&&page.cursor<=cursor.current)throw Error('进度游标未更新，请重新读取。');
        for(const step of page.steps){
          const id=step.stream&&lastStream.current?.name===step.stream?lastStream.current.id:step.id;
          lastStream.current=step.stream?{id,name:step.stream}:null;
          const previous=entries.current.get(id);
          last={...previous,...step,id,label:step.label||previous?.label,
            text:step.append?(previous?.text||'')+(step.text||''):step.text??previous?.text};
          entries.current.set(id,last);
        }
        if(last){
          setSteps([...entries.current.values()]);
          setCurrent(last);
        }
        cursor.current=page.cursor;
        setLoaded(!page.has_more);
        setError('');
        if(page.has_more||active)timer=setTimeout(refresh,page.has_more?0:900);
      }catch(e){
        if(ctl.signal.aborted)return;
        setError(e instanceof Error?e.message:'读取执行过程失败');
        if(active)timer=setTimeout(refresh,2400);
      }
    }
    void refresh();
    return ()=>{ctl.abort();clearTimeout(timer);};
  },[runId,active,retry,load]);

  const list=useRef<HTMLOListElement>(null);
  const position=useRef({following:active,top:0});
  const reveal=useRef<string|undefined>(undefined);
  const [width,setWidth]=useState(0);
  const [expanded,setExpanded]=useState(new Set<string>());
  const toggle=useCallback((id:string)=>{
    reveal.current=position.current.following?id:undefined;
    position.current.following=false;
    setExpanded(previous=>{
      const next=new Set(previous);
      if(next.has(id))next.delete(id);else next.add(id);
      return next;
    });
  },[]);
  useLayoutEffect(()=>{
    const el=list.current;
    if(!el)return;
    const observer=new ResizeObserver(()=>setWidth(el.clientWidth));
    observer.observe(el);
    return ()=>observer.disconnect();
  },[open]);
  useLayoutEffect(()=>{
    const el=list.current;
    if(!el)return;
    const {following,top}=position.current;
    // Reveal an expanded tail row inside this list only. Never pull an older
    // selection to the end or move the outer conversation viewport.
    const tail=reveal.current;
    reveal.current=undefined;
    if(tail&&expanded.has(tail)&&steps.at(-1)?.id===tail){
      el.scrollTop=el.scrollHeight;
      position.current.top=el.scrollTop;
    }else el.scrollTop=following?(active?el.scrollHeight:0):top;
  },[active,open,steps,width,expanded]);
  const count=loaded?steps.length:Math.max(initial?.count||0,steps.length);
  useLayoutEffect(()=>{
    if(active||loaded||count)remember(cacheKey,count,active&&!open);
  },[cacheKey,count,active,open,loaded]);

  if(!deferred&&!active&&!steps.length&&!error)return null;
  return <>
    <details className="wd-turn-activity" open={open} data-active={active}>
      <summary onClick={event=>{event.preventDefault();if(active)setCollapsed(!collapsed);else setReview(!review);}}>
        <ChevronRight className="wd-activity-arrow" aria-hidden="true"/>
        <span>执行过程</span>
        {(loaded||count>0)&&<small>累计 {count} 步</small>}
        {active&&current&&<span className="wd-activity-now" title={stepLabel(current)+' · '+stateText(current.state)}>
          <span>{stepLabel(current)} · {stateText(current.state)}</span>
          {!open&&current.text&&<span className="wd-activity-brief" data-live={streaming(current,true)||undefined}>
            <span>{current.text}</span>
          </span>}
        </span>}
      </summary>
      {open&&<ol ref={list} aria-label="执行步骤" onScroll={event=>{
        const el=event.currentTarget;
        if(Math.abs(el.scrollTop-position.current.top)<1)return;
        position.current={top:el.scrollTop,following:active&&el.scrollHeight-el.scrollTop-el.clientHeight<=12};
      }}>
        {steps.map((step,index)=><ActivityStep key={step.id} {...{step,index,active,width,toggle}}
          latest={step===current} expanded={expanded.has(step.id)}/>)}
        {!steps.length&&!error&&<li className="wd-activity-empty">{!loaded?'正在读取进度…':active?'等待工作端报告进度':'本轮没有公开的执行步骤'}</li>}
      </ol>}
    </details>
    {error&&<p className="wd-activity-error" role="status">{error} <button type="button" onClick={()=>{
      if(!active)setReview(true);setRetry(v=>v+1);
    }}>重新读取</button></p>}
  </>;
}
