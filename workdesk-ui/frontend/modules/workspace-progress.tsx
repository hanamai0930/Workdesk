import type {WorkProgress} from './workspace-chat-data';
import {TurnActivity} from './turn-activity';

const liveWork=new Set(['RESERVED','SEND_INTENT','RUNNING','STOP_REQUESTED','WAITING_APPROVAL','WAITING_INPUT']);

export function WorkActivity({runId,state,hasAgents}:{runId?:string;state:string;hasAgents?:boolean}){
  return runId?<TurnActivity key={runId} runId={runId} active={liveWork.has(state.toUpperCase())} hasAgents={hasAgents} deferred/>:null;
}

const clock=new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false});
export function ProgressLine({progress,recordHref}:{progress:WorkProgress;recordHref?:string}){
  const at=new Date(progress.at*1000);
  const minutes=Math.max(0,Math.floor((Date.now()-at.getTime())/60000));
  const dated=minutes>=1440;
  const line=<><time dateTime={at.toISOString()}>{dated?at.toLocaleDateString('zh-CN')+' ':''}{clock.format(at)}</time>　{progress.label}{minutes>=2&&minutes<60?' · '+minutes+' 分钟前':''}</>;
  return <div className="sub wd-live-progress" aria-label="最近工作进展">
    {progress.steps&&progress.steps.length>1?<details>
      <summary title="展开最近工作步骤">{line}</summary>
      <ol aria-label="最近工作步骤">{progress.steps.map((step,i)=><li key={i}>
        <time dateTime={new Date(step.at*1000).toISOString()}>{clock.format(step.at*1000)}</time>　{step.label}
      </li>)}</ol>
    </details>:line}
    {(progress.run_id||progress.attempt_id)&&<div>{progress.label.startsWith('本机运行已取消')?
      '先核对已写入的文件。如需继续，请在对话中说明剩余工作。':'请先核对原记录和文件，确认任务已停止后再派发，避免重复执行。'}</div>}
    {progress.attempt_id&&!progress.run_id&&recordHref&&<>　<a href={recordHref}>查看本轮派发记录</a></>}
    {progress.run_id&&<>　<a href={'#work/partners/run/'+encodeURIComponent(progress.run_id)}>核对原运行</a></>}
  </div>;
}
