import { useCallback, useEffect, useRef, useState } from 'react';
import { Plus } from 'lucide-react';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { NativeSelect } from '../components/ui/native-select';
import { coreClient, CoreRequestError } from '../core/client';
import { creditState, type Credit } from '../lib/api-credit';
import { partnerDisplayName } from '../lib/partner-labels';

export type ApiKeyInfo={id:string;provider:string;name:string;account_ids:string[];partners:string[];chat:boolean;legacy:boolean;revision:number};
type Catalog={providers:{id:string;name:string}[];keys:ApiKeyInfo[]};
type Target={provider:string;key_id:string;revision:number};
type Change={action:'create';provider:string;name:string;key:string} |
  (Target & ({action:'rename';name:string}|{action:'delete';confirm:true}|{action:'bind-work';account_id:string}|{action:'bind-chat'}));
type Receipt={key_id:string;name:string;revision:number;reused?:boolean};
type Controls={disabled:boolean;onRefresh:()=>void|Promise<void>;onBusy?:(value:boolean)=>void;refreshRevision?:number};

export function keyRef(row:ApiKeyInfo):Target {
  return {provider:row.provider,key_id:row.id,revision:row.revision};
}

export async function changeApiKey(change:Change) {
  const receipt=await coreClient.request<Receipt & {action:string;provider:string}>('v1/api-keys',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({id:crypto.randomUUID(),...change})});
  if(receipt.action!==change.action||receipt.provider!==change.provider||!receipt.key_id||('key_id' in change&&receipt.key_id!==change.key_id))throw new Error('invalid receipt');
  return receipt;
}

function usage(row:ApiKeyInfo) {
  const work=row.partners.map(partnerDisplayName).join('、');
  return [row.chat?'Chat · '+partnerDisplayName(row.provider):'',work?'Work · '+work:''].filter(Boolean).join('，')||'尚未使用';
}
function KeyBudget({row,credits}:{row:ApiKeyInfo;credits:Credit[]}) {
  const credit=credits.find(item=>item.key_id===row.id&&item.provider===row.provider);
  return <span className="wd-api-key-budget">
    {credit?creditState(credit):'额度暂不可用'}
    <a href={`#settings/usage/budget/${encodeURIComponent(row.provider)}/${encodeURIComponent(row.id)}`}>设置额度</a>
  </span>;
}

const pendingKeys=()=>coreClient.uncertainCommands().filter(item=>item.kind==='api-key.manage');

// A lost receipt is checked by operation ID. Never retain or resubmit the secret.
function useDirectory({disabled,onRefresh,onBusy,refreshRevision}:Controls,recovered:(receipt:Receipt&{provider:string;action:string})=>void) {
  const [catalog,setCatalog]=useState<Catalog|null>(null),[credits,setCredits]=useState<Credit[]>([]);
  const [busy,setBusy]=useState(false),[failed,setFailed]=useState(false),[pending,setPending]=useState(pendingKeys);
  const [reading,setReading]=useState(false),[creditFailed,setCreditFailed]=useState(false);
  const [notice,setNotice]=useState(''),[error,setError]=useState('');
  const reads=useRef(coreClient.createReadScope()),active=useRef(false),lock=useRef(false);
  const reload=useCallback(async()=>{
    const read=reads.current.begin();
    setReading(true);
    try {
      if(!coreClient.identity())await coreClient.loadIdentity(read.signal);
      const next=await coreClient.request<Catalog>('v1/api-keys',{signal:read.signal});
      if(!read.isCurrent())return;
      if(!Array.isArray(next.keys)||!next.providers?.length)throw new Error('invalid catalog');
      setCatalog(next);setPending(pendingKeys());setFailed(false);
      // The catalog registers existing local keys before the first quota read.
      void coreClient.request<{api_credits:Credit[]}>('v1/settings-usage?days=7&scope=quotas',{signal:read.signal})
        .then(result=>{
          if(!Array.isArray(result.api_credits))throw new Error('invalid credit list');
          if(read.isCurrent()){setCredits(result.api_credits);setCreditFailed(false);}
        }).catch(()=>{if(read.isCurrent())setCreditFailed(true);});
    } catch {
      if(read.isCurrent())setFailed(true);
    }finally{if(read.isCurrent())setReading(false);}
  },[]);
  useEffect(()=>{
    active.current=true;void reload();
    return ()=>{active.current=false;reads.current.cancel();};
  },[reload,refreshRevision]);
  useEffect(()=>()=>{if(lock.current)onBusy?.(false);},[onBusy]);
  function clear(){setError('');setNotice('');}
  const blocked=disabled||busy||reading||failed||!catalog||pending.length>0;
  async function run(action:()=>Promise<string>,checking=false) {
    if(lock.current||(!checking&&blocked))return;
    lock.current=true;setBusy(true);onBusy?.(true);clear();
    try {
      const message=await action();
      if(active.current)setNotice(message);
    } catch(e) {
      if(active.current)setError(e instanceof CoreRequestError&&e.unknown?'操作回执待核对，未重新发送。':
        e instanceof CoreRequestError&&e.status&&e.status<500?e.message:'操作结果待核对，请查看最新的密钥和连接状态。');
    } finally {
      if(active.current){
        setPending(pendingKeys());
        await Promise.allSettled([reload(),onRefresh()]);
      }
      lock.current=false;
      if(active.current){setBusy(false);onBusy?.(false);}
    }
  }
  const feedback=<>
    {failed||creditFailed?<div role="alert">{failed?'密钥列表读取失败。':'额度读取失败。'}{catalog&&'部分信息可能仍是上次的结果。'}<Button variant="outline" type="button" disabled={reading||busy} onClick={()=>void reload()}>重新读取</Button></div>:
      !catalog&&<p role="status">正在读取密钥…</p>}
    {notice&&<p role="status">{notice}</p>}
    {error&&<p role="alert">{error}</p>}
    {pending.map(item=><Button type="button" variant="outline" key={item.id} disabled={busy} onClick={()=>void run(async()=>{
      const result=await coreClient.receipt(item.id);
      if(result.kind!==item.kind||result.state!=='RECORDED'||!result.receipt?.key_id)return '原操作仍待核对，未重新发送。';
      if(active.current)recovered(result.receipt);
      return '已找到原操作记录，请核对当前连接。';
    },true)}>核对密钥操作</Button>)}
  </>;
  return {catalog,credits,blocked,busy,clear,run,feedback};
}

function AddKey({provider,disabled,cancel,save}:{provider:string;disabled:boolean;cancel:()=>void;save:(create:()=>Promise<Receipt>)=>void}) {
  const secret=useRef<HTMLInputElement>(null);
  const [name,setName]=useState(''),[ready,setReady]=useState(false);
  return <form className="wd-api-key-form" autoComplete="off" onSubmit={event=>{
    event.preventDefault();
    const key=secret.current?.value.trim();
    if(!key||disabled||!secret.current)return;
    secret.current.value='';setReady(false);
    save(()=>changeApiKey({action:'create',provider,name:name.trim(),key}));
  }}>
    <label>名称（可选）<Input aria-label="密钥名称" placeholder="留空自动编号" value={name} maxLength={60} disabled={disabled} onChange={e=>setName(e.currentTarget.value)}/></label>
    <label>API Key<Input aria-label="API Key" type="password" ref={secret} autoComplete="off" spellCheck={false} required disabled={disabled} onChange={e=>setReady(!!e.currentTarget.value.trim())}/></label>
    <div className="wd-api-key-actions">
      <Button type="button" variant="outline" disabled={disabled} onClick={cancel}>取消</Button>
      <Button type="submit" disabled={disabled||!ready}>保存密钥</Button>
    </div>
  </form>;
}

type Edit={row:ApiKeyInfo;action:'rename'|'delete'};
function ManageList({initialProvider,initialKey,...controls}:Controls&{initialProvider?:string;initialKey?:string}) {
  const {catalog,credits,blocked,run,feedback,clear}=useDirectory(controls,()=>close());
  const [selected,setSelected]=useState(initialProvider||'deepseek'),[editing,setEditing]=useState<Edit|'new'|null>(null);
  const [name,setName]=useState('');
  const focusRow=useRef<HTMLDivElement>(null);
  useEffect(()=>{if(initialKey&&catalog)focusRow.current?.scrollIntoView({block:'nearest'});},[catalog,initialKey]);
  const provider=catalog?.providers.find(p=>p.id===selected)||catalog?.providers[0];
  const rows=catalog?.keys.filter(row=>row.provider===provider?.id)||[];
  useEffect(()=>{
    if(editing&&editing!=='new'&&!catalog?.keys.some(row=>row.id===editing.row.id&&row.revision===editing.row.revision))setEditing(null);
  },[catalog,editing]);
  function close(){clear();setEditing(null);setName('');}
  return <div className="wd-api-key-panel">
    {provider&&<div className="wd-api-key-actions">
      <label>API 厂商<NativeSelect aria-label="密钥厂商" disabled={blocked} value={provider.id} onChange={e=>{close();setSelected(e.currentTarget.value);}}>
        {catalog?.providers.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}
      </NativeSelect></label>
      <Button type="button" variant="outline" disabled={blocked||!!editing} onClick={()=>{clear();setEditing('new');}}><Plus size={15}/>添加密钥</Button>
    </div>}
    {provider&&editing==='new'&&<AddKey provider={provider.id} disabled={blocked} cancel={close} save={create=>void run(async()=>{
      const value=await create();setEditing(null);
      return value.reused?`已保存过这把密钥，沿用「${value.name}」。`:`已添加「${value.name}」，现有连接保持不变。`;
    })}/>}
    {feedback}
    {provider&&!rows.length&&!editing&&<p>{provider.name} 尚未添加密钥。</p>}
    {rows.map(row=>{
      const edit=editing&&editing!=='new'&&editing.row.id===row.id?editing:null;
      return <div className="wd-api-key-row" key={row.id} ref={row.id===initialKey?focusRow:undefined} aria-current={row.id===initialKey||undefined}>
        <div><strong>{row.name}</strong>{row.legacy&&<small> · 本地配置</small>}<p>{usage(row)}</p></div>
        <KeyBudget row={row} credits={credits}/>
        {!edit&&<div className="wd-api-key-actions">
          <Button variant="ghost" type="button" disabled={blocked||!!editing} onClick={()=>{clear();setName(row.name);setEditing({row,action:'rename'});}}>改名</Button>
          <Button variant="ghost" type="button" disabled={blocked||!!editing} onClick={()=>{clear();setEditing({row,action:'delete'});}}>删除</Button>
        </div>}
        {edit?.action==='rename'&&<form className="wd-api-key-actions" onSubmit={e=>{e.preventDefault();if(!name.trim()||name.trim()===row.name)return;void run(async()=>{
          await changeApiKey({...keyRef(edit.row),action:'rename',name:name.trim()});close();return '密钥已改名。';
        });}}>
          <Input aria-label="新密钥名称" required maxLength={60} disabled={blocked} value={name} onChange={e=>setName(e.currentTarget.value)}/>
          <Button variant="outline" type="button" disabled={blocked} onClick={close}>取消</Button>
          <Button type="submit" disabled={blocked||!name.trim()||name.trim()===row.name}>保存名称</Button>
        </form>}
        {edit?.action==='delete'&&<div className="wd-api-key-confirm" role="group" aria-label="确认删除密钥">
          <p>从 Workdesk 删除「{edit.row.name}」？{edit.row.chat||edit.row.account_ids.length?`将解除以下连接的绑定（${usage(edit.row)}）。`:''}历史记录保留，厂商密钥和本地配置文件不受影响。</p>
          <div className="wd-api-key-actions">
            <Button type="button" variant="outline" disabled={blocked} onClick={close}>取消</Button>
            <Button type="button" variant="destructive" disabled={blocked} onClick={()=>void run(async()=>{
              await changeApiKey({...keyRef(edit.row),action:'delete',confirm:true});close();return '已从 Workdesk 删除密钥。';
            })}>确认删除</Button>
          </div>
        </div>}
      </div>;
    })}
  </div>;
}

export function ApiKeyManager({initialProvider,returnToBudget,initialKey}:{initialProvider:string;returnToBudget:boolean;initialKey?:string}) {
  const back=returnToBudget?'#settings/usage/budget/'+encodeURIComponent(initialProvider)+(initialKey?'/'+initialKey:''):'#settings/partners';
  return <section className="wd-partners wd-api-key-manager" data-partners-panel>
    <header className="wd-partners-heading"><h1>API 密钥</h1>
      <a className="wd-partners-back" href={back}>{returnToBudget?'返回 API 额度':'返回伙伴连接'}</a>
    </header>
    <ManageList initialProvider={initialProvider} initialKey={initialKey} disabled={false} onRefresh={()=>{}}/>
  </section>;
}

type Picker=Controls&{provider:string;accountId?:string;chat?:boolean;canSaveCurrent?:boolean;
  onBind:(row:ApiKeyInfo,current:boolean)=>Promise<boolean>};
export function ApiKeyPicker({provider,accountId,chat,canSaveCurrent,onBind,...controls}:Picker) {
  const {catalog,credits,blocked,busy,run,feedback,clear}=useDirectory(controls,receipt=>{
    setCreating(false);
    if(receipt.provider===provider&&receipt.action==='create')setSelected(receipt.key_id);
  });
  const [creating,setCreating]=useState(false),[selected,setSelected]=useState('');
  const keys=catalog?.keys.filter(row=>row.provider===provider)||[];
  const current=keys.find(row=>chat?row.chat:accountId&&row.account_ids.includes(accountId));
  const choice=selected?keys.find(row=>row.id===selected):current;
  const same=!!choice&&current?.id===choice.id;
  const route=chat?'Chat':'Work';
  return <div className="wd-api-key-picker">
    {catalog&&<>
      <label>API 密钥<NativeSelect aria-label={route+' API 密钥'} disabled={blocked||creating||!keys.length} value={choice?.id||''} onChange={e=>{clear();setSelected(e.currentTarget.value);}}>
        <option value="" disabled>{keys.length?'请选择密钥':'暂无密钥'}</option>
        {keys.map(row=><option key={row.id} value={row.id}>{row.name}{current?.id===row.id?'（当前）':''}</option>)}
      </NativeSelect></label>
      {choice&&<KeyBudget row={choice} credits={credits}/>}
      {current&&!same&&<p>当前 {route} 使用「{current.name}」。</p>}
      {creating?<AddKey provider={provider} disabled={blocked} cancel={()=>{clear();setCreating(false);}} save={create=>void run(async()=>{
        const value=await create();setCreating(false);setSelected(value.key_id);
        return (value.reused?'已找到相同的密钥。':'密钥已保存。')+'现有连接保持不变。';
      })}/>:<div className="wd-api-key-actions">
        <Button type="button" variant="outline" disabled={blocked} onClick={()=>{clear();setCreating(true);}}><Plus size={15}/>添加密钥</Button>
        <Button type="button" disabled={blocked||!choice||(same&&!canSaveCurrent)} onClick={()=>{if(choice)void run(async()=>{
          if(!await onBind(choice,same))return '';
          setSelected('');
          return chat?'已切换 Chat 密钥，Work 连接保持不变。':same?'Work 连接已保存。':'已设置 Work 密钥，Chat 连接保持不变。';
        });}}>{busy?'正在保存…':same&&canSaveCurrent?'保存连接':same?'当前使用中':'用于 '+route}</Button>
      </div>}
    </>}
    {feedback}
  </div>;
}
