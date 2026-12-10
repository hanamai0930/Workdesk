import {useState,type FormEvent} from 'react';
import {coreClient,CoreRequestError} from '../core/client';

export function WorkspaceRunSupplement({runId,attemptId,enabled,label,disabled,onRefresh}:{
  runId:string;attemptId:string;enabled?:boolean;label:string;disabled?:boolean;onRefresh:()=>void;
}) {
  const owner='workspace-run-supplement:'+runId;
  const [text,setText]=useState('');
  const [open,setOpen]=useState(false);
  const [busy,setBusy]=useState(false);
  const [notice,setNotice]=useState('');
  const [unknown,setUnknown]=useState(()=>coreClient.uncertainCommands(owner).find(item=>item.kind==='partner.workspace-steer')?.id);
  async function submit(event:FormEvent) {
    event.preventDefault();
    if(disabled||busy||unknown||!enabled||!text.trim())return;
    setBusy(true);setNotice('');
    try{
      await coreClient.command('partner.workspace-steer',{run_id:runId,attempt_id:attemptId,text:text.trim()},undefined,owner);
      setNotice('已提交本轮补充，接收结果见执行过程。');setOpen(false);setText('');
    }catch(error){
      if(error instanceof CoreRequestError&&error.unknown)setUnknown(error.commandId);
      setNotice(error instanceof Error?error.message:String(error));
    }finally{setBusy(false);onRefresh();}
  }
  async function check() {
    if(!unknown||busy)return;
    setBusy(true);
    try{
      const result=await coreClient.receipt(unknown);
      if(result.state==='RECORDED'){
        setUnknown(undefined);setOpen(false);setText('');setNotice('已找到原补充回执，接收结果见执行过程。');
      }else setNotice('原补充回执仍待核对。');
    }catch(error){setNotice(error instanceof Error?error.message:String(error));}
    finally{setBusy(false);onRefresh();}
  }
  return <>
    {enabled&&!open&&!unknown&&<button className="chip" type="button" disabled={disabled||busy} onClick={()=>setOpen(true)}>{label}</button>}
    {open&&<form aria-label={label} onSubmit={submit}>
      <label>补充指令<textarea maxLength={4000} value={text} onChange={event=>setText(event.target.value)}/></label>
      <button className="chip" type="submit" disabled={disabled||busy||!!unknown||!enabled||!text.trim()}>送入当前轮次</button>
      <button className="chip" type="button" disabled={busy} onClick={()=>setOpen(false)}>取消</button>
    </form>}
    {unknown&&<button className="chip" type="button" disabled={busy} onClick={()=>void check()}>核对原补充回执</button>}
    {notice&&<p role="status">{notice}</p>}
  </>;
}

export function SupplementQueue({work,onRefresh,disabled}:{work:import('./workspace-chat-data').Work;onRefresh?:()=>void;disabled?:boolean}){
  const [busy,setBusy]=useState(false);
  const [problem,setProblem]=useState('');
  const state=work.steer_state;
  const status=state&&({queued:'本轮补充已提交',accepted:'工作端已接收补充',applied:'本轮已采用补充',unknown:'本轮补充回执待核对',failed:'本轮补充发送失败',not_applied:'本轮未采用补充'} as Record<string,string>)[state];
  if(!work.supplements?.length)return status?<p role="status">{status}</p>:null;
  async function cancel(id:string){
    if(busy||disabled)return;
    setBusy(true);setProblem('');
    try{
      await coreClient.command('workspace-work.cancel-queue',{id:work.id,supplement_id:id},undefined,'workspace-work:'+work.origin.chat_id);
    }catch(error){setProblem(error instanceof Error?error.message:String(error));}
    finally{setBusy(false);onRefresh?.();}
  }
  return <section aria-label="下一轮补充" className="detailbox">
    {status&&<p role="status">{status}</p>}
    <strong>{work.queue_problem?'补充未执行':'已排到下一轮'}</strong>
    {work.queue_problem&&<p role="status">{work.queue_problem}</p>}
    {work.supplements.map(item=><div className="row" key={item.id}>
      <span style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{item.text}</span>
      <button className="chip" type="button" disabled={disabled||busy} onClick={()=>void cancel(item.id)}>{work.queue_problem?'移除':'取消排队'}</button>
    </div>)}
    {problem&&<p role="status">{problem}</p>}
  </section>;
}
