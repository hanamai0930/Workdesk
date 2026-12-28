import { useEffect, useState } from 'react';
import { coreClient } from './client';
import { creditHref, type Credit } from '../lib/api-credit';

// A rejected request has no run receipt. Resolve only an exact, still-blocked
// source. Never select a different key through the partner's current binding.
export function CreditIssueLinks({message}:{message:string}) {
  const [match,setMatch]=useState<{message:string;source:Credit}>();
  const insufficient=message.includes('该 API 来源的剩余额度不足');
  const blocked=insufficient||message.includes('该 API 来源的预存额度已用尽')||message.includes('该 API 来源的用量或费用未能确认');
  useEffect(()=>{
    if(!blocked)return;
    const abort=new AbortController();
    coreClient.request<{api_credits:Credit[]}>('v1/settings-usage?days=7&scope=quotas',{signal:abort.signal})
      .then(({api_credits})=>{
        const candidates=api_credits.filter(row=>row.key_id&&row.mode!=='off'&&(insufficient||row.remaining==='0'||row.uncertain)
          &&message.includes(row.label+' · 该 API 来源的'));
        if(!abort.signal.aborted&&candidates.length===1)setMatch({message,source:candidates[0]});
      }).catch(()=>{}); // The quota page remains available even if this read fails.
    return ()=>abort.abort();
  },[blocked,insufficient,message]);
  if(!blocked)return null;
  const row=match?.message===message?match.source:undefined;
  return <> <a href={row?creditHref(row):'#settings/usage/budget'}>调整额度</a>
    {' · '}<a href={row?'#settings/partners/keys/'+row.provider:'#settings/partners'}>管理密钥</a></>;
}
