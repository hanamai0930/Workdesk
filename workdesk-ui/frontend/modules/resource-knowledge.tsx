import { useEffect, useRef, useState } from 'react';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import type {ChatRead, Message} from './workspace-chat-data';
import {BookOpen, Plus} from 'lucide-react';
import { Textarea } from '../components/ui/textarea';
import {coreClient} from '../core/client';
import {labelProjects, type ResourceProject as Project} from './resource-project-labels';

type Collection = { id: string; title: string };
type Grant = { project_id: string; revision: number; collection_ids: string[] };
type Citation = { project_id: string; collection_id: string; source_id: string; source_revision: number; locator: string; text_sha256: string };
type Hit = { title: string; excerpt: string; citation: Citation };
type Support = { request<T>(route: string): Promise<T>; command<T>(kind: string, data: object): Promise<T> };
type Coverage = { source_id: string; limits: string[] };
const support = () => (window as Window & { WorkdeskSupport?: Support }).WorkdeskSupport!;
const errorText = (e: unknown) => e instanceof Error ? e.message : '读取知识库失败。';

function ScopedSearch({ project, collections }: { project: string; collections: Collection[] }) {
  const [grant, setGrant] = useState<Grant>();
  const [ids, setIds] = useState<string[]>([]);
  const [query, setQuery] = useState('');
  const [method, setMethod] = useState('keyword');
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState('');
  const [failure, setFailure] = useState('');
  const [hits, setHits] = useState<Hit[]>([]);
  const [limits, setLimits] = useState<Coverage[]>([]);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let active = true;
    setFailure('');
    support().request<{scope: Grant}>('knowledge/scope?' + new URLSearchParams({ project_id: project }))
      .then(({ scope }) => { if (active) { setGrant(scope); setIds(scope.collection_ids); } })
      .catch(e => { if (active) setFailure(errorText(e)); });
    return () => { active = false; };
  }, [project, reload]);

  const authorized = !!grant && ids.length > 0 && ids.every(id => grant.collection_ids.includes(id));
  const changed = grant && (ids.length !== grant.collection_ids.length || !ids.every(id => grant.collection_ids.includes(id)));
  function clearResults() { setHits([]); setNotice(''); setLimits([]); setFailure(''); }
  async function act(operation: string, citation?: Citation) {
    if (pending || !grant) return;
    setPending(true); setFailure(''); setNotice('');
    try {
      const scope = { project_id: project, collection_ids: ids };
      if (operation === 'grant') {
        const result = await support().command<{scope: Grant}>('knowledge.scope-save', { ...scope, revision: grant.revision, confirm: true });
        setGrant(result.scope); setHits([]); setLimits([]); setNotice('项目授权已保存。');
      } else if (operation === 'reindex') {
        const result = await support().command<{rebuilt: string[]; reused: number; limits: Coverage[]}>('knowledge.reindex', scope);
        setHits([]); setLimits(result.limits); setNotice(`已重建 ${result.rebuilt.length} 份资料，沿用 ${result.reused} 份。`);
      } else if (operation === 'search') {
        const result = await support().command<{results: Hit[]; needs_reindex: string[]; limits: Coverage[]}>('knowledge.search',
          { ...scope, method, q: query.trim() });
        setHits(result.results); setLimits(result.limits);
        setNotice(`找到 ${result.results.length} 个引用位置。${result.needs_reindex.length ? '有 ' + result.needs_reindex.length + ' 份资料需重建索引。' : ''}`);
      } else if (citation) {
        const result = await support().request<{state: string}>('knowledge/verify?' + new URLSearchParams({ project_id: project, citation: JSON.stringify(citation) }));
        setNotice(result.state === 'CURRENT' ? '已核对来源版本、位置和文字摘要。' : result.state === 'STALE' ? '来源已变更，请重新检索。' : '该引用已超出项目授权。');
      }
    } catch (e) { setFailure(errorText(e)); }
    finally { setPending(false); }
  }

  return <>
    <form className="wd-knowledge-controls" onSubmit={e => { e.preventDefault(); void act('search'); }}>
      <select aria-label="检索方式" value={method} disabled={pending} onChange={e => { clearResults(); setMethod(e.target.value); }}>
        <option value="keyword">关键词</option><option value="semantic">本地语义</option></select>
      <Input aria-label="检索内容" value={query} maxLength={300} disabled={pending} placeholder="输入检索内容"
        onChange={e => { clearResults(); setQuery(e.target.value); }}/>
      <Button disabled={!authorized || !query.trim() || pending}>检索</Button>
    </form>
    <details open={!authorized || changed}>
      <summary>知识库授权与索引</summary>
    <fieldset disabled={!grant || pending}><legend>可供本项目使用的知识库</legend>
      {collections.map(item => <label key={item.id}><input type="checkbox" checked={ids.includes(item.id)}
        onChange={e => { clearResults(); setIds(e.target.checked ? [...ids, item.id] : ids.filter(id => id !== item.id)); }}/>{item.title}</label>)}
    </fieldset>
    <div className="wd-knowledge-controls">
      <Button type="button" variant="outline" size="sm" disabled={!changed || pending} onClick={() => void act('grant')}>保存项目授权</Button>
      <Button type="button" variant="outline" size="sm" disabled={!authorized || pending} onClick={() => void act('reindex')}>重建所选索引</Button>
    </div>
    </details>
    {notice && <p role="status">{notice}</p>}
    {failure && <div role="alert">{failure} <Button type="button" variant="outline" size="sm" onClick={() => { clearResults(); setGrant(undefined); setReload(v => v+1); }}>重新读取授权</Button></div>}
    {limits.length > 0 && <details><summary>部分资料的索引范围有限（{limits.length}）</summary><ul>{limits.map(item =>
      <li key={item.source_id}><a href={'#resources/item/' + encodeURIComponent(item.source_id)}>查看资料</a> · {item.limits.join(' ')}</li>)}</ul></details>}
    {hits.length > 0 && <ol>{hits.map(hit => <li key={hit.citation.source_id + '/' + hit.citation.locator} data-knowledge-source={hit.citation.source_id}>
      <a href={'#resources/item/' + encodeURIComponent(hit.citation.source_id)}>{hit.title}</a> · {hit.citation.locator} · 版本 {hit.citation.source_revision}
      <p>{hit.excerpt}</p><div className="wd-knowledge-controls"><Button type="button" variant="outline" size="sm" disabled={pending} onClick={() => void act('verify', hit.citation)}>核对引用</Button>
      <a href={'#resources/memory?' + new URLSearchParams({ project_id: project, citation: JSON.stringify(hit.citation) })}>用于记忆或接续</a></div>
    </li>)}</ol>}
  </>;
}

export function ResourceKnowledge({ collections }: { collections: Collection[] }) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [project, setProject] = useState('');
  const [filter, setFilter] = useState('');
  const [failure, setFailure] = useState('');
  const [opened,setOpened]=useState(false),[loaded,setLoaded]=useState(false);
  useEffect(() => {
    if(!opened)return;
    const ctl=new AbortController(),{signal}=ctl;
    async function loadProjects() {
      if(!coreClient.identity())await coreClient.loadIdentity(signal);
      if(signal.aborted)return;
      const available: Project[] = [];
      let cursor = '';
      do {
        const page = await coreClient.request<{projects: Project[]; has_more: boolean; cursor?: string | number}>(
          'v2/projects?' + new URLSearchParams({ limit: '100', cursor: cursor || '0' }),{signal});
        if(signal.aborted)return;
        available.push(...page.projects);
        cursor = page.has_more && page.cursor ? String(page.cursor) : '';
      } while (cursor);
      setProjects(labelProjects(available));setLoaded(true);
      const preferred=new URLSearchParams(location.hash.split('?')[1]).get('project_id');
      setProject(available.find(row=>row.id===preferred)?.id||available[0]?.id||'');
    }
    void loadProjects().catch(e=>{if(!signal.aborted)setFailure(errorText(e));});
    return ()=>ctl.abort();
  },[opened]);
  const visible=projects.filter(row=>row.name.toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase()));
  return <details className="wd-knowledge-access" onToggle={event=>{if(event.currentTarget.open)setOpened(true);}}>
    <summary>项目授权与知识检索</summary>
    <section aria-label="项目知识检索" className="wd-resource-knowledge">
      {failure && <p role="alert">{failure}</p>}
      {!failure&&!project&&<p role="status">{loaded?'暂无可关联的项目。':'正在读取项目…'}</p>}
      {project&&<details className="wd-knowledge-projects">
        <summary>检索项目　{projects.find(p=>p.id===project)?.name}</summary>
        <Input type="search" aria-label="搜索项目" placeholder="搜索项目" value={filter} onChange={e=>setFilter(e.target.value)}/>
        <div>{visible.map(row=><button type="button" key={row.id} aria-pressed={row.id===project}
          onClick={event=>{event.currentTarget.closest('details')!.open=false;setProject(row.id);setFilter('');}}>{row.name}</button>)}
          {!visible.length&&<p>未找到项目</p>}</div>
      </details>}
      {project && <ScopedSearch key={project} project={project} collections={collections}/>}
    </section>
  </details>;
}

type Source = {kind:'memory';id:string;project_id:string;revision:number} |
  {kind:'message';chat_id:string;channel:string;message_id:string;revision:number;text_sha256:string;start?:number;end?:number};
type Brief = {id:string; title:string; body:string; revision:number; project_id:string; private_partner?:string; state?:string};
type Entry = {id:string;title:string;tags?:string[];collection_id?:string|null;note?:string;kind:string};
export const knowledgeTag=(item:Entry)=>item.kind==='page'&&item.tags?.find(tag=>tag==='专业知识'||tag==='长期共识')||'参考资料';
export const writeHref=(collection_id='')=>'#resources/knowledge?'+new URLSearchParams({record:'1',collection_id});

// Window-local only. Revalidate the exact source before looking up an unfinished entry.
type KnowledgeDraft = {category:string;target:string;direction:string;title:string;body:string};
const pendingKnowledge = new Map<string,KnowledgeDraft>();

// Reopening a draft from history can bypass the button on the original message.
// Offsets into a question never grant permission to reuse part of its answer.
function checkMessageScope(messages:Message[],message:Message,start:number,end:number,selected:boolean){
  const question=message.role==='assistant'&&!message.memory_privacy
    ?(message.source?.in_reply_to?messages.find(row=>row.id===message.source?.in_reply_to)
      :messages.slice(0,messages.indexOf(message)).reverse().find(row=>row.role==='user')):undefined;
  for(const source of [message,question]){
    if(!source)continue;
    if(source.privacy_review==='pending'||source.memory_privacy?.pending)
      throw Error('伙伴还在确认这条消息的共享范围，请稍后从原会话重新选择。');
    if(!source.memory_privacy&&!source.privacy_floor)continue;
    const spans=source.memory_privacy?.spans;
    if(source===message&&selected&&!source.privacy_floor&&spans?.length&&
      spans.every(span=>span.end<=start||span.start>=end))continue;
    throw Error('所选原文含受限内容，无法收录到知识库。请重新选择可共享的部分。');
  }
}

export function KnowledgeEditor({route,collections,onSaved}:{route:string;collections:Collection[];onSaved:()=>void}) {
  const params=new URLSearchParams(route.split('?')[1]);
  const [draft,setDraft]=useState<KnowledgeDraft>({category:'专业知识',target:'',direction:'',title:'',body:''});
  const {category,target,direction,title,body}=draft;
  const [restored,setRestored]=useState(false);
  const [key,setKey]=useState('');
  const mounted=useRef(false);
  const missingTarget=!!target&&!collections.some(row=>row.id===target);
  function update(fields:Partial<KnowledgeDraft>){
    if(!key||lock.current)return;
    const next={...draft,...fields};
    pendingKnowledge.set(key,next);
    setDraft(next);
  }
  const [origin,setOrigin]=useState<Source>();
  const [error,setError]=useState(''), [busy,setBusy]=useState(false);
  const [ready,setReady]=useState(false);
  const lock=useRef(false);
  const source=params.has('memory_id')||params.has('message_id');
  const back=target?'#resources/knowledge/'+encodeURIComponent(target):'#resources/knowledge';
  useEffect(()=>{
    const ctl=new AbortController();
    async function load(){
      mounted.current=true;
      const q=new URLSearchParams(route.split('?')[1]);
      q.sort();
      const initial:KnowledgeDraft={category:'专业知识',target:q.get('collection_id')||'',direction:'',title:'',body:''};
      let verified:Source|undefined;
      if(q.has('memory_id')){
        const id=q.get('memory_id')!,project_id=q.get('project_id')||'',rev=q.get('memory_revision')||'';
        const {memory:m,history_only}=await coreClient.request<{memory:Brief;history_only?:boolean}>(
          'v2/memories?'+new URLSearchParams({scope:'project',project_id,id,revision:rev,shared_only:'1'}),{signal:ctl.signal});
        if(ctl.signal.aborted)return;
        if(m.private_partner)throw Error('私密记忆不能收录到知识库。');
        if(history_only||(m.state&&m.state!=='ACTIVE')||!project_id||m.id!==id||m.revision!==Number(rev)||m.project_id!==project_id)throw Error('此条记忆已变更，请从当前记忆重新选择。');
        verified={kind:'memory',id,project_id,revision:m.revision};
        initial.title=[...m.title].slice(0,160).join('');
        initial.body=m.body;
        initial.category='长期共识';
      }else if(q.has('message_id')){
        const chat_id=q.get('chat_id')||'',channel=q.get('channel')||'';
        const data=await coreClient.request<ChatRead>('v1/workspace-chats?'+new URLSearchParams({id:chat_id,channel,scope:'room'}),{signal:ctl.signal});
        if(ctl.signal.aborted)return;
        const messages=data.room?.messages||[];
        const m=messages.find(row=>row.id===q.get('message_id'));
        if(!m||!m.text_sha256||m.revision!==Number(q.get('revision'))||!['user','assistant'].includes(m.role))throw Error('此条消息已变更，请重新选择。');
        const selected=q.has('start')||q.has('end');
        const points=[...m.text];
        const start=selected?Number(q.get('start')):0,end=selected?Number(q.get('end')):points.length;
        if(selected&&(!q.get('start')||!q.get('end')||q.get('text_sha256')!==m.text_sha256||
          !Number.isInteger(start)||!Number.isInteger(end)||start<0||end<=start||end>points.length))
          throw Error('所选范围已失效，请从原会话重新选择。');
        checkMessageScope(messages,m,start,end,selected);
        verified={kind:'message',chat_id,channel,message_id:m.id,revision:m.revision,text_sha256:m.text_sha256,
          ...(selected?{start,end}:{})};
        initial.body=points.slice(start,end).join('');
        initial.category=m.role==='user'?'长期共识':'专业知识';
      }
      if(ctl.signal.aborted)return;
      const instance=coreClient.identity();
      const draftKey=JSON.stringify([instance?.instance_id,instance?.data_root,q.toString(),verified]);
      const saved=pendingKnowledge.get(draftKey);
      setKey(draftKey);setDraft(saved||initial);setRestored(!!saved);
      setOrigin(verified);setReady(true);
    }
    void load().catch(e=>{if(!ctl.signal.aborted)setError(errorText(e));});
    return ()=>{mounted.current=false;ctl.abort();};
  },[route]);
  return <form className="wd-knowledge-editor" onSubmit={async event=>{
    event.preventDefault();
    if(lock.current||!ready||missingTarget||(source&&!origin))return;
    lock.current=true;setBusy(true);setError('');
    const current=location.hash;
    try{
      const result=await support().command<{item:Entry}>('knowledge.capture',{
        category,title:title.trim(),body:body.trim(),...(target?{collection_id:target}:{direction:direction.trim()}),
        ...(!source&&!body.trim()?{title_only:true}:{}),
        ...(origin?{source:origin}:{}),
      });
      if(pendingKnowledge.get(key)===draft)pendingKnowledge.delete(key);
      if(!mounted.current||current!==location.hash)return;
      onSaved();
      location.hash='#resources/item/'+encodeURIComponent(result.item.id)+'?'+new URLSearchParams({from:'#resources/knowledge/'+result.item.collection_id});
    }catch(e){setError(errorText(e));}finally{lock.current=false;setBusy(false);}
  }}>
    <fieldset disabled={busy||!ready}>
      <legend>{source?'整理后收录':'新增知识标题'}</legend>
      {ready&&<p role="status">{restored?'已恢复未收录的草稿。':''}草稿仅保留在本窗口，取消、刷新或关闭后清除。</p>}
      <div className="wd-resource-filter">{['专业知识','长期共识'].map(label=><button type="button" key={label}
        aria-pressed={category===label} onClick={()=>update({category:label})}>{label}</button>)}</div>
      <label>所属方向<select value={target} onChange={e=>update({target:e.target.value})}>
        <option value="">新建方向</option>{missingTarget&&<option disabled value={target}>原方向已不可用</option>}
        {collections.map(c=><option key={c.id} value={c.id}>{c.title}</option>)}
      </select></label>
      {missingTarget&&<p role="alert">请重新选择所属方向。</p>}
      {!target&&<label>方向名称<Input required value={direction} maxLength={160} placeholder="例如 电磁学算法、科研写作" onChange={e=>update({direction:e.target.value})}/></label>}
      <label>标题<Input required maxLength={160} value={title} placeholder="例如 PO、MOM" onChange={e=>update({title:e.target.value})}/></label>
      <label>{!source?'概述（可选）':category==='专业知识'?'方法与适用条件':'共识与适用范围'}
        <Textarea required={!!source} rows={source?8:4} placeholder={source?'':'保存后可在这个标题下新增多条内容。'} value={body} maxLength={262144} onChange={e=>update({body:e.target.value})}/></label>
      {origin&&<p>来源将关联到{origin.kind==='memory'?'这条项目记忆':'原会话消息'}。请只保留以后还会用到的内容。</p>}
    </fieldset>
    {error&&<p role="alert">{error}</p>}
    <div><Button disabled={busy||!ready||missingTarget||!title.trim()||(!!source&&!body.trim())||(!target&&!direction.trim())} type="submit">保存到知识库</Button>
      <Button variant="ghost" type="button" disabled={busy} onClick={()=>{if(key)pendingKnowledge.delete(key);location.hash=back;}}>取消</Button></div>
  </form>;
}

export function KnowledgeHome({collections,items,query,onCreate}:{collections:Collection[];items:Entry[];query:string;onCreate:()=>void}){
  const term=query.trim().toLocaleLowerCase();
  const selected=items.filter(row=>row.collection_id);
  const topics=collections.filter(c=>!term||c.title.toLocaleLowerCase().includes(term)||selected.some(row=>row.collection_id===c.id));
  const entries=selected.filter(row=>term||knowledgeTag(row)!=='参考资料');
  const counts=new Map<string,number>();
  for(const row of selected)counts.set(row.collection_id!,1+(counts.get(row.collection_id!)||0));
  return <div className="wd-knowledge-home">
    <div className="wd-knowledge-section"><h2>知识方向</h2><Button size="sm" variant="ghost" onClick={onCreate}><Plus/>新建方向</Button></div>
    <div className="wd-knowledge-topics">
      {topics.map(c=><a key={c.id} href={'#resources/knowledge/'+encodeURIComponent(c.id)}>
        <BookOpen size={18}/><strong>{c.title}</strong>{!term&&<small>{counts.get(c.id)||0} 条</small>}</a>)}
    </div>
    {!collections.length&&<p>按研究领域或材料类型建立第一个方向。</p>}
    {term&&!topics.length&&!entries.length&&<p>没有匹配的方向或条目。</p>}
    {!!entries.length&&<><div className="wd-knowledge-section"><h2>{term?'匹配条目':'最近更新'}</h2></div>
      {(term?entries:entries.slice(0,8)).map(row=><a className="wd-knowledge-entry" key={row.id} href={'#resources/item/'+encodeURIComponent(row.id)+'?'+new URLSearchParams({from:'#resources/knowledge'})}>
        <span>{knowledgeTag(row)}</span><strong>{row.title}</strong><small>{collections.find(c=>c.id===row.collection_id)?.title}</small></a>)}</>}
    {collections.length>0&&<ResourceKnowledge collections={collections}/>}
  </div>;
}
