(()=>{
  'use strict';const $=WorkdeskModules.dom('projects'),S=WorkdeskSupport,{h}=S;
  const v={data:null,error:'',busy:false,folder:'',name:'',scene:'',relocate:null,preview:null,seq:0,edits:{}};const active=()=>location.hash.split('/')[0]==='#projects';
  const scenes=[['','普通项目'],['research','科研探索'],['documents','文档处理'],['computer','电脑操控'],['development','应用开发']];
  const edited=p=>v.edits[p.id]||{title:p.name,scene:p.scene||''};
  const changed=(p,values=edited(p))=>values.title.trim()!==p.name||values.scene!==(p.scene||'');
  function removalReason(p){
    const links=[['任务',p.work_items],['项目对话',p.project_conversations],['执行记录',p.records],['草稿',p.drafts],['自动目标',p.goals]]
      .filter(([,count])=>count>0).map(([label,count])=>`${count} 项${label}`);
    return links.length?'仍关联 '+links.join('、')+'，暂不能移除登记。':p.removal_reason||'';
  }
  function relocation(p){
    if(v.relocate!==p.id)return '';
    return `<section class="project-relocation" aria-label="重新定位项目文件夹">
      <p class="sp-note">通过所选文件核对新文件夹，历史记录保留原路径。</p>
      ${p.identity_files.map(n=>`<label><input type="checkbox" data-project-proof="${h(n)}"> ${h(n)}</label><br>`).join('')||'<p>尚无可核对文件；请先保存一个材料选择，或将新文件夹作为新项目添加。</p>'}
      ${S.button('选择新位置并核对',`data-project="location" data-id="${h(p.id)}"`)}
      ${v.preview?`<section class="project-location-preview"><h3 id="project-location-preview-title" tabindex="-1">目录核对预览</h3>
        <p>${h(v.preview.old_root)} → ${h(v.preview.new_root)}</p>
        <p class="sp-note">确认后保留项目身份，撤销旧位置授权。核对范围仅限所选文件。</p>
        ${S.raw(v.preview.manifest)}${S.button('确认使用新位置',`data-project="commit" data-id="${h(p.id)}"`)}
      </section>`:''}
    </section>`;
  }
  const versionLabels={reply:'任务回复',selection:'选定材料',input:'工具输入',previous_result:'修订所用成果',result:'任务成果',job:'工具成果'};
  async function projectVersions(panel,project,more,signal){
    const query=new URLSearchParams({limit:'30'});
    if(more)query.set('cursor',panel.dataset.cursor||'0');
    const response=await fetch('api/v2/projects/'+encodeURIComponent(project)+'/materials?'+query,{cache:'no-store',signal});
    const value=await response.json();
    if(!response.ok)throw Error(value.error||'项目清单读取失败');
    if(!panel.isConnected)return;
    const rows=value.materials||[];
    if(!more)panel.innerHTML='<div data-version-rows></div>';
    const list=panel.querySelector('[data-version-rows]');
    for(const row of rows){
      const line=document.createElement('div'),label=document.createElement('label'),input=document.createElement('input');
      input.type='checkbox';input.dataset.version=JSON.stringify(row.version);
      label.append(input,document.createTextNode(' '+(versionLabels[row.kind]||row.kind)+' · '+row.name+' · '+row.bytes+' 字节'+(row.at?' · '+S.when(row.at):'')));
      line.append(label);list.append(line);
    }
    panel.querySelector('[data-version-actions]')?.remove();
    if(!list.children.length){list.textContent='尚无已登记的材料或交付。';return;}
    panel.dataset.cursor=value.cursor;
    const actions=document.createElement('div');actions.dataset.versionActions='';
    actions.innerHTML=(value.has_more?S.button('查看更多',`data-project="versions-more" data-id="${h(project)}"`):'')+
      S.button('比较两个文件',`data-project="versions-compare" data-id="${h(project)}"`)+
      S.button('导出选定文件',`data-project="versions-export" data-id="${h(project)}"`);
    panel.append(actions);
  }
  async function compareVersions(panel,project,signal){
    const refs=[...panel.querySelectorAll('[data-version]:checked')];
    if(refs.length!==2)throw Error('请选择要比较的两个文件。');
    const q=new URLSearchParams({left:refs[0].dataset.version,right:refs[1].dataset.version});
    const response=await fetch('api/v2/projects/'+encodeURIComponent(project)+'/compare?'+q,{cache:'no-store',signal});
    const d=await response.json();if(!response.ok)throw Error(d.error||'文件比较失败');
    if(!panel.isConnected)return;
    panel.querySelector('[data-comparison]')?.remove();
    const box=document.createElement('section');box.dataset.comparison='';
    const h=document.createElement('h4');h.textContent=d.identical?'文件内容一致':'文件内容有变化';box.append(h);
    d.versions.forEach((v,i)=>{
      const p=document.createElement('p');p.textContent=(i?'第二个文件':'第一个文件')+' · '+v.name+' · '+v.bytes+' 字节';box.append(p);
      if(!d.identical&&d.mode==='text'){
        const n=i?d.right_lines:d.left_lines;
        const pre=document.createElement('pre');pre.textContent='从第 '+d.start_line+' 行起，变化范围 '+n+' 行'+(n>80?'（显示前 80 行）':'')+'\n'+(i?d.right_excerpt:d.left_excerpt).join('\n');box.append(pre);
      }
    });
    panel.append(box);
  }
  async function exportVersions(panel,project,signal){
    const refs=[...panel.querySelectorAll('[data-version]:checked')];
    if(!refs.length||refs.length>32)throw Error('请选择 1 至 32 个文件。');
    const q=new URLSearchParams();for(const el of refs)q.append('version',el.dataset.version);
    const reply=await fetch('api/v2/projects/'+encodeURIComponent(project)+'/export?'+q,{cache:'no-store',signal});
    if(!reply.ok){const error=await reply.json();throw Error(error.error||'文件导出失败');}
    const url=URL.createObjectURL(await reply.blob());
    const a=document.createElement('a');a.href=url;a.download='Workdesk-项目材料与成果.zip';a.click();
    setTimeout(()=>URL.revokeObjectURL(url),30000);
  }
  const versionReads=new Map();
  const versionMessages={
    versions:'正在读取材料与交付…','versions-more':'正在读取更多文件…',
    'versions-compare':'正在比较两个文件…','versions-export':'正在准备导出文件…'
  };
  async function readVersions(button,action){
    const card=button.closest('[data-project-card]'),panel=card.querySelector('[data-project-versions]');
    if(versionReads.has(panel))return;
    const controller=new AbortController();
    versionReads.set(panel,controller);
    for(const previous of panel.querySelectorAll('[role="alert"],[data-version-feedback]'))previous.remove();
    const controls=card.querySelectorAll('[data-project^="versions"]');
    controls.forEach(control=>control.disabled=true);
    const feedback=document.createElement('p');feedback.dataset.versionFeedback='';
    const status=document.createElement('span');status.setAttribute('role','status');status.textContent=versionMessages[action];
    const cancel=document.createElement('button');cancel.type='button';cancel.textContent='取消读取';
    cancel.onclick=()=>controller.abort();feedback.append(status,' ',cancel);panel.prepend(feedback);
    try{
      if(action==='versions-compare')await compareVersions(panel,card.dataset.projectCard,controller.signal);
      else if(action==='versions-export')await exportVersions(panel,card.dataset.projectCard,controller.signal);
      else await projectVersions(panel,card.dataset.projectCard,action==='versions-more',controller.signal);
      feedback.remove();
    }catch(error){
      cancel.remove();
      if(controller.signal.aborted)status.textContent='已取消读取。';
      else{
        status.setAttribute('role','alert');
        status.textContent=error instanceof TypeError?'本机服务连接失败，可重新执行此操作。':error.message;
      }
    }finally{controls.forEach(control=>control.disabled=false);versionReads.delete(panel);}
  }
  const filters={project:'all',state:'all',q:''};
  const expandedProjects=new Set();
  const rememberScroll=new Map();
  const flat=()=>location.hash==='#projects/tasks';
  const providerName=id=>({codex:'ChatGPT',claude:'Claude',deepseek:'DeepSeek',kimi:'Kimi',qwen:'Qwen',gemini:'Gemini',grok:'Grok',glm:'GLM'}[id]||id);
  const keyOf=item=>item.project_id||'unfiled';
  const projectTitle=id=>id==='unfiled'?'未归项目':v.data.projects.find(p=>p.id===id)?.name||'原项目';
  function taskRow(item){
    const base='#work-items/item/'+encodeURIComponent(item.id);
    const origin=flat()||!item.project_id?'from-tasks':'from-project';
    const detail=base+(item.mode?'/controls':'')+'/'+origin;
    const conversation=item.cooperation_conversation?'#work-items/conversation/'+encodeURIComponent(item.id):'';
    let href=detail,label='查看详情';
    if(item.progress_action==='delivery'){href=base+'/delivery/'+origin;label='查看交付';}
    else if(item.progress_action==='files'&&item.progress_task_id){href='#work/task/'+encodeURIComponent(item.progress_task_id);label='查看交付';}
    else if(item.progress_action==='reply'&&item.progress_task_id){href='#work/task/'+encodeURIComponent(item.progress_task_id);label='查看回复';}
    else if(item.progress_action==='request'){
      href=conversation||(item.mode?'#control/task/':'#work/task/')+encodeURIComponent(item.progress_task_id);label='处理请求';
    }else if(conversation){href=conversation;label='打开对话';}
    const title=item.summary_title||item.title, partners=(item.partner_names||[]).map(providerName);
    return `<article class="project-task-row" data-task-directory-item="${h(item.id)}">
      <div><strong>${h(title)}</strong>${flat()?`<small>${h(projectTitle(keyOf(item)))}</small>`:''}</div>
      <span>${h(partners.join('、')||'—')}</span><div>${h(item.progress_state||'已登记')}
        ${item.progress_reason?`<small>${h(item.progress_reason)}</small>`:''}</div>
      <time>${h(S.when(item.progress_at||item.updated))}</time>
      <a href="${h(href)}">${label}</a>
      <details class="project-task-more"><summary aria-label="${h(title)}的更多操作">更多</summary>
        <div>${detail!==href?`<a href="${h(detail)}">任务详情</a>`:''}
          ${S.button('删除任务',`data-project="delete-task" data-id="${h(item.id)}" data-revision="${h(item.revision)}" class="project-remove"`)}
        </div>
      </details></article>`;
  }
  function directoryRows(){
    const q=filters.q.trim().toLowerCase(),selected=filters.project;
    const tasks=v.data.tasks.filter(item=>(selected==='all'||keyOf(item)===selected)&&
      (filters.state==='all'||item.progress_state===filters.state)&&
      (!q||[item.title,item.summary_title,projectTitle(keyOf(item)),...(item.partner_names||[]).map(providerName)].some(s=>s?.toLowerCase().includes(q))));
    const count=`<p role="status" class="sp-note">${tasks.length} 项任务</p>`;
    if(flat())return count+(tasks.map(taskRow).join('')||'<p class="sp-empty">没有匹配的任务。</p>');
    const grouped=new Map();
    for(const task of tasks){
      const key=keyOf(task);
      if(!grouped.has(key))grouped.set(key,[]);
      grouped.get(key).push(task);
    }
    const filtering=!!q||filters.state!=='all'||selected!=='all';
    const cards=v.data.projects.filter(p=>selected==='all'||selected===p.id).map(p=>{
      const rows=grouped.get(p.id)||[];
      if(!rows.length&&(filters.state!=='all'||q&&!p.name.toLowerCase().includes(q)))return '';
      return projectCard(p,rows,filtering);
    });
    const others=grouped.get('unfiled')||[];
    if((selected==='all'||selected==='unfiled')&&(!filtering||others.length||selected==='unfiled'))
      cards.push(`<details class="sp-card project-group" data-project-card="unfiled" ${filtering||expandedProjects.has('unfiled')?'open':''}>
        <summary>未归项目 <span>${others.length} 项任务</span></summary>
        ${others.map(taskRow).join('')||'<p class="sp-note">暂无未归项目的任务。</p>'}</details>`);
    return count+(cards.join('')||'<p class="sp-empty">没有匹配的项目或任务。</p>');
  }
  function projectCard(p,tasks,filtering){
    const values=edited(p),dirty=changed(p),reason=removalReason(p);
    return `<details class="sp-card project-group" data-project-card="${h(p.id)}" ${filtering||dirty||v.relocate===p.id||expandedProjects.has(p.id)?'open':''}>
      <summary>${h(p.name)} <span>${tasks.length} 项任务</span></summary>
      ${tasks.map(taskRow).join('')||'<p class="sp-note">暂无任务。</p>'}
      <div class="sp-actions">
        <a class="project-primary-link" href="#work-items/project/${encodeURIComponent(p.id)}">项目任务与对话</a>
        <a href="#files/${encodeURIComponent(p.id)}">项目文件</a>
        <a href="#planning/project/${encodeURIComponent(p.id)}">查看计划</a>
      </div>
      <p class="sp-note">${p.exists?'目录可用':'目录不可用'} · ${p.project_conversations} 条对话${p.drafts ? ` · ${p.drafts} 个草稿` : ''}</p>
      ${document.documentElement.dataset.workdeskChannel?`<details data-project-tools="${h(p.id)}"><summary>项目工具与归档</summary><div class="sp-actions">
        <a href="#projects/coordination/${encodeURIComponent(p.id)}" data-coord-project="${h(p.id)}">统筹此项目</a>
        ${S.button('电脑与开发工具',`data-project="computer-tools" data-id="${h(p.id)}"`)}
        ${S.button('文档工具',`data-project="document-tools" data-id="${h(p.id)}"`)}
        ${S.button('材料与交付',`data-project="versions" data-id="${h(p.id)}"`)}
        ${S.button('项目文件归档',`data-project="project-archive" data-id="${h(p.id)}"`)}
      </div><section aria-label="项目文件清单" aria-live="polite" data-project-versions></section></details>`:''}
      <details data-project-settings="${h(p.id)}" ${dirty||v.relocate===p.id?'open':''}><summary>项目设置与文件夹位置</summary>
        <p class="sp-note">${h(p.root)} · ${p.records} 条执行记录</p><form data-project-edit="${h(p.id)}">
        ${S.field('项目名称','title',values.title,'required maxlength="100"')}${S.select('工作场景','scene',scenes,values.scene)}
        <div class="sp-actions"><button type="submit" ${dirty?'':'disabled'} aria-describedby="project-save-${h(p.id)}">保存名称和场景</button>
          ${S.button(p.pinned?'取消置顶':'置顶',`data-project="pin" data-id="${h(p.id)}"`)}
          ${S.button('重新定位文件夹',`data-project="relocate" data-id="${h(p.id)}"`)}
          ${S.button('移除闲置登记',`class="project-remove" data-project="remove" data-id="${h(p.id)}" ${reason?`disabled aria-describedby="project-remove-${h(p.id)}" title="${h(reason)}"`:''}`)}
        </div>
        <p class="sp-note" id="project-save-${h(p.id)}" data-project-save-status aria-live="polite" ${dirty?'':'hidden'}>${dirty?'修改尚未保存。':''}</p>
        ${reason?`<p class="sp-note" id="project-remove-${h(p.id)}">${h(reason)}</p>`:''}
      </form>${relocation(p)}</details>
    </details>`;
  }
  const heading='<header class="sp-heading"><div><h1>项目与任务</h1></div><a href="#work-items/new">新建任务</a></header>';
  function draw(){
    if(!active()||!v.data)return;
    const states=[...new Set(v.data.tasks.map(t=>t.progress_state||'已登记'))];
    if(!states.includes(filters.state))filters.state='all';
    if(!['all','unfiled'].includes(filters.project)&&!v.data.projects.some(p=>p.id===filters.project))filters.project='all';
    const expanded = [...$('#main').querySelectorAll('[data-project-settings][open],[data-project-tools][open]')].map(el=>[el.hasAttribute('data-project-settings')?'data-project-settings':'data-project-tools',el.dataset.projectSettings||el.dataset.projectTools]);
    $('#main').innerHTML=`<section class="sp-page">${S.nav('projects')}
      ${heading}
      ${v.error?`<p class="sp-error" role="alert">${h(v.error)}</p>`:''}
      <details class="sp-card project-add" ${!v.data.projects.length||v.folder||v.name?'open':''}><summary>登记新项目</summary><form id="projects-add">${S.field('项目名称','name',v.name,'required maxlength="100"')}${S.select('工作场景','scene',scenes,v.scene)}
        <p class="sp-note">${h(v.folder||'请选择项目源文件夹')}</p>${S.button('选择项目文件夹','data-project="pick"')}<button type="submit" ${v.folder?'':'disabled'}>添加项目</button>
      </form></details>
      <nav class="sp-actions" aria-label="任务视图">
        <a href="#projects" aria-current="${flat()?'false':'page'}">按项目查看</a>
        <a href="#projects/tasks" aria-current="${flat()?'page':'false'}">全部任务</a>
      </nav>
      <div class="project-task-filter" data-task-directory-filters>
        ${S.field('查找任务','q',filters.q,'type="search" maxlength="160" placeholder="任务、项目或伙伴"')}
        ${S.select('项目','project',[['all','全部项目'],['unfiled','未归项目'],...v.data.projects.map(p=>[p.id,p.name])],filters.project)}
        ${S.select('任务状态','state',[['all','全部状态'],...states.map(label=>[label,label])],filters.state)}
        ${S.button('清除筛选','data-project="reset"')}
      </div>
      <div data-task-directory-results>${directoryRows()}</div>
    </section>`;
    for(const [attribute,id] of expanded){const section=$('#main').querySelector('['+attribute+'="'+CSS.escape(id)+'"]');if(section)section.open=true;}
  }
  function updateEdit(form){
    const p=v.data?.projects.find(p=>p.id===form.dataset.projectEdit);if(!p)return;
    const data=new FormData(form),values={title:String(data.get('title')||''),scene:String(data.get('scene')||'')};
    v.edits[p.id]=values;
    const dirty=changed(p,values);form.querySelector('[type="submit"]').disabled=!dirty;
    const status=form.querySelector('[data-project-save-status]'),message=dirty?'修改尚未保存。':'';
    status.hidden=!dirty;
    if(status.textContent!==message)status.textContent=message;
  }
  async function load(){
    const seq=++v.seq;
    try{
      const [data,directory]=await Promise.all([S.request('projects'),S.request('work-items/history?scope=all')]);
      if(seq!==v.seq||!active())return;
      v.data={...data,tasks:[...directory.work_items].sort((a,b)=>b.progress_at-a.progress_at)};v.error='';draw();
    }catch(e){
      if(seq!==v.seq||!active())return;
      v.data=null;$('#main').innerHTML=errorPage(e.message);
    }
  }
  document.addEventListener('toggle',event=>{
    const el=event.target;
    if(!active()||!el.matches?.('[data-project-card]')||!el.isConnected||filters.q||filters.state!=='all'||filters.project!=='all')return;
    if(el.open)expandedProjects.add(el.dataset.projectCard);else expandedProjects.delete(el.dataset.projectCard);
  },true);
  function filterTasks(event){
    if(!active()||!event.target.closest('[data-task-directory-filters]')||!Object.hasOwn(filters,event.target.name))return;
    if(filters[event.target.name]===event.target.value)return;
    filters[event.target.name]=event.target.value;
    $('#main [data-task-directory-results]').innerHTML=directoryRows();
  }
  document.addEventListener('input',filterTasks);
  document.addEventListener('change',filterTasks);
  document.addEventListener('input',e=>{if(!active())return;const form=e.target.closest('form');if(form?.dataset.projectEdit)return updateEdit(form);if(form?.id==='projects-add'&&e.target.name==='name')v.name=e.target.value;});
  document.addEventListener('change',e=>{if(!active())return;const form=e.target.closest('form');if(form?.dataset.projectEdit)return updateEdit(form);if(form?.id==='projects-add'&&e.target.name==='scene')v.scene=e.target.value;});
  document.addEventListener('click',async e=>{const el=e.target.closest('[data-project]');if(!active()||!el||el.disabled)return;
    const a=el.dataset.project;
    if(Object.hasOwn(versionMessages,a)){await readVersions(el,a);return;}
    if(v.busy)return;
    v.busy=true;try{const p=v.data.projects.find(p=>p.id===el.dataset.id);
    if(a==='reset'){Object.assign(filters,{q:'',state:'all',project:'all'});draw();return;}
    if(a==='delete-task'){
      const task=v.data.tasks.find(item=>item.id===el.dataset.id&&item.revision===Number(el.dataset.revision));
      if(!task)return;
      const note=task.cooperation_conversation?'任务和对应的合作对话将从列表移除。':'将从任务列表和所属项目中移除这项任务。';
      if(!await S.confirm('删除任务？',projectTitle(keyOf(task))+' · '+(task.summary_title||task.title)+'。'+note,
        '独立保存的聊天、执行记录、交付和磁盘文件会保留。此操作无法在界面中撤销。',
        {tone:'danger',confirmLabel:'删除任务'})||!active()||!el.isConnected)return;
      await S.command('work-item.delete',{id:task.id,revision:task.revision,confirm:true});
      await S.refreshChrome();if(active())await load();return;
    }
    if(['document-tools','computer-tools','project-archive'].includes(a))window.dispatchEvent(new CustomEvent('workdesk-'+a,{detail:{project_id:p.id,project_root:p.root}}));
    if(a==='pick'){const path=await S.directory();if(path){v.folder=path;if(!v.name)v.name=path.split(/[\\/]/).at(-1);draw();}}
    if(a==='pin')await S.command('work.project-record',{project_id:p.id,revision:p.revision,pinned:!p.pinned});
    if(a==='remove'&&await S.confirm('移除此工作区登记？',p.name,'项目文件和历史审计会保留；仍被记录、草稿或目标使用的登记不会移除。',{tone:'danger',confirmLabel:'移除登记'}))await S.command('work.projects-remove',{projects:[{id:p.id,revision:p.revision}],confirm:true});
    if(a==='relocate'){v.relocate=p.id;v.preview=null;draw();}
    if(a==='location'){const files=[...el.closest('[data-project-card]').querySelectorAll('[data-project-proof]:checked')].map(x=>x.dataset.projectProof);const path=await S.directory();if(path){v.preview=(await S.command('project.location-prepare',{project_id:p.id,revision:p.revision,new_root:path,files})).preview;draw();$('#project-location-preview-title')?.focus();}}
    if(a==='commit'&&v.relocate===p.id&&v.preview&&await S.confirm('更改项目登记位置？',v.preview.new_root,'保留旧文件夹和历史回合路径；自动计划不会静默跟随目录变化。',{confirmLabel:'使用新位置'})){await S.command('project.location-commit',{id:v.preview.id,preview_hash:v.preview.preview_hash,confirm:true});v.preview=null;v.relocate=null;}
    if(['pin','remove','commit'].includes(a)){await S.refreshChrome();await load();}v.error='';
  }catch(e){v.error=e.message;draw();}finally{v.busy=false;}});
  document.addEventListener('submit',async e=>{const f=e.target;if(!active()||!(f.id==='projects-add'||f.dataset.projectEdit))return;e.preventDefault();if(v.busy)return;v.busy=true;try{const data=new FormData(f);if(f.id==='projects-add'){await S.command('project.create',{root:v.folder,name:data.get('name'),scene:data.get('scene')||null});v.folder='';v.name='';}else{const p=v.data.projects.find(p=>p.id===f.dataset.projectEdit);updateEdit(f);if(!changed(p))return;await S.command('work.project-record',{project_id:p.id,revision:p.revision,title:data.get('title'),scene:data.get('scene')||null});delete v.edits[p.id];}v.error='';await S.refreshChrome();await load();}catch(e){v.error=e.message;draw();}finally{v.busy=false;}});
  async function render(){
    if(!$('#main').childElementCount)$('#main').innerHTML=`<section class="sp-page">${S.nav('projects')}${heading}<p role="status">正在读取项目…</p></section>`;
    const target=location.hash;
    await load();
    if(!active()||location.hash!==target)return;
    $('#main').scrollTop=rememberScroll.get(target)||0;
    const prefix='#projects/coordination/',current=location.hash;
    const p=v.data?.projects.find(p=>current===prefix+encodeURIComponent(p.id));
    const dialog=document.getElementById('project-coordination-dialog');
    if(dialog?.open&&dialog.dataset.route!==current)dialog.close();
    if(p&&document.documentElement.dataset.workdeskChannel&&!document.getElementById('project-coordination-dialog')){
      window.dispatchEvent(new CustomEvent('workdesk-project-coordination',{detail:{project_id:p.id,name:p.name}}));
      const opened=document.getElementById('project-coordination-dialog');if(opened)opened.dataset.route=current;
    }
  }
  $('#main').addEventListener('scroll',()=>{if(active()&&v.data)rememberScroll.set(location.hash,$('#main').scrollTop);});
  WorkdeskModules.onLeave('projects',()=>{++v.seq;for(const controller of versionReads.values())controller.abort();});window.WorkdeskProjectsPage={render};
})();
