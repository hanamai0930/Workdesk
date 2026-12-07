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
