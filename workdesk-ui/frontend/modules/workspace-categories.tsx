import {useEffect,useLayoutEffect,useMemo,useRef,useState} from 'react';
import {Check,FolderClosed,Layers,Plus,Search,X} from 'lucide-react';
import {WorkspaceList} from './workspace-frame';
import type {Project} from './workspace-chat-data';
import './workspace-categories.css';

// Categories are a view of top-level projects. No directories, project parents
// or chat ownership change when a project moves between categories.
export type Category={id:string;name:string;projects:string[];sort?:'name'|'recent'};
export type CategoryAction={kind:'create'}|{kind:'edit'|'rename'|'remove';category:Category}|{kind:'assign';project:Project};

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

const groupTitles={create:'新建分类',edit:'编辑分类',rename:'重命名分区',remove:'移除分区',assign:'设置项目分类',move:'移到新分类'};
export function CategoryDialog({action,categories,roots,onSave,onClose}:{
  action:CategoryAction;categories:Category[];roots:Project[];onSave:(next:Category[],target?:string)=>void;onClose:()=>void;
}){
  const dialog=useRef<HTMLDialogElement>(null);
  const [original]=useState(categories);
  const current='category' in action?action.category:undefined;
  const project=action.kind==='assign'?action.project:undefined;
  const owner=useMemo(()=>new Map(categories.flatMap(c=>c.projects.map(id=>[id,c] as const))),[categories]);
  const assigned=project&&owner.get(project.id);
  const [mode,setMode]=useState<keyof typeof groupTitles>(action.kind);
  const [name,setName]=useState(current?.name||'');
  const [checked,setChecked]=useState(()=>new Set(current?.projects||(project&&!assigned?[project.id]:[])));
  const [error,setError]=useState('');
  const [query,setQuery]=useState('');
  const title=groupTitles[mode];
  const choices=useMemo(()=>roots.filter(p=>!owner.has(p.id)||owner.get(p.id)===current),[roots,owner,current]);
  const term=query.trim().toLocaleLowerCase();
  const matches=useMemo(()=>!term?choices:choices.filter(p=>[p.name,p.root].some(s=>s?.toLocaleLowerCase().includes(term))),[term,choices]);
  const all=matches.length>0&&matches.every(p=>checked.has(p.id));
  const invalid=name.trim()==='未分类'||categories.some(c=>c.id!==current?.id&&c.name.toLocaleLowerCase()===name.trim().toLocaleLowerCase());
  const conflict=original!==categories||!!current&&!categories.includes(current)||!!project&&!roots.some(p=>p.id===project.id);
  useLayoutEffect(()=>{dialog.current?.showModal();},[]);
  useLayoutEffect(()=>{if(action.kind==='assign'&&mode!=='assign')dialog.current?.querySelector('input')?.focus();},[mode,action.kind]);
  function close(){dialog.current?.close();}
  function apply(next:Category[],target?:string){
    if(conflict)return;
    try{onSave(next,target);close();}
    catch(e){setError(e instanceof Error?e.message:String(e));}
  }
  // Only a deliberate assignment from the project/chat menu can switch groups.
  function assign(id:string,newGroup?:Category){
    if(!project)return;
    const next=categories.map(c=>({...c,projects:c.projects.filter(p=>p!==project.id)}));
    if(newGroup)next.push(newGroup);
    next.find(c=>c.id===id)?.projects.push(project.id);
    apply(next,id);
  }
  function save(){
    if(!name.trim()||invalid)return;
    const id=current?.id||crypto.randomUUID();
    if(mode==='move'){assign(id,{id,name:name.trim(),projects:[]});return;}
    // Keep existing IDs even if a project is temporarily absent from the directory.
    const projects=[...checked].filter(p=>!owner.has(p)||owner.get(p)===current);
    const entry={...current,id,name:name.trim(),projects};
    apply(current?categories.map(c=>c===current?entry:c):[...categories,entry],id);
  }
  function choose(items:Project[],value:boolean){
    const updated=new Set(checked);
    for(const item of items)value?updated.add(item.id):updated.delete(item.id);
    setChecked(updated);
  }
  return <dialog ref={dialog} className="wd-chat-new wd-categories" aria-label={title} onClose={onClose}
    onKeyDown={event=>{if(event.key==='Escape')event.stopPropagation();}}>
    <form onSubmit={e=>{e.preventDefault();if(mode==='create'||mode==='edit'||mode==='rename'||mode==='move')save();}}>
      <header><h2>{title}</h2><button type="button" className="ico" aria-label="关闭分类设置" onClick={close}><X/></button></header>
      {mode==='assign'&&project?<><div className="wd-category-project"><strong>{project.name}</strong>
        <small>整个项目及其子项目、聊天将一起切换分类。</small></div>
        <div className="wd-chat-choices">
          {[...categories,{id:'',name:'未分类'}].map(c=><button key={c.id} type="button" className="wd-chat-choice"
            aria-pressed={(assigned?.id||'')===c.id} disabled={conflict} onClick={()=>assign(c.id)}>
            <Layers/><span>{c.name}</span>{(assigned?.id||'')===c.id&&<Check/>}
          </button>)}
        </div>
        <button type="button" className="wd-chat-choice wd-category-new" disabled={conflict} onClick={()=>setMode(assigned?'move':'create')}>
          <Plus/>{assigned?'移到新分类':'新建分类'}
        </button>
      </>:mode==='remove'?<>
        <p>移除“{current?.name}”后，其中的项目会回到未分类。所有文件和聊天都会保留。</p>
        <div className="wd-chat-confirm">
          <button type="button" className="secondary" onClick={close}>取消</button>
          <button type="button" className="wd-danger" disabled={conflict} onClick={()=>apply(categories.filter(c=>c!==current))}>移除分区</button>
        </div>
      </>:<>
        {mode==='move'&&<p>将“{project?.name}”及其子项目、聊天从“{assigned?.name}”移到新分类。</p>}
        <label>分类名称<input autoFocus required maxLength={40} value={name} placeholder="例如  论文与研究" onChange={e=>setName(e.target.value)}/></label>
        {invalid&&<small role="alert">这个分类名称已被使用，请换个名称。</small>}
        {mode!=='move'&&mode!=='rename'&&<>
        {choices.length>0?<div className="wd-category-picker">
          <div className="wd-category-filter"><Search aria-hidden="true"/><input type="search" value={query} aria-label="搜索项目名称或路径"
            placeholder={current?'搜索本分类和未分类项目':'搜索未分类项目'} onChange={e=>setQuery(e.target.value)}
            onKeyDown={e=>{if(e.key==='Enter')e.preventDefault();}}/></div>
          <div className="wd-category-count"><span>已选 {choices.filter(p=>checked.has(p.id)).length} 个项目</span>
            <button type="button" disabled={!matches.length} onClick={()=>choose(matches,!all)}>{all?'取消全选':'全选'}{term?'搜索结果':''}</button>
          </div>
          <div className="wd-category-options" key={term}>
            {matches.length?<WorkspaceList items={matches} height={38} keyOf={p=>p.id} render={p=>
              <label className="wd-category-option" title={p.name+' · '+p.root}>
                <input type="checkbox" aria-label={p.name} checked={checked.has(p.id)} onChange={e=>choose([p],e.target.checked)}/>
                <FolderClosed aria-hidden="true"/><span className="cut">{p.name}</span>
              </label>}/>:<p>没有匹配的项目</p>}
          </div>
        </div>:<p className="wd-category-empty">{roots.length?'所有项目都已分类。':'暂无项目。'}{!current&&'可以先创建空分类。'}</p>}
        <small>{current?'取消勾选后，项目会回到未分类。':categories.length?'右键项目或其中的聊天，选“设置项目分类”换组。':'子项目跟随上级项目。分类仅影响本机列表。'}</small>
        </>}
        <div className="wd-chat-confirm">
          <button type="button" className="secondary" onClick={close}>取消</button>
          <button type="submit" className="primary" disabled={conflict||!name.trim()||invalid}>{mode==='edit'||mode==='rename'?'保存修改':mode==='move'?'创建并移入':'创建分类'}</button>
        </div>
      </>}
      {(error||conflict)&&<small role="alert">{conflict?'项目或分类已更新，请重新打开后再试。':error}</small>}
    </form>
  </dialog>;
}
