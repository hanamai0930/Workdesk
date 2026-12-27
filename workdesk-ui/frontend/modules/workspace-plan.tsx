import {useEffect,useRef,useState} from 'react';
import {X} from 'lucide-react';
import {planCatalog,planProject,planStamp,readTaskPlan,type PlanCatalog,type PlanRow,type TaskPlan} from '../core/task-plans';
import './workspace-plan.css';

export type PlanSelection=PlanRow&{destinationProject:string|null};
export const discussionLead=(row:PlanRow)=>'请先阅读草稿《'+row.title+'》，和我核对需求。';
export const requestedPlan=(text:string)=>text.match(/(?:阅读|读一下|读|看一下|看看|查看|引用|讨论)\s*(?:一下)?(?:这条|这份|任务)?草稿\s*[《「“]([^》」”\n]+)[》」”]/u)?.[1].trim();

export function SelectedPlan({row,disabled,remove,open}:{row:PlanSelection;disabled:boolean;remove:()=>void;open:()=>void}){
  return <div className="wd-selected-plan">
    <button type="button" disabled={disabled} className="chip" title={row.title} onClick={open}>
      草稿《{row.title}》 · 第 {row.revision} 版
    </button>
    <small>仅讨论</small>
    <button type="button" disabled={disabled} className="chip" aria-label="移除草稿引用" onClick={remove}><X size={15}/></button>
  </div>;
}

export function PlanChooser({project,term,initial,onPick,onClose}:{
  project:string|null;term:string;initial?:PlanRow;onPick:(row:PlanRow)=>void;onClose:()=>void;
}){
  const dialog=useRef<HTMLDialogElement>(null);
  const [catalog,setCatalog]=useState<PlanCatalog>();
  const [query,setQuery]=useState(term);
  const [error,setError]=useState('');
  const [preview,setPreview]=useState<TaskPlan>();
  const [selection,setSelection]=useState(initial);
  useEffect(()=>{
    const node=dialog.current!;
    node.showModal();
    const ctl=new AbortController();
    void planCatalog(false,ctl.signal).then(value=>{if(!ctl.signal.aborted)setCatalog(value);})
      .catch(e=>{if(!ctl.signal.aborted)setError(e.message);});
    return ()=>{ctl.abort();node.close();};
  },[]);
  useEffect(()=>{
    if(!selection)return;
    const ctl=new AbortController();
    setError('');
    void readTaskPlan(selection.id,ctl.signal).then(draft=>{
      if(ctl.signal.aborted)return;
      if(draft.project_id&&draft.project_id!==project)throw Error('这条草稿已移到其他项目，请重新选择。');
      setPreview(draft);
    }).catch(e=>{if(!ctl.signal.aborted)setError(e.message);});
    return ()=>ctl.abort();
  },[selection,project]);
  const matches=catalog?.drafts.filter(row=>row.title.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  return <dialog className="wd-plan-chooser" aria-label="引用任务草稿" ref={dialog}
    onCancel={event=>{event.preventDefault();onClose();}}>
    <header><strong>引用任务草稿</strong><button type="button" className="chip" aria-label="关闭草稿选择" onClick={onClose}><X size={16}/></button></header>
    {error&&<p role="alert">{error}</p>}
    {selection?<section>
      {preview?<><h3>{preview.title}</h3>
        {catalog&&<small>{planProject(catalog,preview.project_id)} · {planStamp(preview)}</small>}
        {preview.revision!==selection.revision&&<p role="status">草稿已修改。以下为最新内容，确认后再更新引用。</p>}
        <pre>{preview.body}</pre>
        <button type="button" className="chip" onClick={()=>{
          const {body,...row}=preview;
          onPick(row);
        }}>{preview.revision!==selection.revision?'改用最新版本':'引用这条草稿'}</button>
      </>:!error&&<p role="status">正在读取这条草稿…</p>}
      <button type="button" className="chip" onClick={()=>{setError('');setSelection(undefined);setPreview(undefined);}}>返回列表</button>
    </section>:<>
      <input type="search" autoFocus aria-label="按标题查找任务草稿" placeholder="查找任务草稿" value={query} onChange={e=>setQuery(e.target.value)}/>
      <p>选择一条查看正文。引用后仍需手动发送。</p>
      {!matches?.length&&catalog&&<p>未找到对应草稿。<a href="#drafts" onClick={onClose}>打开草稿箱</a></p>}
      {catalog&&matches?.map((row,index)=>{
        const other=!!row.project_id&&row.project_id!==project;
        return <button className="wd-plan-option" type="button" key={row.id} disabled={other} onClick={()=>setSelection(row)}>
          <strong>{row.title}</strong>
          <small>{planProject(catalog,row.project_id)} · {planStamp(row)}{other?' · 仅原项目可引用':' · 第 '+(index+1)+' 条'}</small>
        </button>;
      })}
    </>}
  </dialog>;
}
