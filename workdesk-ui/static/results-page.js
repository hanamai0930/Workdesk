/* Read-only delivery history. New work continues in its conversation. */
(()=>{
  'use strict';
  const $=WorkdeskModules.dom('results'),S=WorkdeskSupport,{h}=S;
  let mounted=null;
  const active=v=>mounted===v&&v.host.isConnected&&v.route===location.hash;
  const results=v=>(v.data?.results||[]).filter(r=>!r.snapshot.round_only&&(!v.task||r.task_id===v.task));

  function contextBack(v,task){
    const [,id,origin]=v.route.split('/');
    if(!id||origin==='from-tasks')return '<a class="text-button" href="#work-items">‹ 返回任务列表</a>';
    const item=task?.spec?.cooperative?.item_id;
    const href=item?'#work-items/item/'+encodeURIComponent(item)+'/delivery':
      task?.spec?.work_mode==='independent'?'#work-items/view-work/'+encodeURIComponent(task.id)+(origin==='from-records'?'/from-records':''):'#records';
    return `<a class="text-button" href="${href}">‹ ${href==='#records'?'返回对话记录':'返回任务详情'}</a>`;
  }

  function replyPreview(v){
    const attempt=v.detail?.attempts.findLast(a=>typeof a.result?.answer==='string'&&a.result.answer.trim());
    if(!attempt)return '';
    return `<section class="sp-card"><h2>最近回合回复</h2>
      <p class="sp-note">${h(S.when(attempt.started))} · ${h(S.state(attempt.state))}</p>
      <details><summary>查看已记录回复</summary><pre>${h(attempt.result.answer)}</pre></details>
    </section>`;
  }

  function preview(r,p){
    const source=new URLSearchParams({id:r.id,file:p.file,snapshot_hash:r.snapshot_hash,sha256:p.sha256});
    const content=p.kind==='text'?`<pre>${h(p.content)}</pre>`:p.kind==='image'?`<img src="${h(p.image)}" alt="成果原件">`:
      p.kind==='docx'?`<p class="sp-note">正文预览，下载后可查看完整排版。</p><pre>${h(p.paragraphs.join('\n'))}</pre>`:
      p.kind==='table'?`<p class="sp-note">${h(p.sheet||'表格预览')} · 显示前 20 行、50 列以内的数据</p><pre>${h(p.rows.map(row=>row.join('\t')).join('\n'))}</pre>`:
      p.kind==='pdf'?`<iframe title="成果 PDF 原件" src="api/result-file-preview?${h(source.toString())}"></iframe>`:
      '<p>可下载原件，在对应应用中检查。</p>';
    return `<section class="sp-preview"><h2>${h(p.file)}</h2>
      ${content}${S.button('下载文件',`data-result-action="download" data-id="${h(r.id)}"`)}
    </section>`;
  }

  function resultCard(v,r){
    const {snapshot}=r;
    const names=Object.keys(snapshot.manifest);
    const opened=v.preview?.id===r.id&&v.preview.hash===r.snapshot_hash;
    return `<article class="sp-card" data-result="${h(r.id)}">
      <div class="sp-row"><h2>${h(r.title)}</h2></div>
      <p class="sp-note">${h(S.when(r.created))} · ${names.length} 个文件</p>
      ${(snapshot.outcome||[]).map(text=>`<p>${h(text)}</p>`).join('')}
      <div class="sp-actions">${names.map(name=>S.button('查看 '+name,`data-result-action="preview" data-id="${h(r.id)}" data-file="${h(name)}"`)).join('')}</div>
      ${opened?preview(r,v.preview.data):''}
      ${r.decision?`<details><summary>历史处理记录</summary><p>${r.decision.value==='accept'?'当时已接受':'当时已退回'} · ${h(S.when(r.decision.at))}</p><pre>${h(r.decision.note||'')}</pre></details>`:''}
      ${snapshot.answer?`<details><summary>查看伙伴原回复</summary><pre>${h(snapshot.answer)}</pre></details>`:''}
    </article>`;
  }

  function draw(v){
    if(!active(v))return;
    const task=v.detail?.task,rows=results(v);
    const title=v.embedded?'':`${S.nav('results')}${contextBack(v,task)}
      <header class="sp-heading"><div><h1>交付记录</h1></div></header>`;
    const selector=v.catalog&&!v.pinned?S.select('选择工作','task',[['','选择一项工作'],
      ...v.catalog.tasks.map(t=>[t.id,t.title+' · '+S.state(t.state)])],v.task):'';
    const error=v.error?`<p class="sp-error" role="alert">${h(v.error)}</p>`:'';
    const content=v.data?(rows.map(r=>resultCard(v,r)).join('')||replyPreview(v)||'<p class="sp-empty">暂无交付记录。</p>'):
      v.error?S.button('重新读取','data-result-action="reload"'):'<p class="sp-note" role="status">正在读取成果记录…</p>';
    v.host.innerHTML=`<section class="sp-page${v.embedded?' results-embedded':''}" ${v.embedded?'aria-label="交付记录"':''}>
      ${title}${error}${selector}
      ${v.data?.delivery_issue?`<p class="sp-error" role="status">${h(v.data.delivery_issue)}</p>`:''}${content}
    </section>`;
  }

  async function load(v){
    const seq=++v.seq,task=v.task;
    try{
      const query=task?'?'+new URLSearchParams({task}):'';
      const [data,detail]=await Promise.all([S.request('result-catalog'+query),
        task?S.request('task?'+new URLSearchParams({id:task,after:Number.MAX_SAFE_INTEGER})):null]);
      if(!active(v)||seq!==v.seq)return;
      if(task&&detail?.task?.id!==task)throw new Error('成果记录与任务不匹配。');
      v.data=data;
      v.catalog=data;
      v.detail=detail;
      v.error='';
    }catch(error){
      if(!active(v)||seq!==v.seq)return;
      v.error=error.message;
    }
    draw(v);
  }

  async function operate(v,action){
    if(!active(v)||v.busy)return;
    v.busy=true;
    try{await action();}
    catch(error){if(active(v)){v.error=error.message;draw(v);}}
    finally{v.busy=false;}
  }

  async function handleClick(v,button){
    const action=button.dataset.resultAction;
    if(action==='reload'){await load(v);return;}
    const r=results(v).find(row=>row.id===button.dataset.id);
    if(!r)return;
    if(action==='preview'){
      v.preview=null;
      const data=await S.request('result-preview?'+new URLSearchParams({id:r.id,file:button.dataset.file,snapshot_hash:r.snapshot_hash}));
      if(!active(v))return;
      v.error='';v.preview={id:r.id,hash:r.snapshot_hash,data};
      draw(v);
    }else if(action==='download'){
      if(v.preview?.id!==r.id||v.preview.hash!==r.snapshot_hash)return;
      let p=v.preview.data;
      if(r.snapshot.storage==='project'){
        try{p=await S.request('result-preview?'+new URLSearchParams({id:r.id,file:p.file,snapshot_hash:r.snapshot_hash}));}
        catch(error){v.preview=null;throw error;}
        if(!active(v))return;
      }
      const bytes=Uint8Array.from(atob(p.data),c=>c.charCodeAt(0));
      S.download(bytes,p.file.split('/').at(-1),p.mime||'application/octet-stream');
    }
  }

  function unmount(){
    mounted?.listeners.abort();
    mounted=null;
  }

  function mount(host,task,embedded){
    unmount();
    const listeners=new AbortController(),options={signal:listeners.signal};
    const v={host,task,embedded,pinned:!!task,route:location.hash,listeners,seq:0,data:null,catalog:null,detail:null,error:'',preview:null,busy:false};
    mounted=v;
    host.addEventListener('change',event=>{
      const field=event.target;
      if(!active(v)||v.pinned||field.name!=='task')return;
      if(v.busy){field.value=v.task;return;}
      v.task=field.value;v.data=null;v.detail=null;v.preview=null;v.error='';
      draw(v);
      void operate(v,()=>load(v));
    },options);
    host.addEventListener('click',event=>{
      const button=event.target.closest('[data-result-action]');
      if(button)void operate(v,()=>handleClick(v,button));
    },options);
    draw(v);
    return load(v);
  }

  WorkdeskModules.onLeave('results',()=>{if(mounted&&!mounted.embedded)unmount();});
  window.WorkdeskResultsPage={
    render:()=>{
      const id=location.hash.split('/')[1];
      return mount($('#main'),id?decodeURIComponent(id):'',false);
    },
    mountTask:(host,id)=>mount(host,id,true),
    unmountTask:()=>{if(mounted?.embedded)unmount();}
  };
})();
