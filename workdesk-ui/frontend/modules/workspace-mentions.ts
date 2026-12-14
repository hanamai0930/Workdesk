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

// Only a human address in this channel can be carried forward. An unaddressed
// note, new chapter, or a discussion with peers has no implicit addressee.
export function continuingPartner(previous?:{role:string;mentions?:{provider:string}[];delegation?:{lead:string};choice_reply?:string}) {
  if(!previous||previous.role!=='user'||previous.choice_reply)return;
  return previous.delegation?.lead||(previous.mentions?.length===1?previous.mentions[0].provider:undefined);
}

export type Delegation={lead:string;helper:string;optional:boolean;review:boolean};
export const stageLabel:Record<string,string>={
  assign:'分工',execute:'协作执行',integrate:'接手整合',review:'共同核对',deliver:'汇总交付',
};

// Only the human's composer can authorize a second native connection. Quoted examples,
// questions, opinions and an assistant's @mention must never start a delegation.
export function proposedDelegation(text:string,channel:string,selected:string[]):Delegation|undefined {
  const raw=fold(text.trim()).replace(/\s+/g,'');
  if(!raw||/[?？「」『』“”"'`]|(?:举例|比如|假设|示例语句|举个例|假如|如果不是|如果我|翻译|转述|改写这句|这句话|讨论一下|讨论怎么|怎么分工|如何分工|是否分工|不要|别执行|别找|别请|别叫|无需|不必|不应该|不可以|暂缓|不要动手|能不能|有没有|可以吗|是否|能否|要不要|建议吗|会不会|想问|先聊|先讨论|只讨论|仅讨论|只想|只说|不执行|不派|不找|别让|不要让|暂不|暂时不|请勿|不用|先别|先不|不需要|不要派|别派|禁止|等我|等确认|还没|不想|取消|停止|不让|没让|再说|怎么做)|(?:吗|呢|如何|怎么样)[。！!]*$/.test(raw))return;
  const mentioned=parseWorkspaceMentions(text);
  if(mentioned.unknown.length)return;
  const group=channel==='group';
  if(group&&selected.length!==2)return;
  const clean=raw;
  const identified=mentionNames().filter(([name,provider])=>name.length>0&&provider&&
    (group?selected.includes(provider):provider!==channel));
  const requested=new Set<string>();
  let optional=false;
  for(const match of clean.matchAll(/(?:让|找|请|安排|委托|交给|叫|派给|邀请|通知|派|交由|指派|分给)@?/g)){
    const prefix=clean.slice(0,match.index);
    if(prefix&&!/(?:[,。;!:]|请你|请|你|再|并|也|就|先|然后|接着|负责|安排|需要|必要时|帮我|可以|按需|酌情|需要时|需要的话)$/.test(prefix))continue;
    const rest=clean.slice(match.index!+match[0].length);
    const person=identified.find(([name])=>rest.startsWith(name));
    if(!person)continue;
    const tail=rest.slice(person[0].length);
    if(!/^(?:(?:来|去|先|负责|帮忙|协助|参与|一起|独立|帮你|帮我|做一下|直接|开始|实际|进行|把|按|接手|配合|处理|完成|开发|复核|核对|执行|编写|写|做|验证|实现|检查|测试|跑|审阅|分析|整理|修改|看|算)|$|[,。;!])/.test(tail))continue;
    if(/(?:不要|不必|别|不用|不|先别|无需|禁止)(?:再|去|你|请你)?(?:让|找|请|委托|交给|派|安排|叫|通知)@?$/.test(clean.slice(0,match.index!+match[0].length)))return;
    requested.add(person[1]);
    optional=/(?:有需要|需要时|必要时|需要的话|如有必要|酌情|视情况|按需|有必要|如果需要|可以找|可找|自行决定)/.test(clean);
  }
  if(requested.size>1)return;
  const review=/(?:共同|一起|双方|相互|互相|你们|两人|联合|最后再|最终再|交叉)(?:再|进行|完成|最终|独立)*(?:核对|复核|验证|对拍|校验|比对)|交叉验证|对拍结果/.test(clean);
  const joint=group&&/(?:分工|分一下工|分下工|分配任务|共同完成|协作完成|合作完成|各自完成|互相配合|分别开始|分头)/.test(clean)&&
    /(?:开始|编写|写|开发|实现|制作|执行|验证|提交|完成|交付|动手|核对|处理|生成)/.test(clean);
  if(!joint&&!requested.size)return;
  const helper=[...requested][0]||selected[1];
  const lead=group?selected.find(id=>id!==helper):channel;
  if(!lead||lead===helper||mentioned.providers.some(id=>id!==helper&&id!==lead))return;
  return {lead,helper,optional,review};
}

export function delegationLabel(plan:Delegation) {
  const lead=partnerDisplayName(plan.lead),helper=partnerDisplayName(plan.helper);
  return lead+' 分工 → '+(plan.optional?'按需邀请 ':'')+helper+' 执行 → '+lead+' 接手'+
    (plan.review?' → '+helper+' 核对 → '+lead+' 交付':'并交付');
}
