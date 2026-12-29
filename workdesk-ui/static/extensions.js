/* Versioned scene/extension management; reads and saves never dispatch models. */
(() => {
  'use strict';
  const $=window.WorkdeskModules.dom('extensions'),h=esc;
  const v={data:null,edit:null,busy:false,timer:null,seq:0,path:'',error:'',taskFilter:'',recordTab:'records',catalogs:new Map()};
  let currentRead,visit=0,catalogUntil=0;
  const call=(route,options)=>api('v1/'+route,options),tab=()=>location.hash.split('/')[1]||'plugins';
  const tabs={plugins:'插件',skills:'技能',mcp:'MCP 连接',scenes:'提示词与预设',records:'操作记录',tools:'自定义工具',native:'伙伴自带能力'};
  const pageSize=12;
  const raw=value=>`<pre class="ex-raw">${h(JSON.stringify(value,null,2))}</pre>`;
  const btn=(label,action,id='',extra='')=>`<button type="button" data-ext="${action}" data-id="${h(id)}" ${extra}>${h(label)}</button>`;
  const input=(label,name,value='',extra='')=>`<label class="ex-field"><span>${h(label)}</span><input aria-label="${h(label)}" name="${name}" value="${h(value)}" ${extra}></label>`;
  const text=(label,name,value='',rows=4)=>`<label class="ex-field"><span>${h(label)}</span><textarea aria-label="${h(label)}" name="${name}" rows="${rows}">${h(value)}</textarea></label>`;
  const status=yes=>`<span class="ex-status ${yes?'is-on':''}">${yes?'已启用':'已停用'}</span>`;
  const stamp=value=>Number(value)>0?new Date(value*1000).toLocaleString('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}):'时间未知';
  const empty=m=>`<div class="ex-empty">${h(m)}</div>`,note=m=>`<p class="ex-note">${h(m)}</p>`;
  const caps=()=>v.data.capabilities||[],options=(rows,value)=>rows.map(([id,label])=>`<option value="${h(id)}" ${id===value?'selected':''}>${h(label)}</option>`).join('');
  const activeRun=r=>['QUEUED','RUNNING','STOP_REQUESTED'].includes(r.state);
  const pendingCheck=r=>r.operation==='check'&&activeRun(r);
  const checking=row=>v.data.runs.some(r=>pendingCheck(r)&&r.extension.id===row.id&&
    r.extension.revision===row.revision&&r.extension.activation===row.activation);
  function matching(category,query=''){
    const versions=new Map();
    for(const {owner,updated} of v.data.versions||[])versions.set(owner,Math.min(updated,versions.get(owner)??Infinity));
    if(category==='scenes'){
      const labels=new Map(v.data.scenes.categories.map(c=>[c.id,c.name]));
      return v.data.scenes.presets.map(row=>({row,group:labels.get(row.scene)||'其他',description:row.prompt||row.output||''}))
        .filter(x=>[x.group,x.row.name,x.description].join(' ').toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
    }
    const rows=category==='mcp'?[...(v.data.builtin_extensions||[]),...v.data.extensions]:caps().filter(row=>row.kind===(category==='skills'?'skill':'plugin'));
    const description=row=>row.description|| (row.kind==='WORKSPACE_COLLABORATION'?'内置 MCP · 绑定分工、执行权限和交接顺序':category==='mcp'?
      [row.config.transport==='http'?'HTTP':'本地 stdio',checking(row)?'正在检查':Array.isArray(v.data.checked_tools[row.id])?(v.data.checked_tools[row.id].length?'已检查':'暂无可调用工具'):'未检查',row.source].filter(Boolean).join(' · '):
      row.skills[0]?.description||row.source||'');
    const searchable=query.trim().toLocaleLowerCase();
    const importedAt=row=>versions.get(row.id)??row.updated??0;
    const entries=rows.filter(row=>(row.name+' '+description(row)).toLocaleLowerCase().includes(searchable))
       .sort((a,b)=>category==='mcp'&&(a.config.transport==='builtin'||b.config.transport==='builtin')?
        Number(b.config.transport==='builtin')-Number(a.config.transport==='builtin'):importedAt(a)-importedAt(b)).map(row=>({row,description:description(row),group:category!=='mcp'?'本库':row.config.transport==='builtin'?'Workdesk 默认':row.bundle?'插件附带':'外部连接'}));
    if(category!=='skills')return entries;
    const personal=(v.data.user_skills?.names||[]).map(name=>{
      const info=v.data.user_skills.summaries?.[name];
      return {row:{id:'personal:'+name,name,title:info?.title||name,personal:true},group:'个人',description:info?.summary||''};
    }).filter(({row,description})=>[row.name,row.title,description].join(' ').toLocaleLowerCase().includes(searchable));
    return personal.concat(entries);

  }
  function viewState(category){
    if(!v.catalogs.has(category))v.catalogs.set(category,{query:'',page:1});
    return v.catalogs.get(category);
  }
  function pageOf(view,items){
    const pages=Math.max(1,Math.ceil(items.length/pageSize));
    view.page=Math.max(1,Math.min(pages,view.page));
    return {rows:items.slice((view.page-1)*pageSize,view.page*pageSize),footer:pages===1?'':`<nav class="ex-catalog-pages" aria-label="扩展列表分页">
      <span>第 ${view.page} / ${pages} 页</span>${btn('上一页','catalog-page',view.page-1,view.page===1?'disabled':'')}${btn('下一页','catalog-page',view.page+1,view.page===pages?'disabled':'')}</nav>`};
  }
  function catalogResults(category){
    if(category==='native')return nativeResults();
    const view=viewState(category),entries=matching(category,view.query);
    const groups=[...new Set(matching(category).map(i=>i.group))];
    if(!groups.includes(view.group))view.group='';
    const filtered=g=>entries.filter(e=>!g||e.group===g);
    const {rows,footer}=pageOf(view,filtered(view.group));
    const filters=`<div class="ex-filters" aria-label="筛选${tabs[category]}">${['',...groups].map(g=>
      btn((g||'全部')+' · '+filtered(g).length,'filter',g,`aria-pressed="${(view.group||'')===g}"`)).join('')}</div>`;
    const warning=category==='skills'&&!v.data.user_skills?.complete?'<p class="ex-warning">用户目录未完整核对。仅检查前 128 项，跳过链接和无法访问的文件。</p>':'';
    const list=rows.map(({row,description,group})=>{
      const scene=category==='scenes';
      const toggle=category==='mcp'?'toggle-mcp':scene?'toggle-scene':'toggle-bundle';
      const missing=scene&&[...row.capabilities,...row.extensions].filter(id=>![...caps(),...v.data.extensions].some(b=>b.id===id&&b.enabled)).length;
      const label=missing?missing+' 项依赖不可用 · '+description:description;
      const glyph=category==='mcp'?'link':category==='plugins'?'plug':'document';
      return `<li class="ex-catalog-card" data-ext-record="${h(row.id)}">
        <a href="#extensions/${category}/view/${encodeURIComponent(row.id)}" aria-label="${h(row.title||row.name)}"><span class="ex-catalog-icon">${icon(glyph)}</span>
        <span><strong title="${h(row.name)}">${h(row.title||row.name)}</strong>${label?`<small class="${missing?'ex-error':''}" title="${h(label)}">${h(label)}</small>`:''}</span>
        <span class="ex-origin">${h(group)}</span></a>
        ${row.personal?'<span class="ex-hint">查看说明</span>':scene&&row.default&&row.enabled?'<span class="ex-hint">场景默认</span>':
        `<button class="ex-catalog-switch" type="button" role="switch" aria-checked="${row.enabled}" aria-label="启用 ${h(row.name)}"
          data-ext="${toggle}" data-id="${h(row.id)}"></button>`}</li>`;
    }).join('');
    const share=category==='scenes'?'<a class="ex-share" href="#extensions/scenes/sharing">分享或导入预设</a>':'';
    const removed=category==='skills'&&v.data.user_skills?.removed;
    const recovery=removed?.length?`<details class="ex-removed"><summary>已卸载的个人技能 · ${removed.length}</summary>
      ${removed.map(item=>`<div><span>${h(item.name)}<small>${stamp(item.at)}</small></span>${btn('恢复','restore-personal',item.backup)}</div>`).join('')}</details>`:'';
    return (share?'<div class="ex-scene-controls">'+filters+share+'</div>':filters)+warning+(list?`<ul class="ex-catalog-grid">${list}</ul>`:
      empty(view.query.trim()?'没有匹配的条目。':'暂无'+tabs[category]+'，可使用上方入口添加。'))+footer+recovery;
  }
  function catalogPage(category,action){
    v.actions=action;
    return `<div data-ex-results>${catalogResults(category)}</div>`;
  }
  const native={partners:[],releases:[],cache:new Map(),partner:'codex',id:'',loading:false,error:''};
  async function loadNative(refresh=false){
    currentRead?.abort();
    const request=currentRead=new AbortController(),options={signal:request.signal};
    const active=()=>!request.signal.aborted&&location.hash.startsWith('#extensions/native');
    native.loading=true;native.error='';draw();
    try{
      if(refresh||!native.partners.length){
        const data=await api('v2/components',options);
        if(!active())return;
        native.releases=data.components.filter(r=>['AVAILABLE','DISABLED'].includes(r.state));
        native.partners=data.partners.filter(p=>native.releases.some(r=>r.component_id===p.id));
        if(!native.partners.some(p=>p.id===native.partner))native.partner=native.partners[0]?.id||'';
      }
      const rows=native.releases.filter(r=>r.component_id===native.partner);
      if(!rows.some(r=>r.id===native.id))native.id=(rows.find(r=>r.state==='AVAILABLE')||rows[0])?.id||'';
      const id=native.id;
      if(rows.some(r=>r.id===id&&r.state==='AVAILABLE')&&(refresh||!native.cache.has(id))){
        draw();
        const data=await api('v2/native-capabilities?release='+encodeURIComponent(id),options);
        if(!active())return;
        if(data.release_id!==id||data.partner_id!==native.partner)throw Error();
        native.cache.set(id,{data,at:Date.now()/1000});
      }
    }catch{if(active())native.error='读取工作端清单失败。';}
    finally{if(active()){native.loading=false;draw();}}
  }
  function nativeResults(){
    const view=viewState('native'),cached=native.cache.get(native.id);
    const rows=native.releases.filter(r=>r.component_id===native.partner);
    const release=rows.find(r=>r.id===native.id);
    if(release?.state==='DISABLED')return empty('此版本已停用。')+`<a href="#settings/partners/${h(native.partner)}">管理工作端</a>`;
    const message=(native.loading?note('正在读取工作端能力…'):'')+(native.error?
      `<p role="alert" class="ex-warning">${native.error}${cached?'已保留 '+stamp(cached.at)+' 的清单。':''} ${btn('重试','refresh')}</p>`:'');
    if(!cached)return message||empty('尚未安装工作端。')+'<a href="#settings/partners">管理工作端</a>';
    const data=cached.data;
    const groups=[['默认技能',data.default_skills?.names,data.default_skills?.source],['随组件分发的技能',data.skills],['含 MCP 配置的组件包',data.mcp_manifests]];
    const all=groups.flatMap(([group,names,source])=>(names||[]).map(name=>({name,group,source})));
    const term=view.query.trim().toLocaleLowerCase(),{rows:page,footer}=pageOf(view,all.filter(i=>(i.group+' '+i.name).toLocaleLowerCase().includes(term)));
    let result=message+(!data.default_skills?note('此版本的默认技能尚未核实。'):'');
    result+=groups.map(([group,names])=>{
      const items=page.filter(i=>i.group===group);
      if(!items.length)return '';
      return `<section class="ex-native-group"><h3>${group} <small>${names.length}</small></h3>${items.map(i=>`<details>
        <summary><span class="ex-catalog-icon">${icon('document')}</span><strong>${h(i.name)}</strong></summary>
        ${note(i.name+' · '+(i.source||'工作端安装包')+' · '+release.version)}
        ${group!==groups[2][0]&&data.skills?.includes(i.name)?
          `<div data-native-guide="${h(i.name)}" data-release="${h(native.id)}"></div>`:
          note(group===groups[2][0]?'随安装包提供的 MCP 配置，按工作端版本管理。':'该版本只提供技能名称，未附带独立说明。随工作端管理。')}</details>`).join('')}</section>`;
    }).join('');
    if(!page.length)result+=empty(term?'没有匹配的能力。':'该安装项清单未列出技能或 MCP 组件包。');
    return result+footer+`<div class="ex-footnote" id="ex-native-routes" tabindex="-1">${data.mcp_transports?.length?
      '任务 MCP 支持 '+h(data.mcp_transports.join('、'))+'，适用连接为 '+h((data.mcp_routes||[]).map(v=>v==='account'?'官方账号':'API').join('、'))+'。':'此版本未列出普通任务 MCP 支持。'} 清单读取于 ${stamp(cached.at)}</div>`;
  }
  document.addEventListener('toggle',async event=>{
    const details=event.target;
    if(!details.open||!details.matches?.('.ex-native-group details'))return;
    const host=details.querySelector('[data-native-guide]');
    if(!host||host.childElementCount||host.dataset.loading)return;
    const {release,nativeGuide:skill}=host.dataset;
    host.dataset.loading='true';host.textContent='正在读取技能说明…';
    try{
      const doc=await api('v2/native-capabilities?'+new URLSearchParams({release,skill}));
      if(!host.isConnected)return;
      if(doc.release_id!==release||doc.name!==skill||!doc.body)throw Error('当前版本未提供技能说明。');
      const raw=doc.body.replace(/\r\n?/g,'\n');
      const body=raw.replace(/^---[ \t]*\n[\s\S]*?\n---[ \t]*\n/,'').trim()||raw;
      host.innerHTML=manualBody(body,skill)+note('随工作端管理，无法单独卸载。');
    }catch(e){if(host.isConnected)host.textContent=e.message;}
    finally{delete host.dataset.loading;}
  },true);
  function nativePage(){
    const rows=native.releases.filter(r=>r.component_id===native.partner);
    const select=(label,key,items)=>`<label>${label} <select data-ex-native="${key}" ${!items.length?'disabled':''}>${options(items,native[key])}</select></label>`;
    return `<div class="ex-native-select">${select('工作端','partner',native.partners.map(p=>[p.id,p.name]))}
      ${select('版本','id',rows.map((r,i)=>[r.id,r.version+(rows.filter(x=>x.version===r.version).length>1?' · 安装项 '+(i+1):'')+(r.state==='DISABLED'?' · 已停用':'')]))}</div>
      <div data-ex-results>${nativeResults()}</div>`;
  }
  function catalogDetail(category){
    const [, , action, encoded]=location.hash.split('/');
    if(action!=='view')return;
    try{return matching(category).find(({row})=>row.id===decodeURIComponent(encoded||''))?.row ?? null;}
    catch{return null;}
  }
  const catalogBack=category=>`<a class="detail-back" href="#extensions/${category}">返回${tabs[category]}</a>`;
  function versionHistory(row, kind){
    const versions=v.data.versions.filter(r=>r.owner===row.id&&r.revision!==row.revision);
    return versions.length?`<details><summary>历史版本与回退</summary>${versions.map((r,i)=>btn('恢复 '+stamp(r.updated)+(versions.filter(item=>stamp(item.updated)===stamp(r.updated)).length>1?' · 第 '+(i+1)+' 项':''),'restore-'+kind,row.id,'data-revision="'+h(r.revision)+'"')).join('')}</details>`:'';
  }
  const sceneLimits={name:100,prompt:16000,output:4000};
  function sceneField(label,name,value,rows){
    const count='ex-count-'+name,limit=sceneLimits[name];
    const attrs=`name="${name}" aria-label="${label}" aria-describedby="${count}"`;
    return `<label class="ex-field"><span class="ex-field-caption">${label}<small id="${count}">${[...value].length} / ${limit} 字</small></span>
      ${rows?`<textarea ${attrs} rows="${rows}">${h(value)}</textarea>`:`<input ${attrs} value="${h(value)}" required>`}</label>`;
  }
  function checkSceneField(field){
    const limit=sceneLimits[field.name];
    if(!limit)return true;
    const length=[...field.value].length;
    const count=$('#ex-count-'+field.name);
    count.textContent=length+' / '+limit+' 字';
    const error=length>limit?`${field.getAttribute('aria-label')}最多 ${limit} 字，请删减 ${length-limit} 字。`:
      field.name==='name'&&!field.value.trim()?'请填写预设名称。':'';
    count.classList.toggle('ex-error',!!error);
    field.setCustomValidity(error);
    field.setAttribute('aria-invalid',String(!!error));
    return !error;
  }
  function sceneEditor(){
    const e=v.edit.row,categories=v.data.scenes.categories;
    const selected=categories.find(c=>c.id===(e?.scene||v.edit.scene))||categories[0];
    const capabilities=[
      ...caps().map(c=>({...c,field:'capabilities',description:(c.kind==='skill'?'Skill':'插件')+' · '+c.skills.length+' Skills / '+Object.keys(c.servers).length+' MCP'})),
      ...v.data.extensions.map(c=>({...c,field:'extensions',description:'MCP'})),
    ];
    return `<section class="ex-editor"><form id="ex-scene-form">
      <div class="ex-card-title"><h2>${e?'编辑预设':'新建预设'}</h2>
        <div class="ex-actions"><span class="ex-destination" aria-live="polite">保存到「${h(selected.name)}」</span>
          ${btn('取消','cancel')}<button type="submit" class="primary">保存预设</button></div>
      </div>
      ${note('保存到列表后，可在输入框键入 ~ 选用本轮预设。需要更改场景默认时，在列表点「设为默认」。已有任务沿用原版本。')}
      <div class="ex-two">${sceneField('预设名称','name',e?.name||'')}
        <label class="ex-field"><span>所属场景</span><select name="scene" aria-label="所属场景">${options(categories.map(c=>[c.id,c.name]),selected.id)}</select></label>
      </div>
      ${sceneField('提示词','prompt',e?.prompt||'',5)}
      ${sceneField('输出要求','output',e?.output||'',3)}
      <fieldset><legend>组合能力</legend>
        ${capabilities.length?note('使用预设前需启用所选依赖。插件和技能合计最多 30 项，MCP 连接最多 30 项。'):note('暂无可选能力，可先到技能、插件或 MCP 页面添加。')}
        ${capabilities.map(c=>`<label class="ex-check"><input type="checkbox" name="${c.field}" value="${h(c.id)}" ${(e?.[c.field]||[]).includes(c.id)?'checked':''}>
          <span>${h(c.name)}<small>${h(c.description)} · ${c.enabled?'启用':'停用'}</small></span></label>`).join('')}
      </fieldset>
    </form></section>`;
  }
  function scenes(){
    if(location.hash==='#extensions/scenes/sharing')return catalogBack('scenes')+'<div data-ex-panel="sharing"></div>';
    if(v.edit)return sceneEditor();
    const p=catalogDetail('scenes');
    if(p===null)return catalogBack('scenes')+empty('预设已移除。');
    if(!p)return catalogPage('scenes',btn('新建预设','new-scene','','class="primary"'));
        const bindings=[...p.capabilities.map(id=>caps().find(b=>b.id===id)),...p.extensions.map(id=>v.data.extensions.find(b=>b.id===id))];
        const missing=bindings.filter(b=>!b?.enabled).length;
    return catalogBack('scenes')+`<article class="ex-card">
          <div class="ex-card-title"><h3>${h(p.name)}</h3>${status(p.enabled)}</div>
          <div class="ex-tags">${p.default&&p.enabled?'<span>当前场景默认</span>':''}${bindings.length?`<span>${bindings.length} 项能力</span>`:''}</div>
          ${missing?`<p class="ex-error">${missing} 项能力缺失或已停用，需调整后才能使用。</p>`:''}
          <details><summary>提示词与输出要求</summary>
            <p class="ex-description">${h(p.prompt||'未填写提示词')}</p><strong>输出要求</strong>
            <p class="ex-description">${h(p.output||'未填写')}</p>
            ${bindings.map(b=>`<span class="ex-inline-tag">${h(b?.name||'已移除能力')}</span>`).join('')}
            <p class="ex-note">更新于 ${h(stamp(p.updated))}</p>
          </details>
          <div class="ex-actions">${btn('编辑','edit-scene',p.id)}${!p.default&&p.enabled?btn('设为默认','default-scene',p.id):''}${btn(p.enabled?'停用':'启用','toggle-scene',p.id)}${btn('移除','remove-scene',p.id)}</div>
        </article>`;
  }
  function bundleEditor(kind){
    if(!v.edit)return '';const e=v.edit.row;
    return `<section class="ex-editor"><h2>${e?'更新已导入版本':'导入'+(kind==='skill'?' Skill':'插件包')}</h2><form id="ex-bundle-form" data-kind="${kind}"><label class="ex-field"><span>${kind==='skill'?'含 SKILL.md 的文件夹':'插件包文件夹'}</span><div class="ex-path"><input name="path" value="${h(v.path)}" readonly required placeholder="选择本机文件夹">${btn('选择文件夹','pick-folder')}</div></label>${input('来源','source',e?.source||'','required placeholder="官方仓库、作者或本地来源"')}${note(kind==='skill'?'保留完整资源、脚本和引用，导入时不执行。':'适配 portable、Codex 和 Qwen 声明包中的 Skills / MCP；其他组件会列为未适配。')}<div class="ex-actions"><button type="submit" class="primary">${e?'保存新版本':'导入并查看'}</button>${btn('取消','cancel')}</div>${note('导入后默认停用。原文件不变；旧任务仍使用旧版本。')}</form></section>`;
  }
  function bundles(kind){
    const category=kind==='skill'?'skills':'plugins',detail=catalogDetail(category);
    if(v.edit)return catalogBack(category)+bundleEditor(kind);
    if(detail===null)return catalogBack(category)+empty('此条配置已不存在。');
    const list=catalogPage(category,btn(kind==='skill'?'导入技能':'导入插件包','new-bundle',kind,'class="primary"'));
    if(!detail)return list;
    return list+`<dialog class="ex-guide" aria-label="${h(detail.title||detail.name)}">
      <div data-ex-guide-content><p role="status">正在读取说明…</p></div></dialog>`;
  }
  const markdown=value=>window.WorkdeskReact.markdownTemplate(String(value||'').replace(/\r\n?/g,'\n'));
  function manualBody(value,title){
    const text=String(value||'').replace(/\r\n?/g,'\n').trim();
    const first=text.match(/^#[ \t]+([^\n]+)\n+/);
    return markdown(first&&first[1].trim()===title?text.slice(first[0].length):text);
  }
  function bundleGuide(row,doc){
    const personal=row.personal,plugin=row.kind==='plugin',title=doc.title||row.title||row.name;
    const skills=row.skills||[],servers=Object.entries(row.servers||{});
    let contents='',actions='';
    if(personal){
      const duplicate=caps().some(c=>c.skills.some(s=>s.name.toLocaleLowerCase()===row.name.toLocaleLowerCase()));
      contents=manualBody(doc.body,title)+(doc.restriction?note(doc.restriction):'')+
        `<details class="ex-source"><summary>${doc.summary&&doc.description?'完整简介与安装位置':'安装位置'}</summary>
          ${doc.summary&&doc.description&&doc.description!==doc.summary?note(doc.description):''}${note('~/.agents/skills/'+row.name+'/SKILL.md')}${duplicate?note('本库另有同名技能，独立管理。'):''}</details>`;
      if(doc.revision)actions=btn('卸载','uninstall-personal',row.name,`class="ex-remove" data-revision="${h(doc.revision)}"`);
    }else{
      contents=(row.warnings||[]).map(w=>`<p class="ex-warning">${h(w)}</p>`).join('')+markdown(doc.body);
      if(plugin&&skills.length)contents+=`<h3>包内技能 · ${skills.length}</h3>`;
      contents+=skills.map((s,i)=>{
        const body=s.body?manualBody(s.body,s.name):note('该技能未提供正文。');
        return plugin?`<details class="ex-subskill" ${!doc.body&&!i?'open':''}><summary>${h(s.name)}</summary>${note(s.description)}${body}</details>`:body;
      }).join('');
      contents+=servers.map(([name,config])=>`<details class="ex-subskill"><summary>MCP · ${h(name)}</summary>
        ${raw(config)}${btn('添加到 MCP 管理','register-server',row.id,'data-server="'+h(name)+'"')}</details>`).join('');
      contents+=`<details class="ex-source"><summary>内容和版本</summary>${note('来源：'+row.source)}${note('版本：'+row.revision)}
        ${row.source_path?note('原文件夹：'+row.source_path):''}${note('保存位置：'+row.path)}</details>${versionHistory(row,'bundle')}`;
      actions=btn('从本库移除','remove-bundle',row.id,'class="ex-remove"')+
        btn('更新版本','edit-bundle',row.id)+btn(row.enabled?'停用':'启用','toggle-bundle',row.id);
    }
    const summary=doc.summary||doc.description||(!plugin&&skills[0]?.description);
    return `<header><div><div class="ex-guide-title"><h2>${h(title)}</h2><span>${plugin?'插件':'Skill'} · ${personal?'个人':'本库'}</span></div>
      ${title!==row.name?`<small>${h(row.name)}</small>`:''}</div>
      <a class="detail-back" aria-label="关闭说明" href="#extensions/${plugin?'plugins':'skills'}">×</a></header>
      ${summary?`<p class="ex-lead">${h(summary)}</p>`:''}
      <section class="ex-manual" tabindex="0" aria-label="使用说明">
        ${doc.error?`<p class="ex-warning" role="alert">${h(doc.error)}</p>`:''}${contents}</section>
      <p class="ex-error" data-guide-alert role="alert" hidden></p>
      <footer>${actions}<button type="button" data-ext="close-guide">关闭</button></footer>`;
  }
  let guideRequest;
  function releaseGuide(){
    guideRequest?.abort();
    const host=$('[data-ex-guide-content]');
    if(host)window.WorkdeskReact.release(host);
  }
  async function openGuide(dialog){
    const row=catalogDetail(tab()),route=location.hash,request=guideRequest=new AbortController();
    dialog.oncancel=e=>{e.preventDefault();if(!v.busy)location.hash='#extensions/'+tab();};
    dialog.showModal();
    let doc={};
    try{
      if(row.personal)doc=await api('personal-skills?name='+encodeURIComponent(row.name),{signal:request.signal});
      else if(row.kind==='plugin')doc=await call('extensions?'+new URLSearchParams({view:'plugin-guide',id:row.id,revision:row.revision}),{signal:request.signal});
    }catch(e){doc.error='说明读取失败。'+e.message;}
    if(request.signal.aborted||!dialog.isConnected||location.hash!==route)return;
    window.WorkdeskReact.renderTemplate(dialog.querySelector('[data-ex-guide-content]'),bundleGuide(row,doc));
    dialog.querySelector('.detail-back').focus({preventScroll:true});
  }
  async function personalChange(el,restore){
    const item=restore?v.data.user_skills.removed.find(r=>r.backup===el.dataset.id):{name:el.dataset.id,backup:''};
    if(!item)return;
    const route=location.hash,entry=visit;
    const active=()=>route===location.hash&&entry===visit&&el.isConnected;
    const action=restore?'恢复':'卸载';
    v.busy=true;
    try{
      const doc=restore?await api('personal-skills?'+new URLSearchParams({name:item.name,backup:item.backup})):el.dataset;
      if(!active())return;
      if(!doc.revision)throw Error(doc.restriction||'请刷新技能列表。');
      const ok=await window.WorkdeskDialogs.confirm({
        title:action+'个人技能「'+item.name+'」？',
        message:restore?'将恢复到个人技能目录。已有的同名目录会保留，恢复将停止。':
          '将整个技能文件夹移出 ~/.agents/skills。共用此目录的客户端也会受影响。本库同名技能不变。可在「已卸载的个人技能」中恢复。',
        confirmLabel:action,tone:restore?'default':'danger'
      });
      if(!ok||!active())return;
      await api('personal-skills',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({action:restore?'restore':'uninstall',name:item.name,backup:item.backup,revision:doc.revision,confirmed:true})});
      catalogUntil=0;
      if(!active())return;
      remember();
      const view=viewState('skills');
      view.focus=restore?'personal:'+item.name:'';
      if(!restore){v.route='#extensions/skills';history.replaceState(history.state,'',v.route);}
      await render();
      if(entry===visit)toast('已'+action+'个人技能 '+item.name);
    }catch(e){if(active())showError(e.message);}
    finally{v.busy=false;}
  }
  function mcpEditor(){
    if(!v.edit)return '';
    const e=v.edit.row,c=e?.config||{},http=c.transport==='http';
    const initial=http?c.url:e?JSON.stringify(c,null,2):'';
    return `<section class="ex-editor"><h2>${e?'编辑 MCP':'添加 MCP 服务'}</h2>
      <form id="ex-mcp-form">
        ${text('粘贴服务地址或单个 MCP 配置','entry',initial,3)}
        <div class="ex-actions">${btn('选择本地程序','pick-program')}<span data-mcp-folder ${c.command?'':'hidden'}>${btn('选择工作目录','pick-mcp-folder')}</span></div>
        <p class="ex-description" role="status"></p>
        <details><summary>调整名称、来源与参数</summary>
         <div class="ex-two">${input('唯一名称','name',e?.name||'')}${input('来源','source',e?.source||'')}</div>
         <div data-mcp-local ${c.command?'':'hidden'}>${input('工作目录','cwd',c.cwd||'')}${text('程序参数（每行一个）','args',(c.args||[]).join('\n'),3)}</div>
        </details>
        <div class="ex-actions"><button type="submit" class="primary" ${e?'':'disabled'}>保存配置</button>${btn('取消','cancel')}</div>
        ${note('仅保存，默认停用。需要登录的服务请在官方工作端配置，勿粘贴密钥。')}
      </form></section>`;
  }
  function parseService(raw){
    let value=raw.trim(),key='';
    if(!value)return null;
    if(value.startsWith('{')){
      value=JSON.parse(value);
      if(value.mcpServers){
        if(Object.keys(value).length!==1||Object.keys(value.mcpServers).length!==1)throw Error('请一次粘贴一个服务。');
        key=Object.keys(value.mcpServers)[0];value=value.mcpServers[key];
      }
    }else if(/^https?:\/\//i.test(value))value={url:value};
    else value={command:value.replace(/^"(.+)"$/,'$1')};
    if(value?.url&&Object.keys(value).every(k=>['url','transport'].includes(k))&&[undefined,'http','streamable-http'].includes(value.transport)){
      const url=new URL(value.url);
      if(url.username||url.password||url.search||url.hash||!(url.protocol==='https:'||url.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(url.hostname)))throw Error('请使用无认证信息和查询参数的 HTTPS 地址或本机回环地址。');
      return {label:key||url.hostname,source:url.origin,config:{transport:'http',url:value.url}};
    }
    if(!value?.command||typeof value.command!=='string'||Object.keys(value).some(k=>!['command','transport','args','cwd'].includes(k))||
      ![undefined,'stdio'].includes(value.transport)||value.cwd!==undefined&&typeof value.cwd!=='string'||value.args!==undefined&&(!Array.isArray(value.args)||value.args.some(a=>typeof a!=='string'||/[\r\n]/.test(a))))
      throw Error('仅支持服务地址，或含 command、args、cwd 的本地配置。');
    if(!/^(?:[a-z]:[\\/]|\/)/i.test(value.command))throw Error('请使用本地程序的绝对路径。');
    const file=value.command.split(/[\\/]/).pop();
    return {label:key||file.replace(/\.[^.]*$/,''),source:file,config:{transport:'stdio',command:value.command,args:value.args||[],cwd:value.cwd||''}};
  }
  function updateService(form,reset=false){
    const el=form.elements,save=form.querySelector('[type=submit]'),status=form.querySelector('[role=status]');
    save.disabled=true;status.textContent='';form.querySelectorAll('[data-mcp-folder],[data-mcp-local]').forEach(e=>e.hidden=true);
    try{
      const entry=parseService(el.entry.value);if(!entry)return;
      const {config,label,source}=entry,local=config.transport==='stdio';
      form.querySelectorAll('[data-mcp-folder],[data-mcp-local]').forEach(e=>e.hidden=!local);
      if(reset){
        const base=label.replace(/[^A-Za-z0-9_-]+/g,'-').replace(/^[^A-Za-z]+/,'').slice(0,55)||'mcp';
        let name=base,n=1;while(v.data.extensions.some(e=>e.name===name&&e.id!==v.edit.row?.id))name=base+'-'+(++n);
        if(!v.edit.row){el.namedItem('name').value=name;el.source.value=source;}
        el.cwd.value=config.cwd||'';el.args.value=(config.args||[]).join('\n');
      }
      const name=el.namedItem('name').value.trim(),origin=el.source.value.trim();
      if(!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(name)||!origin)throw Error('请检查名称与来源。名称以字母开头，可含数字、下划线或连字符。');
      if(local){
        if(!el.cwd.value.trim())throw Error('请选择此服务使用的项目目录。');
        config.cwd=el.cwd.value.trim();
        config.args=el.args.value===(entry.config.args||[]).join('\n')?entry.config.args:el.args.value.split('\n').filter(Boolean);
      }
      status.textContent=local?name+' · '+config.command+' · '+config.args.length+' 个参数\n工作目录 · '+config.cwd:name+' · '+config.url;
      save.disabled=false;
      return {name,source:origin,config};
    }catch(error){status.textContent=error instanceof SyntaxError?'请检查服务地址或 JSON 格式。':error.message;}
  }
  function mcp(){
    const detail=catalogDetail('mcp');
    if(v.edit)return catalogBack('mcp')+mcpEditor();
    if(detail===null)return catalogBack('mcp')+empty('此条配置已不存在。');
    if(!detail)return catalogPage('mcp',btn('添加 MCP 连接','new-mcp','','class="primary"'))+
      `<div class="ex-footnote"><a href="#extensions/native/mcp">查看伙伴自带 MCP</a></div>`;
    if(['GITHUB_READ','WORKSPACE_CONTROL'].includes(detail.kind)){
      const github=detail.kind==='GITHUB_READ';
      const rows=(v.data.githubReleases||[]).map(r=>{
        const matches=(v.data.githubConnections||[]).filter(c=>c.release_id===r.id&&c.partner_id===r.component_id);
        const summary=matches.map(c=>{
          const reads=(detail.reads||[]).filter(x=>x.release===r.id&&x.connection_id===c.id&&x.revision===String(c.revision));
          const state=reads.map(x=>stamp(x.at)+' · '+(x.method==='native'?'原生 GitHub 已读取文件，范围依原授权':
            '匿名公开读取 · '+(x.error||x.repository+'/'+x.path+' · '+x.sha+(x.truncated?' · 分段读取':''))));
          return note((c.route==='account'?'账号':'API')+(c.available?'':' · 当前连接不可用')+' · '+(state.join(' / ')||'文件读取未验证'));
        }).join('');
        return `<li><strong>${h(providers[r.component_id]||r.component_id)} · ${h(r.version)}</strong>${summary||note(r.state==='DISABLED'?'工作端已停用':'未选用此版本，文件读取未验证')}</li>`;
      }).join('');
      return `${catalogBack('mcp')}<article class="ex-card"><div class="ex-card-title"><h2>${h(detail.name)}</h2>${status(detail.enabled)}</div>
        ${note(detail.description)}${note(github?'支持的工作回合可通过 GitHub 官方 API 匿名只读。检索词、仓库与文件路径会发送给 GitHub。原生插件的授权由对应工作端管理。':'启用后，伙伴可提出应用操作。实际变更须核对对象与权限。')}
        <div class="ex-actions">${btn(detail.enabled?'停用':'启用','toggle-mcp',detail.id)}<a href="#extensions/native">查看工作端能力</a></div>
        ${github?'<h3>各工作端的文件读取记录</h3>'+(rows?'<ul>'+rows+'</ul>':note('尚无已核实的文件读取记录。')):''}</article>`;
    }
    if(detail.kind==='WORKSPACE_COLLABORATION')return `${catalogBack('mcp')}<article class="ex-card">
      <div class="ex-card-title"><h2>${h(detail.name)}</h2>${status(detail.enabled)}</div>
      ${note('在 Work 的「协作分工」确认固定流程、负责人带队或主持人—专家。Workdesk 保存角色、权限、交付及前置交接，再交给绑定的官方工作端。')}
      <div class="ex-actions"><a href="#workspace">打开协作工作台</a>${btn(detail.enabled?'停用':'启用','toggle-mcp',detail.id)}</div>
      </article>`;
    return `${catalogBack('mcp')}<div class="ex-detail">${[detail].map(e=>{
      const pending=checking(e),tools=v.data.checked_tools[e.id],checked=Array.isArray(tools);
      const available=checked&&tools.length>0&&!pending;
      return `<article class="ex-card"><div class="ex-card-title"><h2>${h(e.name)}</h2>${status(e.enabled)}</div>${note(e.source)}<p class="ex-endpoint">${h(e.config.url||e.config.command)}</p><div class="ex-tags"><span>${e.config.transport==='http'?'HTTP':'本地 stdio'}</span><span>${pending?'正在检查':!checked?'尚未检查':available?tools.length+' 个工具 · 检查通过':'暂无可调用工具'}</span></div><div class="ex-actions">${btn(e.enabled?'停用':'启用','toggle-mcp',e.id)}${btn('编辑','edit-mcp',e.id)}${e.enabled&&!pending?btn('连接检查','check-mcp',e.id):''}${btn('移除','remove-mcp',e.id)}</div>${available?`<details><summary>${e.enabled?'工具目录 / 调用一次':'工具目录'}</summary>${tools.map(t=>`<div class="ex-tool"><h3>${h(t.title||t.name)}</h3><code>${h(t.name)}</code><p>${h(t.description||'未提供说明')}</p><details><summary>参数格式</summary>${raw(t.inputSchema||{})}</details></div>`).join('')}${e.enabled?`<form data-ex-call="${h(e.id)}"><label class="ex-field"><span>工具</span><select name="tool" aria-label="工具">${options(tools.map(t=>[t.name,t.name]),tools[0].name)}</select></label><label class="ex-field"><span>使用任务</span><select name="context">${options([['','单独手动调用'],...v.data.contexts.map(c=>[c.attempt_id,c.task_id+' / '+c.attempt_id])],'')}</select></label>${text('调用参数（JSON 对象）','arguments','{}',3)}<button type="submit">调用一次</button></form>`:''}</details>`:''}<details><summary>连接、依赖与权限</summary>${raw({config:e.config,dependencies:e.dependencies,permissions:e.permissions,bundle:e.bundle})}</details>${versionHistory(e,'mcp')}</article>`;
    }).join('')||empty('暂无 MCP 服务。')}</div><details><summary>官方伙伴支持的任务 MCP 路由</summary>${raw(v.data.partner_releases.map(r=>({partner:r.partner_id,version:r.version,mcp:r.mcp||null})))}</details><div class="ex-footnote">本地服务使用当前系统账号权限。手动调用只发送填写的参数。</div>`;
  }
  const providers={codex:'ChatGPT',deepseek:'DeepSeek',claude:'Claude',qwen:'Qwen',grok:'Grok',gemini:'Gemini',kimi:'Kimi',glm:'GLM'};
  const loadStates={FROZEN:'等待工作端加载',NATIVE_INPUT_ACCEPTED:'已接收配置',NATIVE_OBSERVED:'已返回能力目录',FAILED:'失败',SUCCEEDED:'成功',UNKNOWN:'待核对',RUNNING:'运行中',QUEUED:'排队中',STOP_REQUESTED:'正在停止',STOPPED:'已停止',CANCELLED:'已取消'};
  const mcpHistory=()=>location.hash==='#extensions/records/mcp';
  const recordView=()=>viewState(mcpHistory()?'records/mcp':'records');
  function historyIssue(r,mcp,expanded=false){
    if(r.state!=='FAILED')return '';
    const line=String(r.error||'').trim().split(/\r?\n/,1)[0];
    const chars=Array.from(line);
    const reason=chars.length>52?chars.slice(0,52).join('')+'…':line;
    const connection=mcp&&v.data.extensions?.some(e=>e.id===r.extension.id);
    const action=connection?'#extensions/mcp/view/'+encodeURIComponent(r.extension.id):
      !expanded&&r.task_id?'#work/task/'+encodeURIComponent(r.task_id):'';
    return '<div class="ex-issue"><span>'+h((expanded?r.error:reason)||'未收到失败原因')+'</span>'+
      (action?'<a href="'+h(action)+'">'+(connection?'查看连接':'打开工作')+'</a>':'')+'</div>';
  }
  function historyRows(){
    const mcp=mcpHistory(),rows=mcp?(v.data.filteredRuns||v.data.runs):v.data.scenes.loads;
    const q=recordView().query.trim().toLocaleLowerCase();
    const parts=rows.map(r=>{
      const title=mcp?r.extension.name:r.preset.name,
        label=mcp?(r.operation==='call'?r.tool||'调用工具':'连接检查'):providers[r.provider]||r.provider;
      const source=v.data.display_sources?.[r.task_id]||r;
      const context=[source.project_name,source.chat_title].filter(Boolean).join(' · ');
      if(q&&![title,label,context,r.task_id,loadStates[r.state]].some(s=>String(s||'').toLocaleLowerCase().includes(q)))return '';
      const tone=r.state==='FAILED'?'error':['SUCCEEDED','NATIVE_OBSERVED'].includes(r.state)?'ok':r.state==='FROZEN'?'waiting':'pending';
      return `<article class="ex-entry">
        <details data-history-id="${h(r.id)}">
          <summary><span class="ex-item"><strong>${h(title)}</strong><small>${h(label)}</small></span>
            <span class="ex-state" data-tone="${tone}">${h(loadStates[r.state]||'状态待核对')}</span>
            <time>${h(stamp(r.updated||r.finished||r.at||r.created))}</time></summary>
          <div class="ex-history-content">
            ${r.state==='FAILED'?historyIssue(r,mcp,true):r.error?`<p class="ex-error">${h(r.error)}</p>`:''}
            ${context?`<p>${h(context)}</p>`:''}
            ${!mcp?note('配置包含 '+r.skills.length+' 项技能和 '+r.mcp.length+' 个 MCP 服务'):''}
            ${r.task_id?`<div class="ex-actions"><a href="#work/task/${encodeURIComponent(r.task_id)}">打开工作</a><a href="#control/task/${encodeURIComponent(r.task_id)}">查看运行事件</a></div>`:''}
            <details><summary>${mcp?'查看输入、工具和结果':'查看实际回执'}</summary>${raw(r)}</details>
          </div>
        </details>
        ${historyIssue(r,mcp)}
        ${mcp&&activeRun(r)?btn('停止','stop',r.id):''}
      </article>`;
    }).join('');
    return parts?`<div class="ex-log-list">${parts}</div>`:empty(q||mcp&&v.taskFilter?'没有匹配的记录。':mcp?'尚无 MCP 检查或调用记录。':'尚无场景加载记录。');
  }
  function failureCount(){
    const count=(v.data.runs||[]).filter(r=>r.state==='FAILED').length;
    return count?'近期 '+count+' 次失败':'';
  }
  function records(){
    const mcp=mcpHistory();
    return `<section class="ex-history">
      <header><nav aria-label="记录分类">
        <a href="#extensions/records" ${!mcp?'aria-current="page"':''}>场景加载</a>
        <a href="#extensions/records/mcp" ${mcp?'aria-current="page"':''}>MCP 检查与调用<small data-history-failures>${failureCount()}</small></a>
      </nav>${btn('刷新','refresh')}</header>
      <div class="ex-log-controls">
        <label class="ex-catalog-search"><input type="search" aria-label="搜索加载与操作记录" placeholder="搜索名称、项目或聊天" data-history-search value="${h(recordView().query)}"></label>
        ${mcp?`<details ${v.taskFilter?'open':''}><summary>按任务编号查询</summary><form id="ex-filter">${input('任务编号','task',recordView().task??v.taskFilter)}
          <button type="submit">查询</button>${v.taskFilter?btn('显示最近记录','clear-filter'):''}</form></details>`:''}
      </div>
      <div data-history-results>${historyRows()}</div>
    </section>`;
  }
  function showRecord(id){
    const row=[...$('#main').querySelectorAll('[data-ext-record]')].find(node=>node.dataset.extRecord===id);
    const details=row?.querySelector('details');
    if(details)details.open=true;
    row?.scrollIntoView({block:'nearest'});
  }
  // Editing controls are uncontrolled. A failed command must not rebuild them from the last saved version.
  function showError(message){
    v.error=message;
    const alert=$('[data-guide-alert]')||$('[data-ex-alert]');
    if(!alert)return;
    alert.textContent=message;alert.hidden=!message;
    if(message)alert.scrollIntoView({block:'nearest'});
  }
  function remember(){
    const page=$('.ex-page'),key=page?.dataset.view;
    if(!key)return;
    const view=viewState(key);
    view.scroll=$('#main').scrollTop;
    if(view.host)return; // React keeps the form draft, selection and expanded sections.
    view.open=new Set([...page.querySelectorAll('details[open]')].filter(el=>!el.closest('dialog')).map(detailKey));
    const task=page.querySelector('#ex-filter [name=task]');
    if(task)view.task=task.value;
  }
  function detailKey(el){
    const row=el.closest('[data-history-id]');
    const group=el.closest('.ex-native-group');
    if(group)return group.querySelector('h3').textContent+'/'+el.querySelector('summary')?.textContent;
    return row?row.dataset.historyId+(row===el?'/row':'/receipt'):el.querySelector('summary')?.textContent;
  }
  function mountPanel(slot,view){
    // Keep the two editor roots only for this visit to the extensions library.
    const host=view.host??=document.createElement('div');
    slot.append(host);
    if(slot.dataset.exPanel==='tools')window.WorkdeskReact.extensionTools(host);
    else window.WorkdeskReact.extensionSharing(host,{catalog:v.data,refresh:()=>{
      catalogUntil=0;
      if(slot.isConnected&&location.hash==='#extensions/scenes/sharing'){remember();void render();}
    }});
  }
  function draw(placeholder=''){
    if(!location.hash.startsWith('#extensions'))return;
    releaseGuide();
    const category=tab();
    if(category==='records')v.recordTab=mcpHistory()?'records/mcp':'records';
    const key=category==='records'?v.recordTab:location.hash==='#extensions/scenes/sharing'?'scenes/sharing':category;
    const view=viewState(key);
    v.actions='';
    const body=placeholder||(category==='native'?nativePage():category==='scenes'?scenes():
      category==='tools'?'<div data-ex-panel="tools"></div>':category==='skills'?bundles('skill'):
      category==='plugins'?bundles('plugin'):category==='mcp'?mcp():records());
    const catalog=!placeholder&&(category==='native'||!!v.actions);
    const preserve=!placeholder&&(catalog||category==='records'||key==='tools'||key==='scenes/sharing');
    const search=catalog?`<label class="ex-catalog-search">${icon('search')}<input type="search" data-ex-search aria-label="搜索${tabs[category]}" placeholder="搜索${tabs[category]}" value="${h(view.query)}"></label>`:'';
    const tabsHtml=Object.entries(tabs).map(([id,name])=>`<a href="#extensions/${id==='records'?v.recordTab:id}" aria-current="${id===category?'page':'false'}">${name}</a>`).join('');
    const focusTab=document.activeElement?.closest('.ex-tabs');
    $('#main').innerHTML=`<div class="ex-page" data-category="${h(category)}" data-view="${preserve?h(key):''}"><div class="ex-heading"><h1 class="ex-page-title">插件与 Skills</h1>${catalog?btn('刷新','refresh')+v.actions:''}</div>
      <div class="ex-banner"><nav class="ex-tabs" aria-label="能力管理">${tabsHtml}</nav>${search}</div>
      <p class="ex-error" data-ex-alert role="alert" ${v.error?'':'hidden'}>${h(v.error)}</p>${body}</div>`;
    if(focusTab)$('.ex-tabs [aria-current="page"]')?.focus({preventScroll:true});
    if(preserve){
      const slot=$('[data-ex-panel]');
      if(slot)mountPanel(slot,view);
      else if(view.open)for(const el of $('#main').querySelectorAll('details'))el.open=view.open.has(detailKey(el));
      $('#main').scrollTop=view.scroll||0;
      const dialog=$('dialog.ex-guide');
      if(dialog){void openGuide(dialog);return;}
      const target=view.focus&&[...$('#main').querySelectorAll('[data-ext-record]')].find(n=>n.dataset.extRecord===view.focus);
      if(target){target.querySelector('a')?.focus({preventScroll:true});view.focus='';}
      if(category==='native'&&!native.loading&&location.hash.endsWith('/mcp'))$('#ex-native-routes')?.focus();
    }
  }
  function applyEditorLink(data, route){
    const [,category,action,encodedId]=route.split('/');
    const type={skills:'skill',plugins:'plugin',mcp:'mcp',scenes:'scene'}[category];
    if(!type||!['add','edit'].includes(action))return;
    let identity;
    try{identity=decodeURIComponent(encodedId||'');}catch{identity='';}
    const entries=type==='scene'?data.scenes.presets:type==='mcp'?data.extensions:data.capabilities.filter(entry=>entry.kind===type);
    const row=entries.find(entry=>entry.id===identity);
    const next='#extensions/'+category;
    history.replaceState(history.state,'',next);
    v.route=next;
    if(action==='add'){
      if(type==='scene'&&encodedId&&!data.scenes.categories.some(scene=>scene.id===identity)){
        v.error='未找到所选场景，请返回设置重新选择。';return;
      }
      v.edit={type,row:null,scene:identity};return;
    }
    if(!row){v.error='此条设置已不存在，请重新选择。';return;}
    v.edit={type,row};v.path=row.source_path||'';
  }
  async function render(poll=false){
    if(!location.hash.startsWith('#extensions'))return;
    clearTimeout(v.timer);
    currentRead?.abort();
    const seq=++v.seq, route=location.hash;
    const changed=v.route!==route,github=route==='#extensions/mcp/view/builtin-github';
    if(changed){
      remember();
      ++visit;v.route=route;v.edit=null;v.path='';v.error='';
      $('#main').scrollTop=0;
      if(tab()==='native')return loadNative();
      if(tab()==='tools')return draw();
      // These tabs and their detail views share a single versioned catalogue.
      // Editors, records, explicit refresh and commands always read afresh.
      if(!github&&v.data&&!v.busy&&performance.now()<catalogUntil&&tab()!=='records'&&(tab()!=='skills'||v.data.user_skills)&&!['edit','add'].includes(route.split('/')[2])){
        draw();return;
      }
      draw('<div class="loading" role="status">正在读取扩展…</div>');
    }else if(tab()==='tools')return draw();
    currentRead=new AbortController();
    const options={signal:currentRead.signal},filter=tab()==='records'&&mcpHistory()&&v.taskFilter;
    try{
      const catalog=github?'extensions?view=github':tab()==='records'?'extensions?view=history':tab()==='skills'?'extensions?view=skills':'extensions';
      const [data,filtered,versions,connections,personal]=await Promise.all([call(catalog,options),
        filter?call('extensions?view=history&task_id='+encodeURIComponent(filter),options):null,
        github?api('v2/components',options):null,github?call('workspace-chats?scope=options',options):null,
        tab()==='skills'?api('personal-skills',options).catch(()=>null):null]);
      if(personal)data.user_skills=personal;
      if(github){
        data.githubReleases=versions.components.filter(r=>['AVAILABLE','DISABLED'].includes(r.state)&&versions.partners.some(p=>p.id===r.component_id));
        data.githubConnections=connections.connections.connections.map(({id,revision,release_id,partner_id,available,route})=>({id,revision,release_id,partner_id,available,route}));
      }
      if(seq!==v.seq||route!==location.hash||!route.startsWith('#extensions'))return;
      if(poll&&(v.edit||v.busy))return;
      if(filtered){
        data.filteredRuns=filtered.runs;
        data.display_sources={...data.display_sources,...filtered.display_sources};
      }
      const unchanged=poll&&v.data&&JSON.stringify([data.scenes.loads,data.filteredRuns,data.runs,data.display_sources])===
        JSON.stringify([v.data.scenes.loads,v.data.filteredRuns,v.data.runs,v.data.display_sources]);
      v.data=data;
      // Returning from records before the next poll must not freeze an
      // unfinished check in the five-second catalogue cache.
      const pending=data.runs.some(pendingCheck);
      catalogUntil=pending?0:performance.now()+5000;
      applyEditorLink(data,route);
      if(!unchanged){
        const input=poll&&$('#ex-filter [name=task]'),focused=input&&input===document.activeElement;
        const start=focused&&input.selectionStart,end=focused&&input.selectionEnd;
        if(poll&&tab()==='records'&&$('[data-history-results]')){
          const results=$('[data-history-results]');
          const expanded=new Map([...results.querySelectorAll('[data-history-id][open]')].map(d=>[d.dataset.historyId,!!d.querySelector('details[open]')]));
          $('[data-history-failures]').textContent=failureCount();
          results.innerHTML=historyRows();
          for(const d of results.querySelectorAll('[data-history-id]')){
            if(expanded.has(d.dataset.historyId)){d.open=true;d.querySelector('details').open=expanded.get(d.dataset.historyId);}
          }
        }else if(poll&&tab()==='mcp'&&$('[data-ex-results]'))$('[data-ex-results]').innerHTML=catalogResults('mcp');
        else draw();
        if(input){
          const replacement=$('#ex-filter [name=task]');
          replacement.value=input.value;
          if(focused){replacement.focus({preventScroll:true});replacement.setSelectionRange(start,end);}
        }
      }
      const detail=tab()==='mcp'&&catalogDetail('mcp');
      if(tab()==='records'&&(data.filteredRuns||data.runs).some(activeRun)||
          tab()==='mcp'&&pending&&(detail===undefined||detail&&checking(detail))){
        v.timer=setTimeout(()=>{if(route===location.hash&&seq===v.seq&&!v.edit&&!v.busy)void render(true);},1000);
      }
    }catch(e){
      if(seq!==v.seq||location.hash!==route)return;
      if(!changed&&$('.ex-page[data-view]:not([data-view=""])'))showError('刷新失败，已保留上次结果。'+e.message);
      else draw(`<div class="ex-empty" role="alert">${h(e.message)} ${btn('重试','refresh')}</div>`);
    }
  }
  async function command(kind,payload,confirm){
    if(v.busy)return;remember();v.busy=true;showError('');
    const origin=location.hash,entry=visit,form=$('.ex-editor form');
    if(form)form.inert=true;
    try{
      if(confirm&&!await window.WorkdeskDialogs.confirm({title:'确认操作',message:confirm,details:JSON.stringify(payload,null,2)}))return;
      if(origin!==location.hash||entry!==visit)return;
      const id=crypto.randomUUID();
      catalogUntil=0;
      const result=await call('command',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id,kind,payload})});
      if(origin!==location.hash||entry!==visit)return;
      v.edit=null;v.path='';
      if(kind==='extension.run')return result; // The caller opens the live records tab.
      const category=tab();
      if(kind.endsWith('.remove')&&origin.includes('/view/')){
        v.route='#extensions/'+category;
        history.replaceState(history.state,'',v.route);
      }
      await render();
      if(entry!==visit)return;
      const imported=kind==='capability.import'?result.receipt?.capability?.id:
        kind==='extension.save'&&!payload.id?result.receipt?.extension?.id:undefined;
      if(imported&&location.hash==='#extensions/'+category){
        const index=matching(category).findIndex(({row})=>row.id===imported);
        if(index>=0){
          Object.assign(viewState(category),{query:'',group:'',page:1+Math.floor(index/pageSize)});
          draw();showRecord(imported);
        }
      }
      return result;
    }catch(e){
      if(origin===location.hash&&entry===visit){
        showError(e.message+' '+(form?'已保留输入。':'')+'未自动重发，可到运行与控制查看回执。');
      }
      return false;
    }finally{v.busy=false;if(form?.isConnected)form.inert=false;}
  }
  document.addEventListener('change',event=>{
    const key=event.target.dataset?.exNative;
    if(!['partner','id'].includes(key)||tab()!=='native')return;
    native[key]=event.target.value;
    if(key==='partner')native.id='';
    Object.assign(viewState('native'),{page:1,scroll:0,open:new Set()});
    void loadNative().then(()=>$('[data-ex-native="'+key+'"]')?.focus({preventScroll:true}));
  });
  function updateCatalog(){
    const results=$('[data-ex-results]');
    if(results)results.innerHTML=catalogResults(tab());
    return results;
  }
  document.addEventListener('input',event=>{
    if(!event.target.matches?.('[data-ex-search]')||!location.hash.startsWith('#extensions'))return;
    Object.assign(viewState(tab()),{query:event.target.value,page:1});
    updateCatalog();
  });
  document.addEventListener('input',event=>{
    if(!event.target.matches('[data-history-search]')||tab()!=='records')return;
    recordView().query=event.target.value;
    $('[data-history-results]').innerHTML=historyRows();
  });
  document.addEventListener('click',async event=>{
    const record=event.target.closest('.ex-catalog-card a');
    if(record)viewState(tab()).focus=record.closest('li').dataset.extRecord;
    if(v.edit?.type==='scene'&&location.hash.startsWith('#extensions/scenes')){
      const link=event.target.closest('.ex-tabs a');
      const cancel=event.target.closest('[data-ext="cancel"]');
      if((link||cancel)&&event.button===0&&!event.ctrlKey&&!event.metaKey&&!event.shiftKey&&!event.altKey){
        event.preventDefault();
        if(v.busy||link?.hash===location.hash)return;
        const edit=v.edit;
        if(edit.dirty&&!await window.WorkdeskDialogs.confirm({title:'放弃未保存的预设修改？',message:'继续后将丢失本次填写的内容。',confirmLabel:'放弃修改'}))return;
        if(v.edit!==edit)return;
        if(link){location.hash=link.hash;return;}
      }
    }
    const el=event.target.closest('[data-ext]');if(!el||v.busy||!location.hash.startsWith('#extensions'))return;event.preventDefault();const action=el.dataset.ext,id=el.dataset.id;
    if(action==='close-guide'){location.hash='#extensions/'+tab();return;}
    if(action==='uninstall-personal'||action==='restore-personal')return personalChange(el,action==='restore-personal');
    if(action==='filter'){
      Object.assign(viewState(tab()),{group:id,page:1,scroll:0});
      updateCatalog()?.querySelector('[aria-pressed="true"]')?.focus();
      return;
    }
    if(action==='catalog-page'){
      viewState(tab()).page=Number(id);
      updateCatalog()?.querySelector('.ex-catalog-card a,.ex-native-group summary')?.focus();
      return;
    }
    if(action==='clear-filter'){recordView().task=v.taskFilter='';return render();}
    if(action==='refresh'){remember();showError('');return tab()==='native'?loadNative(true):render();}
    if(action==='cancel'){v.edit=null;v.path='';v.error='';return draw();}
    if(action.startsWith('new-')){remember();v.edit={type:action.slice(4),row:null};v.path='';v.error='';return draw();}
    if(action==='pick-program'||action==='pick-mcp-folder'){
      const form=el.closest('form'),program=action==='pick-program';
      v.busy=true;el.disabled=true;
      try{
        const r=await api(program?'pick-mcp-program':'pick-directory',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
        if(form.isConnected&&r.path){
          form.elements[program?'entry':'cwd'].value=r.path;
          updateService(form,program);
        }
      }catch(e){toast(e.message);}finally{v.busy=false;if(el.isConnected)el.disabled=false;}
      return;
    }
    if(action==='pick-folder'){const origin=location.hash;v.busy=true;el.disabled=true;try{const r=await api('pick-directory',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});if(origin===location.hash&&v.edit&&r.path){v.path=r.path;$('[name=path]').value=r.path;}}catch(e){toast(e.message);}finally{v.busy=false;if(el.isConnected)el.disabled=false;}return;}
    if(action==='stop')return command('extension.stop',{run_id:id});
    const row=v.data.scenes.presets.find(p=>p.id===id)||caps().find(c=>c.id===id)||v.data.extensions.find(c=>c.id===id)||(v.data.builtin_extensions||[]).find(c=>c.id===id);if(!row)return;const version={id,revision:row.revision};
    if(row.kind==='WORKSPACE_COLLABORATION'&&action==='toggle-mcp')return command('workspace-collaboration.enable',{revision:row.revision,enabled:!row.enabled});
    if(row.config?.transport==='builtin'&&action==='toggle-mcp')return command('workspace-extension.enable',{...version,enabled:!row.enabled});
    if(action.startsWith('restore-'))return command(action==='restore-bundle'?'capability.restore':'extension.restore',{...version,target_revision:el.dataset.revision},'按所选历史版本恢复，并重新确认启用。');
    if(action.startsWith('edit-')){v.edit={type:action.slice(5),row};v.path=row.source_path||'';return draw();}
    if(action==='default-scene')return command('scene.default',version);
    if(action.startsWith('toggle-'))return command(action==='toggle-scene'?'scene.enable':action==='toggle-bundle'?'capability.enable':'extension.enable',{...version,enabled:!row.enabled});
    if(action==='remove-bundle'){
      const route=location.hash,entry=visit;
      const ok=await window.WorkdeskDialogs.confirm({title:'从本库移除「'+row.name+'」？',
        message:'移除后新任务无法再从本库选用它。原文件夹、个人安装和已有任务使用的版本会保留。',confirmLabel:'从本库移除',tone:'danger'});
      if(ok&&entry===visit&&route===location.hash&&el.isConnected)return command('capability.remove',version);
      return;
    }
    if(action==='remove-scene'||action==='remove-mcp')return command(action==='remove-scene'?'scene.remove':'extension.remove',version,'从列表移除；已有工作版本、历史记录和原文件保留。');
    if(action==='register-server')return command('extension.save',{name:(row.name+'-'+el.dataset.server).slice(0,64),source:row.source,config:row.servers[el.dataset.server],bundle:{id:row.id,revision:row.revision,server:el.dataset.server}});
    if(action==='check-mcp'){if(await command('extension.run',{...version,operation:'check'},'连接此服务并读取工具目录；不调用工具、不发送模型请求。'))location.hash='#extensions/records/mcp';}
  });
  document.addEventListener('input',e=>{
    const form=e.target.form;
    if(form?.id==='ex-scene-form'&&v.edit?.type==='scene'){
      v.edit.dirty=true;
      if(e.target.name==='scene')form.querySelector('.ex-destination').textContent='保存到「'+e.target.selectedOptions[0].textContent+'」';
      if(Object.hasOwn(sceneLimits,e.target.name))checkSceneField(e.target);
    }
    if(form?.id==='ex-mcp-form')updateService(form,e.target.name==='entry');
  });
  document.addEventListener('submit',async event=>{
    const form=event.target;if(!form.id?.startsWith('ex-')&&!form.dataset?.exCall)return;event.preventDefault();if(v.busy)return;
    try{const f=new FormData(form),old=v.edit?.row,version=old?{id:old.id,revision:old.revision}:{};
      if(form.id==='ex-filter'){remember();recordView().task=v.taskFilter=String(f.get('task')||'').trim();return render();}
      if(form.id==='ex-scene-form'){
        for(const name of Object.keys(sceneLimits)){
          const field=form.elements.namedItem(name);
          if(!checkSceneField(field)){field.reportValidity();return;}
        }
        const capabilities=f.getAll('capabilities'),extensions=f.getAll('extensions');
        if(capabilities.length>30||extensions.length>30){
          showError('插件和技能合计最多 30 项，MCP 连接最多 30 项。');return;
        }
        return command('scene.save',{...version,name:f.get('name'),scene:f.get('scene'),prompt:f.get('prompt'),output:f.get('output'),capabilities,extensions});
      }
      if(form.id==='ex-bundle-form')return command('capability.import',{...version,kind:form.dataset.kind,path:f.get('path'),source:f.get('source')});
      if(form.id==='ex-mcp-form'){
        const data=updateService(form);if(!data)return;
        return command('extension.save',{...version,...data});
      }
      const e=v.data.extensions.find(e=>e.id===form.dataset.exCall);
      if(!e?.enabled||checking(e)||!v.data.checked_tools[e.id]?.some(tool=>tool.name===f.get('tool'))){
        showError('当前没有可用的所选工具，请重新检查连接。');return;
      }
      const payload={id:e.id,revision:e.revision,operation:'call',tool:f.get('tool'),arguments:JSON.parse(f.get('arguments'))};
      const context=v.data.contexts.find(c=>c.attempt_id===f.get('context'));
      if(context){
        const origin=location.hash,grant=await command('extension.authorize',{...context,...payload,confirm:true},'确认所列任务、服务版本、工具和准确参数，允许执行一次。');
        if(!grant||location.hash!==origin)return;
        payload.authorization_id=grant.receipt.authorization_id;
      }
      if(await command('extension.run',payload,context?null:'只发送填写的准确参数，调用此工具一次。'))location.hash='#extensions/records/mcp';
    }catch(e){showError(e.message);}
  });
  window.addEventListener('hashchange',()=>{v.edit=null;v.path='';v.error='';});
  window.WorkdeskModules.onLeave('extensions',()=>{
    releaseGuide();
    for(const view of v.catalogs.values())if(view.host)window.WorkdeskReact.release(view.host);
    native.cache.clear();native.partners=[];native.releases=[];v.catalogs.clear();v.recordTab='records';v.taskFilter='';
    clearTimeout(v.timer);currentRead?.abort();++v.seq;++visit;v.route=null;v.data=null;v.edit=null;v.path='';v.error='';
  });
  window.WorkdeskExtensions={render};
})();
