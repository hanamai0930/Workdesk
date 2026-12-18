import { coreClient } from './client';

// The HTML entry and the React shell import this same module. A cold browser
// can read preferences while it downloads and parses the larger view bundles.
// Do not choose a route or write preferences until the shell is mounted.
export const initialPreferences = coreClient.request('preferences').catch(() => null);
export const initialIdentity = document.documentElement.dataset.workdeskChannel === 'development'
  ? coreClient.loadIdentity().catch(() => null)
  : Promise.resolve(null);

// Fetch the same first page and connection choices the workspace would
// otherwise request after mounting. No message bodies, commands or polling.
const firstReads = new Map<string,Promise<unknown>>();
if (!location.hash || /^#workspace(?:\/|$)/.test(location.hash)) {
  for (const query of ['scope=recent&version=', 'scope=options']) {
    firstReads.set(query, coreClient.request('v1/workspace-chats?'+query).catch(()=>undefined));
  }
  const clear=()=>firstReads.clear();
  window.addEventListener('hashchange', clear, {once:true});
  window.setTimeout(clear, 2000);
}

export function takeFirstRead(query:string) {
  const read=firstReads.get(query);
  firstReads.delete(query);
  return read;
}

// Hint downloads only. main.tsx still executes scripts in dependency order
// after installing the trusted desktop host and the React render boundary.
export const startupScripts=['ui-modules','app','appearance','ui-dialogs','support-common','settings-preferences',
  'chat-api','chat','chat-records','work-records','workbench-features','independent-work','cooperation-intent','workbench'];
for(const name of startupScripts){
  const hint=document.createElement('link');
  hint.rel='preload';
  hint.as='script';
  hint.href=name+'.js';
  document.head.append(hint);
}
