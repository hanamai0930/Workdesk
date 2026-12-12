import {coreClient} from '../core/client';
import {workspaceHref,type Side} from './workspace-chat-data';

const prefix='workdesk:chat/';
export const isWorkspaceReference=(value:string)=>value.startsWith(prefix);

export function workspaceReference(chatId:string,channel='group',side:Side='chat'){
  const instance=coreClient.identity()?.instance_id;
  if(!instance)throw Error('请等开发实例完成连接后再复制引用。');
  return prefix+[instance,chatId,channel,side].map(encodeURIComponent).join('/');
}

export function resolveWorkspaceReference(value:string){
  const parts=value.slice(prefix.length).split('/');
  if(parts.length!==4||parts[0]!==encodeURIComponent(coreClient.identity()?.instance_id||''))return;
  const [,id,channel,side]=parts;
  if(!/^[0-9a-f-]{36}$/i.test(id)||!['group','codex','deepseek','claude','qwen','kimi','gemini','glm','grok'].includes(channel)
      ||(side!=='chat'&&side!=='work'))return;
  return {id,href:workspaceHref(id,channel,side)};
}
