"""Read a historical public host reply without changing its original native receipt."""
import json
from hashlib import sha256

from .partner_task import _validate_run
from .partners.deepseek_reply import DeepSeekTurnReply
from .store import digest


def preview(service,db,row,item):
    identity=row.get('last_discussion_task_id')
    if (row['state']!='DISCUSSING' or row['pending'] or not row.get('problem') or not identity
            or row['item_revision']!=item['revision'] or item['state']!='OPEN'):
        return None,None
    task=service.store.task(identity,db)
    spec=task['spec']
    meta=spec.get('cooperative') or {}
    if meta.get('item_id')!=item['id'] or meta.get('discussion')!='host' or not spec.get('plan_only'):
        return None,None
    attempts=db.execute('SELECT id FROM attempts WHERE task_id=? ORDER BY started DESC LIMIT 2',(identity,)).fetchall()
    if len(attempts)!=1:
        return None,None
    attempt=service.store.attempt(attempts[0][0],db)
    result=attempt.get('result') or {}
    if result.get('answer') or spec.get('provider')!='deepseek' or not spec.get('partner_connection'):
        return None,None
    if (attempt['state']!='COMPLETED' or attempt['stop_requested'] or result.get('stop_requested')
            or result.get('known_tools_exited') is not True):
        return {'reason':'讨论已停止或执行结果待核对。请查看该回合，原操作不会重新派发。'},None
    run_id=result.get('partner_run_id')
    unavailable={'reason':'原回合未保存讨论正文，现有回执不足以核对同一工作端的公开回复。请查看原回合，或在本对话发送新的要求。'}
    if (not run_id or result.get('task_id')!=identity or result.get('attempt_id')!=attempt['id']
            or result.get('owner')!=attempt['owner'] or result.get('specification_sha256')!=task['spec_hash']
            or not db.execute("SELECT 1 FROM sqlite_master WHERE name='core_partner_events'").fetchone()):
        return unavailable,None
    raw=db.execute("SELECT data FROM core_partner_objects WHERE kind='run' AND id=?",(run_id,)).fetchone()
    if not raw:
        return unavailable,None
    run=json.loads(raw[0])
    try:
        _validate_run(run,task,attempt,spec['partner_connection'],run_id)
    except ValueError:
        return unavailable,None
    session=run.get('session_id')
    receipt=run.get('result') or {}
    binding={'type':'result','completion_scope':'OFFICIAL_NATIVE_TURN','run_id':run_id,'partner_id':'deepseek','session_id':session}
    native=receipt.get('native') or {}
    if (not session or run.get('state')!='COMPLETED' or run.get('local_exit_confirmed') is not True
            or run.get('stop_requested') or result.get('session_id')!=session or result.get('native_result')!=receipt
            or any(receipt.get(k)!=v for k,v in binding.items()) or native.get('kind')!='prompt' or not native.get('messageId')):
        return unavailable,None
    parser=DeepSeekTurnReply(session)
    tool_calls=False
    rows=db.execute("""SELECT data FROM core_partner_events WHERE run_id=?
        AND json_extract(data,'$.type')='event' AND json_extract(data,'$.kind')='native_event'
        AND json_extract(data,'$.native.method')='session.event' ORDER BY seq""",(run_id,))
    for record, in rows:
        event=json.loads(record)
        if any(event.get(k)!=binding[k] for k in ('run_id','partner_id','session_id')):
            return unavailable,None
        packet=event['native']
        params=packet.get('params') or {}
        if params.get('sessionId')!=session:
            return unavailable,None
        tool_calls |= (params.get('event') or {}).get('type')=='tool/call'
        parser.observe(packet)
    text=parser.completed_text(native['messageId'])
    if text is None:
        return unavailable,None
    if not text.strip():
        reason=('原回合曾调用工具，完成事件没有公开回答。请核对原记录，可在本对话发送新的要求。' if tool_calls else
                '工作端确认该讨论已结束，但没有返回公开回答。可在本对话发送消息，请负责人重新整理要求。')
        return {'reason':reason},None
    from .cooperation_conversation import discussion_reply
    try:
        message,brief=discussion_reply(text,allow_prose=True)
    except (ValueError,TypeError,RecursionError):
        return {'reason':'原回合有公开回复，但任务说明格式不完整。可在原对话要求重新整理。'},None
    source={'task_id':identity,'attempt_id':attempt['id'],'run_id':run_id,'session_id':session,
            'message_id':native['messageId'],'public_text_sha256':sha256(text.encode('utf-8')).hexdigest(),'model':spec['model']}
    return {'id':digest(source),'reason':'已从原回合核对到负责人的公开回复，可恢复到本对话。'},(source,message,brief)
