import {useState} from 'react';

export type ReceiptStyle='message'|'preview';

function readPreference(key:string):ReceiptStyle {
  try {
    return window.localStorage.getItem(key)==='message'?'message':'preview';
  } catch {
    return 'preview';
  }
}

export function useReceiptStyle(chatId:string):[ReceiptStyle,(style:ReceiptStyle)=>void] {
  const key='workdesk.workspace.receipt-style.'+chatId;
  const [preferences,setPreferences]=useState<Record<string,ReceiptStyle>>({});
  const style=preferences[key]??readPreference(key);
  function select(next:ReceiptStyle) {
    setPreferences(current=>({...current,[key]:next}));
    try { window.localStorage.setItem(key,next); } catch { /* Use the in-memory choice for this window. */ }
  }
  return [style,select];
}
