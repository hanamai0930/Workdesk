import { useEffect, useState } from 'react';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { NativeSelect } from '../components/ui/native-select';
import { coreClient } from '../core/client';

type Notice={id:string;retired?:boolean;partner_id?:string;project_id?:string;category:string;title:string;state:string;revision:number;at:number;reason?:string;
  href:string;source_kind:string;source_state:string;task_id?:string;attempt_id?:string;job_id?:string;round_id?:string;
  source_command_id?:string;handling_command_id?:string;handling_note?:string;due_at?:number;due?:boolean};
const labels:Record<string,string>={todo:'待办',reminder:'提醒',approval:'待审批',failure:'未完成',completion:'已完成',review:'待核对'};
const date=(at:number)=>new Date(at*1000).toLocaleString('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false});
function shortTitle(title:string){
  const first=title.trim().split(/[\r\n]/)[0].replace(/\s*·\s*(审批请求|原生请求)$/,'').trim();
  const chars=[...first];
  return chars.length>48?chars.slice(0,47).join('')+'…':first||'任务通知';
}
function statusLabel(n:Notice){
  if(n.retired)return '已失效';
  if(n.due_at)return n.due?'已到期':'预约提醒';
  return labels[n.category]||n.category;
}

export function SettingsInbox({showFailures=true}: {showFailures?:boolean}){
  const [revision,setRevision]=useState(0);
  useEffect(()=>{
    const refresh=()=>setRevision(r=>r+1);
    window.addEventListener('workdesk:installed-partners',refresh);
    return()=>window.removeEventListener('workdesk:installed-partners',refresh);
  },[]);
  const [projects,setProjects]=useState<{id:string;name:string}[]>([]);
  const [projectError,setProjectError]=useState(''),[noticeError,setNoticeError]=useState('');
  const [projectRetry,retryProjects]=useState(0);
  const [loading,setLoading]=useState(true);
  const [project,setProject]=useState(''),[status,setStatus]=useState('OPEN'),[limit,setLimit]=useState(25);
  const [result,setResult]=useState<{status:string;project:string;items:Notice[];more:boolean}>();
  const current=result?.status===status&&result.project===project?result:undefined;
  const items=current?.items||[];
  const [error,setError]=useState(''),[busy,setBusy]=useState(false);
  const [category,setCategory]=useState('todo'),[title,setTitle]=useState(''),[due,setDue]=useState(''),[task,setTask]=useState('');
  useEffect(()=>{
    const controller=new AbortController(),{signal}=controller;
    async function loadProjects(){
      const all:{id:string;name:string}[]=[];let cursor='0',morePages=true;
      while(!signal.aborted&&morePages){const page=await coreClient.request<{projects:typeof all;cursor:string;has_more:boolean}>('v2/projects?limit=200&cursor='+cursor,{signal});
        if(page.has_more&&(!page.cursor||page.cursor===cursor))throw Error('项目清单未读取完整，请刷新。');
        all.push(...page.projects);cursor=page.cursor;morePages=page.has_more;}
      if(!signal.aborted){setProjects(all);setProjectError('');}
    }
    loadProjects().catch(e=>{if(!signal.aborted)setProjectError(String(e.message||e));});return()=>controller.abort();
  },[projectRetry]);
  useEffect(()=>{
    const controller=new AbortController(),{signal}=controller;
    let timer:number|undefined;
    const read=async()=>{
      const rows:Notice[]=[];let cursor='0',hasMore=true;
      while(!signal.aborted&&rows.length<limit&&hasMore){
        const q=new URLSearchParams({project_id:project,limit:String(Math.min(100,limit-rows.length)),cursor});
        if(status==='COMPLETED')q.set('completion','only');
        else {
          q.set('state',status);
          if(status==='OPEN'){
            q.set('completion','exclude');
            if(!showFailures)q.set('supplement','exclude');
          }
        }
        const data=await coreClient.request<{notifications:Notice[];cursor:string;has_more:boolean}>('v2/notifications?'+q,{signal});
        if(data.has_more&&(!data.cursor||data.cursor===cursor))throw Error('通知未读取完整，请刷新。');
        rows.push(...data.notifications);cursor=data.cursor;hasMore=data.has_more;
      }
      if(!signal.aborted){setResult({status,project,items:rows,more:hasMore});setNoticeError('');}
    };
    const refresh=async()=>{
      try{await read();}catch(e){if(!signal.aborted)setNoticeError(e instanceof Error?e.message:String(e));}
      finally{if(!signal.aborted)setLoading(false);}
      if(!signal.aborted)timer=window.setTimeout(refresh,15000);
    };
    setLoading(true);setNoticeError('');
    void refresh();
    return ()=>{controller.abort();window.clearTimeout(timer);};
  },[revision,status,project,limit,showFailures]);
  async function submit(kind:string,payload:object){
    if(busy)return;setBusy(true);setError('');
    try{await coreClient.command(kind,payload);if(kind==='notice.state')window.dispatchEvent(new Event('workdesk:inbox-changed'));
      if(kind==='notice.create'){setTitle('');setDue('');setTask('');}
      setRevision(n=>n+1);
    }catch(e){setError(e instanceof Error?e.message:String(e));}finally{setBusy(false);}
  }
  return <><section className="wd-settings-group wd-inbox" aria-label="任务收件箱"><h2 data-settings-target="inbox" tabIndex={-1}>任务收件箱</h2>
    <div className="wd-settings-actions"><NativeSelect aria-label="收件项目" value={project} onChange={e=>{setProject(e.target.value);setLimit(25);}}>
      <option value="">全部项目</option>{projects.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</NativeSelect>
      <NativeSelect aria-label="处理状态" value={status} onChange={e=>{setStatus(e.target.value);setLimit(25);}}>
        <option value="OPEN">待处理</option><option value="COMPLETED">已完成</option><option value="HANDLED">已处理</option></NativeSelect>
      <Button variant="outline" aria-label="刷新收件箱" disabled={loading}
        onClick={()=>{setError('');retryProjects(n=>n+1);setRevision(n=>n+1);}}>{loading?'刷新中…':'刷新收件箱'}</Button></div>
    {error&&<p role="alert">{error}</p>}
    {projectError&&<p role="alert">项目清单读取失败。{projectError}</p>}
    {noticeError&&<p role="alert">{current?'刷新失败，仍显示上次读取的通知。':'通知读取失败。'}{noticeError}</p>}
    <details className="wd-settings-card wd-inbox-create"><summary>新增待办或提醒</summary>
      <form onSubmit={e=>{e.preventDefault();void submit('notice.create',{category,title,project_id:project,task_id:task.trim(),
          ...(category==='reminder'?{due_at:Math.floor(new Date(due).getTime()/1000)}:{})});}}>
        <label>类型<NativeSelect value={category} onChange={e=>setCategory(e.target.value)}><option value="todo">待办</option><option value="reminder">提醒</option></NativeSelect></label>
        <label>标题<Input required maxLength={240} value={title} onChange={e=>setTitle(e.target.value)}/></label>
        <label>关联任务标识（可选）<Input value={task} onChange={e=>setTask(e.target.value)}/></label>
        {category==='reminder'&&<label>提醒时间<Input required type="datetime-local" value={due} onChange={e=>setDue(e.target.value)}/></label>}
        <Button type="submit" disabled={busy||!project}>保存到所选项目</Button></form></details>
    {!current&&loading&&<p className="wd-settings-empty" role="status">正在读取通知…</p>}
    {current&&!items.length&&<p className="wd-settings-empty">当前没有此范围的通知。</p>}
    {!!items.length&&<div className="wd-inbox-list">{items.map(n=>{
      const time=n.due_at||n.at;
      const projectName=projects.find(p=>p.id===n.project_id)?.name;
      const target=n.source_kind==='official_update'&&n.partner_id?'#maintenance/updates/'+encodeURIComponent(n.partner_id):n.href?.startsWith('#')&&n.href!=='#settings/notifications'?n.href:'';
      return <article key={n.id} className="wd-inbox-entry" data-notice-id={n.id}>
        <details>
          <summary>
            <span className="wd-inbox-status" data-category={n.category}>{statusLabel(n)}</span>
            <span className="wd-inbox-title">{shortTitle(n.title)}</span>
            <time dateTime={new Date(time*1000).toISOString()}>{date(time)}</time>
          </summary>
          <div className="wd-inbox-detail">
            <p>{n.title}</p>{n.reason&&n.reason!==n.title&&<p>{n.reason}</p>}
            {projectName&&<p>所属项目　{projectName}</p>}
            {n.task_id&&target!=='#control/task/'+n.task_id&&<a href={'#control/task/'+encodeURIComponent(n.task_id)}>打开原任务</a>}
            <dl aria-label="来源与处理回执">{Object.entries({'来源状态':n.source_state,'轮次':n.round_id,'作业':n.job_id,
              '任务尝试':n.attempt_id,'原命令':n.source_command_id,'处理命令':n.handling_command_id,'处理说明':n.handling_note})
              .filter(([,v])=>v).map(([k,v])=><div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
          </div>
        </details>
        <div className="wd-inbox-actions">
          {target&&<a href={target}>{n.round_id?'打开原轮次':'打开来源'}</a>}
          {!n.retired&&<Button size="sm" variant="outline" disabled={busy} onClick={()=>void submit('notice.state',{id:n.id,revision:n.revision,
            state:n.state==='OPEN'?'HANDLED':'OPEN'})}>{n.state==='OPEN'?'标为已处理':'重新打开'}</Button>}
        </div>
      </article>;
    })}</div>}
    {current?.more&&<Button variant="outline" disabled={loading} onClick={()=>setLimit(n=>n+25)}>加载更多通知</Button>}
  </section>

  </>;
}
