import {useLayoutEffect,useRef,useState} from 'react';
import {coreClient} from '../core/client';
import {Settings2,X,Zap} from 'lucide-react';
import {connectionName,partnerDisplayName as partnerName} from '../lib/partner-labels';
import {PartnerModelSelect} from '../components/partner-model-select';
import {WorkspaceAvatar} from './workspace-avatar';
import {availablePermissions,confirmedAccess,effortLabel,effortLevels,effectiveTurn,selectedTurn,selectionFor,selectionStamp,sessionAccessStamp,supportsFast,type AccessConfirmations,type Choice,type Side,type TurnSelection,type TurnSelections} from './workspace-chat-data';
import './workspace-turn-config.css';

export const workSlot='work';
type Changes=Record<string,TurnSelection|null>;
export type TurnPanel='people'|'model'|'permission'|'session';
type Props={
  panel:TurnPanel;onSetup:()=>void;
  profiles?:Record<string,import('./workspace-chat-data').PartnerProfile>; onProfile:()=>void;
  chatApi?:import('./workspace-chat-data').ChatApiOptions;
  side:Side; pureChat:boolean; grouped:boolean; partners:string[]; current?:string; recipients:string[];
  choices:Choice[]; prepared:TurnSelections; session:TurnSelections; handoff?:TurnSelection; confirmation?:AccessConfirmations; apiReplies:string[];
  defaultChoice:(id:string)=>Choice|undefined;
  onCancel:()=>void;
  onSave:(changes:Changes,recipients:string[],confirmation?:AccessConfirmations)=>void;
};
const strings={chat:'Chat 配置',work:'Work 配置'};
function connectionLabel(choice:Choice) {
  return connectionName(choice.connection);
}

export function WorkspaceTurnConfig({side,pureChat,grouped,partners,panel,onSetup,current,recipients,choices,prepared,session,handoff,confirmation,defaultChoice,onCancel,onSave,chatApi,apiReplies,profiles,onProfile}:Props) {
  const focusPermission=panel==='permission';
  const sessionMode=panel==='session';
  const title={session:strings[side],people:'本轮回复伙伴',model:'本轮模型与思考',permission:'本轮操作权限'}[panel];
  const dialog=useRef<HTMLDialogElement>(null);
  const permissionField=useRef<HTMLSelectElement>(null);
  const [active,setActive]=useState(current&&partners.includes(current)?current:recipients.find(id=>partners.includes(id))||partners.find(id=>choices.some(item=>item.member.provider===id))||partners[0]||'');
  const [selected,setSelected]=useState(()=>recipients.filter(id=>partners.includes(id)));
  const [changes,setChanges]=useState<Changes>({});
  const [accepted,setAccepted]=useState<AccessConfirmations>(confirmation||{});
  useLayoutEffect(()=>{
    const node=dialog.current;
    node?.showModal();
    if(focusPermission)permissionField.current?.focus();
    return ()=>{if(node?.open)node.close();};
  },[focusPermission]);

  const own=choices.filter(item=>item.member.provider===active);
  const api=chatApi?.[active];
  const reason=api?.unavailable||api?.preferred||(side==='chat'&&apiReplies.includes(active)?'工作端额度已用尽':undefined);
  const slot=side==='work'?workSlot:active;
  const edited=changes[slot];
  function resolveSlot(id:string){
    const update=changes[id];
    if(update!==undefined)return update??undefined;
    return selectedTurn(prepared[id],id===workSlot&&handoff?handoff:session[id]);
  }
  const explicit=resolveSlot(slot);
  const explicitChoice=explicit&&choices.find(item=>item.connection.id===explicit.id);
  const anotherPartner=side==='work'&&!!explicitChoice&&explicitChoice.member.provider!==active;
  const staleWork=side==='work'&&!!explicit&&!explicitChoice;
  const fallback=side==='chat'||!grouped||own.length===1?defaultChoice(active):undefined;
  const value=effectiveTurn(own,side,anotherPartner?undefined:explicit,staleWork?undefined:fallback);
  const selectedChoice=value||own.find(item=>item.connection.id===explicit?.id);
  const options=value?.models||selectedChoice?.models||[];
  const modes=selectedChoice?availablePermissions(selectedChoice):[];
  const workValue=side==='work'&&explicit;
  const pickedWork=workValue?choices.find(item=>item.connection.id===workValue.id)?.member.provider:(!grouped?active:undefined);
  const source=edited!==undefined&&!anotherPartner?'待保存':!explicit||anotherPartner?'沿用伙伴默认':
    prepared[slot]?'当前选择':handoff?'沿用 Chat 配置':'已保存';
  const effort=effortLevels(options.find(model=>model.id===value?.member.model)?.efforts);
  const fast=supportsFast(value,value?.member.model);
  const workTurn=side==='work'?effectiveTurn(choices,side,resolveSlot(workSlot),!grouped?defaultChoice(partners[0]):undefined):undefined;
  const cardKey=active+'/'+value?.member.model;
  const card=profiles?.[cardKey];
  const [profileStatus,setProfileStatus]=useState('');
  const [saving,setSaving]=useState(false);
  const allowed=pureChat?[]:partners.filter(id=>['discuss','execute'].includes(resolveSlot(id)?.invitation||''));
  const approvals=panel==='people'?[]:side==='work'?(workTurn?.requiresConfirmation?[workTurn]:[]):
    [...new Set([...selected,...allowed,...Object.keys(changes)])].flatMap(id=>{
      if(apiReplies.includes(id))return [];
      const item=effectiveTurn(choices.filter(choice=>choice.member.provider===id),'chat',resolveSlot(id),defaultChoice(id));
      return item?.requiresConfirmation?[item]:[];
    });
  const pending=approvals.filter(item=>!confirmedAccess(item,accepted));
  const needsPermission=value&&!confirmedAccess(value,accepted);
  const editsValid=Object.values(changes).every(value=>!value||!!effectiveTurn(choices,side,value));
  const canApply=editsValid&&!pending.length&&(panel==='model'?Object.keys(changes).length>0||approvals.length>0:
    Object.keys(changes).length>0||side==='chat'&&grouped||
    !!(side==='work'?workTurn:value)
  );

  function change(next:TurnSelection|null,selectedFull=false) {
    setChanges(previous=>({...previous,[slot]:next}));
    // Only a permission selection can grant access. Other edits can keep a
    // current grant on the same partner and exact connection revision.
    const turn=next&&effectiveTurn(own,side,next);
    const keep=turn&&value?.requiresConfirmation&&confirmedAccess(value,accepted)&&
      value.connection.id===turn.connection.id&&value.member.connection_revision===turn.member.connection_revision;
    const stamp=turn?.requiresConfirmation&&(selectedFull||keep)?selectionStamp(turn.value):undefined;
    setAccepted(previous=>({...previous,[active]:stamp}));
  }
  function choose(choice:Choice,update?:Partial<TurnSelection>,selectedFull=false) {
    change(selectionFor(choice,side,{invitation:explicit?.invitation,retryOnce:explicit?.retryOnce,...update}),selectedFull);
  }

  if(!partners.length)return <dialog className="wd-turn-dialog" aria-label="伙伴安装" ref={dialog} onCancel={event=>{event.preventDefault();onCancel();}}>
    <div className="wd-turn-panel"><p>当前没有可选的已安装伙伴。</p>
      <div className="wd-turn-footer"><a href="#settings/partners/add" onClick={onCancel}>新增伙伴</a><button type="button" className="secondary" onClick={onCancel}>关闭</button></div>
    </div>
  </dialog>;

  if(panel==='people'){
    const available=(id:string)=>choices.some(item=>item.member.provider===id)||!!(chatApi?.[id]?.unavailable||chatApi?.[id]?.preferred);
    return <dialog className="wd-turn-dialog wd-people-dialog" aria-label={title} ref={dialog} onCancel={event=>{event.preventDefault();onCancel();}}>
      <header className="wd-turn-head"><h2>{title}</h2><button className="ico" type="button" aria-label="关闭配置" onClick={onCancel}><X/></button></header>
      <div className="wd-turn-layout wd-reply-list">{partners.map(id=>{
        const own=choices.filter(item=>item.member.provider===id);
        const chosen=selected.includes(id);
        const choice=effectiveTurn(own,'chat',resolveSlot(id),defaultChoice(id));
        const api=chatApi?.[id];
        const metered=api&&(api.unavailable||api.preferred||apiReplies.includes(id));
        return <div key={id}>
          <label><input type="checkbox" checked={chosen} disabled={!available(id)&&!chosen}
            onChange={()=>setSelected(previous=>previous.includes(id)?previous.filter(item=>item!==id):[...previous,id])}/>
            <WorkspaceAvatar provider={id}/>{partnerName(id)}
          </label>
          {!available(id)?<a href={'#settings/partners/'+encodeURIComponent(id)} onClick={onCancel}>去连接</a>:
            metered?<small>{api.member.model} · API 按用量计费</small>:
            chosen&&(!choice||own.length>1)?<select aria-label={partnerName(id)+' 本轮连接'} value={choice?.connection.id||''}
              onChange={event=>{
                const next=own.find(item=>item.connection.id===event.target.value);
                if(next)setChanges(previous=>({...previous,[id]:selectionFor(next,'chat')}));
              }}>
              <option value="" disabled>选择回复连接</option>
              {own.map(item=><option key={item.connection.id} value={item.connection.id}>{connectionLabel(item)}</option>)}
            </select>:<small>{choice?.member.model}</small>}
        </div>;
      })}</div>
      <footer className="wd-turn-footer"><small>不点名时仅记在群里</small><span className="spacer"/>
        <button type="button" className="secondary" onClick={onCancel}>取消</button>
        <button type="button" className="primary" disabled={!partners.some(available)&&!recipients.length||selected.some(id=>
          !effectiveTurn(choices.filter(choice=>choice.member.provider===id),'chat',resolveSlot(id),defaultChoice(id))&&
          !chatApi?.[id]?.preferred&&!chatApi?.[id]?.unavailable)} onClick={()=>onSave(Object.fromEntries(
            Object.entries(changes).filter(([id])=>selected.includes(id))),selected)}>确定</button>
      </footer>
    </dialog>;
  }
  return <dialog className="wd-turn-dialog" aria-label={title} ref={dialog} onCancel={event=>{event.preventDefault();onCancel();}}>
    <header className="wd-turn-head"><h2>{title}</h2><button className="ico" type="button" aria-label="关闭配置" onClick={onCancel}><X/></button></header>
    <div className={'wd-turn-layout'+(partners.length>1?' grouped':'')}>
      {partners.length>1&&<aside className="wd-turn-people" aria-label="选择伙伴">{partners.map(id=>{
        const available=choices.some(item=>item.member.provider===id)||chatApi?.[id]?.unavailable||chatApi?.[id]?.preferred;
        return <button type="button" key={id} aria-pressed={id===active} onClick={()=>setActive(id)}>
          <WorkspaceAvatar provider={id}/><span className="cut">{partnerName(id)}</span>
          {(!available||selected.includes(id)||pickedWork===id)&&<small>{!available?'无连接':side==='work'?'执行伙伴':'已点名'}</small>}
        </button>;
      })}</aside>}
      <section className="wd-turn-panel" aria-label="伙伴配置">
        <div className="wd-turn-person">
          <WorkspaceAvatar provider={active}/>
          <div><b>{partnerName(active)}</b><small>{reason?'API · '+api?.member.model:value?source:own.length?'请选择可用连接':'无可用连接'}</small></div>
          {sessionMode&&grouped&&side==='work'&&value&&pickedWork!==active&&<button className="chip" type="button" onClick={()=>choose(value,value.settings)}>设为执行伙伴</button>}
        </div>
        {reason&&<p className="sub">{reason}。{api?.key_label||'API'} 按用量计费。{sessionMode&&own.length>0&&'下方配置适用于工作端。'}</p>}
        {!sessionMode&&reason?<div className="wd-turn-fields">
          {!focusPermission&&<div className="wd-turn-model-row">
            <div className="wd-model-field">模型型号<span>{api?.member.model||'API'}</span></div>
            <label>思考强度<select aria-label="思考强度" disabled><option>API 默认</option></select></label>
            <label><span><Zap size={14} aria-hidden="true"/> 快速模式</span><select aria-label="快速模式" disabled><option>不可用</option></select></label>
          </div>}
          {value?.member.tier==='fast'&&<button type="button" className="chip" onClick={()=>choose(value,{...value.settings,tier:'standard'})}>关闭本轮快速模式</button>}
          <div className="wd-turn-permission"><b>操作权限</b><p>本轮通过 API 回复，不执行本机操作。</p></div>
        </div>:!sessionMode&&own.length>0&&!value?
          <button type="button" className="chip" onClick={onSetup}>在会话设置中选择连接</button>:
          own.length>0?<div className="wd-turn-fields">
          {sessionMode&&<label>连接<select aria-label={side==='chat'?'点名 '+partnerName(active):'执行连接'} value={value?.connection.id||''} onChange={event=>{
            const next=own.find(item=>item.connection.id===event.target.value);
            if(next)choose(next);
          }}>
            <option value="" disabled>选择可用连接</option>
            {own.map(item=>{
              const label=connectionLabel(item);
              return <option value={item.connection.id} key={item.connection.id} title={item.label}>{label}
                {own.some(other=>other!==item&&connectionLabel(other)===label)?' · '+item.connection.id.slice(-8):''}</option>;
            })}
          </select></label>}
          {!focusPermission&&<div className="wd-turn-model-row">
            <div className="wd-model-field">模型型号<PartnerModelSelect key={value?.connection.id} label="模型型号" models={options} value={value?.member.model||''} disabled={!value}
              onChange={model=>value&&choose(value,{model,access:value.settings.access,sessionFullAccess:value.settings.sessionFullAccess,
                tier:value.settings.tier==='fast'&&supportsFast(value,model)?'fast':'standard'})}/></div>
            <label>思考强度<select aria-label="思考强度" value={value?.member.effort||'default'} disabled={!value||!effort.length}
              onChange={event=>value&&choose(value,{...value.settings,effort:event.target.value})}>
              <option value="default">工作端默认</option>{effort.map(level=><option key={level} value={level}>{effortLabel(level)}</option>)}
            </select></label>
            {!sessionMode&&<label className="wd-turn-speed"><span><Zap size={14} aria-hidden="true"/> 快速模式</span>
              <select aria-label="快速模式" value={fast?value?.member.tier:'unavailable'} disabled={!fast}
                onChange={event=>value&&choose(value,{...value.settings,tier:event.target.value==='fast'?'fast':'standard'})}>
                {fast?<><option value="standard">关闭</option><option value="fast">开启</option></>:<option value="unavailable">此型号或连接不可用</option>}
              </select>
              {value?.member.tier==='fast'&&<small>仅本轮开启，可能消耗更多额度。</small>}
            </label>}
          </div>}
          {sessionMode&&side==='chat'&&value&&<details className="wd-invites" key={cardKey}>
            <summary>协作邀请与能力简介</summary>
            <label>其他伙伴可邀请 {partnerName(active)}
              <select aria-label="协作邀请范围" value={value.settings.invitation||(pureChat?'confirm':'')}
                onChange={event=>choose(value,{...value.settings,invitation:(event.target.value||undefined) as TurnSelection['invitation']})}>
                {!pureChat&&<option value="">跟随本轮权限</option>}
                <option value="confirm">发出邀请时问我</option><option value="discuss">允许讨论</option>
                {!pureChat&&<option value="execute">允许讨论与执行</option>}<option value="off">不允许邀请</option>
              </select>
            </label>
            {!pureChat&&!value.settings.invitation&&<small>主办和受邀伙伴都使用官方账号并已获完全访问权限时，邀请无需再确认。其他情况会先询问你。</small>}
            <small>只在伙伴决定邀请时调用。执行沿用此处的型号、思考强度和操作权限。</small>
            {!pureChat&&<label><input type="checkbox" checked={!!value.settings.retryOnce}
              onChange={event=>choose(value,{...value.settings,retryOnce:event.target.checked})}/>
              由 {partnerName(active)} 负责时，允许自动重试一次未发出或格式有误的初始安排，可能消耗用量。</label>}
            {card?.self&&<p>伙伴自荐 · {card.self}</p>}
            <label>本型号能力简介<textarea aria-label="本型号能力简介" rows={2} maxLength={400} defaultValue={card?.user||''}/></label>
            <button type="button" className="chip" disabled={saving} onClick={async event=>{
              const text=event.currentTarget.parentElement!.querySelector('textarea')!.value;
              setSaving(true);
              try{await coreClient.command('workspace-chat.profile',{member:value.member,revision:card?.revision||0,text});
                setProfileStatus('已保存 '+partnerName(active)+' 的型号简介');onProfile();}
              catch(e){setProfileStatus(e instanceof Error?e.message:String(e));}
              finally{setSaving(false);}
            }}>保存型号简介</button><small role="status">{profileStatus}</small>
          </details>}
          <div className="wd-turn-permission">
            <label>操作权限<select ref={permissionField} aria-label="操作权限" value={needsPermission?'':value?.value.access||''} disabled={!value||!modes.length}
              onChange={event=>{
                if(!value)return;
                const access=event.target.value;
                const inherit=sessionMode&&access===(value.connection.work_access||'workspace');
                choose(value,{...value.settings,access:inherit?undefined:access,
                  sessionFullAccess:sessionMode&&access==='full'&&!inherit?sessionAccessStamp(value):undefined},access==='full');
              }}>
              {!value&&<option value="">请选择连接</option>}
              {needsPermission&&<option value="" disabled>请选择本轮权限</option>}
              {!modes.length&&value&&<option value="workspace">工作端默认审批</option>}
              {modes.map(mode=><option key={mode.id} value={mode.id}>{mode.name}{mode.id===(value?.connection.work_access||'workspace')?'（连接默认）':''}</option>)}
            </select></label>
            {value&&!needsPermission&&<small>{!value.settings.access&&'沿用连接默认权限。'}{modes.find(mode=>mode.id===value.value.access)?.description}</small>}
            {value?.value.access==='full'&&!needsPermission&&<p className="wd-turn-confirm" role="status">
              完全访问允许伙伴读写当前目录以外的文件、执行命令和联网。
              {value.settings.sessionFullAccess?'当前会话将对这个连接沿用此权限。':value.fullOverride?'仅本轮有效。':''}
            </p>}
          </div>
        </div>:!reason&&<div className="wd-turn-unavailable"><p>请先连接 {partnerName(active)}。</p><a href={'#settings/partners/'+encodeURIComponent(active)} onClick={onCancel}>查看伙伴连接</a></div>}
        {!!pending.length&&<p className="wd-turn-confirm" role="status">请为 {pending.map(item=>partnerName(item.member.provider)).join('、')} 选择本轮操作权限。</p>}
      </section>
    </div>
    <footer className="wd-turn-footer">
      {!editsValid&&<small role="status">连接有变化，请重新选择。</small>}
      {sessionMode&&<a href={'#settings/models/'+encodeURIComponent(active)+'/'+side+(selectedChoice?'~'+encodeURIComponent(selectedChoice.connection.id):'')} onClick={onCancel}>伙伴默认</a>}
      {sessionMode&&(session[slot]||prepared[slot]||edited)&&<button type="button" className="trace" onClick={()=>change(null)}>恢复继承</button>}
      <span className="spacer"/>
      <button type="button" className="secondary" onClick={onCancel}>取消</button>
      <button type="button" className="primary" disabled={!canApply} onClick={()=>onSave(changes,selected,accepted)}>
        {sessionMode?'保存设置':'用于本轮'}
      </button>
    </footer>
  </dialog>;
}

export function TurnSettingsLabel({children}:{children:string}) {
  return <><Settings2 aria-hidden="true"/><span className="cut">{children}</span></>;
}
