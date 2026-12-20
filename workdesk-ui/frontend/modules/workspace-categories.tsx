import {useEffect,useLayoutEffect,useMemo,useRef,useState} from 'react';
import {Check,FolderClosed,Layers,Plus,Search,X} from 'lucide-react';
import {WorkspaceList} from './workspace-frame';
import type {Project} from './workspace-chat-data';
import './workspace-categories.css';

// Categories are a view of top-level projects. No directories, project parents
// or chat ownership change when a project moves between categories.
export type Category={id:string;name:string;projects:string[]};
export type CategoryAction={kind:'create'}|{kind:'edit'|'remove';category:Category}|{kind:'assign';project:Project};

function parseCategories(raw:string|null):Category[]{
  if(!raw)return [];
  try{
    const list=JSON.parse(raw);
    if(Array.isArray(list)&&list.every(c=>typeof c?.id==='string'&&c.id&&typeof c.name==='string'&&c.name.trim()
      &&Array.isArray(c.projects)&&c.projects.every((id:unknown)=>typeof id==='string')))return list;
  }catch{/* A damaged preference must not hide the directory. */}
  return [];
}

export function useCategories(scope:string){
  const key='workdesk.workspace.categories.v1:'+scope;
  function read(){
    try{return scope?localStorage.getItem(key):null;}catch{return null;}
  }
  const [raw,setRaw]=useState(read);
  const categories=useMemo(()=>parseCategories(raw),[raw]);
  useEffect(()=>{
    const sync=(e:StorageEvent)=>{if(!e.key||e.key===key)setRaw(read());};
    window.addEventListener('storage',sync);
    return ()=>window.removeEventListener('storage',sync);
  },[key]);
  function save(next:Category[]){
    if(!scope)throw Error('正在读取资料库，请稍后再试。');
    const stored=read();
    if(stored!==raw){
      setRaw(stored);
      throw Error('分类已在其他窗口更新，请重新打开后再试。');
    }
    const value=JSON.stringify(next);
    try{localStorage.setItem(key,value);}
    catch{throw Error('无法保存分类，请检查本机存储空间后重试。');}
    setRaw(value);
  }
  return {categories,save};
}

const groupTitles={create:'新建分类',edit:'编辑分类',remove:'删除分类',assign:'设置项目分类'};
export function CategoryDialog({action,categories,roots,onSave,onClose}:{
  action:CategoryAction;categories:Category[];roots:Project[];onSave:(next:Category[],target?:string)=>void;onClose:()=>void;
}){
  const dialog=useRef<HTMLDialogElement>(null);
  const [original]=useState(categories);
  const current='category' in action?action.category:undefined;
  const project=action.kind==='assign'?action.project:undefined;
  const [creating,setCreating]=useState(false);
  const mode=creating?'create':action.kind;
  const [name,setName]=useState(current?.name||'');
  const [checked,setChecked]=useState(()=>new Set(current?.projects||(project?[project.id]:[])));
  const [error,setError]=useState('');
  const [query,setQuery]=useState('');
  const title=groupTitles[mode];
  const owner=useMemo(()=>new Map(categories.flatMap(c=>c.projects.map(id=>[id,c] as const))),[categories]);
  const term=query.trim().toLocaleLowerCase();
  const matches=useMemo(()=>!term?roots:roots.filter(p=>[p.name,p.root].some(s=>s?.toLocaleLowerCase().includes(term))),[term,roots]);
  const all=matches.length>0&&matches.every(p=>checked.has(p.id));
  const invalid=name.trim()==='未分类'||categories.some(c=>c.id!==current?.id&&c.name.toLocaleLowerCase()===name.trim().toLocaleLowerCase());
  const conflict=original!==categories||!!current&&!categories.includes(current);
  useLayoutEffect(()=>{dialog.current?.showModal();},[]);
  useLayoutEffect(()=>{if(creating)dialog.current?.querySelector('input')?.focus();},[creating]);
  function close(){dialog.current?.close();}
  function apply(next:Category[],target?:string){
    if(conflict)return;
    try{onSave(next,target);close();}
    catch(e){setError(e instanceof Error?e.message:String(e));}
  }
  function assign(id:string){
    if(!project)return;
    const next=categories.map(c=>({...c,projects:c.projects.filter(p=>p!==project.id)}));
    next.find(c=>c.id===id)?.projects.push(project.id);
    apply(next,id);
  }
  function save(){
    if(!name.trim()||invalid)return;
    const entry={id:current?.id||crypto.randomUUID(),name:name.trim(),projects:[...checked]};
    const next=categories.map(c=>c.id===entry.id?entry:{...c,projects:c.projects.filter(p=>!checked.has(p))});
    if(!current)next.push(entry);
    apply(next,entry.id);
  }
  function choose(items:Project[],value:boolean){
    const updated=new Set(checked);
    for(const item of items)value?updated.add(item.id):updated.delete(item.id);
    setChecked(updated);
  }
  return <dialog ref={dialog} className="wd-chat-new wd-categories" aria-label={title} onClose={onClose}
    onKeyDown={event=>{if(event.key==='Escape')event.stopPropagation();}}>
    <form onSubmit={e=>{e.preventDefault();if(mode==='create'||mode==='edit')save();}}>
      <header><h2>{title}</h2><button type="button" className="ico" aria-label="关闭分类设置" onClick={close}><X/></button></header>
      {mode==='assign'&&project?<><strong>{project.name}</strong>
        <div className="wd-chat-choices">
          {[...categories,{id:'',name:'未分类'}].map(c=><button key={c.id} type="button" className="wd-chat-choice"
            aria-pressed={(owner.get(project.id)?.id||'')===c.id} disabled={conflict} onClick={()=>assign(c.id)}>
            <Layers/><span>{c.name}</span>{(owner.get(project.id)?.id||'')===c.id&&<Check/>}
          </button>)}
        </div>
        <button type="button" className="wd-chat-choice" onClick={()=>setCreating(true)}><Plus/>新建分类</button>
      </>:mode==='remove'?<>
        <p>删除“{current?.name}”后，其中的项目会回到未分类。所有文件和聊天都会保留。</p>
        <div className="wd-chat-confirm">
          <button type="button" className="secondary" onClick={close}>取消</button>
          <button type="button" className="wd-danger" disabled={conflict} onClick={()=>apply(categories.filter(c=>c!==current))}>删除分类</button>
        </div>
      </>:<>
        <label>分类名称<input autoFocus required maxLength={40} value={name} placeholder="例如  论文与研究" onChange={e=>setName(e.target.value)}/></label>
        {invalid&&<small role="alert">这个分类名称已被使用，请换个名称。</small>}
        <div className="wd-category-picker">
          <div className="wd-category-filter"><Search aria-hidden="true"/><input type="search" value={query} aria-label="搜索项目名称或路径"
            placeholder="搜索项目名称或路径" onChange={e=>setQuery(e.target.value)}
            onKeyDown={e=>{if(e.key==='Enter')e.preventDefault();}}/></div>
          <div className="wd-category-count"><span>已选 {roots.filter(p=>checked.has(p.id)).length} 个项目</span>
            <button type="button" disabled={!matches.length} onClick={()=>choose(matches,!all)}>{all?'取消全选':'全选'}{term?'搜索结果':''}</button>
          </div>
          <div className="wd-category-options" key={term}>
            {matches.length?<WorkspaceList items={matches} height={38} keyOf={p=>p.id} render={p=>
              <label className="wd-category-option" title={p.name+' · '+p.root}>
                <input type="checkbox" aria-label={p.name} checked={checked.has(p.id)} onChange={e=>choose([p],e.target.checked)}/>
                <FolderClosed aria-hidden="true"/><span className="cut">{p.name}</span>
                {owner.has(p.id)&&owner.get(p.id)!==current&&<small className="cut">{owner.get(p.id)?.name}</small>}
              </label>}/>:<p>{term?'没有匹配的项目':'暂无项目，可以先创建分类。'}</p>}
          </div>
        </div>
        <small>每个项目只归入一个分类，子项目跟随上级。分类仅影响本机列表。</small>
        <div className="wd-chat-confirm">
          <button type="button" className="secondary" onClick={close}>取消</button>
          <button type="submit" className="primary" disabled={conflict||!name.trim()||invalid}>{mode==='edit'?'保存修改':'创建分类'}</button>
        </div>
      </>}
      {(error||conflict)&&<small role="alert">{conflict?'分类已在其他窗口更新，请重新打开后再试。':error}</small>}
    </form>
  </dialog>;
}
