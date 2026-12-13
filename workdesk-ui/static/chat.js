/* Historical Chat views only. Workspace owns new messages. */
window.WorkdeskChat=function(B){
  'use strict';
  const $=window.WorkdeskModules.dom('workbench');
  const {v}=B;
  const apiChat=window.WorkdeskChatAPI(B);
  const chat=()=>v.chats.find(c=>c.id===v.activeChat);
  function service(){return B.services().find(s=>s.provider===v.chatProvider);}
  function presentation(){
    const saved=chat(),apiServices=B.apiServices();
    const provider=saved?.route==='api'?saved.provider:v.chatApiProvider;
    const api=provider?apiServices.find(row=>row.provider===provider):apiServices.find(row=>row.ready)||apiServices[0];
    if(api&&!saved){
      v.chatApiProvider=api.provider;
      if(!v.chatApiModel)v.chatApiModel=api.default_model||api.models[0];
    }
    return {service:service(),services:B.services(),api,apiServices};
  }
  async function act(action){
    if(action==='chat-stop'){const c=chat();if(c?.pending&&$('[data-chat-history]'))await B.stopTask(c.pending);return true;}
    if(action==='official-web'){location.hash='#official-chat';return true;}
    return apiChat.act(action);
  }
  const prepare=()=>{location.hash='#workspace';};
  return {page:()=>'',prepare,poll:apiChat.poll,leave:apiChat.leave,act,submit:()=>false,
    presentation,selection:()=>false,upload:prepare};
};
