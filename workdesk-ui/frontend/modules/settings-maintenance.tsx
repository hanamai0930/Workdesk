import { useEffect, useState } from 'react';
import { coreClient as core } from '../core/client';
import { Button } from '../components/ui/button';

function downloadJson(value: unknown, name: string) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], {type: 'application/json'}));
  const link = document.createElement('a');
  link.href = url; link.download = name; link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function message(error: unknown) { return error instanceof Error ? error.message : '读取失败，请刷新核对。'; }

type Plan = { enabled: boolean; days: number; revision: number; state: string; next_at: number; command_id?: string; backup_id?: string };
const states: Record<string,string> = {OFF:'已关闭',SCHEDULED:'已安排',RUNNING:'正在备份',READY:'备份可用',FAILED:'未完成，请核对运行和存储空间',BLOCKED:'实例忙或版本需核对',UNKNOWN:'原操作待核对，计划已暂停'};

export function BackupPlanPanel() {
  const [plan, setPlan] = useState<Plan>();
  const [busy, setBusy] = useState(false);
  const [info, setInfo] = useState('');
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const request = new AbortController();
    core.request<Plan>('v2/backup-plan',{signal:request.signal}).then(value => {if(!request.signal.aborted)setPlan(value);})
      .catch(e=>{if(!request.signal.aborted)setInfo(message(e));});
    return ()=>request.abort();
  },[refresh]);
  async function change(value: string) {
    if(!plan || busy)return;
    setBusy(true);setInfo('');
    try { await core.command('maintenance.backup-plan',{enabled:value!=='off',days:value==='off'?plan.days:Number(value),revision:plan.revision}); }
    catch(e){setInfo(message(e));}
    finally{setBusy(false);setRefresh(n=>n+1);}
  }
  return <div className="wd-settings-block">
    <label>备份周期 <select aria-label="自动备份周期" disabled={!plan || busy || plan.state==='RUNNING'}
      value={plan?.enabled?String(plan.days):'off'} onChange={e=>void change(e.target.value)}>
      <option value="off">关闭</option><option value="1">每 24 小时</option><option value="7">每 7 天</option>
    </select></label>

    <details><summary>备份范围与时间</summary><p>在空闲时备份资料库记录、任务材料和成果。外部项目原目录、账号凭据和运行组件需单独保管。服务关闭期间错过的备份合并执行。</p></details>
    {plan && <p>{states[plan.state] ?? '待核对'}{plan.next_at>0 && ' · 下次 '+new Date(plan.next_at*1000).toLocaleString()}</p>}
    {plan?.command_id && <details><summary>最近备份操作</summary><code>{plan.command_id}</code> · <a href="#control/receipts">查询回执</a></details>}
    <Button variant="outline" disabled={busy} onClick={()=>setRefresh(n=>n+1)}>刷新备份状态</Button>
    {info && <p role="status">{info}</p>}
  </div>;
}

type Diagnostic = {format:string;observed_at:string;engine:string;control_protocol:number;storage_schema:string;implementation:string;pending_tool_jobs:number;backup_state:string};
export function DiagnosticExport() {
  const [report,setReport]=useState<Diagnostic>();
  const [info,setInfo]=useState('');
  async function inspect() {
    setInfo('');
    try{setReport(await core.request<Diagnostic>('v2/diagnostic-summary'));}
    catch(e){setReport(undefined);setInfo(message(e));}
  }
  return <div className="wd-settings-block"><p>诊断摘要包含版本、采集时间、协议、备份状态和待处理作业数。</p>
    <Button variant="outline" onClick={()=>void inspect()}>预览诊断摘要</Button>
    {report && <><dl className="wd-diagnostic-values">
      <dt>采集时间</dt><dd>{new Date(report.observed_at).toLocaleString()}</dd>
      <dt>服务版本</dt><dd>{report.engine} · 协议 {report.control_protocol} · 数据版本 {report.storage_schema}</dd>
      <dt>待处理作业</dt><dd>{report.pending_tool_jobs}</dd>
      <dt>备份状态</dt><dd>{states[report.backup_state] || report.backup_state}</dd>
    </dl><details><summary>查看完整诊断数据</summary><pre>{JSON.stringify(report,null,2)}</pre></details>
      <p>{report.pending_tool_jobs>0?'先在运行与恢复核对原作业，再重试需空闲的操作。':'若操作结果未知，可用原命令号查询回执。'} <a href="#settings/operations">运行与恢复</a></p>
      <Button variant="outline" onClick={()=>downloadJson(report,'workdesk-diagnostics.json')}>保存当前摘要</Button></>}
    {info && <p role="status">{info}</p>}
  </div>;
}

const keys=['launch','close','opener','notifications','connectionNoticeSeconds'] as const;
type Preferences=Record<string,unknown>;
const bridge=()=> (window as Window & {WorkdeskSettingsPreferences?:{reload():Promise<Preferences>;save(k:string,v:unknown):Promise<Preferences>}}).WorkdeskSettingsPreferences;
const portable=(snapshot:Preferences)=>Object.fromEntries(keys.map(k=>[k,snapshot[k]]));
async function readPreferences(){
  const service=bridge();if(!service)throw Error('偏好服务未就绪。');
  const current=await service.reload();if(current.recovery)throw Error('请先在常规设置中恢复偏好。');
  return portable(current);
}
export function PortablePreferences() {
  const [pending,setPending]=useState<{format:string;values:Preferences;expected:Preferences}>();
  const [info,setInfo]=useState('');
  const [busy,setBusy]=useState(false);
  async function review(file?:File){
    setPending(undefined);setInfo('');
    if(!file)return;
    if(file.size>4096)throw Error('偏好文件最多 4 KiB。');
    const value=JSON.parse(await file.text());
    if(value?.format!=='workdesk-preferences/1' || Object.keys(value).sort().join(',')!=='format,values' || !value.values ||
      Object.keys(value.values).sort().join(',')!==[...keys].sort().join(','))throw Error('文件格式或偏好范围不符。');
    setPending({...value,expected:await readPreferences()});
  }
  async function act(fn:()=>Promise<void>){setBusy(true);setInfo('');try{await fn();}catch(e){setInfo(message(e));}finally{setBusy(false);}}
  return <div className="wd-settings-block"><h3>迁移通用偏好</h3><p>包括启动页、窗口关闭方式、文件打开方式和通知。账号、权限与文件路径需在本机设置。</p>
    <Button variant="outline" disabled={busy} onClick={()=>void act(async()=>downloadJson({format:'workdesk-preferences/1',values:await readPreferences()},'workdesk-preferences.json'))}>导出通用偏好</Button>
    <label> 预览偏好文件 <input type="file" disabled={busy} accept=".json" onChange={e=>{const file=e.target.files?.[0];e.target.value='';void act(()=>review(file));}}/></label>
    {pending && <><details open><summary>即将应用的偏好</summary><pre>{JSON.stringify(pending.values,null,2)}</pre></details><Button disabled={busy} onClick={()=>void act(async()=>{
      const service=bridge();if(!service)throw Error('偏好服务未就绪。');await service.save('portable',pending);setPending(undefined);setInfo('通用偏好已应用。');
    })}>应用以上偏好</Button> <Button variant="outline" disabled={busy} onClick={()=>setPending(undefined)}>取消</Button></>}
    {info && <p role="status">{info}</p>}
  </div>;
}
