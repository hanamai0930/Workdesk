import {useEffect,useRef,useState} from 'react';
import {Ellipsis,FilePenLine,Plus} from 'lucide-react';
import {Button} from '../components/ui/button';
import {Template} from '../components/template';
import {coreClient} from '../core/client';
import {discussPlan,planCatalog,planProject,planScope,planStamp,readTaskPlan,type PlanCatalog,type PlanRow} from '../core/task-plans';
import './task-plans.css';

type OldInput={id:string;title:string;body:string;project_id:string|null;updated:number;mode:string};
type Fields={title:string;project_id:string|null;body:string};
type Editor={original?:PlanRow;fields:Fields;dirty:boolean;request:string};
type Props={subnav:string;old:OldInput[];restore:(id:string)=>void;copy:(body:string)=>Promise<void>;remove:(id:string)=>Promise<void>};
let parked:{scope:string;editor:Editor}|undefined;
const blank:Fields={title:'',project_id:null,body:''};
const errorText=(error:unknown)=>error instanceof Error?error.message:'无法读取任务草稿。';
const label=(row:PlanRow,catalog:PlanCatalog)=>planProject(catalog,row.project_id)+' · '+planStamp(row);

export function TaskPlans({subnav,old,restore,copy,remove}:Props){
  const [catalog,setCatalog]=useState<PlanCatalog>({drafts:[],projects:[]});
  const [editor,setEditor]=useState<Editor|undefined>(()=>parked?.scope===planScope()?parked?.editor:undefined);
  const [target,setTarget]=useState<PlanRow>();
  const [chatId,setChatId]=useState('');
  const [more,setMore]=useState('');
  const [term,setTerm]=useState('');
  const [loading,setLoading]=useState(true);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [notice,setNotice]=useState(editor?'已恢复本窗口尚未保存的内容。':'');
  const mounted=useRef(false);
  const lock=useRef(false);
  const heading=useRef<HTMLInputElement>(null);
  const list=useRef<HTMLHeadingElement>(null);
  const scope=planScope();
  function update(next?:Editor){
    if(scope)parked=next?.dirty?{scope,editor:next}:undefined;
    setEditor(next);
  }
  useEffect(()=>{
    mounted.current=true;
    const ctl=new AbortController();
    void planCatalog(true,ctl.signal).then(data=>{if(!ctl.signal.aborted)setCatalog(data);})
      .catch(e=>{if(!ctl.signal.aborted)setError(errorText(e));})
      .finally(()=>{if(!ctl.signal.aborted)setLoading(false);});
    return ()=>{mounted.current=false;ctl.abort();};
  },[]);
  useEffect(()=>{
    if(!editor?.dirty)return;
    function warn(e:BeforeUnloadEvent){e.preventDefault();e.returnValue=true;}
    window.addEventListener('beforeunload',warn);
    return ()=>window.removeEventListener('beforeunload',warn);
  },[editor?.dirty]);
  useEffect(()=>{if(editor)heading.current?.focus();},[!!editor]);
  async function run(action:()=>Promise<void>){
    if(lock.current)return;
    lock.current=true;setBusy(true);setError('');setNotice('');
    try{await action();}catch(e){if(mounted.current)setError(errorText(e));}
    finally{lock.current=false;if(mounted.current)setBusy(false);}
  }
  async function refresh(){
    const data=await planCatalog(true);
    if(mounted.current)setCatalog(data);
  }
  function start(fields:Fields=blank,original?:PlanRow){
    setError('');setMore('');setNotice('');
    update({fields,original,dirty:!original&&!!fields.body,request:crypto.randomUUID()});
  }
  function edit(fields:Partial<Fields>){
    if(editor)update({...editor,fields:{...editor.fields,...fields},dirty:true,request:crypto.randomUUID()});
  }
  function open(row:PlanRow){
    void run(async()=>{
      const {body,...latest}=await readTaskPlan(row.id);
      if(!mounted.current)return;
      start({title:latest.title,project_id:latest.project_id,body},latest);
      if(latest.revision!==row.revision)setNotice('已打开其他窗口保存的最新内容。');
    });
  }
  function save(asCopy=false){
    if(!editor)return;
    const {original,fields,request}=editor;
    void run(async()=>{
      await coreClient.command('task-plan.save',{...fields,
        ...(original&&!asCopy?{id:original.id,revision:original.revision}:{})},
        asCopy?crypto.randomUUID():request,'task-plans');
      if(!mounted.current)return;
      update();setTerm('');setNotice(asCopy?'已另存为新草稿。':'任务草稿已保存。');
      await refresh();list.current?.focus();
    });
  }
  function discard(){
    if(editor?.dirty&&!confirm('放弃尚未保存的修改？'))return;
    update();setNotice('');setError('');
  }
  function discuss(row:PlanRow){
    void run(async()=>{
      const data=await planCatalog(true);
      if(!mounted.current)return;
      const current=data.drafts.find(d=>d.id===row.id);
      setCatalog(data);
      if(!current||current.revision!==row.revision)throw Error('草稿已变化。请查看最新内容后再选择。');
      setTarget(current);setChatId('');setMore('');
    });
  }
  const destinations=catalog.chats?.filter(c=>!target?.project_id||c.project_id===target.project_id)||[];
  const channel=destinations.find(c=>c.id===chatId);
  const blocked=!!target?.project_id&&!catalog.projects.some(p=>p.id===target.project_id&&!p.archived);
  const filtered=catalog.drafts.filter(r=>(r.title+' '+planProject(catalog,r.project_id)).toLowerCase().includes(term.trim().toLowerCase()));
  return <section className="wk-content wd-task-plans">
    <Template html={subnav}/>
    <header><h2 tabIndex={-1} ref={list}>草稿箱</h2>
      {!editor&&!target&&<Button disabled={!scope||busy} onClick={()=>start()}><Plus/>新建任务草稿</Button>}
    </header>
    {error&&<p role="alert">{error}</p>}
    {notice&&<p role="status">{notice}</p>}
    {editor?<form aria-label="任务草稿" onSubmit={e=>{e.preventDefault();save();}}>
      <fieldset disabled={busy}>
        <label>标题<input required maxLength={160} ref={heading} value={editor.fields.title} onChange={e=>edit({title:e.target.value})}/></label>
        <label>所属项目<select value={editor.fields.project_id||''} onChange={e=>edit({project_id:e.target.value||null})}>
          <option value="">未归项目</option>
          {editor.fields.project_id&&!catalog.projects.some(p=>p.id===editor.fields.project_id)&&<option value={editor.fields.project_id} disabled>原项目不可用</option>}
          {catalog.projects.map(p=><option key={p.id} value={p.id} disabled={p.archived}>{p.name}{p.archived?'（已归档）':''}</option>)}
        </select></label>
        <label>草稿正文<textarea required rows={9} maxLength={80000} value={editor.fields.body} onChange={e=>edit({body:e.target.value})}/></label>
        <small>{editor.dirty?'尚未保存 · 在此窗口返回草稿箱可继续编辑':'只保存到草稿箱，发送前可再修改。'}</small>
        <div className="wd-plan-actions">
          <Button type="submit" disabled={!editor.fields.title.trim()||!editor.fields.body.trim()||loading}>保存草稿</Button>
          {editor.original&&<Button type="button" variant="outline" disabled={!editor.fields.title.trim()||!editor.fields.body.trim()} onClick={()=>save(true)}>另存为新草稿</Button>}
          <Button type="button" variant="ghost" onClick={discard}>取消</Button>
        </div>
      </fieldset>
    </form>:target?<section className="wd-plan-target">
      <h3>请伙伴阅读《{target.title}》</h3><small>{label(target,catalog)}</small>
      <label>目标对话<select autoFocus value={chatId} onChange={e=>setChatId(e.target.value)}>
        <option value="">新聊天 · {planProject(catalog,target.project_id)}</option>
        {destinations.map(c=><option value={c.id} key={c.id}>{c.title} · {planProject(catalog,c.project_id)}</option>)}
      </select></label>
      <p>{blocked?'所属项目已归档或不可用。':!channel?'将在新聊天的输入框中引用。要在 Work 讨论，请选择已有项目对话。':'仅引用这一条草稿。可在输入框点名伙伴，确认后再发送。'}</p>
      <div className="wd-plan-actions">
        <Button disabled={blocked} onClick={()=>discussPlan(target,channel?channel.project_id:target.project_id,chatId,'chat')}>带到 Chat</Button>
        {channel?.project_id&&<Button disabled={blocked} variant="outline" onClick={()=>discussPlan(target,channel.project_id,chatId,'work')}>带到 Work 讨论</Button>}
        <Button variant="ghost" onClick={()=>setTarget(undefined)}>取消</Button>
      </div>
    </section>:<>
      {!!catalog.drafts.length&&<input type="search" placeholder="搜索标题或项目" aria-label="搜索任务草稿" value={term} onChange={e=>setTerm(e.target.value)}/>}
      {loading?<p role="status">正在读取草稿…</p>:!error&&!filtered.length&&<p>{term?'没有匹配的草稿。':'还没有任务草稿。点击「新建任务草稿」写下需求。'}</p>}
      {error&&<Button variant="outline" disabled={busy} onClick={()=>void run(refresh)}>重新读取草稿</Button>}
      {filtered.map(row=><article key={row.id} className="wd-plan-row">
        <button type="button" className="wd-plan-title" title={row.title} onClick={()=>open(row)}>{row.title}</button>
        <span title={planProject(catalog,row.project_id)}>{planProject(catalog,row.project_id)}</span><time>{planStamp(row)}</time>
        <div className="wd-plan-actions">
          <Button size="sm" disabled={busy} variant="ghost" onClick={()=>open(row)}><FilePenLine/>编辑</Button>
          <Button size="sm" disabled={busy} variant="outline" onClick={()=>discuss(row)}>请伙伴阅读</Button>
          <Button size="icon-sm" variant="ghost" aria-label={'更多操作 · '+row.title} aria-expanded={more===row.id} onClick={()=>setMore(more===row.id?'':row.id)}><Ellipsis/></Button>
          {more===row.id&&<Button size="sm" variant="ghost" disabled={busy} className="wd-plan-delete" onClick={()=>{
            if(confirm('删除任务草稿《'+row.title+'》？\n'+label(row,catalog)+'\n已发送的引用会保留。'))void run(async()=>{
              await coreClient.command('task-plan.delete',{id:row.id,revision:row.revision},undefined,'task-plans');
              await refresh();setMore('');setNotice('已删除这条任务草稿。');
            });
          }}>删除草稿</Button>}
        </div>
      </article>)}
      {!!old.length&&<details className="wd-plan-old"><summary>恢复旧版未发送的输入 · {old.length}</summary>
        {old.map(row=><details key={row.id}><summary>{row.title} · {row.mode} · {new Date(row.updated*1000).toLocaleString('zh-CN')}</summary>
          <pre>{row.body}</pre><div className="wd-plan-actions">
            <Button size="sm" variant="outline" onClick={()=>restore(row.id)}>恢复草稿</Button>
            <Button size="sm" variant="outline" disabled={!scope||busy} onClick={()=>start({title:row.title,body:row.body,project_id:row.project_id})}>另存为任务草稿</Button>
            <Button size="sm" variant="ghost" onClick={()=>void run(()=>copy(row.body))}>复制</Button>
            <Button size="sm" variant="ghost" onClick={()=>{if(confirm('删除旧版输入《'+row.title+'》？'))void run(()=>remove(row.id));}}>删除旧输入</Button>
          </div></details>)}
      </details>}
    </>}
  </section>;
}
