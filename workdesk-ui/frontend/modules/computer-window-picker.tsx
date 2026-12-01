import {useEffect,useRef,useState} from 'react';
import {AppWindow,ChevronDown} from 'lucide-react';
import {coreClient as core} from '../core/client';

export type ComputerWindow={title:string;hwnd:number;pid:number;process_start:string;class_name:string};
type WindowList={supported:boolean;windows:ComputerWindow[]};
export const windowIdentity=(win:ComputerWindow)=>win.class_name+' · PID '+win.pid+' · HWND '+win.hwnd;

export function ComputerWindowPicker({value,onChange,disabled,triggerRef,menuOnly=false,focusAfterClose}:{value?:ComputerWindow;onChange:(v:ComputerWindow|undefined)=>void;disabled?:boolean;triggerRef?:React.RefObject<HTMLButtonElement|null>;menuOnly?:boolean;focusAfterClose?:()=>void}){
  const dialog=useRef<HTMLDialogElement>(null),ownTrigger=useRef<HTMLButtonElement>(null),trigger=triggerRef||ownTrigger;
  const request=useRef<AbortController|null>(null);
  const [list,setList]=useState<WindowList>(),[error,setError]=useState('');
  useEffect(()=>()=>request.current?.abort(),[]);
  async function load(){
    request.current?.abort();
    const controller=new AbortController();
    request.current=controller;
    setList(undefined);setError('');
    try{
      const page=await core.request<WindowList>('v1/computer/windows',{signal:controller.signal});
      if(!controller.signal.aborted)setList(page);
    }catch(e){if(!controller.signal.aborted)setError(e instanceof Error?e.message:'读取窗口失败。');}
  }
  function choose(win?:ComputerWindow){
    dialog.current?.close();
    onChange(win);
  }
  return <><button type="button" ref={trigger} className="wk-chip wk-window-trigger" disabled={disabled} data-wb-window-trigger={menuOnly||undefined}
    hidden={menuOnly&&!value} style={menuOnly&&!value?{display:'none'}:undefined}
    aria-haspopup="dialog" title={value?value.title+' · '+windowIdentity(value):'选择要操作的桌面窗口'}
    onClick={()=>{dialog.current?.showModal();void load();}}><AppWindow size={15}/><span>{value?value.title:'选择目标窗口'}</span><ChevronDown size={14}/></button>
    <dialog ref={dialog} className="wk-window-picker" aria-label="选择目标窗口" onClose={()=>{request.current?.abort();if(focusAfterClose)focusAfterClose();else trigger.current?.focus();}}>
      <h2>选择目标窗口</h2><p>选择当前电脑上要操作的窗口。每次操作都需要你确认。</p>
      {error?<p role="alert">{error}</p>:!list?<p role="status">正在读取窗口…</p>:!list.supported?<p role="status">当前系统不支持 Windows 桌面窗口操作。</p>:
        list.windows.length?<ul>{list.windows.map(win=><li key={win.hwnd}><button type="button" onClick={()=>choose(win)}>
          <strong>{win.title}</strong><small>{windowIdentity(win)}</small>
        </button></li>)}</ul>:<p role="status">没有可选窗口。请先打开目标应用，再刷新列表。</p>}
      <footer>{value&&<button type="button" onClick={()=>choose()}>清除选择</button>}
        <button type="button" onClick={()=>void load()}>刷新列表</button><button type="button" onClick={()=>dialog.current?.close()}>关闭</button></footer>
    </dialog></>;
}
