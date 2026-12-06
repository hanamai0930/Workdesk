const names: Record<string, string> = {
  codex: 'ChatGPT', deepseek: 'DeepSeek', claude: 'Claude', qwen: 'Qwen',
  kimi: 'Kimi', gemini: 'Gemini', glm: 'GLM', grok: 'Grok',
};

export const partnerIds = Object.keys(names);

export function partnerName(provider: string) {
  return names[provider.toLowerCase()] || provider;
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
