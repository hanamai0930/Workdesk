import {useEffect,useRef,useState} from 'react';
import {coreClient as core} from '../core/client';

export type Citation={project_id:string;collection_id:string;source_id:string;source_revision:number;locator:string;text_sha256:string};
export type Source={title:string;text:string;citation:Citation};
type Hit={title:string;excerpt:string;citation:Citation};
type Publication={doi:string;title:string;authors:string[];year:number|null;url:string;type:string};
type PublicChoice={record:Publication;query:string};
export type SourceChoices={local:Hit[];public:PublicChoice[];bib?:Bib[]};
export const emptySources:SourceChoices={local:[],public:[]};
export const sourceNote=(v:SourceChoices)=>publicNote(v.public)+(v.bib?.length?'\n\n用户导入的本地书目（BibTeX 元数据）\n'+v.bib.map(b=>b.key+' · '+[b.fields.title,b.fields.author,b.fields.year,b.fields.doi].filter(Boolean).join(' · ')).join('\n'):'');
const publicNote=(rows:PublicChoice[])=>rows.length?'\n\n公开书目（Crossref，仅书目元数据）\n'+rows.map(({query,record:r})=>'检索词：'+query+' · '+r.title+' · '+r.authors.join('、')+' · '+(r.year||'年份未知')+' · https://doi.org/'+r.doi).join('\n'):'';
const key=(c:Citation)=>JSON.stringify([c.project_id,c.source_id,c.source_revision,c.locator,c.text_sha256]);
const lookup=(route:string,params:Record<string,string>)=>route+'?'+new URLSearchParams(params);
type Bib={key:string;type:string;fields:Record<string,string>;missing?:string[]};

export function WorkSources({project,choices,onChange,disabled,triggerRef}:{triggerRef?:React.RefObject<HTMLButtonElement|null>;project:string;choices:SourceChoices;onChange:(v:SourceChoices)=>void;disabled?:boolean}){
  const dlg=useRef<HTMLDialogElement>(null),[open,setOpen]=useState(false);
  const [query,setQuery]=useState(''),[hits,setHits]=useState<Hit[]>([]),[pubs,setPubs]=useState<PublicChoice[]>([]);
  const [record,setRecord]=useState<PublicChoice>(),[working,setWorking]=useState(false),[notice,setNotice]=useState('');
  const [bib,setBib]=useState(''),[entries,setEntries]=useState<Bib[]>([]);
  const [collections,setCollections]=useState<{id:string;title:string}[]>([]),[ids,setIds]=useState<string[]>([]);
  useEffect(()=>{if(!open||!project)return;const ctl=new AbortController();
    Promise.all([core.request('v1/knowledge/scope?'+new URLSearchParams({project_id:project}),{signal:ctl.signal}),
      core.request('v1/resource-space',{signal:ctl.signal})]).then(([grant,catalog])=>{
        if(!ctl.signal.aborted){
          const allowed:string[]=grant.scope.collection_ids;
          setIds(allowed);
          setCollections(allowed.map(id=>{
            const row=catalog.collections.find((x:{id:string})=>x.id===id);
            return {id,title:row?.display_title||row?.title||'知识方向已不可用'};
          }));
        }
      }).catch(e=>{if(!ctl.signal.aborted)setNotice(e.message);});return()=>ctl.abort();
  },[open,project]);
  async function act(fn:()=>Promise<void>){if(working)return;setWorking(true);setNotice('');try{await fn();}catch(e){setNotice(e instanceof Error?e.message:'读取失败。');}finally{setWorking(false);}}
  async function searchLocal(){
    const args=new URLSearchParams({project_id:project,q:query.trim(),method:'keyword'});ids.forEach(id=>args.append('collection_id',id));
    setHits([]);const value=await core.request('v1/knowledge/search?'+args);setHits(value.results);
    setNotice('找到 '+value.results.length+' 个引用位置。'+(value.needs_reindex?.length?'部分资料需重建索引。':''));
  }
  async function searchPublic(){
    const term=query.trim();setPubs([]);setRecord(undefined);const v=await core.request(lookup('v1/research/publications',{query:term}));
    setPubs(v.records.map((r:Publication)=>({record:r,query:term})));setNotice('找到 '+v.records.length+' 条公开书目。');
  }
  async function exportRecords(records:Bib[]){
    const v=await core.command('knowledge.bibtex-export',{entries:records.map(({key,type,fields})=>({key,type,fields}))});
    setBib(v.receipt.text);setEntries(records);if(bibPanel.current)bibPanel.current.open=true;setNotice('已导出至 BibTeX 文本框。');
  }
  function exportPublic(r:Publication){
    const fields:Record<string,string>={title:r.title,doi:r.doi,url:r.url};
    if(r.authors.length)fields.author=r.authors.join(' and ');
    if(r.year)fields.year=String(r.year);
    const entry={key:'doi_'+r.doi.replace(/[^A-Za-z0-9._:-]/g,'_'),type:r.type==='journal-article'?'article':'misc',fields};
    return exportRecords([entry]);
  }
  const bibPanel=useRef<HTMLDetailsElement>(null);
  const count=choices.local.length+choices.public.length+(choices.bib?.length||0);
  return <><button ref={triggerRef} data-wb-source-trigger={triggerRef?true:undefined} hidden={!!triggerRef} style={triggerRef?{display:'none'}:undefined} type="button" className="wk-chip" disabled={disabled} onClick={()=>{dlg.current?.showModal();setOpen(true);}}>科研来源{count?' · '+count:''}</button>
    <dialog ref={dlg} className="wd-sources-dialog" aria-label="科研来源" onClose={()=>setOpen(false)}>
      <header><h2>科研来源</h2><button type="button" onClick={()=>dlg.current?.close()}>完成</button></header>
      <fieldset disabled={working||disabled}>
      <label>检索内容<input value={query} maxLength={300} onChange={e=>{setQuery(e.target.value);setHits([]);setPubs([]);setRecord(undefined);}}/></label>
      {collections.length>0&&<details><summary>项目资料集合（已选 {ids.length}）</summary>{collections.map(c=><label key={c.id}><input type="checkbox" checked={ids.includes(c.id)} onChange={e=>{setIds(e.target.checked?[...ids,c.id]:ids.filter(id=>id!==c.id));setHits([]);}}/>{c.title}</label>)}</details>}
      <button type="button" disabled={!query.trim()||!ids.length||!project} onClick={()=>void act(searchLocal)}>检索项目资料</button>
      <button type="button" disabled={!query.trim()} onClick={()=>void act(searchPublic)}>检索公开书目</button>
      {!project&&<p>选择工作项目后可检索项目资料。</p>}{project&&open&&!collections.length&&<p>项目资料集合可在资料空间授权。</p>}
      {hits.map(h=><article key={key(h.citation)}><strong>{h.title}</strong> · {h.citation.locator}<p>{h.excerpt}</p>
        <button type="button" disabled={choices.local.some(e=>key(e.citation)===key(h.citation))} onClick={()=>onChange({...choices,local:[...choices.local,h]})}>选入本轮</button></article>)}
      {pubs.map(p=><article key={p.record.doi}><strong>{p.record.title}</strong><p>{p.record.authors.join('、')} · {p.record.year} · {p.record.doi}</p>
        <button type="button" onClick={()=>void act(async()=>{const v=await core.request(lookup('v1/research/publications',{doi:p.record.doi}));const exact=v.records.find((r:Publication)=>r.doi.toLowerCase()===p.record.doi.toLowerCase());if(!exact)throw Error('此 DOI 没有匹配书目。');setRecord({record:exact,query:p.query});})}>打开书目</button></article>)}
      {record&&<article aria-label="书目元数据"><h3>{record.record.title}</h3><p>Crossref · 书目元数据 · {record.record.type}</p><p>{record.record.authors.join('、')} · {record.record.year}</p>
        <a href={'https://doi.org/'+record.record.doi} target="_blank" rel="noreferrer">{record.record.doi}</a>{' '}
        <button type="button" disabled={choices.public.some(p=>p.record.doi===record.record.doi)} onClick={()=>onChange({...choices,public:[...choices.public,record]})}>选入本轮</button> <button type="button" onClick={()=>void act(()=>exportPublic(record.record))}>导出此书目为 BibTeX</button></article>}
      {!!count&&<section><h3>本轮来源</h3>{choices.local.map((h,i)=><p key={key(h.citation)}>S{i+1} · {h.title} · {h.citation.locator} <button type="button" onClick={()=>onChange({...choices,local:choices.local.filter(s=>s!==h)})}>移除</button></p>)}
        {choices.public.map(p=><p key={p.record.doi}>{p.record.title} <button type="button" onClick={()=>void act(()=>exportPublic(p.record))}>导出为 BibTeX</button> <button type="button" onClick={()=>onChange({...choices,public:choices.public.filter(s=>s!==p)})}>移除</button></p>)}{choices.bib?.map(b=><p key={b.key}>本地书目 · {b.key} · {b.fields.title} <button type="button" onClick={()=>onChange({...choices,bib:choices.bib?.filter(s=>s!==b)})}>移除</button></p>)}</section>}
      <details ref={bibPanel}><summary>BibTeX 导入与导出</summary><label>BibTeX 文本<textarea rows={5} value={bib} onChange={e=>{setBib(e.target.value);setEntries([]);}}/></label>
        <button type="button" disabled={!bib.trim()} onClick={()=>void act(async()=>{const v=await core.command('knowledge.bibtex-import',{text:bib});setEntries(v.receipt.entries);setNotice('已导入 '+v.receipt.entries.length+' 条书目。');})}>导入 BibTeX</button>
        {entries.map((e,i)=><p key={i}>{e.key} · {e.fields.title} {e.missing?.length?' · 缺少 '+e.missing.join('、'):''} <button type="button" disabled={choices.bib?.some(b=>b.key===e.key)} onClick={()=>onChange({...choices,bib:[...(choices.bib||[]),e]})}>选入本轮书目</button></p>)}
        <button type="button" disabled={!entries.length} onClick={()=>void act(()=>exportRecords(entries))}>导出 BibTeX</button>
        {bib.trim()&&<a download="references.bib" href={'data:application/x-bibtex;charset=utf-8,'+encodeURIComponent(bib)}>下载 .bib</a>}</details>
      </fieldset>{notice&&<p role="status">{notice}</p>}
    </dialog></>;
}

export function SourcePreview({source}:{source:Source}){
  const [state,setState]=useState(''),[text,setText]=useState(''),[error,setError]=useState('');
  useEffect(()=>{const ctl=new AbortController();
    core.request(lookup('v1/knowledge/verify',{project_id:source.citation.project_id,citation:JSON.stringify(source.citation)}),{signal:ctl.signal}).then(v=>{if(!ctl.signal.aborted){setState(v.state);setText(v.text||'');}}).catch(e=>{if(!ctl.signal.aborted)setError(e.message);});
    return()=>ctl.abort();
  },[source]);
  return <section className="wd-source-preview" aria-label="引用原文"><h3>{source.title}</h3><p>{source.citation.locator} · 版本 {source.citation.source_revision}</p>
    {error?<p role="alert">{error}</p>:state==='CURRENT'?<><p>已核对原文</p><blockquote>{text}</blockquote></>:<p>{state==='STALE'?'来源已更新。':state==='OUT_OF_SCOPE'?'当前项目已无权读取此来源。':'正在核对原文…'}</p>}
    <details><summary>本轮保存的摘录</summary><blockquote>{source.text}</blockquote></details></section>;
}
