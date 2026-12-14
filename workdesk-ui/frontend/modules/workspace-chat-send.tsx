import {useEffect, useState, type Dispatch, type SetStateAction} from 'react';
import {CoreRequestError} from '../core/client';
import type {Message,Room} from './workspace-chat-data';

// Work and Chat share a revision. Only the completion of an already visible
// Work turn can be incorporated during a switch without changing the Chat
// draft's targets. Other changes still require a fresh look before sending.
export function revisionForChatSend(before:Room,current?:Room) {
  if(current?.id===before.id){
    if(current.revision===before.revision)return before.revision;
    const prior=new Map(before.messages.map(m=>[m.id,m]));
    const added=current.messages.filter(m=>!prior.has(m.id));
    if(added.length>0&&added.length===current.revision-before.revision&&
       current.messages.length===before.messages.length+added.length&&
       current.messages.every(m=>{
         const old=prior.get(m.id);
         if(old)return m.revision===old.revision&&m.text_sha256===old.text_sha256;
         return m.role==='assistant'&&m.location?.side==='work'&&
           before.replies?.some(reply=>reply.status==='running'&&reply.message_id===m.source?.in_reply_to&&
             reply.member.provider===m.member?.provider);
       }))return current.revision;
  }
  throw Error('聊天内容已变化，请核对后再发送。草稿已保留。');
}

type Submission<D> = {
  id:string; room:string; destination:string; draft:D; messageId?:string;
  phase:'sending'|'recorded'|'unknown'|'failed'|'saved';
};

// A local preview is not part of the transcript. Neither text equality nor
// a room revision is proof that the server has recorded this command.
export function useChatSend<D extends {text:string}>(
  room:string, messages:Message[], drafts:Record<string,D>,
  setDrafts:Dispatch<SetStateAction<Record<string,D>>>, empty:D,
) {
  const [entries,setEntries]=useState<Submission<D>[]>([]);
  const here=entries.filter(item=>item.room===room);
  const observed=(item:Submission<D>)=>messages.some(message=>message.role==='user'&&
    (message.command_id===item.id||message.id===item.messageId));
  const visible=here.filter(item=>!observed(item)&&drafts[item.destination]!==item.draft);
  const sending=here.some(item=>item.phase==='sending');
  const syncing=visible.some(item=>item.phase==='recorded');

  useEffect(()=>{
    const keep=entries.filter(item=>!(
      item.phase==='recorded'&&item.room===room&&observed(item)||
      item.phase==='failed'&&drafts[item.destination]===item.draft
    ));
    if(keep.length<entries.length)setEntries(current=>current===entries?keep:current);
  },[entries,room,messages,drafts]);

  function begin(destination:string,draft:D) {
    const id=crypto.randomUUID();
    setEntries(previous=>[...previous,{id,room,destination,draft,phase:'sending'}]);
    setDrafts(previous=>previous[destination]===draft?{...previous,[destination]:empty}:previous);
    return id;
  }
  function reject(id:string,error:unknown,destination:string,draft:D,restoreHere:boolean) {
    const unknown=error instanceof CoreRequestError&&error.unknown;
    setEntries(previous=>previous.map(item=>item.id===id?{...item,phase:unknown?'unknown':'failed'}:item));
    // Never offer an uncertain submission for replay. A rejection restores
    // the original complete draft only if the next one is still untouched.
    if(!unknown&&restoreHere)setDrafts(previous=>previous[destination]===empty?{...previous,[destination]:draft}:previous);
  }
  function recorded(id:string,messageId?:string,targetRoom=room) {
    setEntries(previous=>previous.map(item=>item.id===id?{...item,room:targetRoom,messageId,phase:'recorded'}:item));
  }
  function transfer(destination:string,target:string,targetRoom:string) {
    setDrafts(previous=>{
      const next=previous[destination];
      if(!next||next===empty||previous[target]&&previous[target]!==empty)return previous;
      return {...previous,[target]:next,[destination]:empty};
    });
    setEntries(previous=>previous.map(item=>item.room===room&&item.destination===destination?
      {...item,room:targetRoom,destination:target}:item));
  }
  function restore(item:Submission<D>) {
    const current=drafts[item.destination]||empty;
    setDrafts(previous=>({...previous,[item.destination]:item.draft}));
    setEntries(previous=>current===empty?previous.filter(value=>value.id!==item.id):
      previous.map(value=>value.id===item.id?{...value,draft:current,phase:'saved'}:value));
  }
  const cards=visible.map(item=>{
    const recoverable=item.phase==='failed'||item.phase==='saved';
    const status={sending:'正在发送…',recorded:'已发送，正在同步…',unknown:'回执待核对',failed:'未发送',saved:'保留的草稿'}[item.phase];
    return <article key={item.id} className="msg mine" data-chat-submission={item.phase}>
      <div className="body">
        <div className="meta"><b>我</b><span role="status">{status}</span></div>
        <p className="wd-chat-message-text">{item.draft.text.trim()}</p>
        {recoverable&&<button className="chip" type="button" disabled={sending} onClick={()=>restore(item)}>
          {drafts[item.destination]&&drafts[item.destination]!==empty?'与当前草稿交换':'恢复草稿'}
        </button>}
      </div>
    </article>;
  });
  return {sending,syncing,cards,begin,reject,recorded,transfer};
}
