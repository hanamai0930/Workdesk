import {useEffect,useState} from 'react';
import {coreClient as core} from '../core/client';
import type {ResultFile} from './task-file-preview';

type Run={source:string;command:string;state:string;output:string;executed_argv?:string[];exit_code?:number;sha256?:string;reported_sha256?:string;call_id:string;cwd?:string;node_version?:string;python_version?:string};
export type CodeData={baseline:string;baseline_file?:string;baseline_sha256?:string;baseline_candidates?:string[];difference?:string;diff_truncated?:boolean;line_endings?:{before:string;after:string};final_newline?:{before:boolean;after:boolean};code_runs?:Run[]};
export function CodePreview({file,data,start,blocked}:{file:ResultFile;data:CodeData;start?:()=>Promise<string|undefined>;blocked:boolean}){
  const [baseline,setBaseline]=useState(''),[revision,refresh]=useState(0),[evidence,setEvidence]=useState<CodeData>(data);
  const [confirm,setConfirm]=useState(false),[job,setJob]=useState(''),[state,setState]=useState(''),[error,setError]=useState('');
  useEffect(()=>{const ctl=new AbortController();setError('');
    if(!baseline&&!revision){setEvidence(data);return;}
    core.request(file.route+(baseline?'&'+new URLSearchParams({baseline_file:baseline}):''),{signal:ctl.signal}).then(v=>{
      if(ctl.signal.aborted)return;if(v.sha256!==file.sha256)throw Error('成果版本已变化。');setEvidence(v);
    }).catch(e=>{if(!ctl.signal.aborted)setError(e.message);});return()=>ctl.abort();
  },[baseline,revision,data,file.route,file.sha256]);
  useEffect(()=>{if(!job)return;const ctl=new AbortController();let timer:ReturnType<typeof setTimeout>;
    async function poll(){try {const v=await core.request('v2/jobs/'+encodeURIComponent(job),{signal:ctl.signal});
      if(ctl.signal.aborted)return;setState(v.state);
      if(['QUEUED','PENDING','AUTHORIZED','RUNNING','STOP_REQUESTED','STARTING'].includes(v.state))timer=setTimeout(poll,1000);
      else {if(v.error)setError(String(v.error));refresh(r=>r+1);}
    }catch(e){if(!ctl.signal.aborted)setError(e instanceof Error?e.message:'作业状态读取失败。');}}
    void poll();return()=>{ctl.abort();clearTimeout(timer);};
  },[job]);
  return <section className="wd-code-evidence" aria-label="代码差异与运行"><h3>代码差异与运行</h3>
    {!!evidence.baseline_candidates?.length&&<label>比较材料<select value={baseline||evidence.baseline_file||''} onChange={e=>setBaseline(e.target.value)}>
      <option value="">自动匹配</option>{evidence.baseline_candidates.map(n=><option key={n}>{n}</option>)}</select></label>}
    {evidence.baseline_file&&<p>任务开始时的材料 · {evidence.baseline_file} · {evidence.baseline_sha256?.slice(0,12)}</p>}
    {evidence.baseline==='UNCHANGED'?<p>与输入版本一致。</p>:evidence.difference?<><pre aria-label="代码差异">{evidence.difference}</pre>{evidence.diff_truncated&&<p>显示前 200 行差异。</p>}</>:<p>{evidence.difference===''?'逐行内容一致。':'尚无可显示的输入差异。'}</p>}
    {evidence.line_endings&&<p>换行格式 · {evidence.line_endings.before===evidence.line_endings.after?'混合行尾分布已变化':evidence.line_endings.before+' → '+evidence.line_endings.after}</p>}
    {evidence.final_newline&&<p>文件末尾换行 · {evidence.final_newline.after?'已添加':'已移除'}</p>}
    <h4>运行记录</h4>{!evidence.code_runs?.length&&<p>本轮尚无与该脚本关联的运行回执。</p>}
    {evidence.code_runs?.map((r,i)=><details key={r.call_id||i} open={r.call_id===job||undefined}><summary>{r.source} · {r.exit_code!==undefined?'退出码 '+r.exit_code:r.state==='RETURNED'?'工具已返回':r.state}</summary>
      <p>{r.sha256?'已核对脚本版本 '+r.sha256.slice(0,12):r.reported_sha256?'输出报告的脚本摘要匹配 '+r.reported_sha256.slice(0,12):'同轮同名脚本调用，缺少执行时版本摘要。'}</p>
      {r.cwd&&<p>工作目录 · {r.cwd}</p>}{r.node_version&&<p>Node.js {r.node_version}</p>}{r.python_version&&<p>{r.python_version}</p>}<p>{r.source==='computer/1'?'复跑命令':'原生工具命令'}</p><pre>{r.command}</pre>
      {r.executed_argv&&<details><summary>实际启动参数</summary><pre>{JSON.stringify(r.executed_argv,null,2)}</pre></details>}<pre>{r.output}</pre></details>)}
    {start&&<button type="button" disabled={blocked||!!job&&!['COMPLETED','FAILED','STOPPED','CANCELLED'].includes(state)} onClick={()=>setConfirm(true)}>复跑此版脚本</button>}
    {confirm&&<fieldset disabled={blocked}><legend>核对本次运行</legend><p>在此任务的项目目录运行 {/\.cjs$/i.test(file.path)?'Node.js':'Python -I'}，脚本为 {file.path}，版本 {file.sha256.slice(0,12)}。不附加参数。脚本可按当前用户权限访问文件和网络。</p>
      <button type="button" onClick={()=>setConfirm(false)}>取消</button><button type="button" onClick={async()=>{if(!start)return;setConfirm(false);const id=await start();if(id){setJob(id);setState('PENDING');}}}>确认运行</button></fieldset>}
    {job&&<p role="status">复跑作业 {job} · {state}</p>}{error&&<p role="alert">{error}</p>}
  </section>;
}
