/* Versioned scene/extension management; reads and saves never dispatch models. */
(() => {
  'use strict';
  const $=window.WorkdeskModules.dom('extensions'),h=esc;
  const v={data:null,edit:null,busy:false,timer:null,seq:0,path:'',error:'',taskFilter:'',searchRecords:'',catalogs:new Map()};
  let currentRead,visit=0,catalogUntil=0;
  const call=(route,options)=>api('v1/'+route,options),tab=()=>location.hash.split('/')[1]||'plugins';
  const tabs={plugins:'插件',skills:'技能',mcp:'MCP 连接',scenes:'提示词与预设',records:'加载与操作记录'};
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
    const rows=category==='mcp'?[...(v.data.builtin_extensions||[]),...v.data.extensions]:caps().filter(row=>row.kind===(category==='skills'?'skill':'plugin'));
    const description=row=>row.kind==='WORKSPACE_COLLABORATION'?'内置 MCP · 绑定分工、执行权限和交接顺序':category==='mcp'?
      [row.config.transport==='http'?'HTTP':'本地 stdio',checking(row)?'正在检查':Array.isArray(v.data.checked_tools[row.id])?(v.data.checked_tools[row.id].length?'已检查':'暂无可调用工具'):'未检查',row.source].filter(Boolean).join(' · '):
      row.skills[0]?.description||row.source;
    const searchable=query.trim().toLocaleLowerCase();
    const importedAt=row=>versions.get(row.id)??row.updated??0;
    return rows.filter(row=>(row.name+' '+description(row)).toLocaleLowerCase().includes(searchable))
      .sort((a,b)=>importedAt(a)-importedAt(b)).map(row=>({row,description:description(row)}));
  }
  function viewState(category){
    if(!v.catalogs.has(category))v.catalogs.set(category,{query:'',page:1});
    return v.catalogs.get(category);
  }
  function userSkills(query){
    const catalog=v.data.user_skills,term=query.trim().toLocaleLowerCase();
    const names=(catalog?.names||[]).filter(name=>name.toLocaleLowerCase().includes(term));
    const local=new Set(caps().flatMap(row=>row.skills.map(skill=>skill.name.toLocaleLowerCase())));
    return `<section class="ex-user-skills" aria-label="本机用户技能">
      <div class="ex-card-title"><h3>本机用户技能 · 只读（${names.length}）</h3>${btn('刷新','refresh')}</div>
      ${names.length?`<ul>${names.map(name=>`<li><strong>${h(name)}</strong><small>${local.has(name.toLocaleLowerCase())?'本库另有同名技能':'本库无同名技能'}</small></li>`).join('')}</ul>`:''}
      ${note('仅查看 ~/.agents/skills 下含 SKILL.md 的文件夹。'+(names.length?'来源仓库、版本和本轮可用性尚未核实。':
        catalog?.complete?(term?'没有匹配的用户技能。':'未发现用户技能。'):''))}
      ${catalog?.complete?'':`<p class="ex-warning">未能完整核对用户目录。仅检查前 128 项，跳过链接和无法访问的文件。</p>`}
    </section>`;
  }
  function catalogResults(category){
    const view=viewState(category),entries=matching(category,view.query);
    const pages=Math.max(1,Math.ceil(entries.length/pageSize));
    view.page=Math.max(1,Math.min(pages,view.page));
    const rows=entries.slice((view.page-1)*pageSize,view.page*pageSize);
    const glyph=category==='mcp'?'link':category==='skills'?'document':'plug';
    return (category==='skills'?userSkills(view.query)+'<h3>本库已导入</h3>':'')+
      `<p class="ex-catalog-count" role="status">${view.query.trim()?'找到':'共'} ${entries.length} 项</p>${rows.length?`<ul class="ex-catalog-grid">${rows.map(({row,description})=>
      `<li class="ex-catalog-card" data-ext-record="${h(row.id)}">
        <a href="#extensions/${category}/view/${encodeURIComponent(row.id)}" aria-label="${h(row.name)}"><span class="ex-catalog-icon">${icon(glyph)}</span>
        <span><strong>${h(row.name)}</strong><small title="${h(description)}">${h(description)}</small></span></a>
        <button class="ex-catalog-switch" type="button" role="switch" aria-checked="${row.enabled}" aria-label="启用 ${h(row.name)}"
          data-ext="${category==='mcp'?'toggle-mcp':'toggle-bundle'}" data-id="${h(row.id)}"></button></li>`).join('')}</ul>`:
       empty(view.query.trim()?'没有匹配的条目。':category==='skills'?'本库尚未导入独立技能。':'暂无'+tabs[category]+'。')}`
      +(pages>1?`<nav class="ex-catalog-pages" aria-label="扩展列表分页"><span>第 ${view.page} / ${pages} 页</span>
        ${btn('上一页','catalog-page',view.page-1,view.page===1?'disabled':'')}${btn('下一页','catalog-page',view.page+1,view.page===pages?'disabled':'')}</nav>`:'');
  }
  function catalogPage(category, action){
    const view=viewState(category),label=tabs[category];
    return `<div class="ex-catalog-tools"><h2>${label}</h2><div class="ex-catalog-tools-actions">
      <label class="ex-catalog-search">${icon('search')}<input type="search" data-ex-search aria-label="搜索${label}" placeholder="搜索${label}" value="${h(view.query)}"></label>
      ${action}</div></div><div data-ex-results>${catalogResults(category)}</div>`;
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
    if(v.edit)return sceneEditor();
    const cards=v.data.scenes.categories.map(c=>{
      const presets=v.data.scenes.presets.filter(p=>p.scene===c.id);
      const counts=new Map(),nameKey=p=>p.name.trim().normalize('NFKC').toLowerCase();
      for(const preset of presets)counts.set(nameKey(preset),(counts.get(nameKey(preset))||0)+1);
      const heading=presets.length===1&&presets[0].name===c.name?'':`<h2>${h(c.name)}</h2>`;
      return `<section class="ex-scene-group">${heading}${presets.map(p=>{
        const bindings=[...p.capabilities.map(id=>caps().find(b=>b.id===id)),...p.extensions.map(id=>v.data.extensions.find(b=>b.id===id))];
        const missing=bindings.filter(b=>!b?.enabled).length;
        return `<article class="ex-card">
          <div class="ex-card-title"><h3>${h(p.name)}</h3>${status(p.enabled)}</div>
          <div class="ex-tags">${p.default&&p.enabled?'<span>当前场景默认</span>':''}${counts.get(nameKey(p))>1?`<span>更新于 ${h(stamp(p.updated))}</span>`:''}${bindings.length?`<span>${bindings.length} 项能力</span>`:''}</div>
          ${missing?`<p class="ex-error">${missing} 项能力缺失或已停用，需调整后才能使用。</p>`:''}
          <details><summary>提示词与输出要求</summary>
            <p class="ex-description">${h(p.prompt||'未填写提示词')}</p><strong>输出要求</strong>
            <p class="ex-description">${h(p.output||'未填写')}</p>
            ${bindings.map(b=>`<span class="ex-inline-tag">${h(b?.name||'已移除能力')}</span>`).join('')}
            <p class="ex-note">更新于 ${h(stamp(p.updated))}</p>
          </details>
          <div class="ex-actions">${btn('编辑','edit-scene',p.id)}${!p.default&&p.enabled?btn('设为默认','default-scene',p.id):''}${btn(p.enabled?'停用':'启用','toggle-scene',p.id)}${btn('移除','remove-scene',p.id)}</div>
        </article>`;
      }).join('')||empty('没有预设，将使用工作端原有配置。')}</section>`;
    }).join('');
    return `<div class="ex-intro"><div><h2>场景与能力预设</h2></div><a href="#settings/extensions/sharing">分享或导入预设</a>${btn('新建预设','new-scene','','class="primary"')}</div><div class="ex-grid ex-scenes">${cards}</div>`;
  }
  function bundleEditor(kind){
    if(!v.edit)return '';const e=v.edit.row;
    return `<section class="ex-editor"><h2>${e?'更新已导入版本':'导入'+(kind==='skill'?' Skill':'插件包')}</h2><form id="ex-bundle-form" data-kind="${kind}"><label class="ex-field"><span>${kind==='skill'?'含 SKILL.md 的文件夹':'插件包文件夹'}</span><div class="ex-path"><input name="path" value="${h(v.path)}" readonly required placeholder="选择本机文件夹">${btn('选择文件夹','pick-folder')}</div></label>${input('来源','source',e?.source||'','required placeholder="官方仓库、作者或本地来源"')}${note(kind==='skill'?'保留完整资源、脚本和引用，导入时不执行。':'适配 portable、Codex 和 Qwen 声明包中的 Skills / MCP；其他组件会列为未适配。')}<div class="ex-actions"><button type="submit" class="primary">${e?'保存新版本':'导入并查看'}</button>${btn('取消','cancel')}</div>${note('导入后默认停用。原文件不变；旧任务仍使用旧版本。')}</form></section>`;
  }
  function bundles(kind){
    const category=kind==='skill'?'skills':'plugins',detail=catalogDetail(category);
    if(v.edit)return catalogBack(category)+bundleEditor(kind);
    if(detail===null)return catalogBack(category)+empty('此条配置已不存在。');
    if(!detail)return catalogPage(category,btn(kind==='skill'?'导入技能':'导入插件包','new-bundle',kind,'class="primary"'));
    return `${catalogBack(category)}<div class="ex-detail">${[detail].map(c=>`<article class="ex-card" data-ext-record="${h(c.id)}"><div class="ex-card-title"><h2>${h(c.name)}</h2>${status(c.enabled)}</div><p class="ex-description">${h(c.skills[0]?.description||c.source)}</p><div class="ex-tags"><span>${c.skills.length} Skills</span><span>${Object.keys(c.servers).length} MCP</span></div>${note('来源：'+c.source)}${c.warnings.map(w=>`<p class="ex-warning">${h(w)}</p>`).join('')}<details><summary>内容和版本</summary>${c.skills.map(s=>`<h3>${h(s.name)}</h3><p>${h(s.description)}</p><pre class="ex-skill-body">${h(s.body)}</pre>`).join('')}${Object.entries(c.servers).map(([name,config])=>`<h3>${h(name)}</h3>${raw(config)}${btn('添加到 MCP 管理','register-server',c.id,'data-server="'+h(name)+'"')}`).join('')}${note('版本：'+c.revision)}${note('原文件夹：'+c.source_path)}${note('保存位置：'+c.path)}</details>${versionHistory(c,'bundle')}<div class="ex-actions">${btn(c.enabled?'停用':'启用','toggle-bundle',c.id)}${btn('更新版本','edit-bundle',c.id)}${btn('移除','remove-bundle',c.id)}</div></article>`).join('')||empty('暂无已导入的项目。')}</div>${note('启用后可在场景预设中选用。官方工作端的全局插件需在该工作端单独管理。')}`;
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
      `<div class="ex-footnote"><a href="#settings/extensions/native">查看伙伴自带 MCP</a></div>`;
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
  const mcpHistory=()=>location.hash.split('/')[2]==='mcp';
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
    const q=v.searchRecords.trim().toLocaleLowerCase();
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
        <label class="ex-catalog-search"><input type="search" aria-label="搜索加载与操作记录" placeholder="搜索名称、项目或聊天" data-history-search value="${h(v.searchRecords)}"></label>
        ${mcp?`<details ${v.taskFilter?'open':''}><summary>按任务编号查询</summary><form id="ex-filter">${input('任务编号','task',v.taskFilter)}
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
    const alert=$('[data-ex-alert]');
    if(!alert)return;
    alert.textContent=message;alert.hidden=!message;
    if(message)alert.scrollIntoView({block:'nearest'});
  }
  function draw(){if(location.hash.startsWith('#extensions'))$('#main').innerHTML=`<div class="ex-page"><h1 class="ex-page-title">插件与 Skills</h1><nav class="ex-tabs" aria-label="能力管理">${Object.entries(tabs).map(([id,name])=>`<a href="#extensions/${id}" aria-current="${id===tab()?'page':'false'}">${name}</a>`).join('')}<a href="#settings/extensions/tools">自定义工具</a><a href="#settings/extensions/native">伙伴自带能力</a></nav><p class="ex-error" data-ex-alert role="alert" ${v.error?'':'hidden'}>${h(v.error)}</p>${tab()==='scenes'?scenes():tab()==='skills'?bundles('skill'):tab()==='plugins'?bundles('plugin'):tab()==='mcp'?mcp():records()}</div>`;}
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
    const changed=v.route!==route;
    if(changed){
      if(tab()==='records'){v.searchRecords='';v.taskFilter='';}
      ++visit;v.route=route;v.edit=null;v.path='';v.error='';
      $('#main').scrollTop=0;
      // These tabs and their detail views share a single versioned catalogue.
      // Editors, records, explicit refresh and commands always read afresh.
      if(v.data&&!v.busy&&performance.now()<catalogUntil&&tab()!=='records'&&(tab()!=='skills'||v.data.user_skills)&&!['edit','add'].includes(route.split('/')[2])){
        draw();return;
      }
      $('#main').innerHTML='<div class="loading" role="status">正在读取扩展…</div>';
    }
    currentRead=new AbortController();
    const options={signal:currentRead.signal},filter=tab()==='records'&&mcpHistory()&&v.taskFilter;
    try{
      const catalog=tab()==='records'?'extensions?view=history':tab()==='skills'?'extensions?view=skills':'extensions';
      const [data,filtered]=await Promise.all([call(catalog,options),
        filter?call('extensions?view=history&task_id='+encodeURIComponent(filter),options):null]);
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
      if(!changed&&tab()==='skills'&&$('.ex-user-skills'))showError('刷新失败，已保留上次结果。'+e.message);
      else $('#main').innerHTML=errorPage(e.message);
    }
  }
  async function command(kind,payload,confirm){
    if(v.busy)return;v.busy=true;showError('');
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
          Object.assign(viewState(category),{query:'',page:1+Math.floor(index/pageSize)});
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
    v.searchRecords=event.target.value;
    $('[data-history-results]').innerHTML=historyRows();
  });
  document.addEventListener('click',async event=>{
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
    if(action==='catalog-page'){
      viewState(tab()).page=Number(id);
      updateCatalog()?.querySelector('.ex-catalog-card a')?.focus();
      return;
    }
    if(action==='clear-filter'){v.taskFilter='';return render();}
    if(action==='refresh'){showError('');return render();}
    if(action==='cancel'){v.edit=null;v.path='';v.error='';return draw();}
    if(action.startsWith('new-')){v.edit={type:action.slice(4),row:null};v.path='';v.error='';return draw();}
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
    if(action.startsWith('restore-'))return command(action==='restore-bundle'?'capability.restore':'extension.restore',{...version,target_revision:el.dataset.revision},'按所选历史版本恢复，并重新确认启用。');
    if(action.startsWith('edit-')){v.edit={type:action.slice(5),row};v.path=row.source_path||'';return draw();}
    if(action==='default-scene')return command('scene.default',version);
    if(action.startsWith('toggle-'))return command(action==='toggle-scene'?'scene.enable':action==='toggle-bundle'?'capability.enable':'extension.enable',{...version,enabled:!row.enabled});
    if(action.startsWith('remove-'))return command(action==='remove-scene'?'scene.remove':action==='remove-bundle'?'capability.remove':'extension.remove',version,'从列表移除；已有工作版本、历史记录和原文件保留。');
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
      if(form.id==='ex-filter'){v.taskFilter=String(f.get('task')||'').trim();return render();}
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
  window.WorkdeskModules.onLeave('extensions',()=>{clearTimeout(v.timer);currentRead?.abort();++v.seq;++visit;v.route=null;v.data=null;v.edit=null;v.path='';v.error='';});
  window.WorkdeskExtensions={render};
})();
