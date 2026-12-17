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
// Keep in sync with workspace_project.offer. Only the final line can select a version.
export const deliverySourceLine=/(?:^|\n)交付来源 [a-f0-9-]{36} @ [a-f0-9]{64}\s*$/;

export function parseWorkspaceMentions(text:string){
  const spans:Mention[]=[],unknown:string[]=[];
  if(!/[@＠]/.test(text))return {providers:[],unknown,spans};
  const names=mentionNames();
  const source=deliverySourceLine.exec(text);
  let code='',next=-1;
  for(const token of text.matchAll(/`+|~{3,}|[@＠]/g)){
    const start=token.index!,marker=token[0];
    if(source&&start>=source.index)break;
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
  let kept='',cursor=0,end=0;
  for(const span of parseWorkspaceMentions(text).spans){
    if(!/^[\s、，,]*$/u.test(text.slice(end,span.start)))break;
    end=span.end;
    if(recipients.includes(span.provider))continue;
    kept+=text.slice(cursor,span.start);
    cursor=span.end;
  }
  return kept+text.slice(cursor);
}

// Only a human address in this channel can be carried forward. An unaddressed
// note, new chapter, or a discussion with peers has no implicit addressee.
export function continuingPartner(previous?:{role:string;mentions?:{provider:string}[];delegation?:{lead:string};flow?:{lead:string};choice_reply?:string}) {
  if(!previous||previous.role!=='user'||(previous.choice_reply&&!previous.flow))return;
  return previous.flow?.lead||previous.delegation?.lead||(previous.mentions?.length===1?previous.mentions[0].provider:undefined);
}

export type Delegation={lead:string;helper:string;optional:boolean;review:boolean};
export const stageLabel:Record<string,string>={
  host:'主持讨论',ask:'受邀讨论',resume:'接手核对',delegate:'委托执行',transfer:'移交负责',rework:'返工',work:'自主执行',
  assign:'分工',execute:'协作执行',integrate:'接手整合',review:'共同核对',deliver:'汇总交付',
};

// Only the opening address changes the audience. Keep all inline references in the body.
export function chatAddresses(text:string,prior?:string,selected:string[]=[],noteOnly=false) {
  const {spans,unknown}=parseWorkspaceMentions(text);
  const prefix:string[]=[];
  let end=0;
  for(const span of spans){
    if(!/^[\s、，,]*$/u.test(text.slice(end,span.start)))break;
    prefix.push(span.provider);
    end=span.end;
  }
  const explicit=[...new Set([...prefix,...selected])];
  const inherited=!explicit.length&&!unknown.length&&!noteOnly?prior:undefined;
  return {explicit,inherited,requested:inherited?[inherited]:explicit};
}

export function delegationLabel(plan:Delegation) {
  const lead=partnerDisplayName(plan.lead),helper=partnerDisplayName(plan.helper);
  return lead+' 分工 → '+(plan.optional?'按需邀请 ':'')+helper+' 执行 → '+lead+' 接手'+
    (plan.review?' → '+helper+' 核对 → '+lead+' 交付':'并交付');
}
