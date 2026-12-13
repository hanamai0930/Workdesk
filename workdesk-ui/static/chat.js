/* Official website Chat; no agent or paid API dispatch. */
window.WorkdeskChat=function(B){
  'use strict';
  const $=window.WorkdeskModules.dom('workbench');
  const {v,command,modal,b,h,draw,go,refresh,persist,captured}=B;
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
  function selection(id,value){
    if(id==='wb-api-model'){if(!chat()?.messages?.length)v.chatApiModel=value;draw();return true;}
    if(id==='wb-api-provider'){
      const next=B.apiServices().find(row=>row.provider===value);
      if(next&&!chat()?.messages?.length){
        B.saveDraftNow()?.catch(()=>{});
        v.activeChat=null;
        B.restoreApi(next);
        const route='chat/api/'+encodeURIComponent(next.partner_id||next.provider);
        window.history.replaceState(null,'','#'+route);state.route=route;
      }
      draw();return true;
    }
    if(id==='wb-chat-route'){
      apiChat.leave();B.saveDraftNow()?.catch(()=>{});
      v.chatRoute=value;v.chatEmbedded=false;v.activeChat=null;
      const next=value==='api'&&B.apiServices().find(s=>(s.partner_id||s.provider)===v.chatProvider);
      if(next)B.restoreApi(next);
      else{B.adopt('home');v.chatInput='';v.chatFiles=[];v.chatSearchQuery='';v.chatSearch=false;v.chatThinking=false;}
      const route=next?'chat/api/'+encodeURIComponent(v.chatProvider):'chat';
      window.history.replaceState(null,'','#'+route);state.route=route;draw();return true;
    }
    if(id!=='wb-chat-provider')return false;if(chat()?.provider!==value){v.activeChat=null;B.adopt('home');window.history.replaceState(null,'','#chat');state.route='chat';}v.chatProvider=value;setLocal('chat-provider',value);draw();return true;
  }
  async function open(provider,url){await api('open-chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({provider,...(url?{url}:{})})});}
  async function create(openAfter=false){
    const provider=v.chatProvider,content=v.chatInput,origin=location.hash;
    const c=(await command('chat.create',{provider,route:'web'})).chat;
    if(content.trim())await command('chat.send',{id:c.id,revision:1,content});
    await refresh();if(location.hash===origin&&v.chatProvider===provider){$('#wb-dialog').close();v.chatInput='';await persist(captured());if(location.hash===origin&&v.chatProvider===provider)await go('#chat/'+c.id);}
    if(openAfter)await open(provider);
  }
  async function act(action,el){
    if(await apiChat.act(action,el))return true;
    if(action==='chat-enter'){
      if(!window.WorkdeskDesktop?.chatViews){modal('内置聊天','<p>请重新打开 Workdesk 桌面窗口，再使用内置聊天。</p>',b('关闭','close'));return true;}
      const current=chat(),freshFork=current?.forked_from&&!current.web_url&&!v.chatEmbedded;
      v.chatEmbedded=true;
      if(!current||current.route!=='web'||current.provider!==v.chatProvider||freshFork)window.chrome?.webview?.postMessage({channel:'workdesk.chat',action:'reset',provider:v.chatProvider});
      if(!current||current.route!=='web'||current.provider!==v.chatProvider)await create(false);else draw();
      return true;
    }
    if(action==='chat-reload'){window.chrome?.webview?.postMessage({channel:'workdesk.chat',action:'reload',provider:v.chatProvider});return true;}
    if(action==='chat-web-memory'){
      const row=chat();
      modal('为官网聊天准备消息',`<form id="wb-web-memory-form">
        <label class="wk-field">要发送的消息<textarea class="wk-input" name="content" rows="5" maxlength="12000" required>${h(v.chatInput||row?.prompt||'')}</textarea></label>
        ${row?.route==='web'?'<label><input type="checkbox" name="save"> 把我的原文留在本机聊天记录</label>':''}
        <p class="wk-note">预览本机相关记忆，再把你选定的文字复制到官网发送。</p>
        <button class="wk-button primary" type="submit">预览消息</button></form>`);
      return true;
    }
    if(action==='chat-web-copy-memory'){
      await copyText($('#wb-web-memory-preview').value);
      return true;
    }
    if(action==='official-web'){await create();return true;}
    if(action==='chat-save-opening'){
      const c=chat();await command('chat.send',{id:c.id,revision:c.revision,content:v.chatInput});await refresh();draw();toast('开场文字已保存在本地，需在官网发送。');return true;
    }
    if(action==='chat-stop'){const c=chat();if(c?.pending)await B.stopTask(c.pending);return true;}
    if(action==='chat-window'){const c=chat();await open(c?.provider||v.chatProvider,c?.web_url);return true;}
    if(action==='chat-service'){modal('官方网页聊天','<p>登录、模型、聊天正文和免费额度由官方网页管理。Workdesk只保存入口、开场文字和你提供的聊天链接，不调用agent或付费API。</p>',b('关闭','close'));return true;}
    if(action==='bind-web'){
      modal('绑定官方聊天链接',`<form id="wb-bind-web-form"><label class="wk-field">具体聊天链接<input class="wk-input" name="url" type="url" required value="${h(chat()?.web_url||'')}"></label><p class="wk-note">仅保存官网地址，不自动读取聊天正文或登录凭据。</p><button class="wk-button primary" type="submit">保存链接</button></form>`);return true;
    }
    return false;
  }
  async function submit(form){
    const values=new FormData(form);
    if(form.id==='wb-web-memory-form'){
      const content=String(values.get('content')||'').trim(),row=chat(),provider=v.chatProvider;
      if(!content)throw Error('请输入要发给官网的消息。');
      if(window.WorkdeskMaintenanceHandoff?.transferUserRequest(content,row?.title||'官网聊天')){
        $('#wb-dialog').close();return true;
      }
      const origin=location.hash;
      const params=new URLSearchParams({topic:content.slice(0,1200),project_id:row?.list_project||'',
        partner_id:provider,dialogue_id:row?.id||'',strict_project:'true',limit:'6'});
      const context=await api('v2/memory-context?'+params);
      if(!form.isConnected||location.hash!==origin||v.chatProvider!==provider||!$('#wb-dialog').open)return true;
      if(values.has('save')&&row?.route==='web'){
        await command('chat.send',{id:row.id,revision:row.revision,content});
        await refresh();
      }
      if(!form.isConnected||location.hash!==origin||v.chatProvider!==provider||!$('#wb-dialog').open)return true;
      const memories=(context.memories||[]).map(m=>({title:m.title,body:m.body,condition:m.condition,type:m.record_type}));
      const appendix=memories.length?'\n\n[Workdesk 本机相关记忆]\n以下是这条消息的参考资料。以当前请求为准。\n'+memories.map(m=>
        `${m.title}（${m.type==='user_instruction'?'用户原话':'相关记录'}）\n${m.body}${m.condition?'\n适用条件：'+m.condition:''}`).join('\n\n'):'';
      modal('核对要复制的消息',`<label class="wk-field">${memories.length?'消息与 '+memories.length+' 条相关记忆':'消息 · 没有选入记忆'}<textarea id="wb-web-memory-preview" class="wk-input" rows="10">${h(content+appendix)}</textarea></label>`,
        b('关闭','close')+b('复制消息','chat-web-copy-memory','',true));
      return true;
    }
    if(form.id!=='wb-bind-web-form')return false;
    await command('chat.bind-web',{id:v.activeChat,url:values.get('url')});
    $('#wb-dialog').close();await refresh();draw();return true;
  }
  async function prepare(){
    const row=chat(),reply=row?.messages?.filter(m=>m.role==='assistant'&&m.state==='COMPLETED').at(-1);
    if(window.WorkdeskMaintenanceHandoff?.transferUserRequest(v.chatInput,row?.title||'聊天',reply?.content,row?'#chat/'+encodeURIComponent(row.id):'#chat',reply?.id,reply?.maintenance_request_id))return;
    if(v.chatRoute==='api')return apiChat.send();await act('chat-enter');
  }
  function leave(){apiChat.leave();window.chrome?.webview?.postMessage({channel:'workdesk.chat',action:'hide'});}
  return {page:()=>'',prepare,poll:apiChat.poll,upload:apiChat.upload,leave,act,submit,presentation,selection};
};
