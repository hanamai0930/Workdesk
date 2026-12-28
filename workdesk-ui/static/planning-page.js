(() => {
  'use strict';
  const $ = WorkdeskModules.dom('planning'), S = WorkdeskSupport, {h} = S;
  const titles = {plans:'我的计划', changes:'变更记录', history:'执行记录'};
  const captions = {plans:'伙伴制定计划，你可以补充或调整。',
    changes:'查看伙伴制定的安排和你后来补充的要求。',history:'每次实际执行单独记录，保留当时的安排和结果。'};
  const empty = {plans:'暂无计划。可以在原对话里请伙伴制定安排。',changes:'还没有计划变更。',history:'还没有执行记录。'};
  const categories = [
    ['once','单次预约','指定时间做一次','<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M7 3v4m10-4v4M3 10h18m-11 4 2-1v5"/>'],
    ['repeat','周期任务','按固定间隔重复','<path d="m16 2 4 4-4 4M4 12v-2a4 4 0 0 1 4-4h12M8 22l-4-4 4-4m12-2v2a4 4 0 0 1-4 4H4"/>'],
    ['goal','持续目标','达到目标后停止','<circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2"/>']
  ];
  let selectedType='';
  const positions=new Map(), typeByList=new Map();
  $('#main').addEventListener('scroll',()=>{
    if($('#plan-list')&&$('#main .wd-plans')?.dataset.list===location.hash)positions.set(location.hash,$('#main').scrollTop);
  });
  function typeCards() {
    return `<div class="plan-types" role="group" aria-label="按计划类型筛选">
      ${categories.map(([type,label,hint,icon])=>`<button class="plan-type-card" type="button" data-plan-type="${type}"
        aria-pressed="${selectedType===type}" aria-controls="plan-list" title="${selectedType===type?'再次点击显示全部计划':'只看'+label}">
        <svg width="19" height="19" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" fill="none" aria-hidden="true">${icon}</svg>
        <strong>${label}</strong><small>${hint}</small></button>`).join('')}
    </div>`;
  }
  const encode = encodeURIComponent;
  const decode = s => { try { return decodeURIComponent(s||''); } catch { return ''; } };
  const link = view => view==='plans' ? '#planning' : '#planning/'+view;
  const item = p => '#planning/item/'+encode(p.ref);
  const when = at => at ? new Date(at*1000).toLocaleString('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}) : '原时间未记录';
  let sequence=0, editing=null;
  function detailLine(title,value) {
    return `<div class="plan-line"><dt>${h(title)}</dt><dd>${h(value)}</dd></div>`;
  }
  function list(view, rows, byRef, scope) {
    const category=view==='plans'&&categories.find(([type])=>type===selectedType);
    if(category)rows=rows.filter(row=>row.type===category[0]);
    const hint=category?'暂无'+category[1]+'。再次点击该类型可查看全部计划。':scope?'这里还没有相关安排。':empty[view];
    const labels = view==='plans' ? ['类型','计划与伙伴','时间或条件','最近进展'] :
      view==='changes' ? ['变更','计划与经手人','变更时间','处理情况'] : ['类型','计划与伙伴','执行时间','执行结果'];
    return `<div class="plan-table"><div class="plan-columns" aria-hidden="true">${labels.map(s=>'<span>'+h(s)+'</span>').join('')}</div>${rows.map(row=>{
      const plan=byRef.get(row.ref), own=view==='plans', change=view==='changes';
      const href=(own?item(plan):link(view)+'/'+encode(row.id))+scope;
      const status=own&&plan.pending.length ? '有调整 · '+plan.status : row.status;
      return `<a class="plan-entry" href="${h(href)}"><span class="plan-type">${h(change?row.what:row.category||plan.category)}</span>
        <span class="plan-title"><strong>${h(view==='history'?row.what:row.title||plan.title)}</strong>
          <small>${h([plan.project,own?plan.partner:row.who].filter(Boolean).join(' · '))}</small></span>
        <span class="plan-time">${h(own?plan.when:when(row.at))}</span>
        <span class="plan-progress${own&&plan.pending.length?' changed':''}">${h(status)}</span><i aria-hidden="true">›</i></a>`;
    }).join('')}${rows.length?'':`<p class="plan-empty" role="status">${h(hint)}</p>`}</div>`;
  }
  function detail(plan, row, view, back, notice) {
    const own=view==='plans', change=view==='changes', href=row.href||plan.href;
    const target=href.startsWith('#workspace/')||href.startsWith('#chat/')?'回到原对话':'打开原工作';
    const heading=view==='history'?row.what:row.title||plan.title;
    const body = own ?
      detailLine('伙伴的安排',plan.brief)+detailLine('时间或条件',plan.when)+detailLine('最近进展',plan.status)+(plan.trigger?detailLine('定时唤起',plan.trigger):'') :
      detailLine(change?'变更时间':'执行时间',when(row.at))+detailLine(change?'变更人':'负责伙伴',row.who)+
      detailLine(change?'变更内容':'当时的安排',row.text)+(row.when?detailLine('时间或条件',row.when):'')+
      detailLine(change?'处理情况':'执行结果',row.status)+(row.result?detailLine('伙伴反馈',row.result):'');
    return `<a class="plan-back" href="${h(back)}">‹ 返回${h(titles[view])}</a>
      <header><div><h1>${h(heading)}</h1><p>${h([row.category||plan.category,plan.project,plan.partner].filter(Boolean).join(' · '))}</p></div>
      ${href?`<a href="${h(href)}">${target} ↗</a>`:''}</header>
      <dl>${body}</dl>
      ${!own?`<a href="${h(item(plan))}">查看当前计划</a>`:''}
      ${own&&plan.pending.length?`<section class="plan-pending"><h2>待伙伴处理的调整</h2>
      ${plan.pending.map(n=>`<p>${h(n.text)}<small>${when(n.created)} · ${h(n.status)}</small></p>`).join('')}</section>`:''}
      ${own&&plan.editable?`<form id="plan-adjust">
        <label for="plan-note">补充或调整</label>
        <textarea id="plan-note" name="note" rows="4" maxlength="2000" required placeholder="例如，改到周三上午十点，汇总时加上上周的数据。"></textarea>
        <footer><p>保存后由伙伴下次处理。调整待处理时，原定时安排不会继续触发。</p>
        <button type="submit">保存调整</button></footer></form>`:''}
      <div class="plan-message" role="status">${h(notice)}</div>`;
  }
  async function load(notice='') {
    const seq=++sequence, route=location.hash;
    editing=null;
    const [path, query]=route.split('?'), [,part,id]=path.split('/').map(decode);
    const view=['changes','history'].includes(part)?part:part==='round'?'history':'plans';
    const params=new URLSearchParams(query);
    const project=part==='project'?id:params.get('project_id');
    const related=part==='schedule'?id:params.get('schedule_id');
    const scope=project?'?project_id='+encode(project):related?'?schedule_id='+encode(related):'';
    const back=view==='plans'&&project?'#planning/project/'+encode(project):
      view==='plans'&&related?'#planning/schedule/'+encode(related):link(view)+scope;
    try {
      const data=await S.request('planning?view=journal');
      if(seq!==sequence||location.hash!==route)return;
      const byRef=new Map(data.plans.map(p=>[p.ref,p]));
      let rows=data[view].filter(row=>byRef.has(row.ref)&&(!project||byRef.get(row.ref).project_id===project));
      if(related)rows=rows.filter(p=>p.task_id===related||p.id===related);
      const isList=!id||part==='project'||part==='schedule';
      const row=!isList ? rows.find(r=>part==='item'?r.ref===id:r.id===id) : null;
      let content;
      if(row) {
        const plan=byRef.get(row.ref);
        if(view==='plans'&&plan.editable)editing={route,plan};
        content=detail(plan,row,view,back,typeof notice==='string'?notice:'');
      } else if(!isList) {
        content=`<h1>未找到对应记录</h1><a href="${h(back)}">返回${titles[view]}</a>`;
      } else {
        selectedType=typeByList.get(route)||'';
        content=`<header><div><h1>${titles[view]}</h1><p>${h(captions[view])}</p></div>
         ${project||related?'<a href="#planning">全部计划</a>':''}</header>
          ${view==='plans'?typeCards():''}
          <div id="plan-list">${list(view,rows,byRef,scope)}</div>`;
      }
      $('#main').innerHTML=`<section class="wd-plans">${content}</section>`;
      $('#main .wd-plans').dataset.route=route;
      if(isList)$('#main .wd-plans').dataset.list=route;
      const cards=$('.plan-types');
      cards?.addEventListener('click',event=>{
        const button=event.target.closest('[data-plan-type]');
        if(!button||seq!==sequence||route!==location.hash)return;
        selectedType=button.dataset.planType===selectedType?'':button.dataset.planType;
        typeByList.set(route,selectedType);
        for(const card of cards.querySelectorAll('[data-plan-type]')){
          const pressed=card.dataset.planType===selectedType;
          card.setAttribute('aria-pressed',String(pressed));
          card.title=pressed?'再次点击显示全部计划':'只看'+card.querySelector('strong').textContent;
        }
        $('#plan-list').innerHTML=list(view,rows,byRef,scope);
      });
      $('#main').scrollTop=isList?positions.get(route)||0:0;
    } catch(error) {
      if(seq!==sequence||location.hash!==route)return;
      const current=$('#main .wd-plans');
      const retry=`<p role="alert">${h(error.message)}</p><button type="button" data-plan-retry>重新读取</button>`;
      if(current?.dataset.route===route&&current.querySelector('.plan-saved')){
        // The command has a receipt. Retry only the read and keep the exact
        // submitted text visible until the journal can be read again.
        current.querySelector('.plan-message').innerHTML=`<p>调整已保存。上方仍是上次读取的安排。</p>${retry}`;
      }else $('#main').innerHTML=`<section class="wd-plans">${retry}</section>`;
    }
  }
  document.addEventListener('click',event=>{
    const button=event.target.closest('[data-plan-retry]');
    if(location.hash.startsWith('#planning')&&button&&!button.disabled){
      button.disabled=true;
      button.textContent='正在读取…';
      void load();
    }
  });
  document.addEventListener('submit',async event=>{
    if(event.target.id!=='plan-adjust')return;
    event.preventDefault();
    const binding=editing, field=event.target.elements.note, button=event.target.querySelector('button');
    if(!binding||binding.route!==location.hash||button.disabled)return;
    const note=field.value.trim(), status=$('.plan-message');
    if(!note){status.textContent='请先填写调整内容。';field.focus();return;}
    field.readOnly=true;button.disabled=true;status.textContent='正在保存调整…';
    try {
      await S.command('planning.annotate',{ref:binding.plan.ref,revision:binding.plan.revision,note});
      if(editing===binding&&binding.route===location.hash){
        event.target.outerHTML=`<section class="plan-pending plan-saved"><h2>已保存的调整</h2><p>${h(note)}</p></section>`;
        status.textContent='调整已保存，正在读取最新安排…';
        await load('调整已保存，等待伙伴处理。');
      }
    } catch(error) {
      if(editing===binding){field.readOnly=false;button.disabled=false;status.textContent=error.message;}
    }
  });
  WorkdeskModules.onLeave('planning',()=>{sequence++;editing=null;selectedType='';});
  window.WorkdeskPlanningPage={render:load};
})();
