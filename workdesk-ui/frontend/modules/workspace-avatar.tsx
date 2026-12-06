import {Users} from 'lucide-react';
import type {CSSProperties} from 'react';
import codex from './work-brands/codex.png?inline';
import deepseek from './work-brands/deepseek.svg?inline';
import qwen from './work-brands/qwen.svg?inline';

const marks:Record<string, [string,string,string]> = {
  deepseek:['#e6efff','#4273cd','D'], kimi:['#e8edff','#394780','K'], claude:['#fff0e6','#ac6341','✳'],
  codex:['#dfefe8','#357357','C'], gemini:['#e8eafe','#6561bf','✦'], qwen:['#f1eafb','#7754ae','Q'],
  glm:['#e5f1f1','#477c80','G'], grok:['#edeef1','#33394a','𝕏'],
};
const logos:Record<string,string>={codex,deepseek,qwen};

export function WorkspaceAvatar({provider}:{provider:string}) {
  if(provider==='group')return <span className="av groupav" aria-hidden="true"><Users/></span>;
  const [tint,ink,mark]=marks[provider]||['#e9edf4','#596985','W'];
  const style={'--tint':tint,'--fg':ink} as CSSProperties;
  return <span className="av" style={style} aria-hidden="true">{logos[provider]?<img alt="" src={logos[provider]}/>:mark}</span>;
}
