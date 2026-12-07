// Exact-turn input to the official SDK agent. This bridge does not start turns.
import {createServer} from 'node:http';
import {timingSafeEqual} from 'node:crypto';

export const name='workdesk-workspace-steer';

export function apply(ctx) {
  const token=process.env.WORKDESK_SDK_STEER_TOKEN;
  const sessionId=process.env.WORKDESK_SDK_STEER_SESSION;
  delete process.env.WORKDESK_SDK_STEER_TOKEN;
  delete process.env.WORKDESK_SDK_STEER_SESSION;
  if(!/^[0-9a-f]{32}$/.test(token||'')||!sessionId)return;
  const authorization=Buffer.from('Bearer '+token);
  let activeAgent, turn, disposed=false;
  const admitted=new Set();

  function json(reply,status,data) {
    reply.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});
    reply.end(JSON.stringify(data));
  }
  const server=createServer({requestTimeout:5000,headersTimeout:5000},async(request,reply)=>{
    const credential=Buffer.from(request.headers.authorization||'');
    if(request.method!=='POST'||request.url!=='/steer'||credential.length!==authorization.length||!timingSafeEqual(credential,authorization)){
      return json(reply,404,{});
    }
    try{
      const chunks=[];
      let size=0;
      for await(const chunk of request){
        size+=chunk.length;
        if(size>20000)return json(reply,413,{});
        chunks.push(chunk);
      }
      const input=JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if(!input||input.sessionId!==sessionId||!Number.isSafeInteger(input.turn)||
         typeof input.text!=='string'||!input.text.trim()||typeof input.messageId!=='string'||!/^[0-9a-f-]{36}$/.test(input.messageId)){
        return json(reply,400,{});
      }
      if(disposed||turn!==input.turn||activeAgent?.status!=='running'||typeof activeAgent?.inject!=='function'){
        return json(reply,409,{});
      }
      if(admitted.has(input.messageId))return json(reply,409,{});
      admitted.add(input.messageId);
      // The official next-step insertion without waking the driver cannot create another turn.
      activeAgent.inject({id:input.messageId,role:'user',content:[{type:'text',text:input.text}],source:{kind:'user'}});
      return json(reply,202,{messageId:input.messageId,turn});
    }catch{
      // An exception after inbox admission is ambiguous. The caller must never resend it.
      return json(reply,500,{});
    }
  });
  ctx.on('agent/created',({agent})=>{if(String(agent.session.id)===sessionId)activeAgent=agent;});
  ctx.on('agent/disposed',({agent})=>{if(agent===activeAgent){activeAgent=undefined;turn=undefined;}});
  ctx.on('session/event',(session,event)=>{
    if(String(session.id)!==sessionId||session!==activeAgent?.session)return;
    if(event.type==='turn/start'){turn=event.data.turn;admitted.clear();}
    if(event.type==='turn/end'){turn=undefined;admitted.clear();}
  });
  server.on('error',()=>{if(server.listening)server.close();});
  server.listen(0,'127.0.0.1',()=>{
    if(disposed){server.close();return;}
    process.stdout.write(JSON.stringify({jsonrpc:'2.0',method:'workdesk.workspaceSteerReady',params:{port:server.address().port}})+'\n');
  });
  ctx.on('dispose',()=>{disposed=true;server.closeAllConnections();server.close();});
}
