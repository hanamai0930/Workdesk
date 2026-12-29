import {useRef,useState} from 'react';
import {ArrowUpRight,Check,Clock3,Info} from 'lucide-react';
import {coreClient} from '../core/client';

const labels={pending:'等你确认',waiting:'待核对',manual:'需要你操作',done:'已办理',failed:'未办理',
  expired:'已失效',declined:'已取消',checked:'已核对',stopping:'停止中',working:'工作中',approval:'等待审批',input:'等你补充',delivered:'已交付',replied:'已回复',submitted:'等待回复',unsent:'未发送',unverified:'待核实'};
export type Control = {id:string;revision:string;state:keyof typeof labels;title:string;
  summary:string;content?:string;first_message?:boolean;work_request?:boolean;href?:string;items?:{label:string;href?:string}[]};
type Props = {controls?:Control[];chatId:string;channel:string;disabled?:boolean;onRefresh?:()=>void};
const internal=(href?:string)=>href&&/^#(?:workspace|drafts|projects|planning|extensions|settings|resources|libraries|maintenance|tools|workbench|monitor|partners)(?:[/?]|$)/.test(href)?href:undefined;

export function WorkspaceControls({controls,...props}:Props){
  if(!controls?.length)return null;
  return <div className="wd-controls" aria-label="Workdesk 办理记录">
    {controls.map(row=><Receipt key={row.id+row.state} row={row} {...props}/>)}
  </div>;
}

function Receipt({row,chatId,channel,onRefresh,disabled}:Props & {row:Control}){
  const busy=useRef(false);
  const [sending,setSending]=useState(false);
  const [issue,setIssue]=useState('');
  const href=internal(row.href);
  const retry=row.state==='unsent',pending=row.state==='pending'||retry,manual=row.state==='manual';
  const Icon=row.state==='done'||row.state==='checked'?Check:pending||row.state==='waiting'||row.state==='approval'||row.state==='input'?Clock3:Info;
  async function decide(approve:boolean){
    if(disabled||busy.current||!onRefresh)return;
    busy.current=true;
    setSending(true);
    setIssue('');
    try{
      await coreClient.command('workspace-control.decide',{id:row.id,revision:row.revision,chat_id:chatId,channel,approve},
        undefined,'workspace-control:'+row.id+':'+row.revision);
    }catch(error){
      setIssue(error instanceof Error?error.message:'暂未收到回执，请刷新核对。');
    }finally{
      busy.current=false;
      setSending(false);
      onRefresh();
    }
  }
  return <section className="wd-control-receipt" data-state={row.state} aria-label={row.title}>
    <div className="wd-control-heading"><strong>{row.title}</strong>
      <span role="status"><Icon size={14}/>{sending?'正在核对':labels[row.state]}</span></div>
    <div>{row.summary}</div>
    {row.content&&<details open={row.work_request||row.first_message||row.content.length<400}><summary>{row.first_message?'首条消息':'核对正文'}</summary><div className="wd-control-content">{row.content}</div></details>}
    {!!row.items?.length&&<ul>{row.items.map((item,index)=><li key={index}>{internal(item.href)?
      <a className="receipt-link" href={item.href}>{item.label}<ArrowUpRight size={14}/></a>:item.label}</li>)}</ul>}
    {(pending||href)&&<div className="wd-control-buttons">
      {pending&&onRefresh&&<>
        <button className="primary" type="button" disabled={disabled||sending} onClick={()=>void decide(true)}>{retry?'仅补发首条消息':row.work_request?'确认并开始工作':row.first_message?'确认新建并发送':'确认办理'}</button>
        <button className="chip" type="button" disabled={disabled||sending} onClick={()=>void decide(false)}>取消</button>
      </>}
      {href&&<a className="receipt-link" href={href}>{manual?'前往办理':pending?'查看对象':row.state==='approval'?'查看待审批操作':row.state==='input'?'前往补充':'打开查看'}<ArrowUpRight size={14}/></a>}
    </div>}
    {issue&&<div role="alert">{issue} <button type="button" className="chip" onClick={onRefresh}>刷新核对</button></div>}
  </section>;
}
