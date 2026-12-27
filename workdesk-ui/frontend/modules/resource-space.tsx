import {useFileMenu,type FileActions} from '../components/file-actions';
import {ImageViewport} from '../components/image-viewport';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  ArrowLeft, ArrowUpRight, BookOpen, ClipboardCopy, Clock3, Download, Ellipsis, File as FileIcon, FilePlus2,
  FileSpreadsheet, FileText, FolderOpen, Grid2X2, Image, Library, Link2, List,
  Pencil, Plus, Presentation, RotateCcw, Search, Trash2, Upload, X,
} from 'lucide-react';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { Textarea } from '../components/ui/textarea';
import { Template } from '../components/template';
import { ProjectMemory } from './project-memory';
import { KnowledgeHome, KnowledgeEditor, knowledgeTag, writeHref } from './resource-knowledge';
import { coreClient } from '../core/client';
import { ProjectLibrary } from './project-library';
import { canConvertFile, type ResourceVersionRef } from '../core/document-form';
import './resource-space.css';

type Category = 'page' | 'presentation' | 'spreadsheet' | 'image' | 'link' | 'file';
type Kind = 'page' | 'link' | 'file';
type Collection = { id: string; title: string; description: string; display_title?: string };
type KnowledgeSection = { id: string; title: string; body: string };
type Item = {
  id: string; title: string; kind: Kind; category: Category; revision: number; note?: string; tags?: string[];
  collection_id?: string | null; updated: number; trashed: boolean; trashed_at?: number | null;
  body?: string; url?: string; filename?: string; bytes?: number; sha256?: string; preview?: 'image' | 'pdf' | 'text' | null;
  knowledge_origin?: {kind:'message'|'memory';href:string;revision?:number;text_sha256?:string;start?:number;end?:number};
  intro?: string; sections?: KnowledgeSection[];
  source_workspace?: { project_id: string; project_name: string; file: string };
};
function knowledgeHref(origin: NonNullable<Item['knowledge_origin']>) {
  const {kind,href,revision,text_sha256,start,end}=origin;
  if(kind!=='message'||!revision||!text_sha256||!/^[a-f0-9]{64}$/.test(text_sha256)||
    start===undefined||end===undefined||!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||start>=end)return href;
  return href+'/'+[revision,start,end,text_sha256].join('/');
}
type Catalog = { items: Item[]; collections: Collection[] };
type StoredFile = { name: string; mime: string; data: string; sha256: string; preview?: Item['preview'] };
type EditorState = { kind: Kind | 'collection'; item?: Item; storageKey?: string; section?: KnowledgeSection | 'new' };
type EditorText = { title: string; body: string; note: string; tags: string; url: string; selected: string; revision?: number };
type Support = {
  request<T>(route: string): Promise<T>;
  command<T>(kind: string, data: object): Promise<T>;
};

const support = () => (window as Window & { WorkdeskSupport?: Support }).WorkdeskSupport!;
type ResourcePreferences = { resourceView?: 'cards' | 'list'; resourceCollection?: boolean; resourceSource?: boolean };
const resourcePreferences = () => (window as Window & { WorkdeskSettingsPreferences?: {get(): ResourcePreferences} }).WorkdeskSettingsPreferences?.get() ?? {};
const MAX_FILE = 8 * 1024 * 1024;
const MAX_TEXT_PREVIEW = 256 * 1024;
const categories = {
  page: { label: '页面', Icon: FileText },
  presentation: { label: '幻灯片', Icon: Presentation },
  spreadsheet: { label: '表格', Icon: FileSpreadsheet },
  image: { label: '图片', Icon: Image },
  link: { label: '链接', Icon: Link2 },
  file: { label: '文件', Icon: FileIcon },
};
const destinations = [
  { route: 'library', label: '资料库', Icon: FolderOpen },
  { route: 'knowledge', label: '知识库', Icon: BookOpen },
  { route: 'memory', label: '记忆与项目接续', Icon: BookOpen },
  { route: '', label: '笔记与收藏', Icon: Library },
  { route: 'recent', label: '最近', Icon: Clock3 },
  { route: 'trash', label: '回收站', Icon: Trash2 },
];

// Keep the menu anchored to its trigger even on the last row of a long list.
function useResourceMenus(route:string) {
  const active=useRef<{menu:HTMLDetailsElement;close:()=>void}|null>(null);
  useEffect(()=>()=>active.current?.close(),[route]);
  function onToggle({currentTarget:menu}:{currentTarget:HTMLDetailsElement}){
    if(!menu.open){
      if(active.current?.menu===menu)active.current.close();
      return;
    }
    active.current?.close();
    const panel=menu.querySelector('div'),view=menu.closest('main');
    if(!panel||!view)return;
    const ctrl=new AbortController(),options={signal:ctrl.signal};
    function close(){
      ctrl.abort();
      active.current=null;
      menu.open=false;
    }
    const position=()=>{
      if(!menu.isConnected){close();return;}
      const bounds=view.getBoundingClientRect(),trigger=menu.getBoundingClientRect();
      const below=bounds.bottom-trigger.bottom-10,above=trigger.top-bounds.top-10;
      const up=below<panel.scrollHeight+2&&above>below;
      menu.toggleAttribute('data-above',up);
      menu.style.setProperty('--rs-menu-room',Math.max(0,up?above:below)+'px');
    };
    function dismiss(e:Event){
      if(e.target instanceof Node&&!menu.contains(e.target))close();
    }
    active.current={menu,close};
    position();
    document.addEventListener('pointerdown',dismiss,options);
    document.addEventListener('focusin',dismiss,options);
    document.addEventListener('keydown',e=>{
      if(e.key!=='Escape')return;
      close();
      menu.querySelector('summary')?.focus({preventScroll:true});
    },options);
    window.addEventListener('resize',position,options);
    view.addEventListener('scroll',position,options);
  }
  return {name:'resource-actions',onToggle};
}


function href(view = '', id = '') {
  return '#resources' + (view ? '/' + view : '') + (id ? '/' + encodeURIComponent(id) : '');
}

function filteredHref(view: string, id: string, query: string, category: string) {
  const params = new URLSearchParams();
  if (query) params.set('q', query);
  if (category) params.set('type', category);
  return href(view, id) + (params.size ? (view ? '?' : '/?') + params : '');
}

function confirmEditor(message: string, discard = false) {
  const dialogs = (window as Window & { WorkdeskDialogs?: { confirm(value: object): Promise<boolean> } }).WorkdeskDialogs;
  const action = discard ? '舍弃暂存' : '关闭编辑';
  return dialogs ? dialogs.confirm({ title: action, message, confirmLabel: action, tone: discard ? 'danger' : 'default' }) : Promise.resolve(window.confirm(message));
}

function decodeId(value: string) {
  try { return decodeURIComponent(value); }
  catch { return value; }
}

const dateFormat = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'short', day: 'numeric' });
function dateLabel(seconds: number) { return dateFormat.format(seconds * 1000); }

function sizeLabel(bytes: number) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return bytes >= 1024 ? `${Math.round(bytes / 1024)} KB` : `${bytes} B`;
}

function localLink(value?: string) {
  try {
    const url = new URL(value || '');
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

function readFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
    reader.onerror = () => reject(new Error('文件读取失败，请重新选择。'));
    reader.readAsDataURL(file);
  });
}

function fileBlob(file: StoredFile) {
  const bytes = Uint8Array.from(atob(file.data), byte => byte.charCodeAt(0));
  return new Blob([bytes], { type: file.mime || 'application/octet-stream' });
}

function Visual({ category }: { category: Category }) {
  const { Icon } = categories[category] || categories.file;
  return <span className="wd-resource-visual" data-category={category}><Icon size={20} aria-hidden="true"/></span>;
}

function Markdown({ text }: { text: string }) {
  return text.trim()
    ? <div className="wd-resource-markdown markdown"><Template html={window.WorkdeskLegacy.markdown(text)}/></div>
    : <p className="wd-resource-muted">无正文。</p>;
}

function PageContent({ item }: { item: Item }) {
  const body = item.intro ?? item.body ?? '';
  const heading = /^\s*#{1,6}[ \t]+([^\r\n]+)\r?\n/.exec(body);
  const rest = heading && heading[1].trim() === item.title ? body.slice(heading[0].length) : '';
  return <Markdown text={rest.trim() ? rest : body}/>;
}

function Empty({ icon, title, children }: { icon: ReactNode; title: string; children?: ReactNode }) {
  return <section className="wd-resource-empty"><div className="wd-resource-empty-icon">{icon}</div><h2>{title}</h2>{children}</section>;
}

function ResourceDialog({ state, collectionId, collections, onClose, onSave }: {
  state: EditorState; collectionId: string; collections: Collection[];
  onClose: () => void; onSave: (kind: string, values: object) => Promise<void>;
}) {
  const { kind, item, section } = state;
  const scope = section ? 'section/' + (section === 'new' ? 'new' : section.id) : item ? '' : collectionId;
  const initialTitle = section === 'new' ? '' : section?.title ?? item?.title ?? '';
  const initialBody = section === 'new' ? '' : section?.body ?? item?.intro ?? item?.body ?? '';
  const draftKey = state.storageKey ? 'workdesk.resource.editor.' + JSON.stringify([state.storageKey, item?.id || 'new-' + kind, scope]) : '';
  const [initial] = useState(() => {
    const fallback: EditorText = { title: initialTitle, body: initialBody, note: item?.note || '', tags: item?.tags?.join('、') || '', url: item?.url || '', selected: item?.collection_id || collectionId, revision: item?.revision };
    if (!draftKey) return { text: fallback, restored: false };
    try {
      const saved = JSON.parse(sessionStorage.getItem(draftKey) || 'null');
      if (saved && ['title','body','note','tags','url','selected'].every(key => typeof saved[key] === 'string') &&
          (saved.revision === undefined || Number.isSafeInteger(saved.revision))) return { text: saved as EditorText, restored: true };
    } catch { /* A failed local draft read does not change the saved resource. */ }
    return { text: fallback, restored: false };
  });
  const ref = useRef<HTMLDialogElement>(null);
  const [title, setTitle] = useState(initial.text.title);
  const [body, setBody] = useState(initial.text.body);
  const [note, setNote] = useState(initial.text.note);
  const [tags, setTags] = useState(initial.text.tags);
  const [url, setUrl] = useState(initial.text.url);
  const [selected, setSelected] = useState(initial.text.selected);
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [draftSaved, setDraftSaved] = useState(false);
  const saved = useRef(false);
  const text: EditorText = { title, body, note, tags, url, selected, revision: initial.text.revision };
  const dirty = initial.restored || title !== initialTitle || body !== initialBody || note !== (item?.note || '') ||
    tags !== (item?.tags?.join('、') || '') || url !== (item?.url || '') || selected !== (item?.collection_id || collectionId);
  const heading = section ? (section === 'new' ? '新增内容' : '编辑内容') + ' · ' + item?.title :
    item ? item.collection_id ? '编辑知识条目' : '编辑资料' : { page: '新建页面', file: '收录文件', link: '收录链接', collection: '新建知识方向' }[kind];
  const submitLabel = item || kind === 'collection' ? '保存' : '收录';
  const quick = !item && kind !== 'collection';
  const Metadata = quick ? 'details' : 'div';
  const inferred = kind === 'page'
    ? body.trimStart().split(/\r?\n/, 1)[0].replace(/^#{1,6}\s+/, '').trim()
    : kind === 'link' ? localLink(url)?.hostname : file?.name;
  const suggestedTitle = Array.from(inferred || '').slice(0, kind === 'page' ? 52 : 160).join('');
  const finalTitle = title.trim() || (quick ? suggestedTitle : '');
  const destination = selected ? collections.find(row => row.id === selected)?.title || '知识方向已变更' : '笔记与收藏';

  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    dialog?.querySelector<HTMLElement>('form textarea, form input')?.focus();
    return () => { if (dialog?.open) dialog.close(); };
  }, []);
  useEffect(() => {
    if (!draftKey || saved.current || !dirty) return;
    try { sessionStorage.setItem(draftKey, JSON.stringify(text)); setDraftSaved(true); }
    catch { setDraftSaved(false); }
  }, [draftKey, title, body, note, tags, url, selected, dirty]);

  async function close() {
    if (busy) return;
    let preserved = false;
    if (dirty && draftKey) {
      try { sessionStorage.setItem(draftKey, JSON.stringify(text)); preserved = true; setDraftSaved(true); }
      catch { setDraftSaved(false); }
    }
    if (file && !await confirmEditor(preserved ? '文字已在本窗口暂存。关闭后文件需要重新选择，仍要关闭吗？' : '关闭后需要重新选择文件，未暂存的文字也会丢弃。仍要关闭吗？')) return;
    if (!file && dirty && !preserved && !await confirmEditor('输入尚未暂存，关闭将丢弃这些修改。仍要关闭吗？')) return;
    onClose();
  }

  async function commit(kind: string, values: object) {
    await onSave(kind, values);
    saved.current = true;
    if (draftKey) { try { sessionStorage.removeItem(draftKey); } catch { /* The completed save remains in the resource catalog. */ } }
  }

  async function discard() {
    if (busy || !await confirmEditor('舍弃本窗口暂存的文字和本次修改？已收录的资料不受影响。', true)) return;
    saved.current = true;
    if (draftKey) { try { sessionStorage.removeItem(draftKey); } catch { setError('无法清除暂存，请保留需要的文字后重试。'); saved.current = false; return; } }
    onClose();
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      if (kind === 'collection') {
        await commit('collection-create', { title: title.trim(), description: note.trim() });
        return;
      }
      if (section && item) {
        if (!body.trim()) throw new Error('请填写知识内容。');
        await commit('update', { id: item.id, revision: initial.text.revision ?? item.revision,
          changes: {section: { ...(section === 'new' ? {} : {id: section.id}), title: finalTitle, body }} });
        return;
      }
      const values = {
        title: finalTitle, note: note.trim(), collection_id: selected || null,
        tags: [...new Set(tags.split(/[、,，\n]/).map(tag => tag.trim()).filter(Boolean))],
        ...(kind === 'page' ? (item?.sections ? {intro:body} : {body}) : {}),
        ...(kind === 'link' ? { url: localLink(url)?.href || '' } : {}),
      };
      if (kind === 'link' && !values.url) throw new Error('请输入有效的 http 或 https 链接。');
      if (item) {
        await commit('update', { id: item.id, revision: initial.text.revision ?? item.revision, changes: values });
        return;
      }
      if (kind !== 'file') {
        await commit('create', { kind, ...values });
        return;
      }
      if (!file || !file.size) throw new Error('请选择一个非空文件。');
      if (file.size > MAX_FILE) throw new Error('每个文件最多 8 MB。');
      await commit('create', { kind, ...values, file: { name: file.name, mime: file.type, data: await readFile(file) } });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存失败。');
    } finally {
      setBusy(false);
    }
  }

  return <dialog ref={ref} className="wd-resource-dialog" aria-labelledby="wd-resource-dialog-title" onCancel={event => {
    event.preventDefault();
    void close();
  }}>
    <header><div><h2 id="wd-resource-dialog-title">{heading}</h2><p className="wd-resource-draft-status" role="status">{draftSaved ? '文字已在本窗口暂存' : dirty ? '文字尚未暂存' : draftKey ? '输入文字后自动暂存' : '关闭前会确认未保存输入'}{kind === 'file' && !item ? ' · 文件需重新选择' : ''}</p></div><Button type="button" variant="ghost" size="icon-sm" aria-label="关闭" disabled={busy} onClick={() => void close()}><X/></Button></header>
    <form onSubmit={save} className="wd-resource-form" aria-busy={busy}>
      {!quick && <label>{section ? '内容标题' : kind === 'collection' ? '名称' : '标题'}<Input required maxLength={160} value={title} onChange={event => setTitle(event.target.value)}/></label>}
      {kind === 'file' && !item && <label>文件<Input type="file" required onChange={event => setFile(event.currentTarget.files?.[0] || null)}/><small>单个文件最多 8 MB。</small></label>}
      {kind === 'link' && <label>网址<Input type="url" placeholder="https://" required maxLength={4000} value={url} onChange={event => setUrl(event.target.value)}/></label>}
      {kind === 'page' && <section className="wd-resource-writing" aria-label="页面正文">
        {!section && item?.sections && <span>概述（各条内容可单独编辑）</span>}
        <div className="wd-resource-filter" aria-label="编辑与预览"><button type="button" aria-pressed={!preview} onClick={() => setPreview(false)}>Markdown</button><button type="button" aria-pressed={preview} onClick={() => setPreview(true)}>预览</button></div>
        {preview ? <Markdown text={body}/> : <Textarea aria-label="Markdown 正文" rows={9} maxLength={262144} value={body} onChange={event => setBody(event.target.value)} placeholder="用 Markdown 写下内容…"/>}
      </section>}
      {!section && <Metadata className="wd-resource-metadata">
        {quick && <summary title={finalTitle + ' · ' + destination}>标题与分类 · {finalTitle || (kind === 'page' ? '取正文首行' : kind === 'link' ? '取网站域名' : '取文件名')} · {destination}</summary>}
        {quick && <label>标题<Input maxLength={160} value={title} onChange={event => setTitle(event.target.value)} placeholder={suggestedTitle || '自动命名'}/></label>}
        {kind !== 'collection' && <div className="wd-resource-form-row">
          <label>知识方向<select value={selected} onChange={event => setSelected(event.target.value)}><option value="">放在笔记与收藏</option>{collections.map(collection => <option key={collection.id} value={collection.id}>{collection.title}</option>)}</select></label>
          <label>标签<Input maxLength={1560} value={tags} placeholder="用逗号分隔" onChange={event => setTags(event.target.value)}/></label>
        </div>}
        <label>{kind === 'collection' ? '描述' : '备注'}<Textarea aria-label={kind === 'collection' ? '描述' : '备注'} rows={2} maxLength={kind === 'collection' ? 1000 : 4000} value={note} onChange={event => setNote(event.target.value)}/></label>
      </Metadata>}
      {error && <p className="wd-resource-error" role="alert">{error}</p>}
      {initial.restored && item && initial.text.revision !== item.revision && <p className="wd-resource-error" role="alert">当前资料已更新。先复制要保留的草稿，再舍弃暂存并编辑最新版本。</p>}
      <footer>{dirty && <Button type="button" variant="ghost" className="wd-resource-discard" disabled={busy} onClick={() => void discard()}>舍弃暂存</Button>}<Button type="button" variant="outline" disabled={busy} onClick={() => void close()}>{dirty && draftSaved ? '关闭并保留暂存' : '关闭编辑'}</Button><Button type="submit" disabled={busy || (quick && !finalTitle)}>{busy ? '正在保存…' : submitLabel}</Button></footer>
    </form>
  </dialog>;
}

function resourceFileVersion(item:Item) {
  if(item.kind!=='file'||item.trashed||!item.filename||!item.sha256||!/^[a-f0-9]{64}$/.test(item.sha256))return null;
  const ref:ResourceVersionRef={kind:'resource',source:item.id,revision:item.revision,sha256:item.sha256};
  return {file:item.filename,title:item.title,sha256:item.sha256,ref};
}

function FilePreview({ item }: { item: Item }) {
  const [file, setFile] = useState<StoredFile | null>(null);
  const [objectUrl, setObjectUrl] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const panel=useRef<HTMLElement>(null);
  const version=resourceFileVersion(item);
  function documentTool(data:object) {
    window.dispatchEvent(new CustomEvent('workdesk-document-tools',{detail:{project_id:'',...data}}));
  }
  async function merge() {
    if(!version)return;
    setLoading(true);
    setError('');
    try {
      const {items}=await support().request<Catalog>('resource-space?view=active');
      if(!panel.current)return;
      const choices=items.filter(other=>other.id!==item.id&&other.preview==='pdf'&&/\.pdf$/i.test(other.filename||''))
        .map(resourceFileVersion).filter(choice=>choice!==null);
      documentTool({resource_merge:{source:version,choices}});
    } catch (cause) {
      setError(cause instanceof Error?cause.message:'无法读取可合并的 PDF 资料。');
    } finally { setLoading(false); }
  }
  const text = useMemo(() => file?.preview === 'text'
    ? new TextDecoder().decode(Uint8Array.from(atob(file.data.slice(0, Math.ceil(MAX_TEXT_PREVIEW / 3) * 4)), byte => byte.charCodeAt(0)).subarray(0, MAX_TEXT_PREVIEW))
    : '', [file]);

  useEffect(() => {
    if (file?.preview !== 'image') return;
    const url = URL.createObjectURL(fileBlob(file));
    setObjectUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);

  async function readFile(){
    const stored=file||(await support().request<{ file: StoredFile }>('resource-space/file?'+new URLSearchParams({id:item.id}))).file;
    if(stored.sha256!==item.sha256||stored.name!==item.filename)throw Error('资料版本已变化，请重新查看。');
    return stored;
  }
  const actions:FileActions={ref:{source:'resource',id:item.id,file:item.filename||'',sha256:item.sha256||''},
    read:async()=>fileBlob(await readFile())};
  const {show,menu}=useFileMenu(actions,item.preview&&!file?()=>void read(false):undefined);
  async function read(download: boolean) {
    setLoading(true);
    setError('');
    try {
      const stored = await readFile();
      if (!download) {
        setFile(stored);
        return;
      }
      const url = URL.createObjectURL(fileBlob(stored));
      const link = document.createElement('a');
      link.href = url;
      link.download = stored.name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '文件打开失败。');
    } finally {
      setLoading(false);
    }
  }

  return <section ref={panel} className="wd-resource-detail-card wd-resource-file" aria-label="文件预览" onContextMenu={show}>{menu}
    <header><Visual category={item.category}/><div><h2>{item.filename || item.title}</h2><p>{item.bytes !== undefined && sizeLabel(item.bytes)}</p></div><div className="wd-resource-file-actions">
      {item.preview && !file && <Button type="button" variant="outline" onClick={() => void read(false)} disabled={loading}>预览</Button>}
      <Button type="button" variant="outline" onClick={() => void read(true)} disabled={loading}><Download size={15}/>下载文件</Button>
      {version&&item.preview==='pdf'&&/\.pdf$/i.test(version.file)&&<Button type="button" variant="outline" disabled={loading} onClick={()=>void merge()}>合并 PDF</Button>}
      {version&&canConvertFile(version.file)&&<Button type="button" variant="outline" disabled={loading} onClick={()=>documentTool({convert_file:version})}>转换文件格式</Button>}
    </div></header>
    {file?.preview === 'image' && objectUrl && <div className="wd-panel-image"><ImageViewport key={objectUrl} src={objectUrl} name={item.title}/></div>}
    {file?.preview === 'pdf' && /^[a-f0-9]{64}$/.test(file.sha256) && <iframe src={'api/resource-space-pdf?' + new URLSearchParams({ id: item.id, sha256: file.sha256 })} title={item.title + ' PDF 预览'}/>}
    {file?.preview === 'text' && <>{(item.bytes || 0) > MAX_TEXT_PREVIEW && <p>预览前 256 KB，下载可查看全文。</p>}{/\.md$/i.test(file.name) ? <Markdown text={text}/> : <pre>{text}</pre>}</>}
    {loading && <p className="wd-resource-muted" role="status">正在读取文件…</p>}
    {error && <p className="wd-resource-error" role="alert">{error}</p>}
  </section>;
}

export function ResourceSpace({ routeKey, onNewPresentation }: { routeKey?: string; onNewPresentation?: () => void }) {
  const rawRoute = routeKey || location.hash;
  const [path, rawParams = ''] = rawRoute.split('?');
  const params = new URLSearchParams(rawParams);
  const categoryParam = params.get('type') || '';
  const [view = '', id = ''] = path.replace(/^#/, '').split('/').slice(1);
  const identity = decodeId(id);
  const showingItem = view === 'item' && !!id;
  const inTrash = view === 'trash';
  const collectionId = view === 'knowledge' ? identity : '';
  const showingCollections = view === 'knowledge' && !id;
  const showingLibrary = view === 'library';
  const showingMemory = view === 'memory';
  const writing = showingCollections && ['record','memory_id','message_id'].some(key=>params.has(key));
  const [knowledgeType,setKnowledgeType]=useState('');
  const [catalog, setCatalog] = useState<Catalog>({ items: [], collections: [] });
  const [detail, setItem] = useState<Item | null>(null);
  const item = showingItem && detail?.id === identity ? detail : null;
  const [query, setQuery] = useState(params.get('q') || '');
  const [category, setCategory] = useState<Category | ''>((Object.hasOwn(categories, categoryParam) ? categoryParam : '') as Category | '');
  const [layout, setLayout] = useState<'cards' | 'list'>(()=>resourcePreferences().resourceView ?? 'cards');
  const [showCollection, setShowCollection] = useState(()=>resourcePreferences().resourceCollection ?? true);
  const [showSource, setShowSource] = useState(()=>resourcePreferences().resourceSource ?? true);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [revision, setRevision] = useState(0);
  const [catalogError, setCatalogError] = useState('');
  const [detailRetry,retryDetail]=useState(0);
  const [actionBusy, setActionBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [copyError, setCopyError] = useState('');
  const [storageKey, setStorageKey] = useState('');
  const [loadedFor, setLoadedFor] = useState('');
  const surface = useRef<HTMLElement>(null);
  const newMenu = useRef<HTMLDetailsElement>(null);
  const menuProps = useResourceMenus(rawRoute);
  const backTo = useRef(href());
  const appliedRoute = useRef(rawRoute);
  const term = (appliedRoute.current===rawRoute ? query : params.get('q')||'').trim();
  const requestParams = new URLSearchParams({view: inTrash ? 'trash' : 'active'});
  if(term&&!showingItem&&!showingLibrary&&!showingMemory&&!writing)requestParams.set('q',term);
  if(collectionId)requestParams.set('collection_id',collectionId);
  // The active catalog supplies the same data to notes, recent items and the knowledge home.
  const listingKey = requestParams.toString();
  const busy = showingItem ? !item : loadedFor!==listingKey;
  const readError = error || catalogError;
  const listHref = filteredHref(view, id, query, category);
  const collectionTitles = new Map(catalog.collections.map(collection=>[collection.id,collection.title]));

  useEffect(()=>{
    function applyPreferences() {
      const {resourceView,resourceCollection,resourceSource}=resourcePreferences();
      setLayout(resourceView ?? 'cards');
      setShowCollection(resourceCollection ?? true);
      setShowSource(resourceSource ?? true);
    }
    window.addEventListener('workdesk:preferences',applyPreferences);
    return ()=>window.removeEventListener('workdesk:preferences',applyPreferences);
  },[]);

  useEffect(() => {
    let cancelled = false;
    support().request<{ storage?: { library?: string } }>('settings').then(data => {
      if (!cancelled && data.storage?.library) setStorageKey(data.storage.library);
    }).catch(() => { /* Until the library is known, closing an editor requires confirmation. */ });
    return () => { cancelled = true; };
  }, []);

  useLayoutEffect(() => {
    // A different view shares the same scroll container. Keep in-place changes
    // such as expanding a source or loading another page at their current row.
    surface.current?.scrollIntoView({block:'start',inline:'nearest',behavior:'instant'});
    appliedRoute.current=rawRoute;
    setError('');
    const origin = params.get('from');
    if (showingItem && origin && /^#resources(?:\/(?:library|knowledge(?:\/[^/?#]+)?|recent|trash)?\/?)?(?:\?[^#]*)?$/.test(origin)) backTo.current = origin;
    else if (!showingItem) backTo.current = rawRoute ? '#' + rawRoute.replace(/^#/, '') : href();
    setEditor(null);
    setQuery(showingItem ? '' : params.get('q') || '');
    setKnowledgeType('');
    setCategory((!showingItem && Object.hasOwn(categories, categoryParam) ? categoryParam : '') as Category | '');
    setNotice('');
    setCopyError('');
    if (newMenu.current) newMenu.current.open = false;
  }, [rawRoute]);

  useEffect(() => {
    const controller = new AbortController();
    const {signal} = controller;
    setCatalogError('');
    const read = () => {
      void coreClient.request<Catalog>('v1/resource-space?'+listingKey,{signal}).then(listing=>{
        if(signal.aborted)return;
        setCatalog({...listing, collections: listing.collections.map(row =>
          row.display_title ? {...row, title: row.display_title} : row)});
        setLoadedFor(listingKey);
      }).catch(cause=>{
        if(!signal.aborted)setCatalogError(cause instanceof Error?cause.message:'资料读取失败。');
      });
    };
    // Only debounce typed searches. A route change to another unfiltered view is immediate.
    const timer = new URLSearchParams(listingKey).has('q') ? setTimeout(read,180) : undefined;
    if(timer===undefined)read();
    return () => {controller.abort();clearTimeout(timer);};
  }, [listingKey, revision]);

  useEffect(()=>{
    setItem(null);
    if(!showingItem)return;
    const ctl=new AbortController();
    setError('');
    void coreClient.request<{item:Item}>('v1/resource-space/item?'+new URLSearchParams({id:identity}),{signal:ctl.signal})
      .then(value=>{if(!ctl.signal.aborted)setItem(value.item);})
      .catch(e=>{if(!ctl.signal.aborted)setError(e instanceof Error?e.message:'资料读取失败。');});
    return ()=>ctl.abort();
  },[showingItem,identity,detailRetry]);

  function begin(kind: EditorState['kind'], editing?: Item, section?: EditorState['section']) {
    if (newMenu.current) newMenu.current.open = false;
    setEditor({ kind, item: editing, storageKey, section });
  }

  function filter(nextQuery: string, nextCategory: Category | '') {
    setQuery(nextQuery); setCategory(nextCategory);
    const next = filteredHref(view, id, nextQuery, nextCategory);
    history.replaceState(history.state, '', next);
    backTo.current = next;
  }

  function clearFilters() {
    setKnowledgeType('');
    filter('', '');
  }

  function itemHref(id: string) { return href('item', id) + '?' + new URLSearchParams({ from: listHref }); }

  async function save(kind: string, values: object) {
    const origin = location.hash;
    const result = await support().command<{ collection?: Collection; item?: Item }>('resource-space.' + kind, values);
    if (location.hash !== origin) return;
    setEditor(null);
    setNotice('已保存。');
    if(kind==='update'&&result.item)setItem(result.item);
    setRevision(current => current + 1);
    if (result.collection) location.hash = href('knowledge', result.collection.id);
    else if (kind === 'create' && result.item) location.hash = itemHref(result.item.id);
  }

  async function changeTrash(record: Item) {
    const origin = location.hash;
    setError('');
    setActionBusy(true);
    try {
      const result=await support().command<{item:Item}>('resource-space.trash', { id: record.id, revision: record.revision, trashed: !record.trashed });
      if (location.hash !== origin) return;
      if(showingItem)setItem(result.item);
      else setCatalog(old=>({...old,items:old.items.filter(row=>row.id!==record.id)}));
      setNotice(record.trashed ? '资料已恢复。' : '已移入回收站。');
      setRevision(current => current + 1);
    } catch (cause) {
      if (location.hash === origin) setError(cause instanceof Error ? cause.message : '资料状态更新失败。');
    } finally {
      setActionBusy(false);
    }
  }

  const collection = catalog.collections.find(row => row.id === collectionId);
  const activeItems = catalog.items.filter(row => (!category || row.category === category) &&
    (!collectionId || !knowledgeType || knowledgeTag(row)===knowledgeType) && (view!==''||!row.collection_id));
  const rows = view === 'recent' ? activeItems.slice(0, 20) : activeItems;
  const canClear = !!(query.trim() || category || (collectionId && knowledgeType));
  const emptyFiltered = !showingItem && !showingCollections && !busy && !error && !rows.length;
  const title = showingItem ? item?.title || catalog.items.find(row=>row.id===identity)?.title || '资料详情' : collection?.title || destinations.find(destination => destination.route === view)?.label || '全部资料';
  const link = localLink(item?.url);
  const reference = item?.kind === 'page' ? item.body : link?.href;
  const description = collection?.description;

  async function copyReference() {
    if (!item || !reference) return;
    const origin = location.hash;
    setNotice('');
    setCopyError('');
    try {
      await navigator.clipboard.writeText([`参考资料：${item.title}`, reference].join('\n\n'));
      if (location.hash === origin) setNotice('已复制资料引用。');
    } catch {
      if (location.hash === origin) setCopyError('无法写入剪贴板，可以选择正文或网址复制。');
    }
  }

  return <section ref={surface} className="wd-resource-space">
    <aside className="wd-resource-rail" aria-label="资料空间导航">
      <div className="wd-resource-index">
        <header><Library size={20} aria-hidden="true"/><span>资料空间</span></header>
        <nav aria-label="资料分类">
          {destinations.map(({ route, label, Icon }) => <a key={route} href={href(route)} aria-current={!showingItem && route === view && !collectionId ? 'page' : undefined}><Icon aria-hidden="true"/>{label}</a>)}
          <a href="#projects"><FolderOpen aria-hidden="true"/>项目与工作区</a>
        </nav>
        <section className="wd-resource-collections" aria-label="我的知识方向">
          <header><h2>我的知识方向</h2><Button type="button" variant="ghost" size="icon-sm" aria-label="新建知识方向" onClick={() => begin('collection')}><Plus/></Button></header>
          <nav aria-label="知识方向列表">{catalog.collections.map(row => <a key={row.id} href={href('knowledge', row.id)} aria-current={collectionId === row.id ? 'page' : undefined}><BookOpen aria-hidden="true"/><span title={row.title}>{row.title}</span></a>)}</nav>
        </section>
      </div>
    </aside>
    {showingMemory?<ProjectMemory route={rawRoute}/>:showingLibrary?<ProjectLibrary route={rawRoute}/>:<div className="wd-resource-content" aria-busy={busy}>
      {collectionId&&<a className="wd-resource-back" href="#resources/knowledge"><ArrowLeft size={15}/>知识库</a>}
      <header className="wd-resource-header">
        <div>
          {showingItem && <a href={backTo.current} className="wd-resource-back"><ArrowLeft size={15}/>返回资料</a>}
          <h1>{title}</h1>
          {description && <p>{description}</p>}
        </div>
        {view==='knowledge'&&!writing&&<Button asChild><a href={writeHref(collectionId)}><Plus size={16}/>新增知识标题</a></Button>}
        {!showingItem && !inTrash && view!=='knowledge' && <div className="wd-resource-heading-actions">
          <Button asChild variant="ghost"><a href="#settings/resources">设置</a></Button>
          <details {...menuProps} ref={newMenu} className="wd-resource-menu"><summary><Plus size={16}/>新建</summary>
            <div>
              <button type="button" onClick={() => begin('page')}><FilePlus2/>新建页面</button>
              {onNewPresentation && <button type="button" onClick={() => { if (newMenu.current) newMenu.current.open = false; onNewPresentation(); }}><Presentation/>新建演示文稿</button>}
              <button type="button" onClick={() => begin('link')}><Link2/>收录链接</button>
              <button type="button" onClick={() => begin('file')}><Upload/>收录文件</button>
              <button type="button" onClick={() => begin('collection')}><BookOpen/>新建知识方向</button>
            </div>
          </details>
        </div>}
        {showingItem && item && <div className="wd-resource-heading-actions">
          {item.kind === 'page' && (item.collection_id || item.sections) && !item.trashed &&
            <Button type="button" disabled={!loadedFor} onClick={() => begin('page', item, 'new')}><Plus size={15}/>新增内容</Button>}
          {!item.trashed && reference?.trim() && <Button type="button" variant="outline" onClick={() => void copyReference()}><ClipboardCopy size={15}/>复制引用</Button>}
          {!item.trashed && <Button type="button" variant="outline" disabled={!loadedFor} onClick={() => begin(item.kind, item)}><Pencil size={15}/>编辑</Button>}
          <Button type="button" variant="ghost" onClick={() => void changeTrash(item)} disabled={actionBusy}>{item.trashed ? <RotateCcw size={15}/> : <Trash2 size={15}/>
          }{item.trashed ? '恢复资料' : '移入回收站'}</Button>
        </div>}
      </header>

      {writing&&loadedFor===listingKey&&<KnowledgeEditor key={rawRoute} route={rawRoute} collections={catalog.collections} onSaved={()=>setRevision(n=>n+1)}/>}
      {!showingItem && !writing && <div className="wd-resource-toolbar">
        <label className="wd-resource-search"><Search size={17} aria-hidden="true"/><input type="search" maxLength={300} aria-label={showingCollections ? '搜索知识库' : '搜索资料'} value={query} onChange={event => filter(event.target.value, category)} placeholder={showingCollections ? '搜索方向、标题或正文' : '搜索资料'}/></label>
        {canClear && !emptyFiltered && <Button type="button" variant="ghost" size="sm" onClick={clearFilters}>清除筛选</Button>}
        {collectionId&&<div className="wd-resource-filter" aria-label="知识条目类型">
          {['','专业知识','长期共识','参考资料'].map(t=><button key={t} type="button" aria-pressed={knowledgeType===t} onClick={()=>setKnowledgeType(t)}>{t||'全部'}</button>)}
        </div>}
        {!showingCollections && !collectionId && <><div className="wd-resource-filter" aria-label="资料类型"><button type="button" aria-pressed={!category} onClick={() => filter(query, '')}>全部</button>{Object.entries(categories).map(([name, config]) => <button type="button" key={name} aria-pressed={category === name} onClick={() => filter(query, name as Category)}>{config.label}</button>)}</div>
          <div className="wd-resource-layout" aria-label="显示方式"><Button type="button" variant="ghost" size="icon-sm" aria-label="卡片视图" aria-pressed={layout === 'cards'} onClick={() => setLayout('cards')}><Grid2X2/></Button><Button type="button" variant="ghost" size="icon-sm" aria-label="列表视图" aria-pressed={layout === 'list'} onClick={() => setLayout('list')}><List/></Button></div></>}
      </div>}

      {readError && <div className="wd-resource-error" role="alert"><span>{readError}</span><Button type="button" variant="outline" onClick={() => {
        setError('');if(showingItem&&error)retryDetail(n=>n+1);else setRevision(current=>current+1);
      }}>刷新</Button></div>}
      {copyError && <p className="wd-resource-error" role="alert">{copyError}</p>}
      {notice && <p className="wd-resource-notice" role="status">{notice}</p>}
      {busy&&!readError&&<p className="wd-resource-muted wd-resource-loading" role="status">正在读取资料…</p>}
      {showingItem && item && <div className="wd-resource-detail">
        <div className="wd-resource-item-info"><span>{categories[item.category]?.label || '文件'}</span><time dateTime={new Date(item.updated * 1000).toISOString()}>更新于 {dateLabel(item.updated)}</time>{item.trashed && <span>回收站</span>}</div>
        {item.collection_id&&collectionTitles.has(item.collection_id)&&<a className="wd-resource-back" href={href('knowledge',item.collection_id)}><BookOpen size={15}/>{collectionTitles.get(item.collection_id)}</a>}
        {item.knowledge_origin&&<a className="wd-resource-back" href={knowledgeHref(item.knowledge_origin)}>回查{item.knowledge_origin.kind==='memory'?'项目记忆':'会话原文'}<ArrowUpRight size={15}/></a>}
        {item.source_workspace && <p className="wd-resource-item-note">来源工作区 · {item.source_workspace.project_name} / {item.source_workspace.file}</p>}
        {item.note && <p className="wd-resource-item-note">{item.note}</p>}
        {item.tags?.length ? <div className="wd-resource-tags">{item.tags.map(tag => <span key={tag}>{tag}</span>)}</div> : null}
        {item.kind === 'page' && <>
          {(item.intro ?? item.body) || !item.collection_id && !item.sections
            ? <section className="wd-resource-detail-card"><PageContent item={item}/></section>
            : !item.sections && !item.trashed && <p className="wd-resource-muted">点击「新增内容」，在这个标题下逐条记录知识。</p>}
          {item.sections?.map(section => <section key={section.id} className="wd-resource-detail-card wd-knowledge-page-section">
            <header><h2>{section.title}</h2>
              {!item.trashed && <Button type="button" size="sm" variant="ghost" disabled={!loadedFor}
                aria-label={'编辑内容 · ' + section.title} onClick={() => begin('page', item, section)}><Pencil size={14}/>编辑内容</Button>}
            </header>
            <Markdown text={section.body}/>
          </section>)}
        </>}
        {item.kind === 'file' && <FilePreview key={item.id} item={item}/>}
        {item.kind === 'link' && <section className="wd-resource-detail-card wd-resource-link"><Visual category="link"/>{link ? <a href={link.href} target="_blank" rel="noopener noreferrer">{link.href}<ArrowUpRight size={15}/></a> : <p>网址不可用。</p>}</section>}
      </div>}

      {showingCollections&&!writing&&!readError&&<div hidden={loadedFor!==listingKey}>
        <KnowledgeHome collections={catalog.collections} items={catalog.items} query={query} onCreate={()=>begin('collection')}/></div>}

      {loadedFor === listingKey && !showingItem && !showingCollections && (rows.length ? <div className={'wd-resource-grid wd-resource-' + layout}>
        {rows.map(row => <article className="wd-resource-card" key={row.id}>
          <a href={itemHref(row.id)}><Visual category={row.category}/><span className="wd-resource-card-text"><strong>{row.title}</strong><small>{collectionId?knowledgeTag(row):categories[row.category]?.label || '文件'} · {dateLabel(row.trashed_at || row.updated)}{showCollection&&row.collection_id&&collectionTitles.has(row.collection_id) ? ' · '+collectionTitles.get(row.collection_id) : ''}{showSource&&row.source_workspace ? ' · 来源工作区 '+ row.source_workspace.project_name : ''}</small></span></a>
          <details {...menuProps} className="wd-resource-card-menu"><summary aria-label={'更多操作：' + row.title}><Ellipsis aria-hidden="true" size={18}/></summary><div><button type="button" disabled={actionBusy} onClick={() => void changeTrash(row)}>{row.trashed ? <RotateCcw size={15}/> : <Trash2 size={15}/>} {row.trashed ? '恢复资料' : '移入回收站'}</button></div></details>
        </article>)}
      </div> : !busy && !error && <Empty icon={inTrash ? <Trash2 size={26}/> : <FolderOpen size={26}/>} title={collectionId?(knowledgeType||query.trim()?'没有匹配条目':'这个方向还没有知识条目'):query.trim() || category ? '没有匹配的资料' : inTrash ? '回收站为空' : '无收录资料'}>
        {canClear && <Button type="button" variant="outline" onClick={clearFilters}>清除筛选</Button>}
        {!query.trim() && !category && !inTrash && !collectionId && <div className="wd-resource-empty-actions"><Button type="button" variant="outline" onClick={() => begin('page')}><FilePlus2 size={15}/>新建页面</Button><Button type="button" variant="ghost" onClick={() => begin('file')}><Upload size={15}/>收录文件</Button></div>}
      </Empty>)}
    </div>}
    {editor && <ResourceDialog state={editor} collectionId={collectionId} collections={catalog.collections} onClose={() => setEditor(null)} onSave={save}/>}
  </section>;
}
