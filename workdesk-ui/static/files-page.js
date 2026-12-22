/* File selections retain exact versions; processing belongs to the native runtime. */
(()=>{
  'use strict';const $=WorkdeskModules.dom('files'),S=WorkdeskSupport,{h}=S;
  const v={projects:[],project:'',folder:'',files:[],selection:null,saved:[],preview:null,error:'',busy:false,seq:0};
  const active=()=>location.hash.split('/')[0]==='#files';
  const projectRoute=()=>location.hash.split('/')[1]||'';
  // Keep each batch and its receipts attached to the project chosen at the file picker.
  const selections=new Map();
  function resetProject(project){
    if(!selections.has(project))selections.set(project,{files:new Set(),uploading:false,error:''});
    v.project=project;v.selection=selections.get(project);v.folder='';v.preview=null;v.error='';v.files=[];v.saved=[];
  }
  function projectChoices(){
    const groups=new Map();
    for(const project of v.projects){
      if(!groups.has(project.name))groups.set(project.name,[]);
      groups.get(project.name).push(project);
    }
    return v.projects.map(p=>{
      const peers=groups.get(p.name);
      if(peers.length===1)return [p.id,p.name];
      const suffix=row=>String(row.root||'').split(/[\\/]/).filter(Boolean).slice(-2).join('/');
      let hint=suffix(p);
      if(!hint||peers.some(row=>row!==p&&suffix(row)===hint))hint=p.root||p.id;
      if(peers.some(row=>row!==p&&row.root===hint))hint+=' · '+p.id;
      return [p.id,p.name+' · '+hint];
    });
  }
  function previewActions(p){
    return '<div class="sp-actions">'+S.button('在本机打开','data-file-action="open-local"')+
      (p.kind==='pdf'?S.button('合并 PDF','data-file-action="merge-pdf"'):'')+
      (/\.(pdf|docx|md|markdown|html|txt|csv|pptx)$/i.test(p.file)?S.button('转换文件格式','data-file-action="convert"'):'')+'</div>';
  }
  function draw(){if(!active())return;const p=v.preview, id=projectRoute(), project=v.projects.find(row=>row.id===id),uploading=v.selection?.uploading;
    $('#main').innerHTML=`<section class="sp-page" data-file-project="${h(v.project)}">${id?`<a class="text-button" href="#work-items/project/${encodeURIComponent(id)}">‹ 返回项目概览</a>`:''}<header class="sp-heading"><div><h1>${project?h(project.name)+' · 项目文件':'文件与版本'}</h1></div></header>${v.error?`<p class="sp-error" role="alert">${h(v.error)}</p>`:''}${id?'':S.select('项目工作区','project',projectChoices(),v.project)}${v.project?`<div class="sp-grid"><section class="sp-card"><div class="sp-row"><h2>${h(v.folder||'项目根目录')}</h2>${S.button('上一级','data-file-action="parent" '+(!v.folder?'disabled':''))}</div><p class="sp-note">已选 ${v.selection.files.size} 个文件，可跨文件夹选择。</p><div class="sp-file-list">${v.files.map(f=>`<div class="sp-file-row">${f.directory?'<span>📁</span>':`<input type="checkbox" aria-label="选择 ${h(f.name)}" data-file-check="${h(f.file)}" ${v.selection.files.has(f.file)?'checked':''}>`}<button type="button" data-file-action="${f.directory?'folder':'preview'}" data-name="${h(f.file)}">${h(f.name)}</button><small>${f.directory?'文件夹':f.bytes+' B'}</small></div>`).join('')||'<p class="sp-empty">该文件夹没有可浏览文件。</p>'}</div><div class="sp-actions">${S.button('保存选择清单','data-file-action="save" '+(uploading||!v.selection.files.size?'disabled':''))}${S.button('清空选择','data-file-action="clear" '+(uploading||!v.selection.files.size?'disabled':''))}<label class="sp-upload">添加本机文件<input type="file" aria-label="添加本机文件" multiple ${uploading?'disabled':''}></label></div>${uploading?'<p role="status" class="sp-note">正在导入到当前项目，切换项目不会改变导入位置。</p>':''}${v.selection.error?`<p class="sp-error" role="alert">${h(v.selection.error)}</p>`:''}<p class="sp-note">导入副本保存到项目的 workdesk-inputs，每个文件最多 8 MB。</p>${v.selection.files.size?`<details><summary>所选路径</summary>${S.raw([...v.selection.files])}</details>`:''}</section><section class="sp-card sp-preview"><div class="sp-row"><h2>${p?h(p.file):'文件预览'}</h2>${p?previewActions(p):''}</div>${p?`<p class="sp-note">${p.bytes} B · SHA-256 ${h(p.sha256)}</p>${p.kind==='text'?`<pre>${h(p.content)}</pre>`:p.kind==='image'?`<img src="${h(p.image)}" alt="${h(p.file)}">`:p.kind==='pdf'?`<iframe title="PDF 原文件预览" src="api/file-preview?${h(new URLSearchParams({project:v.project,file:p.file,sha256:p.sha256}).toString())}"></iframe>`:`<p>${h(p.content||'按原文件交给官方工作端处理。')}</p>`}`:'<p class="sp-empty">选择一个文件查看预览。</p>'}</section></div><section><h2>已保存的选择</h2><p class="sp-note">文件有改动时，请重新保存选择。</p>${v.saved.map(r=>`<article class="sp-card"><div class="sp-row"><strong>${r.selected.length} 个文件 · ${h(S.when(r.created))}</strong>${S.button('用于新工作草稿',`data-file-action="draft" data-id="${h(r.id)}"`)}</div><details><summary>路径与版本</summary>${S.raw(r.selected)}</details></article>`).join('')||'<p class="sp-empty">暂无已保存选择。</p>'}</section>`:'<p class="sp-empty">请先添加项目工作区。</p>'}</section>`;
  }
  async function load(){const seq=++v.seq;try{const data=await S.request('workspace-chats?scope=projects');if(seq!==v.seq||!active())return;v.projects=data.projects.filter(p=>!p.removed);const id=projectRoute();
    if(id&&!v.projects.some(p=>p.id===id)){resetProject('');v.error='找不到这个项目或项目已移除。';draw();return;}
    if(!v.projects.some(p=>p.id===v.project))resetProject(id||v.projects[0]?.id||'');
    if(v.project){const [files,saved]=await Promise.all([S.request('work-files?'+new URLSearchParams({project:v.project,folder:v.folder})),S.request('file-selections?'+new URLSearchParams({project:v.project}))]);if(seq!==v.seq||!active())return;v.files=files.files;v.saved=saved.selections;if(files.limited)v.error='本目录仅显示前500项，请进入子目录继续选择。';}draw();
  }catch(e){if(seq===v.seq&&active()){v.error=e.message;draw();}}}
  document.addEventListener('change',async e=>{if(!active())return;const el=e.target;if(el.closest('[data-file-project]')?.dataset.fileProject!==v.project)return;if(el.matches('[data-file-check]')){el.checked?v.selection.files.add(el.dataset.fileCheck):v.selection.files.delete(el.dataset.fileCheck);draw();}
    else if(el.name==='project'&&!projectRoute()){resetProject(el.value);draw();await load();}
    else if(el.matches('input[type=file][aria-label="添加本机文件"]')){
      const project=v.project, selection=v.selection, files=Array.from(el.files);
      if(!project||!files.length||selection.uploading)return;
      selection.uploading=true;selection.error='';draw();
      try{
        for(const file of files){
          if(file.size>8388608)throw Error('单个文件最多 8 MB。');
          const bytes=new Uint8Array(await file.arrayBuffer());let raw='';
          for(let n=0;n<bytes.length;n+=32768)raw+=String.fromCharCode(...bytes.subarray(n,n+32768));
          const receipt=await S.command('work.upload',{project_id:project,name:file.name,data:btoa(raw)});
          selection.files.add(receipt.file);
        }
      }catch(e){selection.error=e.message;}
      finally{
        selection.uploading=false;
        if(active()&&v.selection===selection){draw();await load();}
      }
    }
  });
  document.addEventListener('click',async e=>{const el=e.target.closest('[data-file-action]');if(!el||!active()||v.busy||el.closest('[data-file-project]')?.dataset.fileProject!==v.project)return;e.preventDefault();const selection=v.selection;v.busy=true;v.error='';try{
    const a=el.dataset.fileAction;if(selection.uploading&&(a==='clear'||a==='save'))return;if(a==='folder'){v.folder=el.dataset.name;await load();}else if(a==='parent'){v.folder=v.folder.split('/').slice(0,-1).join('/');await load();}else if(a==='clear'){v.selection.files.clear();draw();}
    else if(a==='preview'){const seq=++v.seq,p=await S.request('file-inspect?'+new URLSearchParams({project:v.project,file:el.dataset.name}));if(seq===v.seq&&active()){v.preview=p;draw();}}
    else if(a==='open-local'&&v.preview){await api('open-project-file',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({project:v.preview.project_id,file:v.preview.file,sha256:v.preview.sha256})});}
    else if((a==='merge-pdf'||a==='convert')&&v.preview){
      const {project_id,file,sha256}=v.preview;
      const parameters=a==='merge-pdf'?{merge_pdf:file}:{convert_file:{file,sha256}};
      window.dispatchEvent(new CustomEvent('workdesk-document-tools',{detail:{project_id,...parameters}}));
    }
    else if(a==='save'){await S.command('file.selection-save',{project_id:v.project,files:[...v.selection.files]});if(active()&&v.selection===selection)await load();}
    else if(a==='draft'){const r=v.saved.find(r=>r.id===el.dataset.id),out=await S.command('file.selection-draft',{id:r.id,revision:r.revision});if(active()&&v.selection===selection)location.hash='#work/draft/'+out.draft.id;}
  }catch(e){if(active()&&v.selection===selection){v.error=e.message;draw();}}finally{v.busy=false;}});
  WorkdeskModules.onLeave('files',()=>{++v.seq;});window.WorkdeskFilesPage={render:()=>{
    const id=projectRoute();
    if(id&&id!==v.project){resetProject(id);if(v.projects.some(p=>p.id===id))draw();}
    return load();
  }};
})();
