type Preset = {id:string; name:string; revision:string; scene?:string};

/** Only add context for duplicate names. Keep stored names and version references intact. */
export function presetLabels(presets:Preset[], categories:{id:string;name:string}[] = []) {
  const scenes = new Map(categories.map(scene=>[scene.id,scene.name]));
  const counts = new Map<string,number>();
  const key = (row:Preset)=>row.name.trim().normalize('NFKC').toLowerCase();
  for(const row of presets) counts.set(key(row),(counts.get(key(row))||0)+1);
  return (row:Preset)=>{
    const scene = scenes.get(row.scene||'') || row.scene;
    const detail = (counts.get(key(row))||0)>1 ? [scene,row.revision.slice(0,8)].filter(Boolean).join(' · ') : '';
    return {label:detail ? row.name+' · '+detail : row.name,detail};
  };
}
