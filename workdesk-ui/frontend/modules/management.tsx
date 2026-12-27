import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { NativeSelect } from '../components/ui/native-select';
import { loadLegacyModule } from '../core/legacy-loader';
import { Button } from '../components/ui/button';
import { Card } from '../components/ui/card';
import { effortNames } from './work-model-picker';

export async function startManagementRequest(text:string) {
  if (!text.trim() || text.length > 12000) throw new Error('管理请求需为 1 至 12,000 字的用户消息。');
  const source = location.href;
  await loadLegacyModule('management');
  if (location.href !== source) return;
  const bridge = (window as Window & {WorkdeskManagement?:{begin(text:string):void}}).WorkdeskManagement;
  if (!bridge) throw new Error('管理功能暂不可用。');
  bridge.begin(text);
}

const names:any={settings:'外观设置',scene:'场景说明',member:'模型与工作配置',skills:'查找与安装 Skill',development:'程序功能修改'};
const providers:Record<string,string>={codex:'ChatGPT',deepseek:'DeepSeek',qwen:'Qwen',claude:'Claude',grok:'Grok',gemini:'Gemini',kimi:'Kimi',glm:'GLM'};
const tierNames:Record<string,string>={fast:'快速',standard:'标准'};
const modelLabel=(value:any)=>[providers[value?.provider]||value?.provider,value?.model].filter(Boolean).join(' · ');
const configurationLabel=(value:any)=>value.kind==='partner_connection'?value.name:`思考 ${effortNames[value.effort]||value.effort} · ${tierNames[value.tier]||value.tier} · 配置 ${value.id.split(':').at(-1).slice(0,8)}`;
const parserKey=(row:any)=>row.id||JSON.stringify([row.selection?.connection_id,String(row.selection?.connection_revision),row.model,row.selection?.effort,row.selection?.tier]);
const states:any={COMPLETED:'已完成',PARSING:'正在解析',WAITING_INPUT:'等待具体条件',NEEDS_RECONCILIATION:'原回合待核对',APPLIED:'已处理',FAILED:'处理失败',CANCELLED:'已取消'};
const effects:any={APPLICATION_APPEARANCE:'应用界面外观',NEW_WORK_ONLY:'该场景以后创建的工作',FUTURE_MEMBER_SELECTIONS:'以后选择该模型配置的工作',DEVELOPMENT_WORK_REGISTERED:'已登记开发工作，尚未修改程序',READ_ONLY_SEARCH:'仅查找，未安装',SELECTED_SCENE_NEW_WORK_ONLY:'所选场景以后创建的工作'};

function ManagementField({ label, compact, children }: { label: string; compact: boolean; children: ReactNode }) {
  return compact ? <label className="wd-settings-row"><span className="wd-settings-copy">{label}</span>
    <span className="wd-settings-value">{children}</span></label> : <label>{label}{children}</label>;
}

export function ManagementForm({ data, draft, busy, pending, error, onField, compact = false }: any) {
  const members = data?.members || [];
  const parserModels=data?.parser_models||[];
  const parser=parserModels.find((row:any)=>row.provider===draft.parser_provider&&parserKey(row)===draft.parser_id);
  const providerName=(id:string)=>data?.partners?.find((row:any)=>row.id===id)?.name||providers[id]||id;
  const targets=draft.kind==='member'?members:data?.scenes;
  const needsTarget = ['scene','skills','member'].includes(draft.kind);
  const target = targets?.find((row:any)=>row.id===draft.target_id);
  const missing = !data ? '正在读取模型和作用范围…' : !parserModels.some((row:any)=>row.available)
    ? '需要一个可用的官方工作端和解析型号。' : !parser?.available ? '请选择处理这条请求的伙伴。'
    : !draft.kind ? '请选择本次请求要调整的内容。'
    : needsTarget && target?.revision==null ? '请选择本次请求的生效目标。'
    : draft.kind==='member'&&target?.management_editable===false ? target.management_reason||'请在账号与模型中调整此伙伴连接。'
    : draft.kind==='settings' && !Number.isInteger(data.settings?.appearance?.revision) ? '请刷新外观设置版本。' : '';
  const Select = compact ? NativeSelect : 'select';
  return <form id="management-request-form">
    <p className="wd-management-request" tabIndex={-1}>{draft.text}</p>
    <details open className={compact?'px-4 py-2':undefined}>
      <summary>{[names[draft.kind]||'管理范围',(target&&draft.kind==='member'?modelLabel(target)+' · '+configurationLabel(target):target?.name)||(needsTarget?'选择对象':''),parser?.available?(parser.label||parser.name||parser.model):'选择解析伙伴',draft.kind==='skills'?(draft.intent==='install'?'安装到场景':'只查找'):''].filter(Boolean).join(' · ')} · 调整</summary>
      <div className={compact ? undefined : 'wd-management-grid'}>
      <ManagementField label="管理内容" compact={compact}><Select name="kind" value={draft.kind} onChange={e=>onField('kind',e.target.value)}>
        <option value="">根据请求判断，或选择内容</option>{Object.entries(names).map(([key,label]:any)=><option key={key} value={key}>{label}</option>)}
      </Select></ManagementField>
      {needsTarget&&<ManagementField label={draft.kind==='member'?'生效配置':'生效目标'} compact={compact}>
        <Select name="target_id" value={draft.target_id} onChange={e=>onField('target_id',e.target.value)}><option value="">选择要调整的对象</option>
          {(targets||[]).map((t:any)=><option key={t.id} value={t.id} disabled={draft.kind==='member'&&t.management_editable===false}>
            {draft.kind==='member'?modelLabel(t)+' · '+configurationLabel(t)+(t.management_editable===false?' · 在伙伴连接中调整':''):t.name}
          </option>)}
        </Select>
      </ManagementField>}
      {draft.kind==='member'&&members.some((m:any)=>m.management_editable===false)&&<a href="#settings/partners">调整伙伴连接</a>}
      {draft.kind==='skills'&&<ManagementField label="本次操作" compact={compact}>
        <Select name="intent" value={draft.intent} onChange={e=>onField('intent',e.target.value)}><option value="inspect">只查找与查看版本</option><option value="install">查找并安装到所选场景</option></Select>
      </ManagementField>}
    </div>
    <ManagementField label="解析伙伴" compact={compact}>
      <Select name="parser_id" value={draft.parser_id||''} onChange={e=>onField('parser_id',e.target.value)}>
        <option value="">选择伙伴和连接</option>
        {parserModels.map((row:any)=><option key={parserKey(row)} value={parserKey(row)} disabled={!row.available}>
          {providerName(row.provider)} · {row.label||row.name||row.model}
        </option>)}
      </Select>
    </ManagementField>
    </details>
    {draft.kind==='skills'&&draft.intent==='install'&&<p className={compact?'wd-settings-empty':'wd-management-note'}>提交后会将符合请求的 Skill 安装到所选场景。</p>}
    {missing&&(!!draft.text.trim()||!data||!parserModels.some((row:any)=>row.available))&&<p className={compact?'wd-settings-empty':'wd-management-note'} role="status">{missing}
      {data&&!parserModels.some((row:any)=>row.available)&&<> <a href="#settings/accounts">账号与模型</a></>}</p>}
    {draft.kind==='member'&&target&&<p className={compact?'wd-settings-empty':'wd-management-note'}>调整 {modelLabel(target)} 的所选配置；{configurationLabel(target)}。不更改其他同型号配置或当前工作。</p>}
    {error&&<p role="alert" className={compact?'wd-settings-error':'wd-management-error'}>{error}</p>}
    {pending&&<div className={compact?'wd-settings-row':undefined} role="status">操作回执待核对
      {!compact&&<code>{pending}</code>} <Button type="button" variant="outline" className={compact?'wd-settings-button':undefined} data-management="receipt" disabled={busy}>{compact?'核对原请求':'核对原命令'}</Button>
    </div>}
    <div className={compact?'wd-settings-actions':'wd-management-actions'}>
      <Button type="submit" disabled={busy||!!pending||!draft.text.trim()||!!missing}>{busy?'正在处理…':'确认并提交请求'}</Button>
      <Button type="button" variant="outline" data-management="discard" disabled={busy||!!pending}>取消</Button>
      <Button type="button" variant="outline" data-management="refresh" disabled={busy}>刷新记录</Button>
      {!compact&&parser?.available&&<a href="#settings/accounts">模型与工作端设置</a>}
    </div>
  </form>;
}

const operations:Record<string,string>={
  'settings.appearance.save':'调整外观','scene.save':'更新预设','resource.member-save':'调整模型配置',
  'development.register':'登记开发工作','skill.search':'查找技能','skill.install':'安装技能',
  'management.restore':'撤回变更',wait:'等待补充'
};
function requestLabel(row:any){
  const subject=row.scope.kind==='member'?modelLabel(row.target):row.target?.name;
  const action=operations[row.proposal?.operation]||operations[row.outcome?.command]||effects[row.effect];
  return [action,subject].filter(Boolean).join(' · ')||'管理请求';
}
export function ManagementPage(props: any) {
  const {data,busy,pending,focusRecord}=props;
  const records=data?.requests||[];
  const recordsRef=useRef<HTMLElement>(null);
  const row=records.find((r:any)=>r.id===focusRecord);
  const hasFocusRecord=!!row;
  const previous=useRef<string|undefined>(undefined);
  const composing=!!props.draft.text&&!focusRecord;
  useEffect(()=>{
    if(!focusRecord){
      if(previous.current){
        const original=[...recordsRef.current?.querySelectorAll<HTMLElement>('[data-record-link]')||[]]
          .find(link=>link.dataset.recordLink===previous.current);
        if(original){original.focus({preventScroll:true});original.scrollIntoView({block:'nearest'});previous.current=undefined;}
      }
      return;
    }
    previous.current=focusRecord;
    const record=Array.from(recordsRef.current?.querySelectorAll<HTMLElement>('[data-management-record]')||[])
      .find(item=>item.dataset.managementRecord===focusRecord);
    record?.scrollIntoView({block:'nearest'});
    record?.focus({preventScroll:true});
  },[focusRecord,hasFocusRecord]);
  return <section className="wd-management" data-react-management>
    <header>{focusRecord?<a href="#management">返回管理记录</a>:<a href="#settings/records">返回数据与记录</a>}<h1>{composing?'确认管理请求':focusRecord?'管理请求详情':'管理记录'}</h1>
      {!props.draft.text&&<Button variant="outline" data-management="refresh" disabled={busy}>刷新记录</Button>}
    </header>
    {composing?<Card className="wd-management-compose"><ManagementForm {...props}/></Card>:<>
      {props.error&&<p role="alert" className="wd-management-error">{props.error}</p>}
      <div className="wd-management-actions">
        {pending&&<Button data-management="receipt" disabled={busy}>核对原命令</Button>}

      </div>
    </>}
    {!composing&&<section ref={recordsRef} aria-label="管理请求">
      {!data?<p role="status">正在读取管理记录…</p>:focusRecord&&!row?<p role="status">找不到这条管理请求。</p>:
        !records.length&&<p className="wd-management-empty">暂无管理记录。</p>}
      {!focusRecord&&records.map((row:any)=><a className="wd-management-brief" key={row.id} data-record-link={row.id}
        href={'#management/'+encodeURIComponent(row.id)}>
        <strong>{names[row.scope.kind]||'管理请求'}</strong>
        <span>{requestLabel(row)}</span>
        <span>{states[row.state]||row.state}</span><time>{new Date(row.created*1000).toLocaleString()}</time>
      </a>)}
      {row&&<Card key={row.id} className="wd-management-record" data-management-record={row.id} tabIndex={-1}>
        <div className="wd-management-record-head"><strong>{names[row.scope.kind]}</strong><span>{states[row.state]||row.state}</span><time>{new Date(row.created*1000).toLocaleString()}</time></div>
        <p className="wd-management-request">{row.text}</p><p>作用范围：{row.scope.kind==='member'?modelLabel(row.target):row.target?.name||names[row.scope.kind]}{row.target?.revision!=null?` · 提交时版本 ${row.target.revision}`:''}</p>
        {row.parser_selection&&<p>解析模型：{modelLabel(row.parser_selection)}</p>}
        {row.proposal&&<p>处理提案：{row.proposal.summary}</p>}{row.reason&&<p role="status">{row.reason}</p>}
        {row.effect&&<p>生效范围：{effects[row.effect]||row.effect}</p>}
        {row.outcome?.matches&&<ul>{row.outcome.matches.map((skill:any)=><li key={skill.name}><strong>{skill.name}</strong> · {skill.description}<small>版本 {skill.commit}</small><a href={skill.url} target="_blank" rel="noopener noreferrer">查看固定来源</a><details><summary>安装内容预览</summary><ul>{skill.files?.map((path:string)=><li key={path}>{path}</li>)}</ul></details><Button variant="outline" data-management="install" data-id={row.id} data-skill={skill.name} data-commit={skill.commit} disabled={busy||!!pending}>安装此版本到所选场景</Button></li>)}</ul>}
        {row.outcome?.matches?.length===0&&<p>在当前公开目录中没有匹配条目。</p>}
        {row.outcome?.preview&&<div className="wd-management-preview"><p>已安装版本：{row.outcome.preview.name} · {row.outcome.preview.origin.commit}</p><a href={row.outcome.preview.origin.url} target="_blank" rel="noopener noreferrer">查看固定来源</a><details><summary>准确文件预览与内容校验</summary><ul>{row.outcome.preview.files.map((f:any)=><li key={f.path}>{f.path} · {f.bytes} 字节<small>{f.sha256}</small></li>)}</ul></details></div>}
        {row.outcome?.href&&<a href={row.outcome.href}>打开已登记的开发工作</a>}
        <div className="wd-management-actions">{['PARSING','NEEDS_RECONCILIATION'].includes(row.state)&&<Button variant="outline" data-management="check" data-id={row.id} data-revision={row.revision} disabled={busy}>核对原回合</Button>}{!['APPLIED','COMPLETED','CANCELLED'].includes(row.state)&&<Button variant="outline" data-management="cancel" data-id={row.id} data-revision={row.revision} disabled={busy}>取消请求</Button>}{row.state==='APPLIED'&&row.outcome?.restore&&row.scope.kind!=='development'&&<Button variant="outline" data-management="restore" data-id={row.id} disabled={busy}>预览撤回请求</Button>}{row.task_id&&<a href={`#work/task/${row.task_id}`}>解析回合记录</a>}</div>
        <details><summary>提案与操作回执</summary><pre>{JSON.stringify({id:row.id,scope:row.scope,target:row.target,parser_selection:row.parser_selection,member_id:row.member_id,selection:row.selection,authorization:row.authorization,proposal:row.proposal,evidence:row.evidence,outcome:row.outcome},null,2)}</pre></details>
      </Card>}
    </section>}
  </section>;
}
