import { createPortal } from 'react-dom';
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ComponentType, ReactNode } from 'react';
import { Archive, ArrowRight, Bell, ChevronDown, ChevronRight, Database, Folder, Gauge, History, Keyboard, LayoutGrid, LibraryBig, LifeBuoy, MessageSquare, Moon, Plug, Search, Settings, ShieldCheck, Sun, Users, Wrench } from 'lucide-react';
import { Button } from '../components/ui/button';
import { Card } from '../components/ui/card';
import { Input } from '../components/ui/input';
import { NativeSelect } from '../components/ui/native-select';
import { CompatibilityReview } from './settings-compatibility';
import { BackupPlanPanel, PortablePreferences, DiagnosticExport } from './settings-maintenance';
import { AppearancePanel } from './settings-appearance';
import { SettingsAccounts } from './settings-accounts';
import { SettingsPartners } from './partners';
import { SettingsUsage } from './settings-usage';
import { SettingsInbox } from './settings-inbox';
import { SettingsTokenUsage } from './settings-token-usage';
import { SettingsWorkUsage } from './settings-work-usage';
import { UsageSourceScope } from './settings-usage-source';
import { ApiCredits, SettingsProjectUsage } from './settings-project-budget';
import { SettingsExtensions, SettingsManagementSummary } from './settings-extensions';
import { connectionName, partnerIds, partnerName } from '../lib/partner-labels';
import type { TurnConnection } from './task-model-picker';
import { KitEditor } from './workspace-kit';
import { ArchivedWorkspace, LocalWorkspaceStorage } from './settings-workspace';

type Destination = { name: string; href: string; Icon: ComponentType; aliases: string };
type NoticeKind = 'approval' | 'failure' | 'review';
type WorkAccessValue = 'workspace' | 'auto' | 'full';
type WorkAccessOption = {
  partner_id: string;
  name: string;
  default: WorkAccessValue;
  modes: { id: WorkAccessValue; name: string; description?: string; supported: boolean; reason?: string }[];
};
type Snapshot = {
  launch: string;
  close: string;
  opener: string;
  userNickname?: string;
  assistantNicknames?: Record<string,string|string[]>;
  notifications: Record<NoticeKind, boolean>;
  connectionNoticeSeconds: number;
  workAccess: Record<string, WorkAccessValue>;
  workAccessOptions?: WorkAccessOption[];
  lastRecovery?: {at: number; source: 'defaults' | 'backup'; original: string};
  recovery?: {revision: string; backup: {workDirectory: string; workAccess: Record<string, string>} | null};
  chatApiModels?: Record<string, string[]>;
  chatWebProviders?: {id: string; name: string}[];
  chatDefaults?: {route: string; model: string; provider: string; apiProvider?: string} | null;
  workDirectory?: string;
  resourceView?: 'cards' | 'list';
  resourceCollection?: boolean;
  resourceSource?: boolean;
  recordsPageSize?: number;
};
type Notice = { kind: NoticeKind; title: string; href: string; at?: number };
type PreferencesBridge = {
  get(): Snapshot;
  recover(source: 'defaults' | 'backup'): Promise<Snapshot>;
  reload(): Promise<Snapshot>;
  save(key: keyof Snapshot, value: Snapshot[keyof Snapshot]): Promise<Snapshot>;
  getAttention(signal?:AbortSignal): Promise<{ items: Notice[] }>;
};
type SettingsProps = {
  data?: { health?: { program_base?: string; implementation?: string }; storage?: { library?: string } };
  theme: string;
  busy?: boolean;
  pending?: string;
  diagnostics?: boolean;
  appearance?: any;
  page?: string;
  focus?: string;
  detail?: string;
};

const groups: { title: string; items: Destination[] }[] = [
  { title: '连接与工作', items: [
    { name: '伙伴连接', href: '#settings/partners', Icon: Users, aliases: '账号 连接 工作端 安装 登录 API 模型 ChatGPT Qwen DeepSeek Claude Grok Gemini Kimi GLM' },
  ] },
  { title: '偏好', items: [
    { name: '常规', href: '#settings/general', Icon: Settings, aliases: '启动 关闭窗口 确认 文件 打开方式 对话昵称 称呼' },
    { name: '外观', href: '#settings/appearance', Icon: Sun, aliases: '浅色 深色 主题 色彩 区域配色 工作台 字体 字号 密度' },
    { name: '键盘快捷键', href: '#settings/shortcuts', Icon: Keyboard, aliases: 'Enter Ctrl K Esc 发送 关闭 搜索' },
    { name: '通知', href: '#settings/notifications', Icon: Bell, aliases: '审批 失败 提醒 连接提示时长 浮层' },
  ] },
  { title: '执行', items: [
    { name: '执行与权限', href: '#settings/access', Icon: ShieldCheck, aliases: '审批 文件 网络 命令 PowerShell 默认 工作端' },
    { name: '额度与用量', href: '#settings/usage', Icon: Gauge, aliases: '预算 费用 使用情况 账单 预留' },
  ] },
  { title: '资料', items: [
    { name: '资料空间', href: '#settings/resources', Icon: LibraryBig, aliases: '默认视图 卡片 列表 知识库 来源 资料库' },
    { name: '数据与记录', href: '#settings/records', Icon: Archive, aliases: '归档 恢复 导入 导出 Markdown JSON 项目外 工作目录 自然语言管理 管理记录 请求' },
    { name: '已归档的聊天与项目', href: '#settings/archives', Icon: MessageSquare, aliases: '归档 聊天 项目 恢复 取消归档 删除' },
    { name: '本地存储与恢复', href: '#settings/storage', Icon: Database, aliases: '备份 恢复 迁移 资料库 工作台配置' },
  ] },
  { title: '资料与扩展', items: [
    { name: '插件与 Skills', href: '#settings/extensions', Icon: Plug, aliases: '插件 Skill MCP 安装 场景 能力预设 自定义工具' },
  ] },
  { title: '帮助与维护', items: [
    { name: '运行与恢复', href: '#settings/operations', Icon: Wrench, aliases: '运行核对 操作回执 接管 快照' },
    { name: '帮助与诊断', href: '#settings/diagnostics', Icon: LifeBuoy, aliases: '工程 版本 路径 服务状态 重载 回执' },
  ] },
];

const destinations = groups.flatMap(group => group.items.map(item => ({ ...item, group: group.title })));
const hasTray = (window as Window & { WorkdeskDesktop?: { tray?: boolean } }).WorkdeskDesktop?.tray === true;
const searchable = [
  { name: '启动时打开', href: '#settings/general/launch', Icon: Settings, group: '常规', aliases: '启动 Chat Work 上次页面' },
  { name: hasTray ? '关闭窗口与托盘' : '关闭窗口前确认', href: '#settings/general/close', Icon: Settings, group: '常规', aliases: '关闭快捷键 窗口 托盘 退出' },
  { name: '文件默认打开方式', href: '#settings/general/opener', Icon: Folder, group: '常规', aliases: '文件资源管理器 编辑器' },
  { name: '用户昵称', href: '#settings/general/user-nickname', Icon: MessageSquare, group: '常规', aliases: '对话称呼 User 显示名称' },
  { name: '伙伴称呼', href: '#settings/general/assistant-nickname', Icon: MessageSquare, group: '常规', aliases: 'AI 称呼 助手昵称 模型称呼 显示名称 AI昵称 别名 点名' },
  { name: '提示词与预设', href: '#settings/extensions/scenes', Icon: MessageSquare, group: '插件与 Skills', aliases: '系统提示词 提示词预设 场景 prompt' },
  { name: '伙伴自带能力', href: '#settings/extensions/native', Icon: Plug, group: '插件与 Skills', aliases: '原生能力 官方工作端' },
  { name: '记忆整理与取用设置', href: '#resources/memory?settings=1', Icon: LibraryBig, group: '资料空间', aliases: '记忆设置 记忆与项目接续 空闲整理 取用权限' },
  { name: '任务收件箱', href: '#settings/notifications/inbox', Icon: Bell, group: '通知', aliases: '待办 待处理 任务提醒' },
  { name: '工作台配置包与恢复', href: '#settings/storage/kit', Icon: Archive, group: '本地存储与恢复', aliases: '导入工具配置包 自定义工具 导出' },
  { name: '空间管理', href: '#settings/storage/space', Icon: Database, group: '本地存储与恢复', aliases: '本地空间 临时工作区 磁盘 占用 清理 阈值' },
  { name: 'Chat 接入', href: '#settings/chat', Icon: MessageSquare, group: '伙伴连接', aliases: '渠道 DeepSeek API 官网 聊天 历史' },
  { name: '伙伴默认模型', href: '#settings/models', Icon: Users, group: '伙伴连接', aliases: '思考强度 推理 官方工作端 默认型号' },
  { name: '默认审批方式', href: '#settings/access/default', Icon: ShieldCheck, group: 'Work 权限', aliases: '默认权限 自动审核 请求批准' },
  { name: '查看与恢复归档', href: '#settings/records/archives', Icon: Archive, group: '数据与记录', aliases: '历史 归档 恢复' },
  { name: '查看与导出记录', href: '#settings/records/export', Icon: Archive, group: '数据与记录', aliases: '导出 Markdown JSON 下载' },
];
const overview: Destination = { name: '总览', href: '#settings', Icon: LayoutGrid, aliases: '设置 概览' };
const noticeLabels: Record<NoticeKind, string> = { approval: '需要我审批', failure: '运行失败', review: '历史记录' };
const shortcutRows = [
  ['在设置中搜索', ['Ctrl', 'K']],
  ['在工作台搜索记录', ['Ctrl', 'K']],
  ['发送消息或工作要求', ['Enter']],
  ['输入换行', ['Shift', 'Enter']],
  [hasTray ? '将工作台收进系统托盘' : '关闭桌面窗口（沿用关闭确认设置）', ['Ctrl', 'W']],
  ['关闭菜单或弹窗', ['Esc']],
] as const;
const panelShortcuts = [
  ['打开或收起右侧工具栏', ['Ctrl', 'Shift', 'B']],
  ['切换右栏全宽视图（右栏已打开时）', ['Ctrl', 'Shift', 'F']],
] as const;

function preferencesBridge() {
  return (window as Window & { WorkdeskSettingsPreferences?: PreferencesBridge }).WorkdeskSettingsPreferences;
}

type PreferenceFeedback = { target: string | null; message: string; kind: 'saving' | 'success' | 'error' };
const FeedbackContext = createContext<PreferenceFeedback | null>(null);
function FeedbackMessage({ feedback, inline = false }: { feedback: PreferenceFeedback; inline?: boolean }) {
  return <p className={(inline?'wd-settings-inline-feedback ':'wd-settings-feedback ') + feedback.kind}
    role={feedback.kind==='error'?'alert':'status'} aria-live={feedback.kind==='error'?'assertive':'polite'}>{feedback.message}</p>;
}

function SettingsNavigation({ page, search, setSearch }: { page: string; search: string; setSearch: (value: string) => void }) {
  const keywords = search.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const matches = [...searchable, ...destinations].filter(item => keywords.every(word => (item.name + ' ' + item.aliases + ' ' + item.group).toLocaleLowerCase().includes(word)));
  const current = page ? '#settings/' + page : '#settings';
  const nav = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (!search && nav.current?.closest('#wb-settings-sidebar') && nav.current.getClientRects().length)
      nav.current.querySelector('a[aria-current="page"]')?.scrollIntoView({ block: 'nearest' });
  }, [page, search]);
  function navItem(item: Destination, group?: string) {
    const Icon = item.Icon;
    return <a key={item.href} href={item.href} aria-current={item.href === current ? 'page' : undefined}>
      <Icon aria-hidden="true"/><span>{item.name}{group && <small>{group}</small>}</span>
    </a>;
  }
  return <nav className="wd-settings-nav" aria-label="设置分类" ref={nav}>
    <span className="wd-settings-nav-title">设置</span>
    <label className="wd-settings-search">
      <Search aria-hidden="true"/><input type="search" data-settings-search aria-label="搜索设置" placeholder="搜索设置" value={search}
        onChange={event => setSearch(event.currentTarget.value)}
        onKeyDown={event => {
          if (event.key === 'Escape' && search) {
            event.stopPropagation();
            event.preventDefault();
            setSearch('');
          }
          if (event.key === 'Enter' && keywords.length && matches.length && !event.nativeEvent.isComposing) {
            event.preventDefault();
            setSearch('');
            window.location.hash = matches[0].href;
          }
        }}/>
    </label>
    {keywords.length ? <div className="wd-settings-nav-items">
      {matches.length ? matches.map(item => navItem(item, item.group)) : <p role="status">未找到相关设置</p>}
    </div> : <>
      <div className="wd-settings-nav-items">{navItem(overview)}</div>
      {groups.map(group => <div className="wd-settings-nav-group" key={group.title}>
        <h2>{group.title}</h2><div className="wd-settings-nav-items">{group.items.map(item => navItem(item))}</div>
      </div>)}
    </>}
  </nav>;
}

function Group({ title, children, inside = true }: { title?: string; children: ReactNode; inside?: boolean }) {
  return <section className="wd-settings-group">
    {title && !inside && <h2 className="wd-settings-group-title">{title}</h2>}
    <Card className="wd-settings-card gap-0 py-0 shadow-none">
      {title && inside && <h2 className="wd-settings-card-title">{title}</h2>}
      {children}
    </Card>
  </section>;
}

function Row({ label, Icon, children, target }: { label: string; Icon?: ComponentType; children: ReactNode; target?: string }) {
  const feedback = useContext(FeedbackContext), feedbackTarget = target || label;
  return <div className="wd-settings-row" data-settings-target={target} data-feedback-target={feedbackTarget} tabIndex={target ? -1 : undefined}>
    {Icon && <span className="wd-settings-icon"><Icon/></span>}
    <div className="wd-settings-copy"><h3>{label}</h3></div>
    <div className="wd-settings-value">{children}{feedback?.message && feedback.target===feedbackTarget && <FeedbackMessage feedback={feedback} inline/>}</div>
  </div>;
}

function LinkRow({ destination }: { destination: Destination }) {
  const { href, name, Icon } = destination;
  return <a className="wd-settings-row wd-settings-direct" href={href}>
    <span className="wd-settings-icon"><Icon/></span><span>{name}</span><ChevronRight aria-hidden="true"/>
  </a>;
}

function LinkButton({ href, children }: { href: string; children: ReactNode }) {
  return <Button asChild variant="outline" className="wd-settings-button"><a href={href}>{children}<ArrowRight aria-hidden="true"/></a></Button>;
}

function UsageNavigation({focus}: {focus?:string}) {
  const links=[['models','按伙伴／模型'],['activity','按日期'],['calls','按调用'],['tasks','按工作任务'],['projects','按项目']] as const;
  const details=links.some(([id])=>id===focus);
  return <>
    <nav className="wd-settings-tabs" aria-label="额度与用量分页">
      <a href="#settings/usage" aria-current={!details&&focus!=='budget'?'page':undefined}>账户额度</a>
      <a href="#settings/usage/models" aria-current={details?'page':undefined}>使用明细</a>
      <a href="#settings/usage/budget" aria-current={focus==='budget'?'page':undefined}>API 额度</a>
    </nav>
    {details&&<nav className="wd-settings-tabs" aria-label="使用明细分页">
      {links.map(([id,label])=><a key={id} href={'#settings/usage/'+id} aria-current={focus===id?'page':undefined}>{label}</a>)}
    </nav>}
  </>;
}

function SelectRow({ label, value, onChange, values, disabled = false, target, unavailableLabel }: { label: string; value: string; onChange: (value: string) => void; values: Record<string, string>; disabled?: boolean; target?: string; unavailableLabel?: string }) {
  return <Row label={label} target={target}><NativeSelect aria-label={label} value={value} disabled={disabled} onChange={event => onChange(event.currentTarget.value)}>
    {unavailableLabel && !Object.hasOwn(values,value) && <option value={value} disabled>{unavailableLabel}</option>}
    {Object.entries(values).map(([key, title]) => <option key={key} value={key}>{title}</option>)}
  </NativeSelect></Row>;
}

function DisplayNameRow({ label, target, value, placeholder, disabled, onSave }: {
  label: string; target: string; value: string; placeholder: string; disabled: boolean; onSave: (value: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const trimmed = draft.trim();
  const tooLong = [...trimmed].length > 40;
  const canSave = !disabled && !tooLong && trimmed !== value;
  return <Row label={label} target={target}>
    <form className="wd-settings-display-name" onSubmit={event => {
      event.preventDefault();
      if (canSave) onSave(trimmed);
    }}>
      <Input type="text" aria-label={label} autoComplete="off" placeholder={placeholder} value={draft}
        onChange={event => setDraft(event.currentTarget.value)} disabled={disabled} aria-invalid={tooLong || undefined}
        aria-describedby={tooLong ? target + '-length' : undefined}/>
      <Button type="submit" variant="outline" size="sm" aria-label={'保存' + label} disabled={!canSave}>保存</Button>
      {tooLong && <small id={target + '-length'}>最多 40 个字符</small>}
    </form>
  </Row>;
}

function PartnerNames({ values, disabled, focus, onSave }: {
  values: NonNullable<Snapshot['assistantNicknames']>; disabled: boolean; focus?: string;
  onSave: (id: string, value: string) => Promise<boolean | undefined>;
}) {
  const details = useRef<HTMLDetailsElement>(null);
  const [id, setId] = useState(partnerIds[0]);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [submitted, setSubmitted] = useState('');
  const feedback = useContext(FeedbackContext);
  useLayoutEffect(() => {
    if (details.current && focus === 'assistant-nickname') details.current.open = true;
  }, [focus]);
  const stored = (key: string) => {
    const value = values[key];
    return Array.isArray(value) ? value.join('、') : value || '';
  };
  const draft = drafts[id] ?? stored(id);
  const changed = (key: string) => drafts[key] !== undefined && drafts[key].trim() !== stored(key);
  const count = partnerIds.filter(key => stored(key)).length;
  const target = 'nickname-' + id;
  return <details ref={details} className="wd-partner-aliases">
    <summary data-settings-target="assistant-nickname">
      <strong>伙伴称呼</strong>
      <span>{partnerIds.some(changed) ? '有未保存的称呼' : count ? '已设置 ' + count + ' 位' : '使用默认名称'}</span>
      <ChevronDown aria-hidden="true"/>
    </summary>
    <form data-feedback-target={target} onSubmit={async event => {
      event.preventDefault();
      if (disabled || !changed(id)) return;
      setSubmitted(draft);
      if (await onSave(id, draft.trim())) {
        setDrafts(previous => { const next = {...previous}; delete next[id]; return next; });
      }
    }}>
      <NativeSelect aria-label="选择伙伴" value={id} disabled={disabled} onChange={event => setId(event.currentTarget.value)}>
        {partnerIds.map(key => <option key={key} value={key}>{partnerName(key)}{changed(key) ? ' *' : ''}</option>)}
      </NativeSelect>
      <textarea rows={1} aria-label={partnerName(id) + '的称呼'} autoComplete="off" placeholder="输入一个或多个称呼"
        aria-describedby="partner-names-help" value={draft} disabled={disabled}
        onChange={event => setDrafts({...drafts, [id]:event.currentTarget.value.replace(/[\r\n\t]+/g, ' ')})}
        onKeyDown={event => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }
        }}/>
      <Button type="submit" variant="outline" size="sm" aria-label={'保存' + partnerName(id) + '称呼'} disabled={disabled || !changed(id)}>保存</Button>
      <small id="partner-names-help">用空格、逗号、分号或顿号分隔。显示第一个称呼，句首 @ 任一称呼都能点名。清空并保存可恢复原名。</small>
      {feedback?.message && feedback.target === target && (feedback.kind === 'success' ? !changed(id) : submitted === draft) &&
        <FeedbackMessage feedback={feedback} inline/>}
    </form>
  </details>;
}

function ThemeControls({ theme }: { theme: string }) {
  return <div className="wd-settings-theme" role="group" aria-label="界面主题">{['light', 'dark', 'system'].map(next =>
    <Button key={next} variant={theme === next ? 'secondary' : 'ghost'} data-settings-theme={next} aria-pressed={theme === next}>
      {next === 'light' ? '浅色' : next === 'dark' ? '深色' : '跟随系统'}
    </Button>
  )}</div>;
}

function ProgramUpdate() {
  const [status, setStatus] = useState('');
  if (document.documentElement.dataset.workdeskChannel !== 'release') return null;
  async function open() {
    try {
      const res = await fetch('api/program-update', {method:'POST', headers:{'Content-Type':'application/json'}, body:'{}'});
      const result = await res.json();
      setStatus(res.ok && result.opened ? '请在更新窗口选择安装包。' : result.error || '无法打开更新窗口。');
    } catch { setStatus('无法连接当前实例。'); }
  }
  return <Row label="Workdesk 版本更新"><Button variant="outline" onClick={open}>选择更新包</Button><span role="status">{status}</span></Row>;
}

function Diagnostics({ data, diagnostics, busy, pending }: SettingsProps) {
  return <details className="wd-settings-diagnostics" open={diagnostics}>
    <summary><Wrench aria-hidden="true"/><span>服务与诊断</span><ChevronDown aria-hidden="true"/></summary>
    <div className="wd-settings-diagnostics-body">
      <h3>服务信息</h3><DiagnosticExport/>
      <dl>
        <dt>程序目录</dt><dd>{data?.health?.program_base || '未读取'}</dd>
        <dt>运行版本</dt><dd className="wd-settings-version">{data?.health?.implementation || '未读取'}</dd>
        <dt>资料位置</dt><dd>{data?.storage?.library || '未读取'}</dd>
      </dl>
      <div className="wd-settings-diagnostic-actions">
        <Button variant="outline" className="wd-settings-button" data-settings="reload" disabled={busy}>重载空闲控制服务</Button>
        <Button variant="outline" className="wd-settings-button" data-settings="refresh" disabled={busy}>刷新状态</Button>
        <LinkButton href="#control/receipts">操作回执</LinkButton>
      </div>
      {pending && <details className="wd-settings-receipt"><summary>最近操作</summary><code>{pending}</code> · <a href="#control/receipts">查询回执</a></details>}
    </div>
  </details>;
}

function NoticeList({ bridge, choices, inbox }: { bridge: PreferencesBridge; choices: Snapshot['notifications']; inbox?: {category:string;href:string;source_kind:string}[] }) {
  const [notices, setNotices] = useState<Notice[]>([]);
  const [status, setStatus] = useState('正在读取任务提醒…');
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setStatus('正在读取任务提醒…');
    bridge.getAttention(controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setNotices(Array.isArray(result.items) ? result.items : []);
      setStatus('');
    }).catch(error => {
      if (controller.signal.aborted) return;
      setNotices([]);
      setStatus(error instanceof Error ? error.message : '无法读取任务提醒。');
    });
    return () => controller.abort();
  }, [bridge, refresh]);
  const visible = notices.filter(item => {
    if (!choices[item.kind] || !/^#[a-z]/i.test(item.href)) return false;
    if (!inbox) return true;
    // Ready-for-acceptance items are all represented by the inbox, including handled and later pages.
    if (item.kind === 'review') return false;
    return !inbox.some(entry => entry.source_kind !== 'manual' && entry.href === item.href && entry.category === item.kind);
  });
  if (inbox && !visible.length && !status) return null;
  return <Group title={inbox ? '其他运行提醒' : '工作台提醒'}>
    {status ? <p className="wd-settings-empty" role="status">{status}</p> : visible.length ? visible.map((item, index) =>
      <a className="wd-settings-row wd-settings-direct" href={item.href} key={item.href + ':' + item.kind + ':' + index}>
        <span className="wd-settings-icon"><Bell/></span><span>{item.title}<small>{noticeLabels[item.kind]}</small></span><ChevronRight aria-hidden="true"/>
      </a>
    ) : <p className="wd-settings-empty">当前没有相关提醒。</p>}
    <div className="wd-settings-actions"><Button variant="outline" className="wd-settings-button" onClick={() => setRefresh(count => count + 1)}>刷新提醒</Button></div>
  </Group>;
}

function useSettingsRead<T>(route: string) {
  const [data, setData] = useState<T>();
  const [revision, setRevision] = useState(0);
  const [status, setStatus] = useState('正在读取…');
  useEffect(() => {
    const request = new AbortController();
    setStatus('正在读取…');
    fetch('api/v1/' + route, { cache: 'no-store', signal: request.signal }).then(async response => {
      if (!response.ok) throw Error('无法读取本机资料，请重试。');
      const value: T = await response.json();
      if (!request.signal.aborted) { setData(value); setStatus(''); }
    }).catch(() => {
      if (!request.signal.aborted) setStatus('无法读取本机资料，请重试。');
    });
    return () => request.abort();
  }, [route, revision]);
  return { data, status, refresh: () => setRevision(value => value + 1) };
}

function AccessDefault({ option, value, disabled, onSave }: {
  option: WorkAccessOption; value: WorkAccessValue; disabled: boolean; onSave: (next: WorkAccessValue) => void;
}) {
  const [pendingFull, setPendingFull] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const active = option.modes.find(mode => mode.id === value);
  const draft = pendingFull ? option.modes.find(mode => mode.id === 'full' && mode.supported) : undefined;
  function reset() { setPendingFull(false); setConfirmed(false); }
  return <>
    <Row label="默认审批方式" target="default"><NativeSelect aria-label="默认审批方式" value={draft?.id || value}
      disabled={disabled || !option.modes.some(mode => mode.supported)} onChange={event => {
        const mode = option.modes.find(item => item.id === event.currentTarget.value && item.supported);
        reset();
        if (!mode || mode.id === value) return;
        if (mode.id === 'full') setPendingFull(true);
        else onSave(mode.id);
      }}>
      {!active && <option value={value} disabled>原权限当前不可用，请重新选择</option>}
      {option.modes.map(mode => <option key={mode.id} value={mode.id} disabled={!mode.supported}>
        {mode.name}{!mode.supported ? '（不可用）' : ''}
      </option>)}
    </NativeSelect></Row>
    {(draft || active)?.description && <p className="wd-settings-note">{(draft || active)?.description}</p>}
    {draft && <div className="wd-access-confirm" data-feedback-target="default">
      <p>{option.name} 当前默认使用{active?.name || '原权限'}。保存后，沿用默认权限的连接将在新任务中使用完全访问。</p>
      <label><input type="checkbox" disabled={disabled} checked={confirmed} onChange={event => setConfirmed(event.currentTarget.checked)}/>确认将完全访问设为默认</label>
      <div className="wd-settings-actions">
        <Button disabled={disabled || !confirmed} className="wd-settings-button wd-settings-primary" onClick={() => { if (confirmed) onSave('full'); }}>保存默认权限</Button>
        <Button variant="outline" disabled={disabled} onClick={reset}>取消</Button>
      </div>
    </div>}
    {option.modes.filter(mode => !mode.supported).map(mode => <p key={mode.id} className="wd-settings-note">{mode.name}：{mode.reason || '该工作端不支持此模式。'}</p>)}
  </>;
}

function ConnectionAccess({ option }: { option: WorkAccessOption }) {
  const { data, status, refresh } = useSettingsRead<{partner_connections?: {connections: TurnConnection[]}}>('workspace?view=connections');
  const rows = data?.partner_connections?.connections.filter(item => item.partner_id === option.partner_id);
  return <Group title={option.name + ' 的连接权限'}>
    <p className="wd-settings-note">单独设置的连接优先使用自己的权限。下方显示新任务的生效值，已运行的任务不受影响。</p>
    {status || !rows ? <div className="wd-settings-actions">
      <span role="status">{status.startsWith('正在') ? status : '未能读取连接权限。'}</span>
      {!status.startsWith('正在') && <Button variant="outline" onClick={refresh}>重试</Button>}
    </div> : !rows.length ? <p className="wd-settings-note">暂无已配置的连接。</p> : rows.map(item => {
      const mode = item.permission_modes?.find(mode => mode.id === item.work_access);
      const label = connectionName(item);
      const name = rows.some(other => other.id !== item.id && connectionName(other) === label) ? label + ' · ' + item.id.slice(-8) : label;
      return <Row key={item.id} label={name}>
        <span>{item.available ? mode?.name || '待核对' : '连接暂不可用'} · {item.saved_work_access ? '单独设置' : '沿用默认'}</span>
        <LinkButton href={'#settings/models/'+encodeURIComponent(option.partner_id)+'/work~'+encodeURIComponent(item.id)}>查看连接</LinkButton>
      </Row>;
    })}
  </Group>;
}

function StorageSettings({focus}: {focus?: string}) {
  const tab = focus === 'backups' || focus === 'restore' || focus === 'kit' || focus === 'space' ? focus : 'catalog';
  const { data, status, refresh } = useSettingsRead<{
    current_data: string; backups: { id: string; created: number }[];
    restores: { state: string }[];
  }>('libraries');
  const support = (window as Window & { WorkdeskSupport?: {
    directory(): Promise<string | null>;
    command(kind: string, payload: object): Promise<unknown>;
  } }).WorkdeskSupport;
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  async function saveBackup(importing: boolean) {
    if (!support || busy) return;
    setBusy(true);
    setMessage('');
    try {
      const directory = importing ? await support.directory() : null;
      if (importing && !directory) return;
      await support.command(importing ? 'library.import' : 'backup.create', directory ? { directory } : {});
      setMessage(importing ? '备份已登记，可在备份管理中核对。' : '备份已保存。');
      refresh();
    } catch {
      setMessage('备份操作未能完成，请到备份管理核对。');
    } finally { setBusy(false); }
  }

  const mostRecentBackup = data?.backups.reduce((latest, entry) => Math.max(latest, entry.created), 0);
  const staged = data?.restores.filter(entry => entry.state === 'STAGED').length;
  return <>
    <nav className="wd-settings-tabs" aria-label="存储分页">
      {([['catalog','资料库'],['space','空间管理'],['backups','备份'],['restore','恢复与迁移'],['kit','工作台配置包']] as const).map(([id,label])=>
        <a key={id} href={'#settings/storage'+(id==='catalog'?'':'/'+id)} aria-current={tab===id?'page':undefined}>{label}</a>)}
    </nav>
    {tab==='kit' && <div data-settings-target="kit" tabIndex={-1}><KitEditor section="storage"/></div>}
    {tab==='space' && <div data-settings-target="space" tabIndex={-1}><LocalWorkspaceStorage/></div>}
    {tab==='catalog' && <Group title="当前资料库" inside>
      <Row label="资料库名称"><span>{data?.current_data.split(/[\\/]/).filter(Boolean).at(-1) || 'Workdesk 资料库'}</span></Row>
      {data && <details className="wd-settings-path-disclosure"><summary>查看保存位置</summary><p>{data.current_data}</p></details>}
      <Row label="备份与迁移"><LinkButton href="#libraries">查看备份与恢复记录</LinkButton></Row>
    </Group>}
    {tab!=='kit' && tab!=='space' && status && <div className="wd-settings-empty" role="status">{status}
      {!status.startsWith('正在') && <div className="wd-settings-actions"><Button className="wd-settings-button" variant="outline" onClick={refresh}>重试</Button></div>}
    </div>}
    {tab==='backups' && <>
    <Group title="备份" inside>
      <Row label="本地快照"><Button className="wd-settings-button wd-settings-primary" disabled={busy || !data} onClick={() => void saveBackup(false)}>创建备份</Button></Row>
      <Row label="最近备份"><span>{mostRecentBackup ? new Date(mostRecentBackup * 1000).toLocaleString('zh-CN', { hour12: false }) : data ? '暂无备份' : '—'}</span></Row>
      <Row label="备份副本"><LinkButton href="#libraries">查看历史与导出</LinkButton></Row>
    </Group>
    <Group title="自动备份" inside><BackupPlanPanel/></Group>
    </>}
    {tab==='restore' && <Group title="恢复与迁移" inside><PortablePreferences/>
      <Row label="导入本机备份"><Button className="wd-settings-button" variant="outline" disabled={busy || !data} onClick={() => void saveBackup(true)}>选择备份</Button></Row>
      <Row label="恢复暂存"><span>{staged ? `${staged} 份待切换` : data ? '暂无暂存恢复' : '—'}</span><LinkButton href="#libraries">核对恢复记录</LinkButton></Row>
    </Group>}
    {message && <p className="wd-settings-empty" role="status">{message}</p>}
  </>;
}

type RunSummary = {
  title: string; state: string; local_worker_alive?: boolean; known_tools_exited?: boolean; stop_requested?: boolean;
  pending_approvals?: number; pending_inputs?: number; manual_control?: { state: string; id:string; revision:string };
  work_items?: { id:string; manual: boolean }[];
};
function OperationsSettings() {
  const { data, status, refresh } = useSettingsRead<{
    runs: (RunSummary & { task_id: string; partner_href?: string })[];
    partner_runs: (RunSummary & { id:string })[];
    api_chats: (RunSummary & { chat_id: string })[];
    limited: boolean;
  }>('monitor?scope=attention');
  const activity=useSettingsRead<{active:boolean;details?:{label:string;href:string}[]}>('exit-activity');
  const [feedback, setFeedback]=useState('');
  const [busy,setBusy]=useState(false);
  function reload(){ refresh(); activity.refresh(); }
  async function release(control: NonNullable<RunSummary['manual_control']>) {
    const support=(window as Window & {WorkdeskSupport?:{command:(kind:string,payload:object)=>Promise<unknown>}}).WorkdeskSupport;
    if (!support || busy) return;
    setBusy(true);
    try {
      await support.command('monitor.release',{id:control.id,revision:control.revision});
      setFeedback('已结束人工接管。'); reload();
    } catch(error) { setFeedback(error instanceof Error ? error.message : '无法结束人工接管，请刷新后重试。'); }
    finally { setBusy(false); }
  }
  const active = new Set(['RESERVED','SEND_INTENT','RUNNING','QUEUED','WAITING_APPROVAL','WAITING_INPUT','STOP_REQUESTED',
    'RESULT_RECEIVED','ERROR_RECEIVED','STOP_RESULT_RECEIVED']);
  const runs: (RunSummary & { href:string })[] = [
    ...(data?.runs || []).map(entry => ({ ...entry, href:entry.partner_href || '#control/task/' + encodeURIComponent(entry.task_id) })),
    ...(data?.partner_runs || []).map(entry => ({ ...entry, href:'#work/partners/run/' + encodeURIComponent(entry.id) })),
    ...(data?.api_chats || []).map(entry => ({ ...entry, href: '#chat/' + encodeURIComponent(entry.chat_id) }))];
  const pending: { title: string; label: string; href: string; control?: RunSummary['manual_control'] }[] = [];
  const running: typeof pending = [];
  for (const { title, state, href, ...entry } of runs) {
    const item=entry.work_items?.find(i=>i.manual);
    const control=entry.manual_control?.state==='MANUAL'?entry.manual_control:undefined;
    if (!entry.stop_requested && ['RUNNING','WAITING_APPROVAL','WAITING_INPUT'].includes(state) &&
        (entry.pending_inputs || entry.pending_approvals)) {
      pending.push({title,href,label:entry.pending_inputs?'补充输入':'处理审批'});
    } else if (control || item) {
      pending.push({title,href:item?'#work-items/item/'+encodeURIComponent(item.id):href,control,label:'人工处理中'});
    } else if(entry.local_worker_alive || (active.has(state) && !entry.known_tools_exited)){
      running.push({title,href,label:entry.stop_requested?'正在停止':'运行中'});
    }
  }
  function list(title: string, list: typeof pending, empty: string) {
    return <Group title={title} inside>
      {status ? <p className="wd-settings-empty" role="status">{status}</p> : list.length ? list.map((entry,i) =>
        <div key={entry.href+i}><a className="wd-settings-row wd-settings-direct" href={entry.href}>
          <span className="wd-settings-icon"><History/></span><span>{entry.title}<small>{entry.label}</small></span><ChevronRight/>
        </a>{entry.control&&<Button className="wd-settings-button" disabled={busy} variant="outline" onClick={()=>void release(entry.control!)}>结束人工接管</Button>}</div>) :
        <p className="wd-settings-empty">{empty}</p>}
    </Group>;
  }
  return <>
    {list('需要回应', pending, '当前没有等待回应的工作。')}
    {list('正在运行', running, '当前没有运行中的工作。')}
    {data?.limited&&<p className="wd-settings-empty">工作较多，仅显示最近的记录。可在原对话中查看其他工作。</p>}
    {activity.data?.active&&<Group title="影响退出" inside>{activity.data.details?.map((item,i)=>
      <Row label={item.label} key={i}>{item.href && item.href!=='#settings/operations'&&<LinkButton href={item.href}>查看</LinkButton>}</Row>)}
      {!activity.data.details?.length&&<p className="wd-settings-empty">本机仍有活动，稍后刷新查看。</p>}</Group>}
    {feedback&&<p className="wd-settings-empty" role="status">{feedback}</p>}
    <Group title="恢复工具" inside>
      <Row label="本地备份与恢复"><LinkButton href="#settings/storage">管理资料库</LinkButton></Row>
      <Row label="任务状态"><Button className="wd-settings-button" variant="outline" onClick={reload}>刷新</Button><LinkButton href="#records">历史记录</LinkButton></Row>
    </Group>
    <details className="wd-settings-diagnostics">
      <summary><Wrench/><span>更多运行工具</span><ChevronDown/></summary>
      <div className="wd-settings-diagnostics-body wd-settings-tools">
        <LinkButton href="#operations">恢复工具与诊断</LinkButton>
        <LinkButton href="#settings/diagnostics">服务诊断</LinkButton>
        <LinkButton href="#control/receipts">操作回执</LinkButton>
      </div>
    </details>
  </>;
}

export function SettingsPage(props: SettingsProps) {
  const { page: route = '', theme, appearance, focus } = props;
  const page = route === 'personal' ? 'appearance' : route === 'management' ? 'records' : route;
  const navPage = ['accounts','models','chat'].includes(page) ? 'partners' : page;
  const active = destinations.find(item => item.href === '#settings/' + navPage);
  const title = page === 'models' ? '伙伴默认模型' : page === 'chat' ? 'Chat 接入' : active?.name;
  const standalonePartner = page === 'partners' || (page === 'accounts' && focus !== 'legacy');
  const partnerMethod = props.detail === 'api' || props.detail === 'account' ? props.detail : undefined;
  const [search, setSearch] = useState('');
  const [provider, setProvider] = useState('codex');
  const [pendingPreference, setPendingPreference] = useState(false);
  const [message, setMessage] = useState('');
  const [messageKind, setMessageKind] = useState<'saving'|'success'|'error'>('success');
  const [messageTarget, setMessageTarget] = useState<string | null>(null);
  const feedbackGeneration = useRef(0);
  const [restore, setRestore] = useState<'defaults'|'backup'|null>(null);
  const bridge = preferencesBridge();
  const [preferences, setPreferences] = useState(() => bridge?.get());
  const root = useRef<HTMLElement>(null);
  const sidebar = document.getElementById('wb-settings-sidebar');
  useEffect(() => {
    const update = () => setPreferences(preferencesBridge()?.get());
    window.addEventListener('workdesk:preferences', update);
    update();
    return () => window.removeEventListener('workdesk:preferences', update);
  }, []);
  useLayoutEffect(() => {
    setSearch('');
    setMessage('');
    setMessageTarget(null); feedbackGeneration.current++;
    const mobile = root.current?.querySelector<HTMLDetailsElement>('.wd-settings-mobile-nav');
    if (mobile) mobile.open = false;
    if (!focus) return;
    const target = [...root.current?.querySelectorAll<HTMLElement>('[data-settings-target]') || []]
      .find(row => row.dataset.settingsTarget === focus);
    if (target) {
      target.scrollIntoView({ block: 'nearest' });
      target.focus({ preventScroll: true });
    }
  }, [page, focus]);
  useEffect(() => {
    if (!message || messageKind!=='success') return;
    const timer = window.setTimeout(() => { setMessage(''); setMessageTarget(null); }, 3000);
    return () => window.clearTimeout(timer);
  }, [message, messageKind]);

  function locateFeedback() {
    const row = document.activeElement?.closest<HTMLElement>('[data-feedback-target]');
    setMessageTarget(row?.dataset.feedbackTarget || null);
    return feedbackGeneration.current;
  }

  async function save(key: keyof Snapshot, value: Snapshot[keyof Snapshot]) {
    if (!bridge || pendingPreference) return;
    setPendingPreference(true);
    const generation = locateFeedback();
    const labels: Partial<Record<keyof Snapshot,string>> = {
      launch:'启动偏好', close:'关闭窗口偏好', opener:'文件打开方式', userNickname:'用户昵称', assistantNicknames:'伙伴称呼',
      notifications:'通知偏好', connectionNoticeSeconds:'连接提示时长', workAccess:'Work 权限偏好', chatDefaults:'Chat 默认设置', workDirectory:'工作目录',
      resourceView:'资料空间视图', resourceCollection:'归属知识库显示', resourceSource:'来源工作区显示', recordsPageSize:'记录分页偏好',
    };
    const label = labels[key] || '设置';
    setMessageKind('saving');
    setMessage('正在保存' + label + '…');
    try { setPreferences(await bridge.save(key, value)); if(generation===feedbackGeneration.current){setMessageKind('success');setMessage(label + '已保存。');} return true; }
    catch (error) { if(generation===feedbackGeneration.current){setMessageKind('error');setMessage(error instanceof Error ? '保存失败：' + error.message : '无法保存设置，请重试。');} return false; }
    finally { setPendingPreference(false); }
  }

  async function changeWorkDirectory() {
    const support = (window as Window & { WorkdeskSupport?: { directory(): Promise<string | null> } }).WorkdeskSupport;
    if (!bridge || !support || pendingPreference) return;
    setPendingPreference(true);
    const generation = locateFeedback();
    setMessageKind('saving');
    setMessage('正在选择工作目录…');
    try {
      const path = await support.directory();
      if (path) {
        if(generation===feedbackGeneration.current)setMessage('正在保存工作目录…');
        setPreferences(await bridge.save('workDirectory', path));
        if(generation===feedbackGeneration.current){setMessageKind('success');setMessage('工作目录已保存。');}
      } else setMessage('');
    } catch (error) { if(generation===feedbackGeneration.current){setMessageKind('error');setMessage(error instanceof Error ? error.message : '无法选择工作目录。');} }
    finally { setPendingPreference(false); }
  }

  const blocked = pendingPreference || !!preferences?.recovery;
  const accessOptions = preferences?.workAccessOptions || [];
  const selectedAccess = accessOptions.find(option => option.partner_id === provider) || accessOptions[0];
  const selectedAccessValue = selectedAccess && (preferences?.workAccess[selectedAccess.partner_id] || selectedAccess.default);
  async function confirmRestore(){
    if(!restore || !bridge || pendingPreference)return;
    setPendingPreference(true);
    setMessageTarget(null);
    setMessageKind('saving');setMessage('正在恢复偏好…');
    try{
      setPreferences(await bridge.recover(restore));
      setRestore(null);
      setMessageKind('success');
      setMessage('偏好已恢复，损坏原件已保留。');
    }catch(error){setMessageKind('error');setMessage(error instanceof Error ? error.message : '恢复失败，请刷新后核对。');}
    finally{setPendingPreference(false);}
  }
  let content: ReactNode;
  switch (page) {
    case 'general':
      content = preferences ? <>
        <Group title="启动与窗口">
          <SelectRow label="启动时打开" target="launch" value={preferences.launch} onChange={value => void save('launch', value)} disabled={blocked}
            values={{chat: 'Chat', work: 'Work', last: '上次页面'}}/>
          {hasTray ? <SelectRow label="关闭窗口与托盘" target="close" value={preferences.close==='exit'?'exit':'tray'}
            onChange={value => void save('close', value)} disabled={blocked}
            values={{tray:'最小化到托盘',exit:'直接关闭'}}/> :
            <SelectRow label="关闭窗口前确认" target="close" value={['tray','exit'].includes(preferences.close)?'keyboard':preferences.close} onChange={value => void save('close', value)} disabled={blocked}
              values={{keyboard: '使用关闭快捷键时', always: '每次关闭时', never: '从不'}}/>}
        </Group>
        <Group title="对话称呼">
          <DisplayNameRow label="用户昵称" target="user-nickname" value={preferences.userNickname ?? ''}
            placeholder="User" disabled={blocked} onSave={value => void save('userNickname', value)}/>
          <PartnerNames values={preferences.assistantNicknames || {}} disabled={blocked} focus={focus}
            onSave={(id, value) => save('assistantNicknames', {[id]:value})}/>
        </Group>
        <Group title="聊天">
          <Row label="账号与 API"><LinkButton href="#settings/chat">管理聊天接入</LinkButton></Row>
        </Group>
        <Group title="文件">
          <SelectRow label="文件默认打开方式" target="opener" value={preferences.opener} onChange={value => void save('opener', value)} disabled={blocked}
            values={{system: '系统默认应用', explorer: '在文件资源管理器中显示'}}/>
        </Group>
      </> : <p role="status">暂无可用的桌面偏好设置。</p>;
      break;
    case 'appearance':
      content = <>
        <Group title="主题"><Row label="当前外观" Icon={theme === 'dark' ? Moon : Sun}><ThemeControls theme={theme}/></Row></Group>
        <AppearancePanel a={appearance}/>
        <KitEditor section="appearance"/>
      </>;
      break;
    case 'shortcuts':
      content = <><Group title="应用快捷键">{shortcutRows.map(([label, keys]) =>
        <Row key={label} label={label}><span className="wd-settings-keys">{keys.map(key => <kbd key={key}>{key}</kbd>)}</span></Row>
       )}</Group>
       <Group title="独立聊天与工作页的右栏">
         <p className="wd-settings-note">仅适用于带右侧工具栏的独立 Chat、Work 和协作页面。工作区主页的导航栏不支持这两项操作。</p>
         {panelShortcuts.map(([label, keys]) =>
           <Row key={label} label={label}><span className="wd-settings-keys">{keys.map(key => <kbd key={key}>{key}</kbd>)}</span></Row>)}
       </Group><KitEditor section="shortcuts"/></>;
      break;
    case 'notifications': {
      const inbox = bridge && preferences && (document.documentElement.dataset.workdeskChannel
        ? <SettingsInbox key="inbox" supplement={items => <NoticeList bridge={bridge} choices={preferences.notifications} inbox={items}/>}/>
        : <NoticeList bridge={bridge} choices={preferences.notifications}/>);
      content = bridge && preferences ? <>
        {focus==='inbox' && inbox}
        <Group title="任务通知">{Object.entries(noticeLabels).filter(([kind])=>kind!=='review').map(([kind, label]) =>
          <Row key={kind} label={label}><input className="wd-settings-switch" type="checkbox" role="switch" aria-label={label}
            checked={preferences.notifications[kind as NoticeKind]} disabled={blocked}
            onChange={event => void save('notifications', { ...preferences.notifications, [kind]: event.currentTarget.checked })}/></Row>
        )}</Group>
        <Group title="连接提示">
          <SelectRow label="连接提示时长" target="connection-duration" value={`${preferences.connectionNoticeSeconds ?? 10}s`}
            values={{ '5s': '5 秒', '10s': '10 秒', '15s': '15 秒', '30s': '30 秒', '0s': '永久显示' }}
            onChange={value => void save('connectionNoticeSeconds', Number.parseInt(value, 10))} disabled={blocked}/>
        </Group>
        {focus!=='inbox' && inbox}
      </> : <p role="status">暂无可用的任务通知设置。</p>;
      break;
    }
    case 'chat': {
      const apiProvider=preferences?.chatDefaults?.apiProvider||'deepseek';
      content = <>
        <Group title="聊天渠道">
          <Row label="连接与账号"><LinkButton href="#settings/partners">管理伙伴连接</LinkButton></Row>
          <Row label="Chat API"><LinkButton href={'#connect/chat-api/'+encodeURIComponent(apiProvider)}>管理 API Key</LinkButton></Row>
          <Row label="打开聊天"><LinkButton href="#chat">打开 Chat</LinkButton></Row>
        </Group>
        <Group title="聊天记录"><Row label="历史与归档"><LinkButton href="#records">查看记录</LinkButton></Row></Group>
      </>;
      break;
    }
    case 'access':
      content = preferences ? <>
        <Group title="项目内 Chat 与 Work 的默认权限">
          <Row label="工作端"><NativeSelect aria-label="权限偏好工作端" value={selectedAccess?.partner_id || ''}
            disabled={pendingPreference || !accessOptions.length} onChange={event => { setProvider(event.currentTarget.value); setMessage(''); }}>
            {!accessOptions.length && <option value="">暂无可用工作端</option>}
            {accessOptions.map(option => <option key={option.partner_id} value={option.partner_id}>{option.name}</option>)}
          </NativeSelect></Row>
          {selectedAccess ? <AccessDefault key={selectedAccess.partner_id+':'+selectedAccessValue} option={selectedAccess} value={selectedAccessValue} disabled={blocked}
            onSave={mode => void save('workAccess', { [selectedAccess.partner_id]: mode })}/>
            : <p className="wd-settings-note" role="status">无法读取工作端权限，请刷新设置。</p>}
        </Group>
        {selectedAccess && !preferences.recovery && <ConnectionAccess key={selectedAccessValue} option={selectedAccess}/>}
        <Group title="本次工作的访问范围">
          <Row label="文件、命令与网络"><LinkButton href={document.body.hasAttribute('data-v21-chrome')?'#workspace//group/work':'#work'}>在 Work 中查看</LinkButton></Row>
          <p className="wd-settings-note">默认设置用于新任务，实际权限由所选工作端决定。</p>
        </Group>
      </> : <p role="status">暂无可用的权限偏好。</p>;
      break;
    case 'archives': content=<ArchivedWorkspace/>; break;
    case 'records':
      content = <>
        <Group title="记录显示">
          <SelectRow label="每页记录数" value={String(preferences?.recordsPageSize ?? 12)} onChange={value=>void save('recordsPageSize',Number(value))} values={{6:'6 条',12:'12 条',24:'24 条'}} disabled={blocked}/>
        </Group>
        <Group title="对话与任务记录">
          <Row label="已归档的聊天与项目"><LinkButton href="#settings/archives">管理归档</LinkButton></Row>
          <Row label="其他已归档记录" target="archives"><LinkButton href="#archives">查看与恢复归档</LinkButton></Row>
          <Row label="当前记录" target="export"><LinkButton href="#records">查看与导出</LinkButton></Row>
        </Group>
        <SettingsManagementSummary/>
        <Group title="文件位置">
          {typeof preferences?.workDirectory === 'string' &&
            <Row label="项目外工作默认目录"><span className="wd-settings-path">{preferences.recovery ? '读取失败，待确认目录' : preferences.workDirectory || 'Workdesk 默认目录'}</span>
              <Button variant="outline" className="wd-settings-button" disabled={blocked} onClick={() => void changeWorkDirectory()}>更改</Button>
              {preferences.workDirectory && <Button variant="outline" className="wd-settings-button" disabled={blocked} onClick={() => void save('workDirectory', '')}>使用默认</Button>}
            </Row>}
          <Row label="资料库、备份与迁移"><LinkButton href="#settings/storage">打开本地存储</LinkButton></Row>
          <Row label="项目目录"><LinkButton href="#projects">查看项目</LinkButton></Row>
        </Group>
      </>;
      break;
    case 'diagnostics':
      content = <>
        <Group title="支持"><ProgramUpdate/><Row label="Workdesk 使用"><Button variant="outline" className="wd-settings-button" data-wb="help">查看使用说明</Button></Row>
          <Row label="运行状态与恢复"><LinkButton href="#settings/operations">查看运行</LinkButton></Row>
        </Group>
        <Group title="本地偏好">
          <Row label="偏好文件状态">{preferences?.recovery ? '文件损坏，需恢复' : preferences ? '已就绪' : '未读取'}</Row>
          {preferences?.lastRecovery && <details><summary>上次恢复记录</summary><p>{new Date(preferences.lastRecovery.at * 1000).toLocaleString('zh-CN')} · {preferences.lastRecovery.source==='backup'?'使用有效副本':'使用默认设置'}</p>
            <p>原件校验值 <code style={{overflowWrap:'anywhere'}}>{preferences.lastRecovery.original}</code></p></details>}
        </Group>
        <Group title="版本与故障"><CompatibilityReview/></Group>
        <Diagnostics {...props}/>
      </>;
      break;
    case 'accounts': content = focus === 'legacy' ? <SettingsAccounts key={'legacy'+(preferences?.recovery?.revision||'ready')} preferenceBlocked={blocked}/> : <SettingsPartners key={focus || 'partners'} initialPartner={focus} initialMethod={partnerMethod}/>; break;
    case 'models': content = <SettingsPartners key={'models-'+(focus||'')+'-'+props.detail} initialPartner={focus} initialDefaults={props.detail} mode="defaults"/>; break;
    case 'partners': content = focus==='keys'
      ? <SettingsPartners key={'keys-'+props.detail} initialKeyProvider={props.detail||'deepseek'}/>
      : <SettingsPartners key={focus || 'partners'} initialPartner={focus} initialMethod={partnerMethod}/>; break;
    case 'usage': content = <UsageSourceScope><UsageNavigation focus={focus}/>
      {focus === 'activity' || focus === 'calls' || focus === 'models'
        ? <SettingsTokenUsage key={focus} mode={focus}/>
        : focus === 'tasks' ? <SettingsWorkUsage key={props.detail||'tasks'} identity={props.detail?decodeURIComponent(props.detail):''}/>
        : focus === 'projects' ? <SettingsProjectUsage initialProject={props.detail?decodeURIComponent(props.detail):''}/>
          : focus === 'budget' ? <ApiCredits key={location.hash} initialProvider={props.detail} initialKey={location.hash.split('/')[4]}/> : <SettingsUsage/>}
    </UsageSourceScope>; break;
    case 'resources': content = <Group title="资料浏览">
      <SelectRow label="默认视图" value={preferences?.resourceView || 'cards'} onChange={value=>void save('resourceView',value as Snapshot['resourceView'])} values={{cards:'卡片',list:'列表'}} disabled={blocked}/>
      <Row label="显示所属知识方向"><input className="wd-settings-switch" type="checkbox" role="switch" aria-label="显示所属知识方向" checked={preferences?.resourceCollection !== false} onChange={event=>void save('resourceCollection',event.currentTarget.checked)} disabled={blocked}/></Row>
      <Row label="显示来源工作区"><input className="wd-settings-switch" type="checkbox" role="switch" aria-label="显示来源工作区" checked={preferences?.resourceSource !== false} onChange={event=>void save('resourceSource',event.currentTarget.checked)} disabled={blocked}/></Row>
      <Row label="项目文件"><LinkButton href="#resources/library">打开资料库</LinkButton></Row>
      <Row label="笔记与收藏"><LinkButton href="#resources">打开笔记与收藏</LinkButton></Row>
    </Group>; break;
    case 'storage': content = <StorageSettings focus={focus}/>; break;
    case 'extensions': content = <><SettingsExtensions focus={focus}/><KitEditor section="tools"/></>; break;
    case 'operations': content = <><OperationsSettings/><KitEditor section="maintenance"/></>; break;
    default:
      content = <>
        <div className="wd-settings-overview">
          {groups.map(group => <Group key={group.title} title={group.title}>{group.items.map(destination => <LinkRow key={destination.href} destination={destination}/>)}</Group>)}
        </div>
      </>;
  }

  const navigation = <SettingsNavigation page={active ? navPage : ''} search={search} setSearch={setSearch}/>;
  return <FeedbackContext.Provider value={{target:messageTarget,message,kind:messageKind}}><>
    {sidebar && !(standalonePartner && focus) && createPortal(navigation, sidebar)}
    <nav className="wd-settings-breadcrumb" aria-label="当前位置"><a href="#settings"><Settings aria-hidden="true"/>设置</a>
      <ChevronRight aria-hidden="true"/><span aria-current="page">{title || '总览'}</span></nav>
    <section className={'wd-settings'+(standalonePartner && focus ? ' wd-settings-standalone' : '')} ref={root} aria-labelledby="wd-settings-title" data-react-settings>
      {!standalonePartner ? <header className="wd-settings-header"><h1 id="wd-settings-title" className="wd-settings-title">{title || '设置'}</h1>
        {page==='notifications'&&document.documentElement.dataset.workdeskChannel&&
          <LinkButton href={focus==='inbox'?'#settings/notifications':'#settings/notifications/inbox'}>{focus==='inbox'?'通知偏好':'前往收件箱'}</LinkButton>}
      </header> :
        <span className="sr-only" id="wd-settings-title">伙伴连接</span>}
      {['general','notifications','access'].includes(page) && focus!=='inbox' && <p className="wd-settings-save-hint">
        {page==='general'?'昵称和伙伴称呼需点击“保存”，其他选项自动保存。':page==='access'?'完全访问需确认后保存，其他权限选项自动保存。':'通知偏好自动保存。'}</p>}
      {message && !messageTarget && <FeedbackMessage feedback={{target:null,message,kind:messageKind}}/>}
      {!(standalonePartner && focus) && <details className={'wd-settings-mobile-nav' + (sidebar ? '' : ' standalone')}><summary>设置分类与搜索</summary>{navigation}</details>}
      {preferences?.recovery && <section className="wd-settings-card wd-settings-group" role="alert">
        <h2>工作台偏好需要恢复</h2>
        <p>常规、通知、Chat 和 Work 默认值暂未读取。项目外目录与审批策略须重新确认。原文件会保留。</p>
        {!restore ? <div className="wd-settings-actions">
          {preferences.recovery.backup && <Button variant="outline" onClick={()=>setRestore('backup')}>查看有效副本</Button>}
          <Button variant="outline" onClick={()=>setRestore('defaults')}>查看默认设置</Button>
          <Button variant="outline" onClick={()=>bridge?.reload().catch(error=>{setMessageKind('error');setMessage(error.message);})}>重新读取偏好</Button>
        </div> : <>
          <p>项目外目录：{restore==='backup' && preferences.recovery.backup?.workDirectory || 'Workdesk 默认目录（资料库下的 unfiled-work）'}</p>
          <p>审批策略：{accessOptions.length ? accessOptions.map(option => {
            const mode = restore === 'backup' ? preferences.recovery?.backup?.workAccess[option.partner_id] || option.default : option.default;
            return option.name + ' ' + (option.modes.find(item => item.id === mode)?.name || '待重新选择');
          }).join('，') : '未读取工作端权限'}</p>
          <div className="wd-settings-actions"><Button disabled={pendingPreference} onClick={()=>void confirmRestore()}>{restore==='backup'?'确认恢复副本':'确认恢复默认设置'}</Button>
            <Button variant="outline" disabled={pendingPreference} onClick={()=>setRestore(null)}>取消恢复</Button></div>
        </>}
      </section>}
      {content}
    </section>
  </></FeedbackContext.Provider>;
}
