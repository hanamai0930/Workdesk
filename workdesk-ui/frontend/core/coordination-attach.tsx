import {useEffect,useState} from 'react';
import {coreClient as core} from './client';
import {type Node,type Mutate} from './coordination-types';
type Row={kind:string;id:string;project_id:string;title:string;state:string};
type Page={records:Row[];cursor:string;has_more:boolean};
export function AttachExisting({node,project,mutate,busy}:{node:Node;project:string;mutate:Mutate;busy:boolean}){
  const [rows,setRows]=useState<Row[]>([]),[cursor,setCursor]=useState('0'),[loading,setLoading]=useState(false),[error,setError]=useState('');
  const [choice,setChoice]=useState(''),[attempts,setAttempts]=useState<{id:string;state:string}[]>([]),[attempt,setAttempt]=useState('');
  const kind=node.mode==='independent'?'task':'work_item';
  async function load(){
    setLoading(true);setError('');
    try{const page=await core.request<Page>('v2/records?'+new URLSearchParams({limit:'100',cursor}));
      setRows(prev=>[...prev,...page.records.filter(r=>r.project_id===project&&r.kind===kind&&!prev.some(x=>x.id===r.id))]);setCursor(page.has_more?page.cursor:'');
    }catch(e){setError(e instanceof Error?e.message:'记录读取失败。');}finally{setLoading(false);}
  }
  useEffect(()=>{if(kind!=='task'||!choice)return;const c=new AbortController();setAttempts([]);setAttempt('');
    void core.request('v1/task?id='+encodeURIComponent(choice),{signal:c.signal}).then(detail=>{
      if(c.signal.aborted)return;
      if(detail.task?.spec?.work_mode!=='independent'||detail.task?.spec?.execution!=='partner_native')throw Error('此记录不是独立官方端的工作回合。');
      setAttempts(detail.attempts||[]);
    }).catch(e=>{if(!c.signal.aborted)setError(e.message);});
    return ()=>c.abort();
  },[choice,kind]);
  return <details><summary>关联项目已有工作</summary><p>选择已经发生的工作作为后续任务的输入。</p>
    <button type="button" disabled={busy||loading||!cursor} onClick={()=>void load()}>{cursor==='0'?'读取原工作记录':'更多原工作记录'}</button>
    {error&&<p role="alert">{error}</p>}
    <label>原工作<select value={choice} onChange={e=>{setChoice(e.target.value);setError('');setAttempt('');}}>
      <option value="">选择项目记录</option>{rows.map(r=><option key={r.id} value={r.id}>{r.title} · {r.state}</option>)}</select></label>
    {kind==='task'&&<label>原回合<select value={attempt} onChange={e=>setAttempt(e.target.value)}><option value="">选择准确尝试</option>
      {attempts.map((a,i)=><option key={a.id} value={a.id}>第 {i+1} 次 · {a.state} · {a.id.slice(0,8)}</option>)}</select></label>}
    <button type="button" disabled={busy||!choice||kind==='task'&&!attempt}
      onClick={()=>void mutate('attach',{node_id:node.id,...(kind==='task'?{task_id:choice,attempt_id:attempt}:{item_id:choice}),confirm:true})}>关联并沿用原记录</button>
  </details>;
}
