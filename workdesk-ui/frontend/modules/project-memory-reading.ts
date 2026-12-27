import {partnerDisplayName} from '../lib/partner-labels';

export type Citation = {project_id:string;collection_id:string;source_id:string;source_revision:number;locator:string;text_sha256:string};
export type Source = {
  citation?:Citation;kind:string;id?:string;revision?:number;title?:string;href?:string;version?:Record<string,string>;
  room_id?:string;partner_id?:string;text_sha256?:string;role?:string;quote?:string;at?:number;
  unavailable?:boolean;excerpt?:string;segment?:string;
};
export type MemoryLink={kind:string;id:string};
export type Memory = {
  id:string;annotation?:'supplement'|'correction';supersedes?:string;revision:number;project_id?:string;title:string;body:string;state:string;area:string;
  sources?:Source[];record_type?:string;formation?:string;links?:MemoryLink[];condition?:string;lifecycle?:string;
  source_quote?:string;updated?:number;category?:Category;author?:string;private_partner?:string;retained?:boolean;
  occurred?:number;status?:string;detail?:string;faded?:boolean;subject?:string;topic_id?:string;applies_to?:string;reason?:string;
};
type Topic = {kind:string;title:string;summary:string;when:string;details:string[];ids:string[];updated:number};
export type Catalog = {memories:Memory[];history_count?:number;topics?:Topic[];materials?:string[]};
export const categories = {
  profile:'个人资料',preference:'个人偏好',topic:'长期话题',project:'项目记忆',experience:'经验记忆',recent:'近期事项',
};
export type Category = keyof typeof categories;
export const groupNames = {...categories,legacy:'既有记录'};
export const statuses:Record<string,string> = {
  pending:'待办',done:'已完成',reference:'仅供回顾',idea:'备选想法',decided:'已决定',tried:'已尝试',verified:'已验证',
};
export const authorName=(id?:string)=>id==='user'?'你':id?partnerDisplayName(id):'';
export const readerName=(id?:string)=>id?'仅你和 '+partnerDisplayName(id)+' 可读':'本机伙伴共享';

export type Filters={category:string;term:string;area:string;status:string;retained:boolean;privateOnly:boolean};
export const noFilters:Filters={category:'',term:'',area:'',status:'',retained:false,privateOnly:false};
type Association={partner:string;roomId:string;dialogue:string};
type Reading={title:string;summary:string;when:string;details:string[];entries:Memory[]};
type Group=keyof typeof groupNames;

function matches(row:Memory,filters:Filters,scope:Association,projects:Map<string,string>) {
  const {term,area,status,retained,privateOnly}=filters;
  if(area&&row.area!==area||status&&row.status!==status||retained&&!row.retained||privateOnly&&!row.private_partner)return false;
  const {partner,roomId,dialogue}=scope;
  if(partner&&row.private_partner&&row.private_partner!==partner)return false;
  const linked=(kind:string,id:string)=>row.links?.some(link=>link.kind===kind&&link.id===id);
  if(partner&&![row.author,row.applies_to,row.private_partner].includes(partner)&&!linked('partner',partner)&&
    !row.sources?.some(ref=>ref.partner_id===partner))return false;
  const room=roomId||dialogue;
  if(room&&!linked('room',room)&&!linked('dialogue',room)&&!row.sources?.some(ref=>ref.room_id===room))return false;
  if(!term)return true;
  return [row.title,row.body,row.detail,row.condition,row.subject,projects.get(row.project_id||''),
    authorName(row.author),authorName(row.applies_to),authorName(row.private_partner)].some(text=>text?.toLowerCase().includes(term));
}

// Only read from the user's authorized catalog. A browsing filter never
// changes the partner's recall policy, and search text stays in this view.
export function readingList(catalog:Catalog,filters:Filters,scope:Association,projects:Map<string,string>){
  const normalized={...filters,term:filters.term.trim().toLowerCase()};
  const rows=catalog.memories.filter(row=>matches(row,normalized,scope,projects));
  const grouped=new Map<Group,Reading[]>();
  const insert=(group:Group,reading:Reading)=>{
    if(!grouped.has(group))grouped.set(group,[]);
    grouped.get(group)!.push(reading);
  };
  const legacy=new Map<string,Memory>();
  const duplicates=new Map<string,Reading>();
  for(const row of rows) {
    if(!row.category||!Object.hasOwn(categories,row.category)){
      legacy.set(row.id,row);
      continue;
    }
    const item={title:row.title,summary:row.body,when:row.condition||'',details:[],entries:[row]};
    if(row.category==='topic'){
      const key=JSON.stringify([row.project_id,row.private_partner,row.topic_id,row.title,row.body,row.condition,row.status,row.detail]);
      const existing=duplicates.get(key);
      if(existing){existing.entries.push(row);continue;}
      duplicates.set(key,item);
    }
    insert(row.category,item);
  }
  // Older subject groups carry a reading summary. A filtered-out contributor
  // must never reappear in the group's text. An old “topic” did not opt into
  // ongoing collection, so keep it distinct from user-opened long-term topics.
  const raw=new Set(catalog.materials);
  for(const topic of catalog.topics||[]) {
    const entries=topic.ids.flatMap(id=>legacy.get(id)??[]);
    if(!entries.length||entries.some(row=>raw.has(row.id)))continue;
    const group=topic.kind==='profile'||topic.kind==='preference'?topic.kind:
      entries[0].project_id?'project':'legacy';
    for(const row of entries)legacy.delete(row.id);
    if(entries.length===topic.ids.length&&entries.every(row=>row.private_partner===entries[0].private_partner)){
      insert(group,{...topic,entries});
    }else{
      for(const row of entries)insert(group,{title:row.title,summary:row.body,when:row.condition||'',details:[],entries:[row]});
    }
  }
  const groups=(Object.keys(groupNames) as Group[]).flatMap(kind=>{
    const items=grouped.get(kind);
    return items?.length&&(!filters.category||kind===filters.category)?[{kind,name:groupNames[kind],items}]:[];
  });
  return {rows,groups,materials:filters.category?[]:[...legacy.values()]};
}
