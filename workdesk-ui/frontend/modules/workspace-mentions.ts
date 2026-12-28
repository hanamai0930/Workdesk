import {partnerAliases,partnerDisplayName,partnerIds,partnerName} from '../lib/partner-labels.ts';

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
  const names=new Map(reserved),widths=new Map<string,number>();
  for(const id of partnerIds)for(const raw of partnerAliases(id)){
    const alias=fold(raw);
    if(!alias||alias.includes('@')||reserved.has(alias))continue;
    // A conflicting nickname must never notify two partners or arbitrarily pick one.
    names.set(alias,names.has(alias)&&names.get(alias)!==id?'':id);
    if(alias.length!==raw.length)widths.set(alias,raw.length);
  }
  return {names,widths};
}

type Mention={provider:string;start:number;end:number};
const before=/[\s\p{Script=Han}，。？！、；：（）【】《》“”‘’,:;!?]/u;
const after=/^[\s@＠\p{Script=Han}，。？！、；：（）【】《》“”‘’,:;!?…]/u;
// Keep in sync with workspace_project.offer. Only the final line can select a version.
export const deliverySourceLine=/(?:^|\n)交付来源 [a-f0-9-]{36} @ [a-f0-9]{64}\s*$/;

// Both the composer and the delivery parser ignore quotes in code, escaped
// markers and the machine-readable line appended to a delivery.
function* plainMarkers(text:string,commands=false){
  const source=deliverySourceLine.exec(text);
  let code='';
  for(const token of text.matchAll(commands?/`+|~{3,}|[@＠/／#＃~～〜]/g:/`+|~{3,}|[@＠]/g)){
    const start=token.index!,marker=token[0];
    if(source&&start>=source.index)break;
    if(code){
      if(marker===code||code.length>=3&&marker.startsWith(code))code='';
      continue;
    }
    if(text[start-1]==='\\')continue;
    if(marker[0]==='`'||marker[0]==='~'&&marker.length>=3){code=marker;continue;}
    yield start;
  }
}

export function parseWorkspaceMentions(text:string){
  const spans:Mention[]=[],unknown:string[]=[];
  if(!/[@＠]/.test(text))return {providers:[],unknown,spans};
  const {names,widths}=mentionNames();
  // Selection offsets are measured in the original string. Compatibility
  // normalization can expand a nickname (e.g. Ⅲ into III).
  const candidates=[...names].flatMap(([key,provider])=>{
    const size=widths.get(key);
    return (size?[size,key.length]:[key.length]).map(length=>({key,provider,length}));
  }).sort((a,b)=>b.length-a.length);
  let next=-1;
  for(const start of plainMarkers(text)){
    const marker=text[start];
    if(start!==next&&start>0&&!before.test(text[start-1]))continue;
    const index=start+1;
    if(!text[index]||/\s/.test(text[index])){unknown.push(marker);continue;}
    if(/[@＠]/.test(text[index]))continue;
    const match=candidates.find(({key,length})=>index+length<=text.length&&fold(text.slice(index,index+length))===key);
    const end=index+(match?.length||0);
    const rest=text.slice(end);
    if(match?.provider&&(!rest||after.test(rest)||/^\.(?:$|\s)/.test(rest))){
      spans.push({provider:match.provider,start,end});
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

// Insert a nickname only when the send path will resolve it to the same
// provider. Official names stay searchable after a rename.
function partnerSuggestions(query:string,installed:readonly string[]){
  const {names:owners}=mentionNames();
  // Narrow suggestions only. Parsing must still recognize a missing recipient.
  const matches=partnerIds.filter(id=>installed.includes(id)).flatMap(provider=>{
    const display=partnerDisplayName(provider),official=partnerName(provider);
    const aliases=partnerAliases(provider);
    const names=[...aliases,official,provider,...(alternateNames[provider]||[])];
    const rank=(name:string)=>{
      const key=fold(name);
      if(key===query)return 0;
      if(key.startsWith(query))return 1;
      return query.length>=2&&key.includes(query)?2:3;
    };
    const best=Math.min(...names.map(rank));
    if(best===3)return [];
    const match=names.find(n=>rank(n)===best)!;
    const useAlias=aliases.includes(match)&&owners.get(fold(match))===provider;
    const score=best*2+Number(!useAlias&&match!==official);
    return [{provider,display:useAlias?match:display,official,match,insert:useAlias?match:official,score}];
  });
  // Keep short prefixes focused on visible names (e.g. G for Gemini/GLM/Grok).
  const direct=matches.some(m=>m.score<=2);
  return matches.filter(m=>!direct||m.score<=2).sort((a,b)=>a.score-b.score);
}

export function workspaceCompletion(text:string,caret:number,skills=true,chats=true,installed:readonly string[]=partnerIds){
  if(caret<=0||caret>text.length)return;
  const tail=text.slice(Math.max(0,caret-128),caret);
  const offset=Math.max(...Array.from('@＠/／#＃~～〜',c=>tail.lastIndexOf(c)));
  if(offset<0)return;
  const start=caret-tail.length+offset;
  const query=fold(tail.slice(offset+1));
  const marker=fold(text[start]),command=marker!=='@';
  if(command&&(marker==='#'?!chats:!skills))return;
  const skill=marker==='/'?/^(?:skill|技能)(?:[ :]+([^\s/:]*))?$/u.exec(query):null;
  if(command&&!skill&&(/^[\s.\d]|[\s/:\\#~〜`]/u.test(query)||/^[\/\\#＃~～〜]/.test(text.slice(caret))))return;
  if(!command&&(/^\s|[\r\n\t]/u.test(query)||/^(?:\.\w|\(|\/(?!skill\b|技能))/.test(text.slice(caret))))return;
  const left=text.slice(0,start);
  const boundary=command?/\s/:before;
  if(left&&!boundary.test(left.at(-1)!)&&parseWorkspaceMentions(left).spans.at(-1)?.end!==start)return;
  let found=false;
  for(const marker of plainMarkers(text,command)){
    if(marker>=start){found=marker===start;break;}
  }
  if(!found)return;
  if(marker==='#')return {kind:'chat' as const,start,caret,query};
  if(command&&marker!=='/')return {kind:'prompt' as const,start,caret,query};
  if(command){
    const prefix=!skill&&('skill'.startsWith(query)||'技能'.startsWith(query));
    return {kind:prefix?'command' as const:'skill' as const,start,caret,query:skill?skill[1]||'':query};
  }
  const partners=partnerSuggestions(query,installed);
  if(!partners.length)return;
  const opening=/^[\s、，,]*$/u.test(retainWorkspaceMentions(left,[]));
  return {kind:'partner' as const,start,caret,query,partners,opening};
}

// Replace the fragment at the cursor, preserving existing prose on either
// side. If the cursor is in the middle of a complete name, consume its tail.
export function completeFragment(text:string,range:{start:number;caret:number},token:string,match?:string){
  const {start,caret}=range;
  let end=caret;
  if(caret<text.length&&token.startsWith('@')){
    const existing=parseWorkspaceMentions(text).spans.find(span=>span.start===start);
    if(existing)end=Math.max(end,existing.end);
  }
  if(match&&end===caret&&caret<text.length){
    const suffix=/^[\p{L}\p{N}_+-]+/u.exec(text.slice(caret))?.[0]||'';
    if(suffix&&fold(match).startsWith(fold(text.slice(start+1,caret)+suffix)))end+=suffix.length;
  }
  const left=text.slice(0,start);
  let right=text.slice(end);
  if(!token&&(!left||/\s$/.test(left)))right=right.replace(/^[ \t　]/,'');
  const space=left&&!/[\s，、,：:（【“‘]$/u.test(left)?' ':'';
  const before=left+space+token;
  const separator=token&&!/^[\s，。、？！；：,;:!?]/u.test(right)?' ':'';
  const value=before+separator+right;
  const position=before.length+separator.length+Number(!!token&&/^[ \t　]/.test(right));
  return {value,position};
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
