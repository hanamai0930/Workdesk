import {useEffect,useState,type ComponentProps} from 'react';
import {coreClient} from '../core/client';
import {SceneSharing} from './scene-sharing';
import {NativeCapabilities} from './native-capabilities';
import {KitEditor} from './workspace-kit';

function Sharing(){
  const [catalog,setCatalog]=useState<ComponentProps<typeof SceneSharing>['catalog']>();
  const [revision,reload]=useState(0);
  const [error,setError]=useState(false);
  useEffect(()=>{
    const request=new AbortController();
    setError(false);
    coreClient.request<ComponentProps<typeof SceneSharing>['catalog']>('v1/extensions',{signal:request.signal})
      .then(data=>{if(!request.signal.aborted)setCatalog(data);})
      .catch(()=>{if(!request.signal.aborted)setError(true);});
    return ()=>request.abort();
  },[revision]);
  if(error)return <p role="alert">无法读取预设。<button onClick={()=>reload(n=>n+1)}>重试</button></p>;
  return catalog?<SceneSharing catalog={catalog} refresh={()=>reload(n=>n+1)}/>:<p role="status">正在读取预设…</p>;
}

export function SettingsExtensions({focus}:{focus?:string}) {
  const view=focus==='tools'||focus==='sharing'?focus:'native';
  return <>
    <nav className="wd-settings-tabs" aria-label="扩展设置">
      {([['native','伙伴自带能力'],['tools','自定义工具'],['sharing','预设分享']] as const).map(([id,label])=>
        <a key={id} href={'#settings/extensions/'+id} aria-current={view===id?'page':undefined}>{label}</a>)}
    </nav>
    {view==='native'?<NativeCapabilities key={focus} initialPartner={focus?.startsWith('native-')?focus.slice(7):undefined}/>:
      view==='tools'?<KitEditor section="tools"/>:<Sharing/>}
  </>;
}
