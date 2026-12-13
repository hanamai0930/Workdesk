/* Pending replies in pre-workspace conversations can still be stopped. */
window.WorkdeskChatAPI=function(B){
  'use strict';
  const $=window.WorkdeskModules.dom('workbench');
  const {v,command,refresh,draw}=B;let timer;
  const chat=()=>v.chats.find(c=>c.id===v.activeChat);
  const current=(id,generation)=>v.mode==='chat'&&v.chatRoute==='api'&&v.activeChat===id&&v.generation===generation&&$('[data-chat-history]')&&location.hash==='#chat/'+id;
  function leave(){clearTimeout(timer);timer=null;}
  function poll(delay=400){
    leave();const id=v.activeChat,generation=v.generation;if(chat()?.route!=='api'||!chat().pending)return;
    timer=setTimeout(async()=>{
      try{
        await refresh();
        if(!current(id,generation))return;
        draw();poll();
      }catch(exc){
        if(!current(id,generation))return;
        if(delay===400)toast('聊天状态暂未刷新，将重新读取：'+exc.message);
        poll(4000);
      }
    },delay);
  }
  async function act(action){
    if(action!=='chat-api-stop')return false;
    const c=chat();
    if(c?.pending&&c.route==='api'){
      await command('chat.api-stop',{id:c.id,turn_id:c.pending});
      await refresh();draw();poll();
    }
    return true;
  }
  return {poll,leave,act};
};
