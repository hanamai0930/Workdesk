import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import { Link, Package, ScrollText, Search } from 'lucide-react';
import {SceneSharing} from './scene-sharing';
import {presetLabels} from '../lib/preset-labels';
import { loadLegacyModule } from '../core/legacy-loader';
import { coreClient } from '../core/client';
import {NativeCapabilities} from './native-capabilities';
import { Button } from '../components/ui/button';
import { Card } from '../components/ui/card';
import { NativeSelect } from '../components/ui/native-select';

type ManagementRequest = {
  id: string;
  state: string;
  text: string;
};

type ManagementBridge = {
  render(): Promise<void>;
  snapshot(): { data?: { requests: ManagementRequest[] }; error?: string };
  subscribe(listener: () => void): () => void;
};

type ExtensionEntry = {
  id: string;
  revision: string;
  name: string;
  enabled: boolean;
  source?: string;
  updated?: number;
  kind?: string;
};

type ExtensionCatalog = {
  capabilities: (ExtensionEntry & { kind: string; skills?: { description?: string }[] })[];
  extensions: (ExtensionEntry & { config?: { transport?: string } })[];
  builtin_extensions?: ExtensionEntry[];
  checked_tools: Record<string, unknown[]>;
  versions?: { owner: string; updated: number }[];
  scenes: {
    categories: { id: string; name: string }[];
    presets: (ExtensionEntry & { scene: string; default: boolean })[];
  };
};

type Support = {
  command<T>(kind: string, payload: object): Promise<T>;
};

const extensionTabs = [
  ['plugins', '插件', Package], ['skills', '技能', ScrollText], ['mcp', 'MCP 连接', Link],
] as const;
type Category = typeof extensionTabs[number][0];
const pageSize = 12;

function support() {
  return (window as Window & { WorkdeskSupport?: Support }).WorkdeskSupport!;
}

function SettingsLink({ href, label, context }: { href: string; label: string; context?: string }) {
  return <Button asChild variant="outline" className="wd-settings-button"><a href={href} aria-label={context?label+' '+context:undefined}>{label}</a></Button>;
}

function extensionEditor(tab: Category | 'scenes', entry?: ExtensionEntry) {
  const action = tab === 'scenes' ? 'edit' : 'view';
  return `#extensions/${tab}/${entry ? `${action}/${encodeURIComponent(entry.id)}` : 'add'}`;
}

function ExtensionEntries({catalog, category, busy, toggle, navigation}: {
  catalog: ExtensionCatalog; category: Category; busy: boolean; toggle: (entry: ExtensionEntry) => void; navigation: ReactNode;
}) {
  const [views,setViews] = useState<Partial<Record<Category,{query:string;page:number}>>>({});
  const {query,page} = views[category] ?? {query:'',page:1};
  const show = (query:string,page:number)=>setViews(previous=>({...previous,[category]:{query,page}}));
  const [, label, Icon] = extensionTabs.find(([id])=>id===category)!;
  const added = new Map<string,number>();
  for (const version of catalog.versions || []) {
    added.set(version.owner,Math.min(added.get(version.owner) ?? Infinity,version.updated));
  }
  const entries = category==='mcp' ? [
    ...(catalog.builtin_extensions||[]).map(row=>({row,description:'内置 MCP · 绑定分工、执行权限和交接顺序'})),
    ...catalog.extensions.map(row=>{
      const tools=catalog.checked_tools?.[row.id];
      return {row,description:[row.config?.transport==='http'?'HTTP':'本地 stdio',Array.isArray(tools)?(tools.length?'已检查':'暂无可调用工具'):'未检查',row.source].filter(Boolean).join(' · ')};
    }),
  ] : catalog.capabilities.filter(row=>row.kind===(category==='skills'?'skill':'plugin')).map(row=>({
    row, description: row.skills?.[0]?.description || row.source || '',
  }));
  const search = query.trim().toLocaleLowerCase();
  const importedAt = (row: ExtensionEntry) => added.get(row.id) ?? row.updated ?? 0;
  const filtered = entries.filter(({row,description})=>(row.name+' '+description).toLocaleLowerCase().includes(search))
    .sort((a,b)=>importedAt(a.row)-importedAt(b.row));
  const pages = Math.max(1,Math.ceil(filtered.length/pageSize));
  const current = Math.min(page,pages);
  const results = filtered.slice((current-1)*pageSize,current*pageSize);
  return <>
    <div className="wd-extension-top">{navigation}
      <label className="wd-extension-search"><Search aria-hidden="true"/><input type="search" value={query} aria-label={'搜索'+label} placeholder={'搜索'+label}
        onChange={event=>show(event.currentTarget.value,1)}/></label>
    </div>
    <p className="wd-extension-count" role="status">{search?'找到':'共'} {filtered.length} 项</p>
    {results.length ? <ul className="wd-extension-grid">
      {results.map(({row,description})=><li className="wd-extension-card" key={row.id}>
        <a href={extensionEditor(category,row)} aria-label={row.name} title={row.name}>
          <span className="wd-extension-icon"><Icon aria-hidden="true"/></span>
          <span className="wd-extension-copy"><strong>{row.name}</strong>{description&&<small title={description}>{description}</small>}</span>
        </a>
        <input className="wd-settings-switch" type="checkbox" role="switch" aria-label={`启用 ${row.name}`} checked={row.enabled}
          disabled={busy} onChange={()=>toggle(row)}/>
      </li>)}
    </ul> : <Card className="wd-settings-card"><p className="wd-settings-empty">{search?'没有匹配的条目。':`暂无${label}。`}</p></Card>}
    {pages>1&&<nav className="wd-extension-pages" aria-label="扩展列表分页">
      <span>第 {current} / {pages} 页</span>
      <Button variant="outline" size="sm" disabled={current===1} onClick={()=>show(query,current-1)}>上一页</Button>
      <Button variant="outline" size="sm" disabled={current===pages} onClick={()=>show(query,current+1)}>下一页</Button>
    </nav>}
  </>;
}

export function SettingsExtensions({focus}:{focus?:string}) {
  const [catalog, setCatalog] = useState<ExtensionCatalog>();
  const category = extensionTabs.find(([id])=>focus===id)?.[0] ?? 'plugins';
  const nativeTab = focus==='native'||!!focus?.startsWith('native-');
  const sceneTab = focus==='scenes';
  const [sceneId, setSceneId] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const catalogRead = useRef<AbortController | null>(null);
  useEffect(() => {
    setError('');
    if(nativeTab)return;
    const read=new AbortController();
    catalogRead.current=read;
    coreClient.request<ExtensionCatalog>('v1/extensions',{signal:read.signal}).then(data => {
      if (!read.signal.aborted) setCatalog(data);
    }).catch(() => {
      if (!read.signal.aborted) setError('无法读取扩展列表。');
    });
    return () => { read.abort(); catalogRead.current=null; };
  }, [refresh,nativeTab]);

  async function toggle(row: ExtensionEntry, type: 'capability' | 'extension') {
    if (busy) return;
    const read=catalogRead.current;
    setBusy(true);
    setError('');
    try {
      if(row.kind==='WORKSPACE_COLLABORATION')await support().command('workspace-collaboration.enable',{revision:row.revision,enabled:!row.enabled});
      else await support().command(`${type}.enable`, { id: row.id, revision: row.revision, enabled: !row.enabled });
      if(read&&!read.signal.aborted){
        const data=await coreClient.request<ExtensionCatalog>('v1/extensions',{signal:read.signal});
        if(!read.signal.aborted)setCatalog(data);
      }else setRefresh(n=>n+1);
    } catch {
      if(!read?.signal.aborted)setError('未确认启用状态，请刷新列表。');
    } finally {
      setBusy(false);
    }
  }

  const scenes = catalog?.scenes.categories || [];
  const selectedScene = scenes.find(scene => scene.id === sceneId) || scenes[0];
  const presets = catalog?.scenes.presets.filter(preset => preset.scene === selectedScene?.id) || [];
  const defaultPreset = presets.find(preset => preset.default && preset.enabled);
  const display = presetLabels(presets, scenes);
  const compactCatalog = !nativeTab&&!sceneTab&&catalog;
  const navigation = <><nav className="wd-settings-tabs" aria-label="扩展分类">
    {extensionTabs.map(([id,label])=><a key={id} href={'#settings/extensions/'+id} aria-current={!nativeTab&&!sceneTab&&category===id?'page':undefined}>{label}</a>)}
    <a href="#settings/extensions/scenes" aria-current={sceneTab?'page':undefined}>提示词与预设</a>
    <a href="#settings/extensions/native" aria-current={nativeTab?'page':undefined}>伙伴自带能力</a>
  </nav>
    {!nativeTab&&<SettingsLink href={'#extensions/'+(sceneTab?'scenes':category)}
      label={sceneTab?'管理全部预设':'管理'+extensionTabs.find(([id])=>id===category)![1]}/>}
  </>;
  return <>
    {!compactCatalog&&<div className="wd-extension-top">{navigation}</div>}
    {error && <div className="wd-settings-row" role="alert"><span className="wd-settings-copy">{error}</span>
      <Button variant="outline" className="wd-settings-button" disabled={busy} onClick={() => setRefresh(count => count + 1)}>刷新列表</Button>
    </div>}
    {compactCatalog&&<ExtensionEntries category={category} catalog={compactCatalog} busy={busy} navigation={navigation}
      toggle={row=>void toggle(row,category==='mcp'?'extension':'capability')}/>}
    {!nativeTab&&!catalog&&!error&&<p className="wd-settings-empty" role="status">正在读取扩展…</p>}
    {sceneTab&&catalog&&<section className="wd-settings-group">
      <Card className="wd-settings-card gap-0 py-0 shadow-none">
        <h2 className="wd-settings-card-title">场景与预设</h2>
          <div className="wd-settings-row">
            <div className="wd-settings-copy"><h3>选择场景</h3></div>
            <div className="wd-settings-value"><NativeSelect aria-label="选择场景" value={selectedScene?.id || ''} onChange={event => setSceneId(event.currentTarget.value)}>
              {scenes.map(scene => <option key={scene.id} value={scene.id}>{scene.name}</option>)}
            </NativeSelect></div>
          </div>
          <div className="wd-settings-row">
            <div className="wd-settings-copy wrap-anywhere">
              <h3>{defaultPreset ? display(defaultPreset).label : '工作端默认'}</h3><p>默认预设</p>
            </div>
            {defaultPreset && <div className="wd-settings-value">
              <SettingsLink href={extensionEditor('scenes',defaultPreset)} label="编辑预设" context={display(defaultPreset).label}/>
            </div>}
          </div>
          {presets.filter(preset=>preset!==defaultPreset).map(preset=><div className="wd-settings-row" key={preset.id}>
            <div className="wd-settings-copy wrap-anywhere"><h3>{display(preset).label}</h3><p>{preset.enabled?'已启用':'已停用'}</p></div>
            <div className="wd-settings-value"><SettingsLink href={extensionEditor('scenes',preset)} label="编辑预设" context={display(preset).label}/></div>
          </div>)}
          {selectedScene&&<div className="wd-settings-actions"><SettingsLink href={extensionEditor('scenes')+'/'+encodeURIComponent(selectedScene.id)} label="新建预设"/></div>}
      </Card>
    </section>}
    {nativeTab&&<NativeCapabilities key={focus} initialPartner={focus?.startsWith('native-')?focus.slice(7):undefined}/>}
    {sceneTab&&catalog&&<SceneSharing catalog={catalog} refresh={()=>setRefresh(n=>n+1)}/>}
    <div className="wd-extension-links">
      <SettingsLink href="#extensions/records" label="加载与操作记录"/>
    </div>
  </>;
}

const requestStates: Record<string, string> = {
  PARSING: '正在解析', WAITING_INPUT: '等待补充', NEEDS_RECONCILIATION: '待核对', APPLIED: '已处理', FAILED: '处理失败', CANCELLED: '已取消',
};

export function SettingsManagementSummary() {
  const bridge = () => (window as Window & { WorkdeskManagement?: ManagementBridge }).WorkdeskManagement;
  const [management, setManagement] = useState(bridge);
  const [loadError, setLoadError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (management) return;
    let active = true;
    setLoadError(false);
    void loadLegacyModule('management').then(() => {
      if (!active) return;
      const loaded = bridge();
      if (loaded) setManagement(loaded);
      else setLoadError(true);
    }).catch(() => { if (active) setLoadError(true); });
    return () => { active = false; };
  }, [management, attempt]);
  if (management) return <ManagementSummaryContent management={management}/>;
  return <div className="wd-settings-row"><span role="status">{loadError ? '无法加载管理记录。' : '正在加载管理记录…'}</span>
    {loadError && <Button variant="outline" onClick={() => setAttempt(n => n + 1)}>重试</Button>}</div>;
}

function ManagementSummaryContent({management}: {management: ManagementBridge}) {
  const state = useSyncExternalStore(management.subscribe, management.snapshot);
  const requests = state.data?.requests;
  useEffect(() => {
    void management.render();
  }, [management]);
  return <>
    <section className="wd-settings-group"><Card className="wd-settings-card gap-0 py-0 shadow-none">
      <h2 className="wd-settings-card-title">管理记录</h2>
      {state.error&&<p role="alert">{state.error}</p>}
      {requests?.slice(0, 5).map(row => <div className="wd-settings-row" key={row.id}>
        <div className="wd-settings-copy"><h3>{row.text.length > 120 ? row.text.slice(0, 120) + '…' : row.text}</h3></div>
        <div className="wd-settings-value"><span>{requestStates[row.state] || '待查看'}</span>
          <SettingsLink href={'#management/' + encodeURIComponent(row.id)} label="查看"/>
        </div>
      </div>)}
      {!state.error && !requests?.length &&
        <p className="wd-settings-empty" role="status">{requests ? '暂无管理请求。' : '正在读取请求…'}</p>}
      <div className="wd-settings-actions"><SettingsLink href="#management" label="查看全部管理记录"/></div>
    </Card></section>
  </>;
}
