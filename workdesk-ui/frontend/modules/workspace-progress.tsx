import type {WorkProgress} from './workspace-chat-data';
const clock=new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false});
export function ProgressLine({progress}:{progress:WorkProgress}){
  const at=new Date(progress.at*1000);
  const minutes=Math.max(0,Math.floor((Date.now()-at.getTime())/60000));
  return <p className="sub wd-live-progress" aria-label="最近工作进展">
    <time dateTime={at.toISOString()}>{clock.format(at)}</time>　{progress.label}{minutes>=2?' · '+minutes+' 分钟前':''}
  </p>;
}
