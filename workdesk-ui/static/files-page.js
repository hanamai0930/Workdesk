/* Keep old bookmarks scoped to the same project. The library owns project files. */
window.WorkdeskFilesPage={render(){
  const route=location.hash.slice(1).split('?')[0].split('/');
  if(route[0]!=='files')return;
  const root=window.WorkdeskModules.dom('files')('#main');
  root.textContent='正在打开项目文件…';
  const params=new URLSearchParams(location.hash.split('?')[1]);
  if(route[1]){
    try{params.set('project_id',decodeURIComponent(route[1]));}
    catch{params.set('project_id','');}
  }
  location.replace('#resources/library'+(params.size?'?'+params:''));
}};
