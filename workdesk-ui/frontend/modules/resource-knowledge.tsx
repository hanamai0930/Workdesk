import { useEffect, useRef, useState } from 'react';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import type {ChatRead, Message} from './workspace-chat-data';
import {BookOpen, Plus} from 'lucide-react';
import { Textarea } from '../components/ui/textarea';
import {coreClient} from '../core/client';

type Collection = { id: string; title: string };
type Support = { request<T>(route: string): Promise<T>; command<T>(kind: string, data: object): Promise<T> };
const support = () => (window as Window & { WorkdeskSupport?: Support }).WorkdeskSupport!;
const errorText = (e: unknown) => e instanceof Error ? e.message : '读取知识库失败。';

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
  </div>;
}
