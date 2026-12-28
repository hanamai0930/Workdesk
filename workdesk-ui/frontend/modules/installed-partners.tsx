import {useEffect, useState} from 'react';
import {coreClient} from '../core/client';

type InstallationView = {
 installed?:readonly string[];
 components?:readonly {component_id:string;partner_id?:string;state:string}[];
};

export function installedPartnerIds(view:InstallationView):string[] {
 // Older snapshots only report release state. A disabled release is still installed.
 const ids=view.installed??view.components?.filter(r=>['AVAILABLE','VERIFIED','READY','INSTALLED','DISABLED'].includes(r.state))
  .map(r=>r.partner_id||r.component_id)??[];
 return Array.from(new Set(ids));
}

// null means no snapshot yet. In particular, [] must never fall back to the full catalog.
export function useInstalledPartners(): readonly string[] | null {
 const [ids,setIds]=useState<readonly string[]|null>(null);
 useEffect(()=>{
  const controller=new AbortController(),{signal}=controller;
  let reading=false,queued=false;
  async function refresh(){
   if(document.hidden||signal.aborted)return;
   if(reading){queued=true;return;}
   reading=true;
   try{
    const view=await coreClient.request<InstallationView>('v2/partners?view=installed',{signal});
    if(signal.aborted||(!Array.isArray(view.installed)&&!Array.isArray(view.components)))return;
    const next=installedPartnerIds(view);
    setIds(old=>old?.length===next.length&&old.every((id,i)=>id===next[i])?old:next);
   }catch{/* Keep the last confirmed list while the service is unavailable. */}
   finally{
    reading=false;
    if(queued){queued=false;void refresh();}
   }
  }
  void refresh();
  const timer=window.setInterval(refresh,10000);
  window.addEventListener('focus',refresh);
  window.addEventListener('workdesk:installed-partners',refresh);
  document.addEventListener('visibilitychange',refresh);
  return ()=>{
   controller.abort();
   window.clearInterval(timer);
   window.removeEventListener('focus',refresh);
   window.removeEventListener('workdesk:installed-partners',refresh);
   document.removeEventListener('visibilitychange',refresh);
  };
 },[]);
 return ids;
}
