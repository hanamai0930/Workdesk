/* Shared support-page controls; private page hosts remain independently owned. */
window.WorkdeskSupport=(()=>{
  'use strict';
  const h=esc;
  const request=(route,value)=>api('v1/'+route,value===undefined?undefined:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(value)});
  async function command(kind,payload){const id=crypto.randomUUID();try{return (await request('command',{id,kind,payload})).receipt;}catch(e){throw Error(e.message+' · 回执 '+id+'；未自动重发。',{cause:e});}}
  const tabs={records:['#records','对话记录'],projects:['#projects','项目与任务'],planning:['#planning','计划']};
  const recordTabs={records:['#records','历史记录'],drafts:['#drafts','草稿箱']};
  const runTabs={planning:['#planning','计划']};
  const supportOwners=new Set(['records','workitems','projects','planning','files','results','libraries']);
  const monitorTools=new Set(['collab','control','history','operations']);
  function managementRoute(value=location.hash){
    const [page,view]=value.replace(/^#/,'').split('/');
    if(page==='work-items')return 'projects';
    if(page==='records'||page==='drafts'||page==='archives'||page==='chat'&&view==='records'||page==='work'&&['records','archives'].includes(view))return 'records';
    if(page==='work'&&view==='project')return 'projects';
    if(page==='planning'||page==='schedules')return 'planning';
    if(page==='results'&&!view)return 'projects';
    return Object.hasOwn(tabs,page)?page:'';
  }
  const sectionLinks=active=>Object.entries(tabs).map(([id,[href,name]])=>
    `<a href="${href}" data-management-link="${id}"${id===active?' aria-current="page"':''}>${name}</a>`).join('');
  function subnav(active){
    if(document.body.hasAttribute('data-v21-chrome'))return '';
    const isRecord=Object.hasOwn(recordTabs,active),sections=isRecord?recordTabs:runTabs;
    return `<nav class="wd-management-subtabs" aria-label="${isRecord?'对话记录分类':'运行与计划分类'}">${Object.entries(sections).map(([id,[href,name]])=>
      `<a href="${href}"${id===active?' aria-current="page"':''}>${name}</a>`).join('')}</nav>`;
  }
  const nav=active=>document.querySelector('[data-management-navigation]')?'':
    `<nav class="sp-tabs" aria-label="工作与记录">${sectionLinks(active)}</nav>`;
  function renderManagementNavigation(value=location.hash){
    const host=document.querySelector('[data-management-navigation]');if(!host)return;
    const [page]=value.replace(/^#/,'').split('/'),active=managementRoute(value);
    // The development shell already has an accessible navigation drawer at every width.
    const visible=!!active&&!monitorTools.has(page)&&!document.body.hasAttribute('data-v21-chrome');
    const column=host.closest('.wk-main');
    host.hidden=!visible;
    if(!visible){if(column)delete column.dataset.managementSection;return;}
    if(column)column.dataset.managementSection=active;
    let navigation=host.querySelector('nav');
    if(!navigation){
      host.innerHTML=`<nav class="wd-management-tabs" aria-label="工作与记录">${sectionLinks(active)}</nav>`;
      navigation=host.querySelector('nav');
    }
    for(const link of navigation.querySelectorAll('[data-management-link]')){
      if(link.dataset.managementLink===active){
        link.setAttribute('aria-current','page');
        const left=link.offsetLeft-navigation.scrollLeft,right=left+link.offsetWidth;
        if(left<0||right>navigation.clientWidth)navigation.scrollLeft=link.offsetLeft-navigation.clientWidth/2+link.offsetWidth/2;
      }else link.removeAttribute('aria-current');
    }
  }
  const button=(text,attr)=>`<button type="button" ${attr}>${h(text)}</button>`;
  const field=(label,name,value='',extra='')=>`<label class="sp-field"><span>${h(label)}</span><input aria-label="${h(label)}" name="${name}" value="${h(value)}" ${extra}></label>`;
  const text=(label,name,value='',extra='')=>`<label class="sp-field"><span>${h(label)}</span><textarea aria-label="${h(label)}" name="${name}" rows="3" ${extra}>${h(value)}</textarea></label>`;
  const options=(rows,value)=>rows.map(([id,label])=>`<option value="${h(id)}" ${id===value?'selected':''}>${h(label)}</option>`).join('');
  const select=(label,name,rows,value)=>`<label class="sp-field"><span>${h(label)}</span><select aria-label="${h(label)}" name="${name}">${options(rows,value)}</select></label>`;
  const raw=value=>`<pre class="sp-raw">${h(JSON.stringify(value,null,2))}</pre>`;
  const when=value=>value?new Date(value*1000).toLocaleString():'—';
  const labels={INTERRUPTED:'已中断',COMPLETED:'已完成',RUNNING:'运行中',RESERVED:'准备中',SEND_INTENT:'正在发送',WAITING_APPROVAL:'等待审批',WAITING_INPUT:'等待补充',STOP_REQUESTED:'已请求停止',SEND_UNKNOWN:'发送状态未知',STOP_UNKNOWN:'停止状态未知',ORPHANED_UNKNOWN:'重启后待核对',STOPPED_RUNTIME:'本地运行时已退出',FAILED:'失败',FAILED_NO_SEND:'发送前失败',CANCELLED:'已取消',SAVED:'已保存',DISCUSSION:'讨论中'};
  const state=value=>labels[value]||value;
  const confirm=(title,message,details,options={})=>window.WorkdeskDialogs.confirm({title,message,details,...options});
  function download(value,name,type){const url=URL.createObjectURL(new Blob([value],{type})),a=document.createElement('a');a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
  async function refreshChrome(token){
    const active=()=> (token===undefined||WorkdeskModules.isCurrent(token))&&supportOwners.has(WorkdeskModules.currentOwner());
    if(!active()||!window.WorkdeskWorkbench.usesRecordSidebar())return;
    await window.WorkdeskWorkbench.load();
    if(!active())return;
    window.WorkdeskWorkbench.renderSidebar();
    document.getElementById('wb-header-actions').innerHTML='';
    document.getElementById('wb-title').textContent='';
  }
  async function directory(){return (await api('pick-directory',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'})).path;}
  const taskProvider=id=>({codex:'ChatGPT',claude:'Claude',deepseek:'DeepSeek',kimi:'Kimi',qwen:'Qwen',gemini:'Gemini',grok:'Grok',glm:'GLM'}[id]||id);
  function taskRow(item,{origin,project='',remove}){
    const base='#work-items/item/'+encodeURIComponent(item.id);
    const detail=base+(item.mode||item.cooperation_conversation?'/controls':'')+'/from-'+origin;
    const conversation=item.cooperation_conversation?'#work-items/conversation/'+encodeURIComponent(item.id)+'/from-'+origin:'';
    let href=detail,label='查看详情';
    if(item.progress_action==='delivery'){href=base+'/delivery/from-'+origin;label='查看交付';}
    else if(item.progress_action==='files'&&item.progress_task_id){href='#work/task/'+encodeURIComponent(item.progress_task_id);label='查看交付';}
    else if(item.progress_action==='reply'&&item.progress_task_id){href='#work/task/'+encodeURIComponent(item.progress_task_id);label='查看回复';}
    else if(item.progress_action==='request'&&(conversation||item.progress_task_id)){
      href=conversation||(item.mode?'#control/task/':'#work/task/')+encodeURIComponent(item.progress_task_id);label='处理请求';
    }else if(conversation){href=conversation;label='打开对话';}
    const title=item.summary_title||item.title, partners=(item.partner_names||[]).map(taskProvider);
    return `<article class="project-task-row" data-task-directory-item="${h(item.id)}">
      <div><strong>${h(title)}</strong>${project?`<small>${h(project)}</small>`:''}</div>
      <span>${h(partners.join('、')||'—')}</span><div>${h(item.progress_state||item.pause_reason||'已登记')}
        ${item.progress_reason?`<small>${h(item.progress_reason)}</small>`:''}</div>
      <time>${h(when(item.progress_at||item.updated))}</time>
      <a href="${h(href)}">${label}</a>
      <details class="project-task-more"><summary aria-label="${h(title)}的更多操作">更多</summary>
        <div>${detail!==href?`<a href="${h(detail)}">任务详情</a>`:''}
          ${remove}
        </div>
      </details></article>`;
  }
  return {taskProvider,taskRow,directory,refreshChrome,h,request,command,nav,subnav,managementRoute,renderManagementNavigation,button,field,text,select,raw,when,state,confirm,download};
})();
