import {useEffect,useMemo,useRef,useState} from 'react';
import {coreClient} from '../core/client';
import {takeFirstRead} from '../core/launch';
import type {ChatRead,WorkspaceChat} from './workspace-chat-data';

type Directory=Pick<ChatRead,'projects'|'chats'|'sections'|'directoryPartial'>;
type Options=Pick<ChatRead,'connections'|'partner_profiles'|'chat_api'>;
type Space=Pick<ChatRead,'space'|'records_bytes'>;
type Page={version:string;next?:number|null;chats:WorkspaceChat[];restart?:boolean};
type First=Directory&Page&{unchanged?:boolean;working_chat_ids?:string[]};
const empty:Options={connections:{connections:[],endpoints:[]}};
const errorText=(e:unknown)=>e instanceof Error?e.message:String(e);
async function get<T>(signal:AbortSignal,fields:Record<string,string>){
  const query=new URLSearchParams(fields).toString();
  const early=takeFirstRead(query);
  if(early){
    const value=await early;
    signal.throwIfAborted();
    if(value!==undefined)return value as T;
  }
  return coreClient.request<T>('v1/workspace-chats?'+query,{signal});
}

// Directory, account policy and disk usage have independent lifetimes. A route
// change never cancels the directory or asks for a second copy of it.
export function useWorkspaceCatalog(revision:number){
  const [directory,setDirectory]=useState<Directory>();
  const [working,setWorking]=useState<string[]>([]);
  const [options,setOptions]=useState<Options>();
  const [space,setSpace]=useState<Space>();
  const [directoryError,setDirectoryError]=useState('');
  const [optionsError,setOptionsError]=useState('');
  const [spaceError,setSpaceError]=useState('');
  const version=useRef('');
  useEffect(()=>{
    const ctl=new AbortController(),signal=ctl.signal;
    let timer=0;
    async function load(){
      try{
        const first=await get<First>(signal,{scope:'recent',version:version.current});
        if(signal.aborted)return;
        setDirectoryError('');
        const running=first.working_chat_ids||[];
        setWorking(old=>old.length===running.length&&old.every((id,i)=>running[i]===id)?old:running);
        if(!first.unchanged){
          const {projects,chats,sections}=first;
          const result={projects,chats,sections};
          // Once a complete tree is shown, replace it atomically. In particular
          // a poll must never transiently remove the open chat or steal focus.
          if(!version.current&&first.next!=null)setDirectory({...result,directoryPartial:true});
          let offset=first.next;
          if(offset!=null){
            const all=chats.slice(0,offset);
            while(offset!=null){
              const page:Page=await get<Page>(signal,{scope:'directory',version:first.version,offset:String(offset)});
              if(signal.aborted)return;
              if(page.restart||page.version!==first.version){
                timer=window.setTimeout(load,100);
                return;
              }
              all.push(...page.chats);
              offset=page.next;
            }
            result.chats=Array.from(new Map(all.map(row=>[row.id,row])).values());
          }
          version.current=first.version||'';
          setDirectory(result);
        }
      }catch(error){if(!signal.aborted){setWorking([]);setDirectoryError(errorText(error));}}
      if(!signal.aborted)timer=window.setTimeout(load,2500);
    }
    void load();
    return ()=>{ctl.abort();clearTimeout(timer);};
  },[revision]);
  useEffect(()=>{
    const ctl=new AbortController(),signal=ctl.signal;
    let configTimer=0,spaceTimer=0;
    async function config(){
      let delay=10000;
      try{
        const value=await get<Options>(signal,{scope:'options'});
        if(signal.aborted)return;
        setOptions(value);setOptionsError('');
      }catch(error){delay=2500;if(!signal.aborted)setOptionsError(errorText(error));}
      if(!signal.aborted)configTimer=window.setTimeout(config,delay);
    }
    async function measure(){
      try{
        const value=await get<Space>(signal,{scope:'space-summary'});
        if(signal.aborted)return;
        setSpace(value);setSpaceError('');
      }catch(error){if(!signal.aborted)setSpaceError(errorText(error));}
      if(!signal.aborted)spaceTimer=window.setTimeout(measure,15000);
    }
    void config();
    spaceTimer=window.setTimeout(measure,160);
    return ()=>{ctl.abort();clearTimeout(configTimer);clearTimeout(spaceTimer);};
  },[revision]);
  const projects=useMemo(()=>{
    if(!directory)return [];
    const usage=new Map(space?.space?.projects.map(p=>[p.id,p.folder_bytes]));
    return usage.size?directory.projects.map(p=>usage.has(p.id)?{...p,local_bytes:usage.get(p.id)}:p):directory.projects;
  },[directory?.projects,space]);
  const data=useMemo<ChatRead|undefined>(()=>directory&&({...directory,projects,working_chat_ids:working,...(options||empty),...space}),
    [directory,projects,options,space,working]);
  return {data,setDirectory,optionsReady:!!options,error:directoryError||optionsError||spaceError};
}
