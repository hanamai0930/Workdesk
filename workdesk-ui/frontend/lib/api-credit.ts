export type Price = {model:string; hit:string; miss:string; output:string};
export type Credit = {
  id:string; provider:string; key_id?:string; name:string; label:string;
  mode:'off'|'tokens'|'amount'; revision:number; remaining:string;
  prices:Price[]; busy:boolean; uncertain:boolean; account_ids?:string[]; partners?:string[];
};
export const apiVendors:Record<string,string> = {
  openai:'OpenAI', deepseek:'DeepSeek', anthropic:'Anthropic', qwen:'阿里云百炼',
  kimi:'Moonshot', gemini:'Google', glm:'智谱', xai:'xAI'
};

export function creditState(credit:Credit) {
  if(credit.mode==='off')return '未限制';
  if(credit.busy)return '余额已预留';
  if(credit.uncertain)return '待核对';
  if(credit.remaining==='0')return '额度已用尽';
  const [whole,decimal]=credit.remaining.split('.');
  const amount=whole.replace(/\B(?=(\d{3})+(?!\d))/g,',');
  if(credit.mode==='tokens')return amount+' Token';
  return '¥'+amount+'.'+(decimal||'').padEnd(2,'0');
}

export function creditHref(credit:Credit) {
  return '#settings/usage/budget/'+credit.provider+(credit.key_id?'/'+credit.key_id:'');
}

export function creditFor(credits:Credit[]|undefined, quota:{route?:string;account_id?:string;api_provider?:string}) {
  if(quota.route!=='api'||!quota.account_id)return;
  return credits?.find(item=>item.provider===quota.api_provider&&item.account_ids?.includes(quota.account_id!));
}
