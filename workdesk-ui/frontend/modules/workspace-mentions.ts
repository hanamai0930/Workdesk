import {partnerDisplayName,partnerIds,partnerName} from '../lib/partner-labels.ts';

// Keep the names reserved by desktop_preferences separate from user aliases.
const alternateNames:Record<string,string[]> = {
  codex:['gpt','openai'],deepseek:['深度求索'],claude:['克劳德','anthropic'],
  kimi:['月之暗面'],qwen:['通义','千问'],gemini:['双子'],glm:['智谱'],grok:['xai'],
};
const fold=(value:string)=>value.normalize('NFKC').toLowerCase();
function mentionNames(){
  const reserved=new Map<string,string>();
  for(const id of partnerIds){
    for(const name of [id,partnerName(id),...(alternateNames[id]||[])])reserved.set(fold(name),id);
  }
  const names=new Map(reserved);
  for(const id of partnerIds){
    const alias=fold(partnerDisplayName(id));
    if(!alias||alias.includes('@')||reserved.has(alias))continue;
    // A conflicting nickname must never notify two partners or arbitrarily pick one.
    names.set(alias,names.has(alias)?'':id);
  }
  return [...names].sort(([a],[b])=>b.length-a.length);
}

type Mention={provider:string;start:number;end:number};
const before=/[\s\p{Script=Han}，。？！、；：（）【】《》“”‘’,:;!?]/u;
const after=/^[\s@＠\p{Script=Han}，。？！、；：（）【】《》“”‘’,:;!?…]/u;

export function parseWorkspaceMentions(text:string){
  const spans:Mention[]=[],unknown:string[]=[];
  if(!/[@＠]/.test(text))return {providers:[],unknown,spans};
  const names=mentionNames();
  let code='',next=-1;
  for(const token of text.matchAll(/`+|~{3,}|[@＠]/g)){
    const start=token.index!,marker=token[0];
    if(code){
      if(marker===code||code.length>=3&&marker.startsWith(code))code='';
      continue;
    }
    if(text[start-1]==='\\')continue;
    if(marker[0]==='`'||marker[0]==='~'){code=marker;continue;}
    if(start!==next&&start>0&&!before.test(text[start-1]))continue;
    const index=start+1;
    if(!text[index]||/\s/.test(text[index])){unknown.push(marker);continue;}
    if(/[@＠]/.test(text[index]))continue;
    const match=names.find(([name])=>fold(text.slice(index,index+name.length))===name);
    const end=index+(match?.[0].length||0);
    const rest=text.slice(end);
    if(match?.[1]&&(!rest||after.test(rest)||/^\.(?:$|\s)/.test(rest))){
      spans.push({provider:match[1],start,end});
      next=end;
      continue;
    }
    // Avoid surfacing addresses, paths, dotted code and decorators as misspellings.
    const word=/^[\p{L}\p{N}_-]+/u.exec(text.slice(index))?.[0]||'';
    next=index+word.length;
    if(word&&!/^(?:[/(]|\.\w)/.test(text.slice(next)))unknown.push(marker+word);
  }
  return {providers:[...new Set(spans.map(s=>s.provider))],unknown,spans};
}

export function retainWorkspaceMentions(text:string,recipients:string[]){
  let kept='',cursor=0;
  for(const span of parseWorkspaceMentions(text).spans){
    if(recipients.includes(span.provider))continue;
    kept+=text.slice(cursor,span.start);
    cursor=span.end;
  }
  return kept+text.slice(cursor);
}
