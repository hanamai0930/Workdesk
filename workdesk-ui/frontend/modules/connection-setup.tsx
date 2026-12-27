import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowRight, Check, KeyRound, ShieldCheck, X } from 'lucide-react';
import { Button } from '../components/ui/button';
import { NativeSelect } from '../components/ui/native-select';
import { coreClient } from '../core/client';
import { apiVendors } from '../lib/api-credit';
import { chatApiNames } from '../lib/partner-labels';
import { ConnectionCatalogStatus, SettingsPartners } from './partners';
import { ApiKeyPicker, changeApiKey, keyRef, type ApiKeyInfo } from './api-key-manager';
import './connection-setup.css';

type Provider = string;
type Mode = 'work' | 'chat-api' | 'api';
type ChatApiProvider=keyof typeof chatApiNames;
const isChatApiProvider=(name?:string):name is ChatApiProvider=>!!name&&Object.hasOwn(chatApiNames,name);
type KeyReceipt={provider?:string;ready?:boolean;accounts_updated?:number};
type Accounts = Partial<Record<Provider, boolean>>;
export type ConnectionStatus = {
  ready: boolean;
  account_available: boolean;
  connections: Record<Provider, boolean>;
  work_accounts?: Accounts;
  api_connections?: Accounts;
  chat_api_connections?: Accounts;
  work_login?: Record<Provider, 'connect' | 'launch' | 'guide' | 'unavailable'>;
};
type Props = { initialStatus: ConnectionStatus | null; initialMode?:Mode; initialChatApi?:string; onEnter: (status: ConnectionStatus) => void };
type Notice = { id: number; provider: Provider; mode: Mode; created: number };
type Preferences = {
  get(): { connectionNoticeSeconds?: number };
  save(key: 'connectionNoticeSeconds', value: number): Promise<{ connectionNoticeSeconds: number }>;
};
const modes = [
  { id: 'work', label: 'Work 账号', Icon: ShieldCheck },
  { id: 'chat-api', label: 'Chat API Key', Icon: KeyRound },
  { id: 'api', label: 'Work API', Icon: KeyRound },
] as const;
const durations = [[5, '5 秒'], [10, '10 秒'], [15, '15 秒'], [30, '30 秒'], [0, '永久显示']] as const;

function bridges() {
  return window as Window & {
    WorkdeskSettingsPreferences?: Preferences;
  };
}

function request<T>() { return coreClient.request<T>('v1/connection-setup'); }

function ConnectionNotices({ notices, dismiss, partners,apiProviders }: { notices: Notice[]; dismiss: (id: number) => void;partners:{id:string;name:string}[];apiProviders:{id:string;name:string}[] }) {
  const list = useRef<HTMLUListElement>(null);
  const positions = useRef(new Map<string, number>());
  useLayoutEffect(() => {
    if (!list.current) return;
    const stack = list.current;
    const next = new Map<string, number>();
    const rows = Array.from(stack.children) as HTMLElement[];
    rows.forEach(node => node.getAnimations().forEach(animation => animation.cancel()));
    stack.scrollTop = stack.scrollHeight;
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    for (const node of rows) {
      const id = node.dataset.noticeId!;
      const bottom = stack.getBoundingClientRect().bottom - node.getBoundingClientRect().bottom;
      const previous = positions.current.get(id);
      next.set(id, bottom);
      if (!reducedMotion && previous !== bottom) {
        node.animate([
          { transform: 'translateY(' + (previous === undefined ? 10 : bottom - previous) + 'px)', opacity: previous === undefined ? 0 : 1 },
          { transform: 'translateY(0)', opacity: 1 },
        ], { duration: 180, easing: 'ease-out' });
      }
    }
    positions.current = next;
  }, [notices]);

  return <ul ref={list} className="wd-connect-notices" aria-label="连接提示" aria-live="polite" aria-relevant="additions">
    {notices.map(({ id, provider, mode }) => {
      const name=(mode==='api'||mode==='chat-api'?apiProviders:partners).find(item=>item.id===provider)?.name||provider;
      const label = name + ' 的 ' + (mode === 'api' ? 'Work API' : mode==='chat-api'?'API Chat':'Work 账号');
      return <li key={id} data-notice-id={id}>
        <span>{label}</span>
        <span className="wd-connect-success"><Check aria-hidden="true"/>{mode==='chat-api'||mode==='api'?'已配置':'已连接'}</span>
        <Button type="button" size="icon" variant="ghost" aria-label={'关闭 ' + label + ' 提示'} onClick={() => dismiss(id)}><X/></Button>
      </li>;
    })}
  </ul>;
}

export function ConnectionSetup({ initialStatus, initialMode='work', initialChatApi, onEnter }: Props) {
  const [status, setStatus] = useState(initialStatus);
  const [mode, setMode] = useState<Mode>(initialMode);
  const [chatApiProvider,setChatApiProvider]=useState<ChatApiProvider>(isChatApiProvider(initialChatApi)?initialChatApi:'deepseek');
  const [chatKeyFeedback,setChatKeyFeedback]=useState(''),[savingChatKey,setSavingChatKey]=useState(false);
  const keyLock=useRef(false);
  const readPending=()=>coreClient.uncertainCommands().filter(item=>item.kind.startsWith('chat.api-key.'));
  const [pendingKeys,setPendingKeys]=useState(readPending);
  const [keyServiceKnown,setKeyServiceKnown]=useState(false);
  useEffect(()=>{let active=true;void coreClient.loadIdentity().then(()=>{if(active){setKeyServiceKnown(true);setPendingKeys(readPending());}}).catch(()=>{});return()=>{active=false;};},[]);
  const [partners,setPartners]=useState<{id:string;name:string}[]>([]);
  const [apiProviders,setApiProviders]=useState<{id:string;name:string}[]>([]);
  const [partnerReady,setPartnerReady]=useState(false),[partnerRefresh,setPartnerRefresh]=useState(0);
  useEffect(()=>{const controller=new AbortController();coreClient.request('v2/partners?view=settings',{signal:controller.signal}).then(value=>{if(!controller.signal.aborted){setPartners(value.partners||[]);setApiProviders(value.api_providers||[]);}}).catch(()=>{if(!controller.signal.aborted)setError('暂时无法读取伙伴列表，请刷新。');});return()=>controller.abort();},[partnerRefresh]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const preference = bridges().WorkdeskSettingsPreferences;
  const [seconds, setSeconds] = useState(() => preference?.get().connectionNoticeSeconds ?? 10);
  const [savingSeconds, setSavingSeconds] = useState(false);
  const [notices, setNotices] = useState<Notice[]>([]);
  const serial = useRef(0);
  const alive = useRef(true);

  function announce(provider: Provider, kind: Mode) {
    const notice = { id: ++serial.current, provider, mode: kind, created: Date.now() };
    setNotices(previous => [...previous.filter(item => item.provider !== provider || item.mode !== kind), notice]);
  }

  useEffect(() => {
    if (seconds !== 0 || !status) return;
    const groups = { work: status.work_accounts, 'chat-api':status.chat_api_connections, api: status.api_connections };
    const saved = modes.flatMap(({ id }) => Object.keys(groups[id]||{})
      .filter(provider => groups[id]?.[provider]).map(provider => ({ provider, mode: id })));
    setNotices(previous => {
      const additions = saved.filter(item => !previous.some(entry => entry.provider === item.provider && entry.mode === item.mode));
      if (!additions.length) return previous;
      return [...additions.map(({ provider, mode }) => ({ id: ++serial.current, provider, mode, created: Date.now() })), ...previous];
    });
  }, [seconds, status]);

  useEffect(() => {
    if (!seconds || !notices.length) return;
    const age = seconds * 1000;
    const expires = Math.min(...notices.map(item => item.created + age));
    const timer = window.setTimeout(() => {
      setNotices(previous => previous.filter(item => item.created + age > Date.now()));
    }, Math.max(0, expires - Date.now()));
    return () => window.clearTimeout(timer);
  }, [seconds, notices]);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);


  async function refresh() {
    setBusy(true);
    setError('');
    try {
      const updated=await request<ConnectionStatus>();
      if(!alive.current)return;
      setStatus(updated);
      if(!keyServiceKnown)void coreClient.loadIdentity().then(()=>{if(alive.current){setKeyServiceKnown(true);setPendingKeys(readPending());}}).catch(()=>{});
      if(!status && updated.ready)onEnter(updated);
    }
    catch { setError('连接状态读取失败。'); }
    finally { setBusy(false); }
  }

  function acceptKey(receipt:KeyReceipt,provider:ChatApiProvider) {
    if(receipt.ready!==true||receipt.provider!==provider)return false;
    setStatus(previous=>previous&&({...previous,ready:true,chat_api_connections:{...previous.chat_api_connections,[provider]:true}}));
    announce(provider,'chat-api');
    setChatKeyFeedback(receipt.accounts_updated?'Key 已保存，已更新共用此 Key 的 Work 连接。':'已保存 Chat API Key。');
    setPartnerRefresh(value=>value+1);
    return true;
  }

  async function bindChatKey(row:ApiKeyInfo) {
    if(!keyServiceKnown||pendingKeys.length||row.provider!==chatApiProvider)return false;
    setError('');setChatKeyFeedback('');
    await changeApiKey({...keyRef(row),action:'bind-chat'});
    if(!alive.current)return false;
    announce(chatApiProvider,'chat-api');
    return true;
  }

  async function checkKeyReceipt(id:string,kind:string){
    if(keyLock.current)return;keyLock.current=true;setSavingChatKey(true);setError('');setChatKeyFeedback('');
    try{
      const data=await coreClient.receipt(id);
      if(!alive.current)return;
      const result=data.receipt as KeyReceipt|undefined;
      if(data.state==='RECORDED'&&data.kind===kind&&isChatApiProvider(result?.provider)&&result?.ready===true){
        if(kind!=='chat.api-key.reuse')acceptKey(result,result.provider);
        else setChatKeyFeedback('已核对原 Work 共用 Key 操作。');
      }else setError('原保存仍待核对，没有重发。');
    }catch{if(alive.current)setError('保存回执读取失败。');}
    finally{keyLock.current=false;if(alive.current){setSavingChatKey(false);setPendingKeys(readPending());}}
  }

  async function updateApiStatus(){
    await request<ConnectionStatus>().then(updated=>{if(alive.current)setStatus(updated);}).catch(()=>{if(alive.current)setError('连接状态读取失败。');});
  }

  async function changeSeconds(value: number) {
    setSavingSeconds(true);
    setError('');
    try {
      const saved = await preference?.save('connectionNoticeSeconds', value);
      setSeconds(saved?.connectionNoticeSeconds ?? value);
    } catch { setError('提示时长保存失败。'); }
    finally { setSavingSeconds(false); }
  }

  const locked=busy||savingChatKey;
  const dismiss = (id: number) => setNotices(previous => previous.filter(item => item.id !== id));
  return <div className="wd-connect-container"><div className="wd-connect">
    <aside className="wd-connect-intro">
      <div>
        <h1>{status?'账号连接':'本地服务连接失败'}</h1>
        <p>{status?'选择服务并登录，或配置 API 密钥。':'请重新连接本地服务。'}</p>
      </div>
        <ConnectionNotices notices={notices} dismiss={dismiss} partners={partners} apiProviders={apiProviders}/>
    </aside>
    <section className="wd-connect-sheet" aria-label="连接方式">
      <div>
        <h2>{status?'连接方式':'连接状态'}</h2>
        {status && <div className="wd-connect-switch" role="group" aria-label="选择连接方式">
          {modes.map(({ id, label, Icon }) => <Button key={id} type="button" variant="ghost"
            aria-pressed={mode === id} disabled={locked} onClick={() => {
              // The native Work login bridge accepts only the exact Work setup page.
              if(id==='work'&&location.hash!=='#connect')history.replaceState(history.state,'','#connect');
              setMode(id);setChatKeyFeedback('');setError('');
            }}>
            <Icon aria-hidden="true"/>{label}
          </Button>)}
        </div>}
      </div>
      {!status ? <div className="wd-connect-form"><p>请重新读取工作台的本地连接状态。</p><Button type="button" variant="outline" onClick={refresh} disabled={busy}>重试</Button></div> : mode==='chat-api'?<div className="wd-connect-form wd-connect-api-chat">
        <div className="wd-connect-api-key">
          <label className="wd-connect-field">API 厂商<NativeSelect aria-label="Chat API 厂商" value={chatApiProvider} disabled={locked} onChange={event=>{const value=event.currentTarget.value;if(!isChatApiProvider(value))return;setChatApiProvider(value);setChatKeyFeedback('');setError('');}}>
            {Object.entries(chatApiNames).map(([id,name])=><option value={id} key={id}>{apiVendors[id]||name}</option>)}
          </NativeSelect></label>
          <ApiKeyPicker key={chatApiProvider} provider={chatApiProvider} chat disabled={locked||!keyServiceKnown||pendingKeys.length>0}
            onBind={bindChatKey} onBusy={setSavingChatKey} onRefresh={updateApiStatus} refreshRevision={partnerRefresh}/>
        </div>
        <p>{chatApiProvider==='kimi'?'Kimi 讨论或工作端无法接话时':'工作端无法接话时'}由同厂商 API 补位，按用量计费。{chatApiProvider==='kimi'&&'请使用 Moonshot 国际开放平台的 Key，Kimi Code 订阅不适用。'}</p>
        {pendingKeys.map(item=><Button key={item.id} type="button" variant="outline" disabled={locked} onClick={()=>void checkKeyReceipt(item.id,item.kind)}>核对原保存</Button>)}
        {status.chat_api_connections?.[chatApiProvider]&&<ConnectionCatalogStatus chatProvider={chatApiProvider}/>}
          {chatKeyFeedback&&<p role="status">{chatKeyFeedback}</p>}
      </div>:<SettingsPartners mode={mode} refreshRevision={partnerRefresh} onReady={setPartnerReady} onApiBusy={setSavingChatKey} onApiChange={updateApiStatus}/>}
      {error && <p className="wd-connect-error" role="alert">{error}</p>}
      <footer className="wd-connect-footer">
        <label className="wd-connect-duration">
          <span>连接提示时长</span>
          <NativeSelect aria-label="连接提示时长" size="sm" value={seconds} disabled={savingSeconds} onChange={event => void changeSeconds(Number(event.currentTarget.value))}>
            {durations.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </NativeSelect>
        </label>
        <div className="wd-connect-footer-actions">
          {!locked && <Button asChild variant="ghost"><a href="#resources">打开资料空间</a></Button>}
          {status && <Button type="button" variant="ghost" onClick={()=>{void refresh();setPartnerRefresh(value=>value+1);}} disabled={locked}>刷新连接状态</Button>}
          <Button type="button" className="wd-connect-enter" disabled={(!status?.ready&&!partnerReady) || locked}
            onClick={() => { if (status&&(status.ready||partnerReady)) onEnter({...status,ready:true}); }}>进入工作区<ArrowRight/></Button>
        </div>
      </footer>
    </section>
  </div></div>;
}
