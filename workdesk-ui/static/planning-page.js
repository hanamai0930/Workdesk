(()=>{
  'use strict';const $=WorkdeskModules.dom('planning'),S=WorkdeskSupport,{h}=S;
  const v={data:null,error:'',busy:false,seq:0,timer:null,forms:{},open:{}};const active=()=>location.hash.split('/')[0]==='#planning';
  const state=r=>({RUNNING:'自动运行中',PAUSED:'已暂停',CANCELLED:'已取消',COMPLETE:'已结束',MODEL_COMPLETE_REVIEW:'模型报告完成，待验收',ACCEPTED:'Human 已验收'}[r.state]||r.state);
  function planSection(key,title,description,records,action,empty){
    return `<section class="wd-plan-section ${records?'':'wd-plan-idle'}" aria-labelledby="wd-plan-${key}">
      <header><h2 id="wd-plan-${key}">${title}</h2><p>${description}</p></header>
      ${records?`<div class="wd-plan-records">${records}</div>`:''}
      <div class="wd-plan-action">${action}</div>
    </section>`;
  }
  function fixedSchedules(rows){
    const labels={SCHEDULED:'等待定时启动',RUNNING:'固定流程运行中',PAUSED:'已暂停',RESULTS_AVAILABLE:'成果已登记'};
    const cards=rows.map(row=>`<article class="sp-card" data-fixed-schedule="${h(row.state)}">
      <div class="sp-row"><h3>${h(row.title)}</h3><span class="sp-badge">${h(labels[row.state]||row.state)}</span></div>
      <p>预约时间 ${h(S.when(row.start_at))}</p><p>${h(row.reason)}</p>
      <a href="#work-items/item/${h(row.item_id)}${row.state==='RESULTS_AVAILABLE'?'/delivery':''}">${row.state==='RESULTS_AVAILABLE'?'查看固定交付':'打开原固定任务'}</a></article>`);
    return planSection('fixed','固定流程预约','给已授权的固定合作任务约一个时间，到点启动一次。',
      cards.join(''),(v.data.fixed_candidates||[]).length
        ? '<p>可预约的任务</p>'+v.data.fixed_candidates.map(item=>`<a class="wd-plan-link" href="#work-items/item/${encodeURIComponent(item.id)}/controls">${h(item.title)} · 设置预约</a>`).join(' ')
        : '<details class="wd-plan-create"><summary>查看预约条件</summary><p>先在固定任务中保存方案、取得推进责任并授权，即可选择启动时间。</p><a href="#work-items">查看任务</a></details>','暂无预约');
  }
  function linkedCooperation(){const id=location.hash.match(/^#planning\/cooperation\/([a-zA-Z0-9_:%.-]+)$/)?.[1];try{return decodeURIComponent(id||'');}catch{return '';}}
  function linkedSchedule(){const id=location.hash.match(/^#planning\/schedule\/([a-zA-Z0-9_:%.-]+)$/)?.[1];try{return decodeURIComponent(id||'');}catch{return '';}}
  const weekNames=['日','一','二','三','四','五','六'];
  function nextWeekday(weekday,timezone,clock){
    const parts=new Intl.DateTimeFormat('en-GB',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date());
    const at=Object.fromEntries(parts.map(p=>[p.type,p.value]));
    const date=new Date(Date.UTC(Number(at.year),Number(at.month)-1,Number(at.day)));
    let offset=(weekday-date.getUTCDay()+7)%7;
    if(!offset&&clock<=at.hour+':'+at.minute)offset=7;
    date.setUTCDate(date.getUTCDate()+offset);
    return date.toISOString().slice(0,10)+'T'+clock;
  }
  function cooperativePlans(){
    const target=linkedCooperation(),jobs=(v.data.cooperative_jobs||[]).filter(j=>!target||j.item_id===target),candidates=v.data.cooperative_candidates||[];
    const chosenId=target||(v.forms['planning-cooperation']?.item_id??(candidates.length===1?candidates[0].id:''));
    const chosen=candidates.find(c=>c.id===chosenId);
    const cards=jobs.map(r=>`<article class="sp-card" data-cooperative-job="${h(r.state)}"><div class="sp-row"><h3>${h(r.title)}</h3><span class="sp-badge">${h(r.state==='RUNNING'?'已启用':state(r))}</span></div><p>${h(r.reason)}</p><p>${h(r.frequency==='weekly'?new Intl.DateTimeFormat('zh-CN',{timeZone:r.timezone,weekday:'long'}).format(new Date(r.due*1000)).replace('星期','每周'):'每天')} · ${h(r.timezone)} · 下次 ${h(new Intl.DateTimeFormat('zh-CN',{timeZone:r.timezone,dateStyle:'short',timeStyle:'short'}).format(new Date(r.due*1000)))} · 已交付 ${r.cycles.length}/${r.max_cycles} 个周期</p><p class="sp-note">全部周期累计最多 ${r.limits.max_attempts_total} 次尝试，原授权截止 ${h(S.when(r.limits.dispatch_before))}。</p><a href="#work-items/item/${h(r.item_id)}">打开原合作任务</a>${r.cycles.length?`<details><summary>各周期成果与版本</summary>${r.cycles.map(c=>`<p>第 ${c.index} 周期 · ${h(S.when(c.finished))} · ${c.delivery.length} 项结果</p>${S.raw({plan:c.plan,driver_generation:c.driver_generation,delivery:c.delivery})}`).join('')}</details>`:''}<div class="sp-actions">${!['COMPLETE','CANCELLED'].includes(r.state)?S.button(r.state==='RUNNING'?'暂停合作后续派发':'继续合作重复计划',`data-plan="cooperative-state" data-id="${h(r.id)}" data-state="${r.state==='RUNNING'?'PAUSED':'RUNNING'}"`)+S.button('取消合作重复计划',`data-plan="cooperative-state" data-id="${h(r.id)}" data-state="CANCELLED"`):''}</div></article>`).join('');
    const cycles=S.field('最多交付周期','max_cycles','30','type="number" min="1" max="1000"');
    const form=`<details class="wd-plan-create" ${target?'open':''}><summary>${target?h(chosen?.title||'当前合作任务'):'新建合作重复计划'}</summary><form id="planning-cooperation" data-item="${h(target)}">${target?`<input type="hidden" name="item_id" value="${h(target)}">`:S.select('合作任务','item_id',[['','选择已授权且就绪的固定任务'],...candidates.map(c=>[c.id,c.title])],chosenId)}<p class="sp-note" data-cooperative-limits>${h(chosen?`原授权累计最多 ${chosen.max_attempts_total} 次尝试，截止 ${S.when(chosen.dispatch_before)}`:'选择任务后显示原授权累计上限与截止。')}</p>${S.select('重复方式','frequency',[['daily','每天'],['weekly','每周（自选首日）'],...[1,2,3,4,5,6,0].map(day=>['weekday-'+day,'每周'+weekNames[day]])],'daily')}${S.field('首次执行时间','local_time','','type="datetime-local" required')}${target?'':cycles}<details class="wd-plan-options"><summary>${target?'周期上限、时区与授权':'时区与长期派发授权'} · ${h(v.forms['planning-cooperation']?.timezone||Intl.DateTimeFormat().resolvedOptions().timeZone||'Asia/Shanghai')}</summary>${target?cycles:''}${S.field('时区','timezone',Intl.DateTimeFormat().resolvedOptions().timeZone||'Asia/Shanghai','required')}<label><input type="checkbox" name="long_term" value="true"> 为本计划明确登记长期派发授权（最长365天）</label>${S.field('长期授权的最初截止（可选，按上方时区）','dispatch_before_local','','type="datetime-local"')}<p class="sp-note">勾选长期授权并填写截止后生效。累计次数沿用原值，到期暂停。</p></details><p class="sp-note">保存即按所选任务的授权启动重复计划，每周期单独保留结果。</p><button type="submit">保存并启用合作重复计划</button></form></details>`;
    return planSection('cooperation','合作重复计划','每天或每周重跑同一套已授权的固定合作方案，每次分别保存成果。',
      cards,target&&!chosen?(jobs.some(j=>['RUNNING','PAUSED'].includes(j.state))?'':`<p>当前任务还没有可用于重复执行的固定方案和有限派发授权。</p><a href="#work-items/item/${encodeURIComponent(target)}/controls">查看任务方案与授权</a>`):form,'暂无重复计划');
  }
  function goalControls(r){
    if(['MODEL_COMPLETE_REVIEW','COMPLETE'].includes(r.state))return `<div class="sp-actions">${S.button('确认验收',`data-plan="goal-review" data-id="${h(r.id)}" data-accepted="true"`)}${S.button('退回继续处理',`data-plan="goal-review" data-id="${h(r.id)}" data-accepted="false"`)}</div>`;
    if(['ACCEPTED','CANCELLED'].includes(r.state))return '';
    return `<details><summary>目标阻碍</summary>${S.text('当前阻碍','blocker',r.blocker||'','maxlength="1000"')}${S.button('保存阻碍并暂停',`data-plan="goal-blocker" data-id="${h(r.id)}"`)}${r.blocker?S.button('清除阻碍',`data-plan="goal-blocker" data-clear="true" data-id="${h(r.id)}"`):''}</details>`;
  }
  function scheduledTime(r){
    try{return new Intl.DateTimeFormat('zh-CN',{timeZone:r.timezone,dateStyle:'short',timeStyle:'short',hourCycle:'h23'}).format(new Date(r.due*1000));}
    catch{return S.when(r.due)+'（本机时间）';}
  }
  function card(r,kind){return `<article class="sp-card" data-plan-record="${h(r.id)}" tabindex="-1"><div class="sp-row"><h3>${h(r.title)}</h3><span class="sp-badge">${kind==='scheduled_job'?({COMPLETE:'计划已派发完',RUNNING:'已启用'})[r.state]||state(r):state(r)}</span></div><p>${h(r.reason||'')}</p>${kind==='goal_job'?`<p class="sp-note">${h(r.provider)} · ${h(r.config.model)} · ${r.access==='full'?'完全访问权限':'请求批准'}</p>`:''}<p class="sp-note">${kind==='goal_job'?`已派发 ${r.rounds.length} 回合 · 上限 ${r.max_rounds||'持续到完成'}`:`${h({once:'一次',daily:'每天',weekly:'每周'}[r.frequency])} · ${h(r.timezone)} · 下次 ${h(scheduledTime(r))} · 已派发 ${r.runs.length}/${r.max_runs} 次`}</p>${kind==='goal_job'?`<details><summary>目标与完成依据</summary><p>${h(r.goal)}</p><p>${h(r.criteria)}</p>${S.raw(r.last_check||r.checks)}${r.dispatch_before?'<p>派发截止 '+h(S.when(r.dispatch_before))+'</p>':''}${r.origin_command_id?'<p>创建命令 '+h(r.origin_command_id)+'</p>':''}${r.source_handoff_id?'<p>已关联项目接续材料</p>':''}${r.result_id?'<p>待核成果版本 '+h(r.result_id)+'</p>':''}${r.task_usage?'<p>原任务累计已记录模型请求 '+h(r.task_usage.model_requests)+' 次 · 已知输入 / 输出 Token '+h(r.task_usage.api_known_input_tokens)+' / '+h(r.task_usage.api_known_output_tokens)+' · 缺少 Token 回执 '+h(r.task_usage.api_requests_without_token_receipt)+' 次 · 未知回执 '+h(r.task_usage.unknown_requests)+' 次</p>':''}${r.rounds.length?S.raw(r.rounds):''}</details>${goalControls(r)}`:''}<div class="sp-actions">${r.task_id?`<a href="#work/task/${h(r.task_id)}">查看工作</a><a href="#results/${h(r.task_id)}">成果与验收</a>`:''}${!['COMPLETE','MODEL_COMPLETE_REVIEW','CANCELLED','ACCEPTED'].includes(r.state)?S.button(r.state==='RUNNING'?'暂停后续派发':'启动 / 继续',`data-plan="state" data-kind="${kind}" data-id="${h(r.id)}" data-state="${r.state==='RUNNING'?'PAUSED':'RUNNING'}"`)+S.button('取消计划',`data-plan="state" data-kind="${kind}" data-id="${h(r.id)}" data-state="CANCELLED"`):''}</div></article>`;}
  const connectionKey=row=>JSON.stringify([row.id,String(row.revision)]);
  function brief(text, max=42){
    const normalized=String(text||'').replace(/\s+/g,' ').trim();
    return Array.from(normalized).length>max?Array.from(normalized).slice(0,max-1).join('')+'…':normalized;
  }
  function choiceList(rows,label){
    const seen=new Map();
    return rows.map((row,i)=>{
      const short=brief(label(row),34);
      const count=seen.get(short)||0;seen.set(short,count+1);
      return [row.id,count?short+' · '+(i+1):short];
    });
  }
  function automaticGoals(){
    const rows=(v.data.partner_connections||[]).filter(row=>row.available&&row.auto_goal_supported);
    const chosen=v.forms['planning-goal']?.work_connection??(rows.length===1?connectionKey(rows[0]):'');
    const defaultCriteria='逐项核对工作目标中的要求，交付结果并说明可复查的依据。';
    const projects=v.data.projects;
    const options=`
      <div class="wd-plan-pair">${S.field('目标名称','title','','maxlength="160" placeholder="沿用工作目标"')}${S.select('访问权限','access',[['workspace','请求批准'],['full','完全访问权限']],'workspace')}</div>
      ${S.text('完成标准','criteria',defaultCriteria,'required maxlength="8000"')}
      <details data-part="materials"><summary>核对交付文件与关联材料</summary>
        <div class="sp-actions"><button type="button" data-plan-files="">选择工作区文件</button><button type="button" data-plan-handoffs>关联项目接续材料</button></div>
        <div data-plan-picker aria-live="polite"></div>
        <div data-plan-suggestions></div>
        <input type="hidden" name="source_handoff_id">
        <div data-plan-linked></div>
        <div data-plan-check></div>
        <details data-part="check"><summary>自定文件名或核对内容</summary>
          <div class="wd-plan-pair">${S.field('核对文件','file','','placeholder="例如 周报.md"')}${S.field('文件应包含','contains','','maxlength="4000" placeholder="留空仅核对文件"')}</div>
        </details>
      </details>
      <details data-part="limits"><summary>自动回合与截止时间</summary><div class="wd-plan-pair">${S.field('最多回合（0 表示持续到完成）','max_rounds','3','type="number" min="0" max="1000" required')}${S.field('最晚派发时间','dispatch_before_local','','type="datetime-local"')}</div></details>`;
    const choices=choiceList(rows,row=>[row.choice_label.split(' · ')[0],row.route==='api'?'API':'官方账号',row.account_label].filter(Boolean).join(' · ')).map(([,label],i)=>[connectionKey(rows[i]),label]);
    const form=rows.length?`<details class="wd-plan-create"><summary>新建自动目标</summary><form id="planning-goal">
      ${S.text('工作目标','goal','','required maxlength="12000" placeholder="希望伙伴完成什么？"')}
      <div class="wd-plan-pair">
        ${S.select('工作区','project_id',[['','选择工作区'],...choiceList(projects,p=>p.name)],projects.length===1?projects[0].id:'')}
        ${S.select('执行伙伴','work_connection',[['','选择执行伙伴'],...choices],chosen)}
      </div>
      <p class="sp-note" data-goal-terms></p><details class="wd-plan-options"><summary>调整验收与执行条件</summary>${options}</details>
      <button type="submit" disabled>保存自动目标</button></form></details>`:'<a class="wd-plan-link" href="#settings/accounts">配置支持自动接续的连接</a>';
    return planSection('goal','自动目标','说出目标，伙伴分轮完成并提交验收。',
      v.data.goals.map(row=>card(row,'goal_job')).join(''),form,'暂无自动目标');
  }
  function updateGoalSources(form){
    const fields=form.elements,project=fields.project_id.value;
    const file=fields.file.value.trim(),linked=fields.source_handoff_id.value;
    form.querySelectorAll('[data-plan-files],[data-plan-handoffs]').forEach(button=>button.disabled=!project);
    fields.contains.disabled=!file;
    form.querySelector('[data-plan-check]').innerHTML=file?`<div class="sp-actions">核对 ${h(file)} ${S.button('取消核对','data-plan-file=""')}</div>`:'';
    const suggestions=[...new Set(fields.goal.value.match(/[\w\u4e00-\u9fff-]+(?:\/[\w\u4e00-\u9fff-]+)*\.(?:md|txt|html|csv|xlsx?|docx?|pptx?|pdf|png|jpe?g|json|zip|py|cpp|js|ts)\b/gi)||[])];
    const slot=form.querySelector('[data-plan-suggestions]');
    const names=suggestions.filter(name=>name!==file).slice(0,4);
    slot.innerHTML=names.length?`<div class="sp-actions">按目标核对 ${names.map(name=>S.button(brief(name),'data-plan-file="'+h(name)+'" title="'+h(name)+'"')).join('')}</div>`:'';
    form.querySelector('[data-plan-linked]').innerHTML=linked?`<div class="sp-actions">${h(v.linked?.id===linked?v.linked.label:'已关联项目接续材料')} ${S.button('取消关联','data-plan-unlink')}</div>`:'';
  }
  async function chooseSource(form,folder){
    const project=form.elements.project_id.value,slot=form.querySelector('[data-plan-picker]');
    if(!project)return;
    const request=String(++v.sourceSeq);slot.dataset.request=request;
    slot.textContent='正在读取…';
    const current=()=>active()&&form.isConnected&&form.elements.project_id.value===project&&slot.dataset.request===request;
    try{
      if(folder===undefined){
        // Use only the filtered project projection. A saved association does not send the material.
        const {handoffs}=await api('v2/project-handoffs?scope=project&project_id='+encodeURIComponent(project));
        if(!current())return;
        const rows=handoffs.filter(row=>row.project_id===project&&row.sources?.length);
        slot.innerHTML=`<p class="sp-note">${rows.length?'仅记录来源，不自动发送材料。':'此工作区暂无可关联的接续材料。'}</p>`+rows.map(row=>{
          const sample=row.sources.find(ref=>ref.title)?.title||Object.values(row.sections||{}).flat()[0]?.text;
          const label=S.when(row.updated)+' · '+brief(sample||'接续材料',32);
          return S.button(label,'data-plan-link="'+h(row.id)+'"');
        }).join('');
      }else{
        const {files,limited}=await S.request('work-files?project='+encodeURIComponent(project)+'&folder='+encodeURIComponent(folder));
        if(!current())return;
        const parent=folder.split('/').slice(0,-1).join('/');
        slot.innerHTML=`<p class="sp-note">${h(folder||'工作区根目录')}${limited?' · 仅列前 500 项':''}</p>`+
          (folder?S.button('上一级','data-plan-files="'+h(parent)+'"'):'')+
          (files.length?files.map(f=>S.button(f.name+(f.directory?' /':''),(f.directory?'data-plan-files':'data-plan-file')+'="'+h(f.file)+'"')).join(''):'<p>目录为空。</p>');
      }
      slot.innerHTML+=S.button('收起列表','data-plan-dismiss');
    }catch(error){if(current())slot.textContent=error.message;}
  }
  v.sourceSeq=0;
  document.addEventListener('click',e=>{
    const button=e.target.closest('#planning-goal button[type=button]');
    if(!active()||!button)return;
    const form=button.form,fields=form.elements,slot=form.querySelector('[data-plan-picker]'),data=button.dataset;
    if('planFiles' in data||'planHandoffs' in data)return void chooseSource(form,data.planFiles);
    if('planFile' in data){
      if(fields.file.value!==data.planFile)fields.contains.value='';
      fields.file.value=data.planFile;
    }else if('planLink' in data||'planUnlink' in data){
      fields.source_handoff_id.value=data.planLink||'';
      v.linked={id:data.planLink,label:button.textContent};
    }
    delete slot.dataset.request;slot.replaceChildren();
    fields.file.dispatchEvent(new Event('change',{bubbles:true}));
    const focus='planFile' in data?form.querySelector('[data-part=check] summary'):form.querySelector('[data-plan-handoffs]');
    focus?.focus({preventScroll:true});
  });
  function scheduledMessages(){
    const timezone=Intl.DateTimeFormat().resolvedOptions().timeZone||'Asia/Shanghai';
    const tomorrow=(new Date().getDay()+1)%7;
    const firstDue=nextWeekday(tomorrow,timezone,'09:00');
    const zones=Array.from(new Set([timezone,'UTC','Asia/Shanghai','Asia/Tokyo','Europe/London','America/New_York','America/Los_Angeles',...(Intl.supportedValuesOf?.('timeZone')||[])]));
    const instruction='沿用原任务的要求完成本轮工作，并说明本次结果。';
    const target=linkedSchedule();
    const jobs=v.data.schedules.filter(row=>!target||target===row.task_id);
    const eligible=v.data.tasks.filter(task=>task.can_schedule&&(!target||task.id===target));
    const chosen=target||(v.forms['planning-schedule']?.task_id??(eligible.length===1?eligible[0].id:''));
    const tasks=S.select('接续工作','task_id',[['','选择已完成的工作'],...choiceList(eligible,task=>task.title)],chosen);
    const form=eligible.length?`<details class="wd-plan-create" ${target&&!jobs.length?'open':''}><summary>${target?h(brief(eligible[0].title)):'新建定时计划'}</summary><form id="planning-schedule" data-item="${h(target)}">
      ${target?`<input type="hidden" name="task_id" value="${h(target)}">`:tasks}${S.select('执行安排','preset',[['tomorrow','明天 09:00，执行一次'],['friday','每周五 09:00，执行四次'],['custom','自定安排']],'tomorrow')}
      <p class="sp-note" data-schedule-terms></p>
      <details class="wd-plan-options"><summary>调整时间与指令</summary>
      <div class="wd-plan-when">
        ${S.select('重复方式','frequency',[['once','一次'],['daily','每天'],['weekly','每周']],'once')}
        ${S.field('首次执行时间','due',firstDue,'type="datetime-local" required')}
        ${S.field('执行次数','max_runs','1','type="number" min="1" max="1000" required')}
      </div>
      ${S.text('计划发送的消息','content',instruction,'required maxlength="4000"')}
      <details data-part="zone"><summary>更改时区</summary>${S.select('时区','timezone',zones.map(zone=>[zone,zone]),timezone)}</details></details>
      <button type="submit">保存并启用计划</button></form></details>`:
      `<p class="sp-note">${h(v.data.tasks.find(t=>t.id===target)?.reason||'完成一项支持自动接续的独立工作后，可在这里安排下一次执行。')}</p>`;
    return planSection('schedule','定时计划','给已完成的独立工作定时发一条后续指令，沿用原对话。',
      jobs.map(row=>card(row,'scheduled_job')).join(''),form,'暂无定时计划');
  }
  function initialSections(){
    return [
      ['fixed','固定流程预约','给已授权的固定合作任务约一个时间，到点启动一次。'],
      ['cooperation','合作重复计划','每天或每周重跑同一套已授权的固定合作方案，每次分别保存成果。'],
      ['goal','自动目标','说出目标，伙伴分轮完成并提交验收。'],
      ['schedule','定时计划','给已完成的独立工作定时发一条后续指令，沿用原对话。']
    ].map(([key,title,description])=>planSection(key,title,description,
      v.error?'<p class="wd-plan-empty">读取后可查看已有计划和创建入口。</p>':'<div class="wd-plan-skeleton" aria-hidden="true"></div>','','')).join('');
  }
  document.addEventListener('change',e=>{if(active()&&e.target.name==='tool_project')v.toolProject=e.target.value;});
  document.addEventListener('click',e=>{
    if(!active()||!e.target.closest('[data-tool-schedule-open]'))return;
    const id=$('#main [name=tool_project]')?.value;
    const p=v.data?.projects.find(item=>item.id===id);
    if(p)window.dispatchEvent(new CustomEvent('workdesk-tool-schedules',{detail:{project_id:p.id,project_root:p.root}}));
  });
  function syncPlanCapabilities(restoreDraft=false){
    const form=$('#planning-goal'),selector=form?.elements.work_connection;
    if(selector){
      if(restoreDraft&&v.forms['planning-goal'])selector.value=v.forms['planning-goal'].work_connection||'';
      const connection=(v.data.partner_connections||[]).find(row=>connectionKey(row)===selector.value);
      form.querySelector('[type=submit]').disabled=!(connection?.available&&connection.auto_goal_supported&&form.elements.project_id.value);
      const fields=form.elements;
      const rounds=fields.max_rounds.value==='0'?'直到完成':'最多 '+fields.max_rounds.value+' 回合';
      updateGoalSources(form);
      const project=v.data.projects.find(p=>p.id===fields.project_id.value);
      const hiddenLabels=[project?.name!==brief(project?.name,34)?project?.name:'',
        connection?.account_label?.length>16?connection.account_label:'',
        connection?.model==='official-default'?'默认型号':connection?.model];
      form.querySelector('[data-goal-terms]').textContent=[
        ...hiddenLabels,brief(fields.criteria.value,60),rounds,fields.access.value==='full'?'完全访问权限':'请求批准',
        fields.file.value?'核对 '+fields.file.value:'',fields.source_handoff_id.value?'已关联接续材料':'',
        fields.dispatch_before_local.value?'截止 '+fields.dispatch_before_local.value.replace('T',' '):'','保存后暂停，启用才执行。'
      ].filter(Boolean).join(' · ');
    }
    const schedule=$('#planning-schedule');
    if(schedule){
      const selected=v.data.tasks.find(row=>row.id===schedule.elements.task_id.value);
      schedule.querySelector('[type=submit]').disabled=!selected?.can_schedule;
      const fields=schedule.elements;
      const once=fields.frequency.value==='once';
      fields.max_runs.disabled=once;
      fields.max_runs.closest('label').hidden=once;
      schedule.querySelector('[data-schedule-terms]').textContent=(selected&&brief(selected.title,34)!==selected.title?selected.title+' · ':'')+'首次 '+fields.due.value.replace('T',' ')+'（'+fields.timezone.value+'） · '+
        (once?'执行一次':({daily:'每天',weekly:'每周'}[fields.frequency.value])+'，共 '+fields.max_runs.value+' 次')+'。计划将自动发送：“'+brief(fields.content.value,90)+'”';
    }
  }
  let openedRound='';
  window.addEventListener('hashchange',()=>{openedRound='';});
  function openLinkedRound(){
    const match=/^#planning\/round\/([a-zA-Z0-9_:%.-]+)\?(.+)$/.exec(location.hash);
    if(!match||openedRound===location.hash||document.querySelector('dialog[data-project-tool]'))return;
    const project=new URLSearchParams(match[2]).get('project_id');
    if(!project)return;
    openedRound=location.hash;
    window.dispatchEvent(new CustomEvent('workdesk-tool-schedules',{detail:{project_id:project,round_id:decodeURIComponent(match[1])}}));
  }
  function draw(completedForm=''){
    if(!active())return;
    const target=linkedCooperation(),scheduledTask=linkedSchedule();
    if(v.scheduleScope!==scheduledTask){delete v.forms['planning-schedule'];delete v.open['planning-schedule'];delete v.open['planning-schedule-options'];v.scheduleScope=scheduledTask;}
    if(v.coopScope!==target){delete v.forms['planning-cooperation'];delete v.open['planning-cooperation'];delete v.open['planning-cooperation-options'];v.coopScope=target;}
    const root=$('#main'), focused=root.contains(document.activeElement)?document.activeElement:null;
    const field=focused?.form?.id!==completedForm && focused?.name && focused.form
      ? {form:focused.form.id,name:focused.name,start:focused.selectionStart,end:focused.selectionEnd} : null;
    const summary=focused?.closest('summary')?.parentElement.querySelector('form')?.id;
    for(const form of root.querySelectorAll('.wd-plan-create form')){
      if(form.id===completedForm||(form.id==='planning-cooperation'&&form.dataset.item!==target)||
        (form.id==='planning-schedule'&&form.dataset.item!==scheduledTask))continue;
      v.open[form.id]=form.closest('details').open;
      v.open[form.id+'-options']=!!form.querySelector('.wd-plan-options[open]');
      v.open[form.id+'-parts']=Array.from(form.querySelectorAll('details[data-part][open]'),el=>el.dataset.part);
      if(v.open[form.id])v.forms[form.id]=Object.fromEntries(new FormData(form));
    }
    $('#main').innerHTML=`<section class="sp-page wd-planning-page">${S.nav('planning')}${S.subnav('planning')}
      <header class="sp-heading wd-plan-heading"><div><h1>${target?'任务重复计划':scheduledTask?'安排下一次执行':'计划与目标任务'}</h1>
        ${target?`<a href="#work-items/item/${encodeURIComponent(target)}">返回原任务</a>`:scheduledTask?`<a href="#work/task/${encodeURIComponent(scheduledTask)}">返回原任务</a>`:'<p>预约启动工作、定时发后续指令，或按完成条件推进目标。</p>'}</div>
        ${S.button(v.error?'重试读取':'刷新进度','data-plan="refresh"')}
      </header>
      <p class="wd-plan-service">定时派发需要 Workdesk 服务保持运行。重启后需继续计划，错过的时间不会补发。</p>
      ${v.error?`<p class="sp-error" role="alert">${h(v.error)}</p>`:''}
      ${!v.data&&!v.error?'<p class="wd-plan-loading" role="status">正在读取已有计划与可用任务…</p>':''}
      <div class="wd-plan-grid" aria-busy="${!v.data&&!v.error}">
        ${v.data?(target?cooperativePlans():scheduledTask?scheduledMessages():fixedSchedules(v.data.fixed_schedules||[])+cooperativePlans()+automaticGoals()+scheduledMessages()):initialSections()}
      </div>
      ${!target&&!scheduledTask&&document.documentElement.dataset.workdeskChannel&&v.data?.projects?.length?
        `<section class="wd-plan-section"><h2>项目工具预约</h2>
        ${S.select('预约项目','tool_project',v.data.projects.map(p=>[p.id,p.name]),v.toolProject||v.data.projects[0].id)}
        ${S.button('打开工具预约','data-tool-schedule-open')}</section>`:''}
      <div class="wd-plan-footer"><a href="#monitor">查看当前运行与待处理请求</a>
        ${v.data?.legacy.length?'<a href="#schedules">管理历史定时计划</a>':''}
      </div>
    </section>`;
    const goalRoute=location.hash.match(/^#planning\/goal\/([a-zA-Z0-9-]+)$/);
    if(goalRoute&&v.focusGoal!==location.hash){const target=root.querySelector('[data-plan-record="'+goalRoute[1]+'"]');if(target){target.focus();target.scrollIntoView({block:'center'});v.focusGoal=location.hash;}}
    for(const [id,values] of Object.entries(v.forms)){
      const form=$('#'+id);
      if(!form)continue;
      for(const [key,value] of Object.entries(values)){
        const input=form.elements.namedItem(key);
        if(!input)continue;
        if(input.type==='checkbox')input.checked=Boolean(value);
        else input.value=value;
      }
      if(v.open[id])form.closest('details').open=true;
      const options=form.querySelector('.wd-plan-options');if(options)options.open=!!v.open[id+'-options'];
      for(const part of form.querySelectorAll('details[data-part]'))part.open=!!v.open[id+'-parts']?.includes(part.dataset.part);
    }
    if(v.data)syncPlanCapabilities(true);
    openLinkedRound();
    if(field){
      const control=root.querySelector('#'+field.form)?.elements.namedItem(field.name);
      control?.focus({preventScroll:true});
      if(control && field.start!=null && typeof control.setSelectionRange==='function')
        control.setSelectionRange(field.start,field.end);
    }else if(summary && summary!==completedForm){
      root.querySelector('#'+summary)?.closest('details')?.querySelector('summary')?.focus({preventScroll:true});
    }
  }
  async function load(completedForm=''){const seq=++v.seq;if(!v.data){v.error='';draw();}try{const data=await S.request('planning');if(seq!==v.seq||!active())return;v.data=data;v.error='';draw(completedForm);}catch(e){if(seq!==v.seq||!active())return;v.error=e.message;draw();}finally{if(seq===v.seq){clearTimeout(v.timer);if(active())v.timer=setTimeout(poll,5000);}}}
  function poll(){if(!active())return;if(v.busy||$('#main details[open]')||$('#main').contains(document.activeElement)&&document.activeElement.matches('input,textarea,select'))v.timer=setTimeout(poll,5000);else load();}
  document.addEventListener('change',e=>{
    const form=e.target.closest('#planning-schedule');
    if(!active()||!form)return;
    const f=form.elements;
    if(e.target===f.preset){
      const custom=f.preset.value==='custom';
      form.querySelector('.wd-plan-options').open=custom;
      if(custom)requestAnimationFrame(()=>{
        if(form.isConnected&&form.offsetHeight<window.innerHeight-130)
          form.scrollIntoView({block:'nearest'});
      });
      if(!custom){
        f.timezone.value=Intl.DateTimeFormat().resolvedOptions().timeZone||'Asia/Shanghai';
        const weekly=f.preset.value==='friday';
        f.frequency.value=weekly?'weekly':'once';
        f.due.value=nextWeekday(weekly?5:(new Date().getDay()+1)%7,f.timezone.value,'09:00');
        f.max_runs.value=weekly?'4':'1';
        form.querySelector('[data-part=zone]').open=false;
      }
    }else if(['frequency','due','timezone','max_runs'].includes(e.target.name))f.preset.value='custom';
  });
  document.addEventListener('input',e=>{
    const form=e.target.form;
    if(!active()||!['planning-goal','planning-schedule','planning-cooperation'].includes(form?.id))return;
    if(form.id==='planning-goal'&&e.target===form.elements.file){
      const fields=form.elements;
      fields.contains.disabled=!fields.file.value.trim();
      if(fields.contains.disabled)fields.contains.value='';
    }
    v.forms[form.id]=Object.fromEntries(new FormData(form));v.open[form.id]=true;
  });
  document.addEventListener('change',e=>{const f=e.target.closest('form');if(active()&&f&&['planning-goal','planning-schedule','planning-cooperation'].includes(f.id)){if(f.id==='planning-goal'&&e.target===f.elements.project_id){
      f.elements.file.value='';f.elements.contains.value='';f.elements.source_handoff_id.value='';
      const slot=f.querySelector('[data-plan-picker]');delete slot.dataset.request;slot.replaceChildren();
    }
    if(f.id==='planning-goal'||f.id==='planning-schedule')syncPlanCapabilities();v.forms[f.id]=Object.fromEntries(new FormData(f));v.open[f.id]=true;}});
  document.addEventListener('change',e=>{const f=e.target.closest('#planning-cooperation');if(!active()||!f)return;const mode=f.elements.frequency,local=f.elements.local_time;
    if(mode.value.startsWith('weekday-')){
      const day=Number(mode.value.slice(-1));
      if(['frequency','timezone'].includes(e.target.name)){
        try{local.value=nextWeekday(day,f.elements.timezone.value,local.value.slice(11)||'09:00');}catch{ /* The server validates the selected timezone. */ }
      }else if(e.target===local&&local.value&&new Date(local.value.slice(0,10)+'T12:00:00Z').getUTCDay()!==day){mode.value='weekly';}
      v.forms[f.id]=Object.fromEntries(new FormData(f));
    }
    const c=v.data?.cooperative_candidates.find(c=>c.id===f.elements.namedItem('item_id').value),el=f.querySelector('[data-cooperative-limits]');if(el)el.textContent=c?`原授权累计最多 ${c.max_attempts_total} 次尝试，截止 ${S.when(c.dispatch_before)}`:'选择任务后显示原授权累计上限与截止。';});
  document.addEventListener('submit',async e=>{const f=e.target;if(!active()||!['planning-goal','planning-schedule','planning-cooperation'].includes(f.id))return;e.preventDefault();if(v.busy)return;v.busy=true;try{const p=Object.fromEntries(new FormData(f));v.forms[f.id]={...p};v.open[f.id]=true;if(f.id==='planning-cooperation'){const candidate=v.data.cooperative_candidates.find(c=>c.id===p.item_id);if(!candidate)throw Error('请选择当前已授权且就绪的固定任务。');await S.command('planning.cooperation-save',{...candidate.request,frequency:p.frequency.startsWith('weekday-')?'weekly':p.frequency,timezone:p.timezone,local_time:p.local_time,max_cycles:Number(p.max_cycles),confirm:true,...(p.long_term?{long_term:true,confirm_long_term:true,dispatch_before_local:p.dispatch_before_local}:p.dispatch_before_local?{dispatch_before_local:p.dispatch_before_local}:{})});}else if(f.id==='planning-goal'){p.title=p.title.trim()||brief(p.goal,64);p.file=p.file.trim();p.checks=p.file?[{file:p.file,contains:p.contains}]:[];delete p.file;delete p.contains;p.max_rounds=Number(p.max_rounds);if(p.dispatch_before_local)p.dispatch_before=new Date(p.dispatch_before_local).getTime()/1000;delete p.dispatch_before_local;if(!p.source_handoff_id)delete p.source_handoff_id;const connection=(v.data.partner_connections||[]).find(row=>connectionKey(row)===p.work_connection&&row.available&&row.auto_goal_supported);if(!connection)throw Error('请选择支持自动接续的连接。');delete p.work_connection;p.provider=connection.partner_id;p.connection_id=connection.id;p.connection_revision=connection.revision;p.confirm=true;await S.command('planning.goal-save',p);}else{const task=v.data.tasks.find(row=>row.id===p.task_id);if(!task?.can_schedule)throw Error(task?.reason||'此工作的原会话自动接续尚未接通。');delete p.preset;p.local_time=p.due;delete p.due;p.max_runs=p.frequency==='once'?1:Number(p.max_runs);p.confirm=true;await S.command('planning.schedule-save',p);}delete v.forms[f.id];delete v.open[f.id];delete v.open[f.id+'-parts'];v.error='';await load(f.id);}catch(e){v.error=e.message;draw();}finally{v.busy=false;}});
  document.addEventListener('click',async e=>{const el=e.target.closest('[data-plan]');if(!active()||!el||v.busy)return;v.busy=true;try{if(el.dataset.plan==='refresh'){el.textContent='正在刷新…';el.setAttribute('aria-busy','true');return await load();}if(el.dataset.plan==='goal-blocker'||el.dataset.plan==='goal-review'){
      const row=v.data.goals.find(r=>r.id===el.dataset.id);if(!row)return;
      const payload={id:row.id,revision:row.revision};
      if(el.dataset.plan==='goal-blocker'){
        payload.blocker=el.dataset.clear?'':el.closest('[data-plan-record]').querySelector('[name=blocker]').value.trim();
        if(!payload.blocker&&!el.dataset.clear)throw Error('请填写当前阻碍。');
      }else{payload.accepted=el.dataset.accepted==='true';if(!await S.confirm('确认目标验收决定？',row.title,payload.accepted?'将记录 Human 已确认完成。':'退回后等待手动启动。'))return;}
      await S.command('planning.'+el.dataset.plan,payload);v.error='';await load();return;
    }if(el.dataset.plan==='cooperative-state'){const r=v.data.cooperative_jobs.find(r=>r.id===el.dataset.id),state=el.dataset.state;if(state==='RUNNING'&&!await S.confirm('继续合作重复计划？',r.title,'将继续原任务的重复周期，沿用原累计次数和最初截止。未知回合须先核对。'))return;await S.command('planning.cooperation-state',{id:r.id,revision:r.revision,state,confirm:state==='RUNNING'});v.error='';await load();return;}const kind=el.dataset.kind,r=v.data[kind==='goal_job'?'goals':'schedules'].find(r=>r.id===el.dataset.id),state=el.dataset.state;if(state==='RUNNING'&&!await S.confirm('启动自动任务？',r.title,'将按已保存的目标或时间规则调用官方工作端。失败或未知时暂停，不自动重发。'))return;await S.command('planning.state',{kind,id:r.id,revision:r.revision,state,confirm:state==='RUNNING'});v.error='';await load();}catch(e){v.error=e.message;draw();}finally{v.busy=false;}});
  WorkdeskModules.onLeave('planning',()=>{++v.seq;v.focusGoal='';clearTimeout(v.timer);});window.WorkdeskPlanningPage={render:load};
})();
