import {useState, type ReactNode} from 'react';
import {coreClient} from '../core/client';
import type {Memory} from './project-memory-reading';

// Only turn local drive paths into actions. Keep quoted paths with spaces intact.
const paths = /(?<![a-zA-Z0-9_:/\\])(?:["“‘'\x60]([a-zA-Z]:[\\/][^\r\n\t"”’'\x60<>|?*:]+)["”’'\x60]|([a-zA-Z]:[\\/](?:[^\s,;!，。！？；：、）】》」』”’\x60"'<>|?*:)\]]| (?=[a-zA-Z0-9_-]+[\\/]))+))/g;
const internal = /^(?:[a-f0-9]{24,}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;
function pathName(path:string) {
  const parts=path.split(/[\\/]/).slice(1).filter(value=>value&&!internal.test(value));
  const leaf=parts.pop()||'本地文件夹';
  const parent=parts.reverse().find(s=>!/^v?\d+(?:\.\d+)+$/i.test(s));
  if (/^reference[s]?$/i.test(leaf)) return parent?parent+' · 参考资料':'参考资料';
  return parent&&/^v?\d+(?:\.\d+)+$/i.test(leaf)?parent+' '+leaf:leaf;
}

function Location({path,memory}:{path:string;memory:Memory}) {
  const [details,setDetails]=useState(false);
  const [error,setError]=useState('');
  async function locate() {
    setError('');
    const ref={source:'memory',id:memory.id,revision:memory.revision,path};
    try {
      await coreClient.request('workspace-file-action',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({action:'locate-memory',ref})});
    } catch(e) {
      setError(e instanceof Error?e.message:'位置不可用。'); setDetails(true);
    }
  }
  return <><button type="button" className="wd-memory-location" title={'打开或定位，右键查看路径\n'+path}
    onClick={()=>void locate()} onContextMenu={event=>{event.preventDefault();setDetails(v=>!v);}}>
    {pathName(path)}</button>
    {details&&<span className="wd-memory-location-detail">{error&&<span role="alert">{error} </span>}
      <code>{path}</code> <button type="button" onClick={()=>setDetails(false)}>收起</button></span>}</>;
}

export function memoryText(text:string,entries:Memory[]=[]) {
  let start=0;
  const out:ReactNode[]=[];
  for(const match of text.matchAll(paths)) {
    const path=match[1]||match[2].replace(/\.$/,'');
    const source=entries.find(row=>[row.title,row.body,row.detail,row.condition,row.reason].some(value=>value?.includes(path)));
    out.push(text.slice(start,match.index));
    out.push(source?<Location key={match.index+path} path={path} memory={source}/>:<span key={match.index} title={path}>{pathName(path)}</span>);
    start=match.index+match[0].length-(match[2]?.endsWith('.')?1:0);
  }
  return start?[...out,text.slice(start)]:text;
}
