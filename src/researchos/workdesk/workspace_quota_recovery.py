"""A quota handoff stays within a named pair, its scope and its current authorization."""
import json
import time
import uuid

from .partner_connections import selected
from . import partner_quota
from .workspace_collaboration import for_item
from .workspace_quota_guard import quota_issue


def gate(s,db,item,flow,state,step):
    """Return a wait or eligible handoff only for an exact ready step / failed attempt."""
    if state not in ('READY','REWORK_READY','BLOCKED'):
        return
    c=for_item(db,item['id'])
    if not c:
        return
    if state in ('READY','REWORK_READY') and flow.get('quota_wait') and time.time()-flow['updated']<10:
        return 'wait',flow['quota_wait']['message'],None
    runs=s.work_units.rows(db,item['id'])
    if state=='BLOCKED':
        if not runs:
            return
        last=runs[-1]
        if (last.get('flow') or {}).get('generation')!=flow['generation']:
            return
        attempt,task,result,exact=s.work_units.recorded_attempt(db,last)
        rid=(attempt.get('result') or {}).get('partner_run_id')
        if not exact or attempt['state']!='FAILED' or not rid or not partner_quota.run_exhausted(db,rid):
            return
        if not db.execute("SELECT 1 FROM core_partner_objects WHERE kind='run' AND id=? AND json_extract(data,'$.parent_task_id')=? AND json_extract(data,'$.parent_attempt_id')=? AND json_extract(data,'$.parent_spec_hash')=?",(rid,task['id'],attempt['id'],task['spec_hash'])).fetchone():
            return
        key=last['unit_key']
    else:
        key=step['unit']['key']
    plan=s.teamwork.current(db,item['id'])
    unit=next((u for u in plan['units'] if u['key']==key),None)
    if not unit:
        return
    ref=unit['member']['reference']
    issue=quota_issue(s,db,ref['connection_id'],ref['connection_revision'])
    prior=flow.get('quota_wait')
    if issue or prior:
        s.__dict__.setdefault('_quota_poll_ids',set()).add(ref['connection_id'])
    if state=='BLOCKED':
        issue='工作端明确拒绝了本轮，额度已用尽'
    elif prior and not issue:
        q=partner_quota.lookup(s,db,ref['connection_id'],ref['connection_revision'])
        if not q or q['state'] not in ('available','low'):
            issue='等待工作端确认额度恢复'
    if not issue:
        return
    auth=s.work_units.authorization(db,s.work_drivers.current(db,item['id']))
    if not auth or s.work_units.auth_ref(auth)!=flow['authorization'] or time.time()>=auth['dispatch_before'] or len(runs)>=auth['max_attempts_total']:
        return 'pause','额度等待已结束，原派发授权已到期或用尽。',None
    if c.get('quota_handoff') and c.get('direct') and c.get('new_file') and c['strategy']=='pair' and c['output'] and key in ('draft','deliver'):
        alt=next((b for b in c['bindings'] if b['member']['connection_id']!=ref['connection_id']),None)
        if alt:
            r=alt['member']
            try:
                src=selected(db,ref['connection_id'],ref['connection_revision'],s.locations)
                dest=selected(db,r['connection_id'],r['connection_revision'],s.locations)
                q=partner_quota.lookup(s,db,r['connection_id'],r['connection_revision'])
                if src['route']==dest['route']=='account' and q and q['state'] in ('available','low') and s.work_runtime.view(db,item)['state']=='IDLE':
                    return 'handoff',issue+'。按本次授权由 '+alt['provider']+' 独立接手。',alt
            except ValueError:
                pass
    if state=='BLOCKED':
        return 'pause',issue+'。已保留原执行记录，核对退出状态后可接续。',None
    return 'wait',issue+'。保留本阶段，核实恢复后沿用原分工。',None


def queue(s,db,flow,alt):
    s.collaboration.put(db,'workspace_quota_handoff',{'id':'quota-handoff:'+flow['revision'],'item_id':flow['item_id'],
        'revision':flow['revision'],'instance':s.instance,'member':alt,'state':'pending'})


def dispatch(s):
    if time.monotonic()<getattr(s,'_quota_dispatch_next',0):
        return
    s._quota_dispatch_next=time.monotonic()+3
    with s.lock:
        if s.retiring or (s.locations.data/'retired-target.json').exists():
            return
        ids=s.__dict__.pop('_quota_poll_ids',set())
        # Poll active local workers even when no workspace pane is open. A
        # subscription reading alone never terminates an in-flight native run.
        if s.workers and time.monotonic()>=getattr(s,'_quota_worker_poll',0):
            s._quota_worker_poll=time.monotonic()+90
            with s.store.read() as db:
                for attempt in list(s.workers):
                    record=db.execute("SELECT t.spec FROM attempts a JOIN tasks t ON t.id=a.task_id WHERE a.id=? AND a.state='RUNNING'",(attempt,)).fetchone()
                    if record:
                        spec=json.loads(record[0])
                        bind=spec.get('partner_connection') or spec.get('execution_connection') or {}
                        if bind.get('id'):
                            ids.add(bind['id'])
        if ids:
            partner_quota.overview(s,refresh=True,connection_ids=list(ids))
        with s.store.read() as db:
            rows=[json.loads(r[0]) for r in db.execute("SELECT data FROM collaboration WHERE kind='workspace_quota_handoff' AND json_extract(data,'$.state')='pending' AND json_extract(data,'$.instance')=?", (s.instance,))]
        for row in rows:
            try:
                with s.store.read() as db:
                    identity=row['item_id']
                    c=for_item(db,identity)
                    f=s.work_flows.current(db,identity)
                    auth=s.work_units.authorization(db,s.work_drivers.current(db,identity))
                    if not c or not c.get('quota_handoff') or not f or f['revision']!=row['revision'] or not auth or s.work_units.auth_ref(auth)!=f['authorization'] or time.time()>=auth['dispatch_before']:
                        raise ValueError('原派发授权或协作版本已变化。')
                    if s.work_items.item(db,identity)['state']!='OPEN':
                        raise ValueError('原任务不再开放。')
                    from .project_dispatch import holds
                    if holds(db,identity):
                        raise ValueError('项目已暂停派发。')
                    from .workspace_collaboration import setting
                    ext=setting(s,db)
                    if not ext['enabled'] or ext['revision']!=c['extension_revision']:
                        raise ValueError('协作设置已变化。')
                    if db.execute("SELECT 1 FROM collaboration WHERE kind='workspace_work' AND json_extract(data,'$.instructions[0].source_collaboration.item_id')=?",(identity,)).fetchone():
                        raise ValueError('已有接续任务。')
                    member=row['member'];r=member['member']
                    dest=selected(db,r['connection_id'],r['connection_revision'],s.locations)
                    q=partner_quota.lookup(s,db,r['connection_id'],r['connection_revision'])
                    if dest['route']!='account' or not q or q['state'] not in ('available','low'):
                        raise ValueError('接手连接的可用额度尚未核实。')
                    resolved=s.teamwork.member(db,r)
                    payload={'chat_id':c['origin']['chat_id'],'channel':c['origin']['channel'],'side':'work',
                        'title':('额度接续 · '+c['title'])[:120],'text':'按原委托独立接续完成，核对现有文件并明确说明未经独立复核的部分。',
                        'partner_id':member['provider'],'connection_id':r['connection_id'],'connection_revision':r['connection_revision'],
                        'work_access':c['access'],'model':resolved['model'],'effort':resolved['effort'],
                        'file':c['output'],'sha256':'','source_collaboration':{'item_id':identity,'revision':f['revision']}}
                    if c['access']=='full':
                        payload['confirm_full_access']=True
                result=s.command('workspace-work.send',payload,str(uuid.uuid5(uuid.NAMESPACE_URL,row['id'])))
                row.update(state='sent',receipt=result.get('receipt',{}).get('task_id'))
            except (ValueError,OSError,RuntimeError) as exc:
                row.update(state='blocked',reason=str(exc)[:500])
            with s.store.write() as db:
                s.collaboration.put(db,'workspace_quota_handoff',row)
                s.store.event(None,None,'workspace_quota_handoff_'+row['state'],row,db)
