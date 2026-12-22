import {useEffect, useState} from 'react';
import {Button} from '../components/ui/button';
import {Input} from '../components/ui/input';
import {coreClient} from '../core/client';
import {modelName, partnerDisplayName} from '../lib/partner-labels';

export type Policy = {
  revision:number;
  automatic:boolean;
  recall:boolean;
  idle_partner?:string;
  idle_minutes?:number;
  idle_allowed?:boolean;
  idle_connection_revision?:string;
  idle_model?:string;
  last_review?:{at:number;partner_id:string;state:string;count:number};
};

type Connection = {provider:string;connection_revision:string;model:string};
type Options = {chat_api?:Record<string,{member?:Connection}>};

// Keep the paid opt-in bound to the exact connection reviewed by the user.
// A replacement in the same partner slot never inherits this checkbox.
function assignment(policy:Policy) {
  return {
    partner:policy.idle_partner||'',
    minutes:String(policy.idle_minutes||30),
    revision:policy.idle_allowed?policy.idle_connection_revision||'':'',
    model:policy.idle_allowed?policy.idle_model||'':'',
  };
}

export type IdleDraft=ReturnType<typeof assignment>;
export type PolicyChange='automatic'|'recall'|'idle'|'revoke';
export function idleChanged(policy:Policy, draft?:IdleDraft){
  if(!draft)return false;
  const saved=assignment(policy);
  return draft.partner!==saved.partner||draft.minutes!==saved.minutes||draft.revision!==saved.revision||draft.model!==saved.model;
}

export function MemorySettings({policy,locked,save,pending,onEdit}:{
  policy:Policy;
  locked:boolean;
  save:(value:Policy,change:PolicyChange)=>void;
  pending?:IdleDraft;
  onEdit:(draft?:IdleDraft)=>void;
}) {
  const draft=pending??assignment(policy);
  const dirty=idleChanged(policy,pending);
  const setDraft=(value:IdleDraft)=>onEdit(idleChanged(policy,value)?value:undefined);
  const [choices,setChoices]=useState<Connection[]>();
  const [problem,setProblem]=useState('');
  const [retry,reload]=useState(0);
  useEffect(()=>{
    const ctl=new AbortController(),{signal}=ctl;
    setProblem('');
    setChoices(undefined);
    void coreClient.request<Options>('v1/workspace-chats?scope=options',{signal}).then(data=>{
      if(signal.aborted)return;
      setChoices(Object.entries(data.chat_api||{}).flatMap(([id,{member}])=>
        member?.provider===id&&member.model&&member.connection_revision?[member]:[]));
    }).catch(e=>{if(!signal.aborted)setProblem(e.message||'无法读取可用的 Chat API 连接。');});
    return ()=>ctl.abort();
  },[retry]);

  const chosen=choices?.find(m=>m.provider===draft.partner);
  const allowed=!!chosen&&chosen.connection_revision===draft.revision&&chosen.model===draft.model;
  const changed=!!choices&&!!draft.revision&&!allowed;
  const last=policy.last_review;
  return <section className="wd-resource-detail-card wd-memory-settings" aria-label="记忆整理与取用设置">
    <h2>记忆整理与取用设置</h2>
    <label className="wd-memory-check"><input type="checkbox" checked={policy.automatic} disabled={locked}
      onChange={e=>save({...policy,automatic:e.target.checked},'automatic')}/>自动整理本机项目与对话记录</label>
    <label className="wd-memory-check"><input type="checkbox" checked={policy.recall} disabled={locked}
      onChange={e=>save({...policy,recall:e.target.checked},'recall')}/>按当前话题取用相关记忆</label>
    <p className="wd-memory-hint">上方两个开关分别即时保存。暂停自动取用后，仍可查找和阅读记忆。</p>
    <form aria-label="空闲整理" onSubmit={e=>{
      e.preventDefault();
      if(locked||!choices)return;
      save({...policy,idle_partner:draft.partner,idle_minutes:Number(draft.minutes),idle_allowed:allowed,
        idle_connection_revision:allowed?draft.revision:'',idle_model:allowed?draft.model:''},'idle');
    }}>
      <h3>空闲整理</h3>
      {dirty&&<p className="wd-memory-pending" role="status">空闲整理尚未保存。当前仍按已保存的间隔、伙伴和授权运行。</p>}
      <p className="wd-memory-hint">仅在 Workdesk 开着、没有工作且有新内容时，交给指定伙伴整理。退出时不另行整理。</p>
      {problem?<p role="alert">{problem} <Button type="button" variant="outline" onClick={()=>reload(n=>n+1)}>重新读取连接</Button></p>
        :!choices?<p role="status">正在查找可用的 Chat API…</p>
        :!choices.length&&<p>未配置可用的 Chat API。<a href="#connect/chat-api">管理 Chat API 连接</a></p>}
      <div className="wd-memory-fields">
        <label>负责伙伴<select disabled={locked||!choices} value={draft.partner} onChange={e=>{
          setDraft({...draft,partner:e.target.value,revision:'',model:''});
        }}>
          <option value="">不指定</option>
          {draft.partner&&!chosen&&<option value={draft.partner} disabled>{partnerDisplayName(draft.partner)} · {choices?'当前不可用':'正在核对'}</option>}
          {choices?.map(m=><option key={m.provider} value={m.provider}>{partnerDisplayName(m.provider)} · {modelName(m.model)}</option>)}
        </select></label>
        <label>空闲间隔（5 至 1440 分钟）<Input type="number" required min={5} max={1440} step={1} disabled={locked}
          value={draft.minutes} onChange={e=>setDraft({...draft,minutes:e.target.value})}/></label>
      </div>
      {changed&&<p role="status">原连接或型号已变更，需重新确认后才能调用。</p>}
      <label className="wd-memory-check"><input type="checkbox" checked={allowed} disabled={locked||!chosen}
        onChange={e=>setDraft({...draft,revision:e.target.checked?chosen!.connection_revision:'',model:e.target.checked?chosen!.model:''})}/>
        允许空闲时额外调用{chosen?' '+partnerDisplayName(chosen.provider)+' 的':''} Chat API，可能产生费用</label>
      <p className="wd-memory-hint">每次最多发起 1 个请求，最多输出 2048 个词元。不会使用工具或搜索。</p>
      {!policy.automatic&&<p className="wd-memory-hint">自动整理已暂停。重新开启后，空闲整理按已保存的授权执行。</p>}
      <div className="wd-memory-actions">
        <Button size="sm" disabled={locked||!choices||(!dirty&&!changed)}>保存空闲整理设置</Button>
        {dirty&&<Button type="button" size="sm" variant="ghost" disabled={locked} onClick={()=>onEdit()}>放弃修改</Button>}
        {policy.idle_allowed&&<Button type="button" size="sm" variant="outline" disabled={locked} onClick={()=>{
          save({...policy,idle_allowed:false,idle_connection_revision:'',idle_model:''},'revoke');
        }}>撤销额外调用授权</Button>}
        <Button type="button" size="sm" variant="ghost" disabled={locked} onClick={()=>reload(n=>n+1)}>刷新连接</Button>
      </div>
      {!!last?.at&&<p className="wd-memory-meta">最近整理 · {new Date(last.at*1000).toLocaleString('zh-CN')} · {partnerDisplayName(last.partner_id)} · {
        last.state==='completed'?'更新 '+(last.count||0)+' 条':last.state==='stopped'?'已让位给当前工作':'本次未完成，请核对连接后重新保存授权。'
      }</p>}
    </form>
  </section>;
}
