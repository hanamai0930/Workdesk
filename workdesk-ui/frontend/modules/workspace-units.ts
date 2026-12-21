import {quoteKey,type CapturedQuote,type WorkspaceChat} from './workspace-chat-data';
import {capabilityKey,type WorkspaceMethod} from './workspace-methods';

// Only the native textarea text and the original versioned selections are sent.
// These offsets live in the draft so two panes and parked drafts stay independent.
type Word={kind:'word';start:number;end:number;value:string};
type Tag={kind:'skill'|'prompt'|'chat';key:string;at:number;name?:string};
export type ComposerUnit=Word|Tag;
type Selection={text:string;quotes:CapturedQuote[];method?:WorkspaceMethod;units?:ComposerUnit[]};
export type ComposerEdit={caret?:number;word?:string;presetName?:string};

export function matchingChats(chats:WorkspaceChat[],project:string|null,query:string){
  return chats.filter(chat=>chat.project_id===project&&!chat.archived&&chat.title.normalize('NFKC').toLowerCase().includes(query))
    .sort((a,b)=>b.updated-a.updated);
}

function tags({quotes,method}:Selection){
  const result=new Map<string,Tag['kind']>();
  for(const quote of quotes)result.set(quoteKey(quote),'chat');
  for(const item of method?.capabilities||[])if(item.kind==='skill')result.set(capabilityKey(item),'skill');
  if(method?.preset)result.set(JSON.stringify([method.preset.id,method.preset.revision]),'prompt');
  return result;
}

// Edits outside a completed word move it with its surrounding prose. Replacing
// it invalidates only that span. Use the caret to disambiguate repeated text.
export function composerUnits(old:Selection,next:Selection,edit:ComposerEdit):ComposerUnit[]|undefined{
  const {text}=next;
  if(!old.units?.length&&!edit.word&&!next.quotes.length&&!next.method)return;
  const change=text.length-old.text.length;
  const at=Math.max(0,Math.min(edit.caret??text.length,text.length));
  let left=0,right=old.text.length;
  if(old.text===text)left=right;
  else{
    const limit=Math.min(at,at-change,old.text.length);
    while(left<limit&&old.text[left]===text[left])left++;
    while(right>left&&right+change>left&&old.text[right-1]===text[right+change-1])right--;
  }
  const remaining=tags(next),units:ComposerUnit[]=[];
  for(const unit of old.units||[]){
    if(unit.kind==='word'){
      const start=unit.end<=left?unit.start:unit.start>=right?unit.start+change:-1;
      if(start<0||!text.startsWith(unit.value,start))continue;
      units.push({...unit,start,end:start+unit.value.length});
    }else if(remaining.delete(unit.key)){
      units.push({...unit,at:unit.at<=left?unit.at:unit.at>=right?unit.at+change:left});
    }
  }
  if(edit.word){
    const start=text.lastIndexOf(edit.word,at-edit.word.length);
    if(start>=0)units.push({kind:'word',start,end:start+edit.word.length,value:edit.word});
  }
  for(const [key,kind] of remaining)units.push({kind,key,at,...(kind==='prompt'?{name:edit.presetName}:{})});
  return units.length?units:undefined;
}

export function wordAt(units:ComposerUnit[]|undefined,text:string,position:number){
  return units?.find((u):u is Word=>u.kind==='word'&&u.start<position&&position<=u.end&&text.startsWith(u.value,u.start));
}

export function removeTag({method,quotes}:Selection,tag:Tag){
  if(tag.kind==='chat')return {quotes:quotes.filter(q=>quoteKey(q)!==tag.key)};
  const preset=tag.kind==='prompt'?undefined:method?.preset;
  const capabilities=method?.capabilities?.filter(s=>capabilityKey(s)!==tag.key);
  return {method:preset||capabilities?.length?{...(preset?{preset}:{}),...(capabilities?.length?{capabilities}:{})}:undefined};
}

// A tag occupies a boundary in the text. Backspace removes the most recently
// chosen item there first. A word also owns its one horizontal separator.
export function deleteUnit(entry:Selection,start:number,end:number,backward:boolean){
  const {text,units=[]}=entry;
  if(start===end){
    for(let i=units.length-1;i>=0;i--){
      const unit=units[i];
      if(unit.kind!=='word'){
        if(unit.at===start)return {patch:removeTag(entry,unit),caret:start};
        continue;
      }
      if(!text.startsWith(unit.value,unit.start))continue;
      const tail=unit.end+Number(/[ \t　]/.test(text.charAt(unit.end)));
      if(backward?unit.start<start&&start<=tail:unit.start<=start&&start<unit.end){
        return {patch:{text:text.slice(0,unit.start)+text.slice(tail)},caret:unit.start};
      }
    }
    return;
  }
  let touched=false;
  for(const unit of units){
    if(unit.kind==='word'&&unit.start<end&&unit.end>start&&text.startsWith(unit.value,unit.start)){
      start=Math.min(start,unit.start);end=Math.max(end,unit.end);touched=true;
      if(end===unit.end&&/[ \t　]/.test(text.charAt(end)))end++;
    }
  }
  if(touched)return {patch:{text:text.slice(0,start)+text.slice(end)},caret:start};
}
