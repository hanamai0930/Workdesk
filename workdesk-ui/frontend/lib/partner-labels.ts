const names: Record<string, string> = {
  codex: 'ChatGPT', deepseek: 'DeepSeek', claude: 'Claude', qwen: 'Qwen',
  kimi: 'Kimi', gemini: 'Gemini', glm: 'GLM', grok: 'Grok',
};

export const partnerIds = Object.keys(names);

// API credentials belong to the billing provider, not to a native Agent.
export const chatApiNames = {
  deepseek: 'DeepSeek', qwen: 'Qwen', openai: 'OpenAI / GPT', anthropic: 'Anthropic / Claude',
  xai: 'xAI / Grok', gemini: 'Google / Gemini', kimi: 'Kimi（国际开放平台）', glm: 'GLM / 智谱',
};
export function chatApiName(provider: string) {
  return Object.hasOwn(chatApiNames, provider) ? chatApiNames[provider as keyof typeof chatApiNames] : provider;
}

export function partnerName(provider: string) {
  return names[provider.toLowerCase()] || provider;
}

// Display aliases never replace provider IDs used for routing or credentials.
const nativePartners:Record<string,string> = {openai:'codex', anthropic:'claude', xai:'grok'};
export function partnerAliases(provider: string):string[] {
  const id = provider.toLowerCase();
  const partner = Object.hasOwn(nativePartners,id) ? nativePartners[id] : id;
  if(!Object.hasOwn(names,partner))return [];
  const bridge = (window as Window & {WorkdeskSettingsPreferences?: {
    partnerAliases?(provider:string):string[];
    partnerNickname?(provider:string):string;
    get():{assistantNicknames?:Record<string,string|string[]>};
  }}).WorkdeskSettingsPreferences;
  if(bridge?.partnerAliases)return bridge.partnerAliases(partner);
  const custom = bridge?.partnerNickname?.(partner) ?? bridge?.get().assistantNicknames?.[partner];
  return Array.isArray(custom)?custom:custom?.trim()?[custom.trim()]:[];
}

export function partnerDisplayName(provider: string) {
  const id=provider.toLowerCase();
  const partner=Object.hasOwn(nativePartners,id)?nativePartners[id]:id;
  if(!Object.hasOwn(names,partner))return provider;
  return partnerAliases(partner)[0] || partnerName(partner);
}

export function connectionName(c:{source_label?:string;route?:string;account_label?:string;name?:string}) {
  const source=c.source_label||(c.route==='account'?'官方账号':c.route==='api'?'API':c.name||'');
  const pieces=[source,...(c.account_label||'').split(' · ').map(s=>s.trim()).filter(part=>part&&!source.includes(part))];
  const label=[...new Set(pieces)].join(' · ');
  return label.length>38?label.slice(0,19)+'…'+label.slice(-15):label;
}

export function modelName(model: string, officialName?: string) {
  const value = officialName || model;
  const displayNames: Record<string, string> = {
    'deepseek-flash': 'DeepSeek Flash',
    'kimi-code/k3': 'Kimi Code / K3',
  };
  if (displayNames[value]) return displayNames[value];
  if (!/^gpt-/i.test(value)) return value;
  return value.replace(/^gpt-/i, 'GPT-').replace(/-(sol|luna|astra|terra)$/i,
    (_, name: string) => ' ' + name[0].toUpperCase() + name.slice(1));
}

export function partnerModelLabel(provider: string, model: string, officialName?: string) {
  return [partnerName(provider), modelName(model, officialName)].filter(Boolean).join(' · ');
}
