import { useRef } from 'react';
import { ArrowLeft, ArrowUpRight, ChevronRight, RotateCw } from 'lucide-react';
import { partnerName } from '../lib/partner-labels';
import { useDesktopChat } from './desktop-chat';
import { WorkspaceAvatar } from './workspace-avatar';
import './official-chat.css';

const sites = [
  ['codex','https://chatgpt.com/'], ['deepseek','https://chat.deepseek.com/'],
  ['claude','https://claude.ai/'], ['qwen','https://chat.qwen.ai/'],
  ['kimi','https://www.kimi.com/'], ['gemini','https://gemini.google.com/'],
  ['glm','https://chat.z.ai/'], ['grok','https://grok.com/'],
] as const;

function workspaceReturn() {
  try {
    const target=sessionStorage.getItem('workdesk.official.return');
    if(target && /^#workspace(?:\/|$)/.test(target))return target;
  } catch { /* 默认返回工作区 */ }
  return '#workspace';
}

export function OfficialWebChat({provider}:{provider:string}) {
  const site=sites.find(([id])=>id===provider);
  const slot=useRef<HTMLDivElement>(null);
  const desktop=useDesktopChat(provider,undefined,!!site,slot);
  const selected=desktop.supported && site;
  return <main className="wd-official" aria-label="官方网页聊天">
    <header>
      <a href={selected?'#official-chat':workspaceReturn()}><ArrowLeft/>{selected?'选择官网':'返回工作区'}</a>
      {selected&&<>
        <strong>{partnerName(provider)}</strong>
        <button type="button" aria-label="重新载入" title="重新载入"
          onClick={()=>(window as any).chrome.webview.postMessage({channel:'workdesk.chat',action:'reload',provider})}><RotateCw/></button>
        <a href={selected[1]} target="_blank" rel="noopener noreferrer" title="在浏览器打开官网" aria-label="在浏览器打开官网"><ArrowUpRight/></a>
      </>}
    </header>
    {selected?<div className="wd-official-slot" ref={slot} aria-label={partnerName(provider)+' 官网'}>
      {desktop.status!=='ready'&&<p role="status">{desktop.status==='error'?'官网暂未载入，可重试或在浏览器打开。':'正在载入官网…'}</p>}
    </div>:<section>
      <h1>官方网页聊天</h1>
      <p>登录和聊天记录由各官网管理，聊天内容不会同步到工作区。</p>
      <nav aria-label="选择官网">
        {sites.map(([id,url])=><a key={id} aria-label={partnerName(id)}
          href={desktop.supported?'#official-chat/'+id:url} target={desktop.supported?undefined:'_blank'} rel="noopener noreferrer">
          <WorkspaceAvatar provider={id}/>
          <span><b>{partnerName(id)}</b><small>{new URL(url).host}</small></span>
          {desktop.supported?<ChevronRight/>:<ArrowUpRight/>}
        </a>)}
      </nav>
    </section>}
  </main>;
}
