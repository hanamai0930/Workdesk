import {useEffect,useState} from 'react';
import {coreClient as core} from '../core/client';

export function LiveReference({hash}:{hash:string}){
 const [body,setBody]=useState(''),[refresh,R]=useState(0),[error,E]=useState('');
 useEffect(()=>{let current=true;
 async function load(){
  const [kind,id]=hash.startsWith('#work/task/')?['task',hash.slice(11)]:['chat',hash.slice(6)];
  const row=await core.request<{text:string}>('v1/conversation?'+new URLSearchParams({kind,id:decodeURIComponent(id)}));
  const content=row.text;
  if(current){setBody(content||'原记录当前没有可读正文。');E('');}
 }
 load().catch(e=>{if(current)E(String(e));});return ()=>{current=false;};},[hash,refresh]);
 return <><button onClick={()=>R(n=>n+1)}>刷新原记录</button><pre>{error||body}</pre></>;
}
