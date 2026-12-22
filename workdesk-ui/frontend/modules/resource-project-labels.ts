// Display-only names for the local project pickers. Commands continue to use the stable id.
export type ResourceProject = {id:string;name:string;root?:string};
export function labelProjects(rows:ResourceProject[]):ResourceProject[] {
  const names=new Map<string,number>(),paths=new Map<string,number>(),roots=new Map<string,number>();
  const suffix=({root}:ResourceProject)=>(root||'').split(/[\\/]/).filter(Boolean).slice(-2).join('/');
  for(const row of rows){
    const key=JSON.stringify([row.name,suffix(row)]);
    names.set(row.name,(names.get(row.name)||0)+1);
    paths.set(key,(paths.get(key)||0)+1);
    if(row.root)roots.set(row.root,(roots.get(row.root)||0)+1);
  }
  return rows.map(row=>{
    if(names.get(row.name)===1)return row;
    const hint=suffix(row);
    const path=paths.get(JSON.stringify([row.name,hint]))===1?hint:row.root;
    const detail=path&&row.root&&roots.get(row.root)===1?path:row.id;
    return {...row,name:row.name+' · '+detail};
  });
}
