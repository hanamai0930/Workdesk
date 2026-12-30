import {ProgressLine,WorkActivity} from './workspace-progress';
import {SafeMarkdown} from '../components/safe-markdown';
import {partnerDisplayName as partnerName} from '../lib/partner-labels';
import {WorkspaceAvatar} from './workspace-avatar';
import {WorkspaceApprovals} from './workspace-collaboration';
import {deliveryLines,DeliveryFiles} from './workspace-delivery-preview';
import {workspaceHref,workState,type TeamWork,type TeamTurn,type Work} from './workspace-chat-data';
import './workspace-partner-stream.css';

const clock=new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false});
const steps:Record<string,string>={draft:'初稿',review:'复核',deliver:'交付',assign:'分工',execute:'执行',topic:'议题',content:'内容',expression:'表达'};

export function TeamRequest({team}:{team:TeamWork}){
  return <article className="msg mine" data-role="user" data-team-request={team.id}>
    <div className="body"><div className="meta"><b>你</b><time>{clock.format(team.created*1000)}</time></div>
      <p className="wd-chat-message-text">{team.requirement}</p>
    </div>
  </article>;
}

export function TeamReply({team,turn}:{team:TeamWork;turn:TeamTurn}){
  const outcome=deliveryLines(turn.outcome,turn.file&&turn.sha256?[{team:team.id,run:turn.id,file:turn.file,sha256:turn.sha256}]:[]);
  return <article className="msg wd-team-turn" data-team-turn={turn.id}>
    <WorkspaceAvatar provider={turn.provider}/>
    <div className="body">
      <div className="meta"><b>{partnerName(turn.provider)}</b><time>{clock.format(turn.at*1000)}</time>
        <small>{steps[turn.step]||turn.step}</small>
        {turn.state!=='COMPLETED'&&<span className="sub" role="status">{workState(turn.state)}</span>}
      </div>
      {turn.progress&&<ProgressLine progress={turn.progress} recordHref={team.href}/>}
      <WorkActivity runId={turn.partner_run_id} state={turn.state}/>
      {turn.outcome?.length?outcome.body:turn.answer&&<SafeMarkdown text={turn.answer}/>}
      {(turn.truncated||!!turn.outcome?.length)&&<a className="trace" href={team.href}>查看完整回复</a>}
      {!!outcome.files.length&&<DeliveryFiles files={outcome.files}/>}
    </div>
  </article>;
}

export function TeamActions({team,tasks,disabled,onContinue,onRefresh}:{team:TeamWork;tasks:Work[];disabled:boolean;onContinue:()=>void;onRefresh:()=>void}){
  return <div className="wd-team-actions" data-team-actions={team.id}>
    {team.reason&&(team.state!=='RUNNING'||team.quota_wait)&&team.state!=='RESULTS_AVAILABLE'&&<p>{team.reason}</p>}
    <div className="row">
      <span className="sub">{workState(team.state)}</span>
      <a className="trace" href={team.href}>任务详情</a>
      {team.handoff_revision&&<button type="button" className="chip" disabled={disabled} onClick={onContinue}>换伙伴接续</button>}
      {tasks.filter(task=>task.source_collaboration?.item_id===team.id).map(task=>
        <a key={task.id} className="trace" href={workspaceHref(team.origin.chat_id,team.origin.channel,'work',{kind:'task',id:task.id})}>后续 · {partnerName(task.partner_id)} 接手 · {workState(task.state)}</a>)}
    </div>
    <WorkspaceApprovals approvals={team.approvals} disabled={disabled} onRefresh={onRefresh}/>
  </div>;
}
