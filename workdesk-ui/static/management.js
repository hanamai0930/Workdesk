/* Natural language management owns only its page and exact command receipts. */
(() => {
  'use strict';
  const $=window.WorkdeskModules.dom('management');
  const key='workdesk-management-pending';
  let pending='';try{pending=sessionStorage.getItem(key)||'';}catch{}
  let pollTimer=null;
  const v={data:null,busy:false,pending,error:'',sequence:0,draft:{kind:'',parser_provider:'',parser_id:'',target_id:'',intent:'inspect',text:''}};
  const parserKey=row=>row.id||JSON.stringify([row.selection?.connection_id,String(row.selection?.connection_revision),row.model,row.selection?.effort,row.selection?.tier]);
  function resolvedDraft() {
    const draft={...v.draft}, data=v.data;
    if(!data)return draft;
    const scenes=(data.scenes||[]).filter(scene=>scene.name&&draft.text.includes(scene.name));
    if(!draft.kind){
      const kinds=[];
      if(/外观|配色|深色模式|浅色模式|主题色/.test(draft.text))kinds.push('settings');
      if(/(?:skill|技能)/i.test(draft.text))kinds.push('skills');
      else if(/场景/.test(draft.text)||scenes.length)kinds.push('scene');
      if(/模型配置|思考强度/.test(draft.text))kinds.push('member');
      if(/开发功能|新增功能|增加功能/.test(draft.text))kinds.push('development');
      if(kinds.length===1)draft.kind=kinds[0];
    }
    if(draft.kind==='skills'&&draft.intent!=='install')draft.intent='inspect';
    if(!draft.target_id&&['scene','skills'].includes(draft.kind)&&scenes.length===1)
      draft.target_id=scenes[0].id;
    return draft;
  }
  function sameParser(row,reference,selection){
    if(!row)return false;
    if(reference||row.reference)return !!reference&&!!row.reference&&
      Object.keys(reference).length===Object.keys(row.reference).length&&
      Object.keys(reference).every(key=>reference[key]===row.reference[key]);
    return !!selection&&['provider','model','effort','tier','connection_id','connection_revision'].every(key=>selection[key]===row.selection[key]);
  }
  function initialParser(data){
    const available=data.parser_models.filter(row=>row.available);
    const last=data.requests[0];
    const prior=last&&available.find(row=>sameParser(row,last.parser_reference,last.parser_selection));
    return prior||(available.length===1?available[0]:null);
  }
  v.onField=(field,value)=>{
    if(field==='target_id'&&value&&!v.draft.kind)v.draft.kind=resolvedDraft().kind;
    v.draft[field]=value;
    if(field==='kind'){v.draft.target_id='';v.draft.intent=value==='skills'?'inspect':'change';}
    if(field==='parser_id')v.draft.parser_provider=v.data?.parser_models.find(row=>parserKey(row)===value)?.provider||'';
    paint();
  };
  let snapshot={...v,draft:resolvedDraft()};
  const subscribers=new Set();
  const settings=()=>['#settings/records','#settings/management'].includes(location.hash.split('/').slice(0,2).join('/'));
  const active=()=>settings()||location.hash.split('/')[0]==='#management';
  const hostSelector=()=>settings()?'[data-ui-module="settings"]':'[data-ui-module="management"]';
  function paint(){
    if(!active())return;
    snapshot={...v,draft:resolvedDraft()};
    if(settings()){for(const subscriber of subscribers)subscriber();return;}
    let focusRecord='';
    try{focusRecord=decodeURIComponent(location.hash.split('/')[1]||'');}catch{}
    window.WorkdeskReact.management($('#main'),{...snapshot,focusRecord});
  }
  function remember(value){v.pending=value;try{if(value)sessionStorage.setItem(key,value);else sessionStorage.removeItem(key);}catch{}}
  function stopPoll(){if(pollTimer!==null)clearTimeout(pollTimer);pollTimer=null;}
  function poll(){
    stopPoll();if(!active()||!v.data?.requests.some(row=>row.state==='PARSING'))return;
    pollTimer=setTimeout(async()=>{
      pollTimer=null;if(!active())return;
      if(v.busy){poll();return;}
      try{await load();}catch(error){if(active()){v.error=error.message;paint();poll();}}
    },2500);
  }
  async function load(){
    stopPoll();const sequence=++v.sequence;const data=await api('v1/management');
    if(sequence!==v.sequence||!active())return;
    const appearance=window.WorkdeskAppearance,revision=data.settings?.appearance?.revision;
    if(appearance&&Number.isInteger(revision)&&appearance.snapshot().saved?.revision!==revision)
      await appearance.load(); // Preserve the adapter's unsaved draft and conflict checks.
    if(sequence!==v.sequence||!active())return;
    if(v.data&&v.draft.parser_id){
      const old=v.data.parser_models.find(row=>parserKey(row)===v.draft.parser_id);
      const current=data.parser_models.find(row=>parserKey(row)===v.draft.parser_id&&row.available);
      if(!old||!sameParser(current,old.reference,old.selection)){
        v.draft.parser_id='';v.draft.parser_provider='';
      }
    }
    if(!v.data&&!v.draft.parser_id){const parser=initialParser(data);if(parser){v.draft.parser_id=parserKey(parser);v.draft.parser_provider=parser.provider;}}
    v.data=data;paint();poll();
  }
  async function render(){try{await load();}catch(error){v.error=error.message;paint();poll();}}
  async function command(kind,payload){
    const identity=crypto.randomUUID();remember(identity);paint();
    try{const response=await api('v1/command',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:identity,kind,payload})});remember('');return response.receipt;}
    catch(error){const receipt=await api('v1/receipt?id='+encodeURIComponent(identity)).catch(()=>null);if(receipt?.state==='RECORDED'){remember('');return receipt.receipt;}if(error.status===409&&receipt?.state==='UNKNOWN_OR_NOT_COMMITTED'){remember('');throw error;}throw Error(error.message+'；未自动重发，请核对原命令。');}
  }
  document.addEventListener('submit',async event=>{
    if(!active()||event.target.id!=='management-request-form'||!event.target.closest(hostSelector()))return;
    event.preventDefault();if(v.busy||v.pending)return;v.error='';v.busy=true;
    try{
      const draft=resolvedDraft(),scope={kind:draft.kind,intent:draft.kind==='skills'?draft.intent:'change'};
      const parser=v.data?.parser_models?.find(model=>model.provider===draft.parser_provider&&parserKey(model)===draft.parser_id&&model.available);
      if(!parser)throw Error('请选择当前可用的解析大模型和型号。');
      if(draft.kind==='settings'){if(!v.data.settings)throw Error('外观设置管理尚未接通。');scope.revision=v.data.settings.appearance.revision;}
      else if(draft.kind!=='development'){const target=(draft.kind==='member'?v.data.members:v.data.scenes).find(t=>t.id===draft.target_id);if(!target||target.revision==null)throw Error('请选择准确的生效目标。');if(draft.kind==='member'&&target.management_editable===false)throw Error(target.management_reason||'请在账号与模型中调整此伙伴连接。');scope.target_id=target.id;scope.revision=target.revision;}
      await command('management.submit',{text:draft.text,scope,...(parser.reference?{parser_reference:structuredClone(parser.reference)}:{parser_selection:structuredClone(parser.selection)})});v.draft.text='';await load();
    }catch(error){v.error=error.message;}finally{v.busy=false;paint();poll();}
  });
  document.addEventListener('click',async event=>{
    const el=event.target.closest('[data-management]');if(!active()||!el?.closest(hostSelector())||v.busy)return;
    event.preventDefault();v.busy=true;v.error='';paint();
    try{
      const action=el.dataset.management;
      if(action==='discard'){if(v.pending)throw Error('请先核对原请求。');v.draft.text='';}
      else if(action==='receipt'){const receipt=await api('v1/receipt?id='+encodeURIComponent(v.pending));if(receipt.state!=='RECORDED')throw Error('原命令仍未确认提交；保持原身份，未重新发送。');remember('');v.draft.text='';await load();}
      else if(action==='refresh')await load();
      else if(action==='install'){
        if(v.pending)throw Error('先核对上一个操作的原命令回执。');
        const row=v.data.requests.find(r=>r.id===el.dataset.id),target=v.data.scenes.find(s=>s.id===row.scope.target_id);
        if(!target)throw Error('原来选择的场景已不存在，请重新选择。');
        await command('management.submit',{text:`安装公开 Skill ${el.dataset.skill}，使用提交版本 ${el.dataset.commit}，加载到所选场景。`,member_id:row.member_id,scope:{kind:'skills',intent:'install',target_id:target.id,revision:target.revision}});await load();
      }
      else if(action==='restore'){const row=v.data.requests.find(r=>r.id===el.dataset.id);v.draft={...v.draft,kind:row.scope.kind==='skills'?'scene':row.scope.kind,target_id:row.scope.target_id||'',intent:'change',text:`撤回管理请求 ${row.id} 的变化，恢复该请求生效前的配置。`};paint();requestAnimationFrame(()=>$('#main').querySelector('.wd-management-compose p')?.focus());}
      else{if(v.pending)throw Error('先核对上一个操作的原命令回执。');await command('management.'+action,{id:el.dataset.id,revision:Number(el.dataset.revision)});await load();}
    }catch(error){v.error=error.message;}finally{v.busy=false;paint();poll();}
  });
  window.WorkdeskModules.onLeave('management',()=>{++v.sequence;stopPoll();if(!v.pending&&!v.busy)v.draft.text='';});
  function begin(text){
    if(v.busy||v.pending)throw Error('请先到「数据与记录」核对上一次管理请求。');
    if(typeof text!=='string'||!text.trim()||text.length>12000)throw Error('管理请求需为 1 至 12,000 字的用户消息。');
    v.error='';v.data=null;
    v.draft={kind:'',parser_provider:'',parser_id:'',target_id:'',intent:'inspect',text};
    location.hash='#management';
  }
  window.WorkdeskManagement={render,begin,snapshot:()=>snapshot,subscribe(listener){
    subscribers.add(listener);
    return ()=>{subscribers.delete(listener);if(!active()){++v.sequence;stopPoll();}};
  }};
})();
