"""An explicitly confirmed replacement for one rejected PDCA stage."""
import json

from . import work_pdca
from .partner_connections import projection
from .teamwork import fixed_access


KIND='cooperation_stage_member'


def stage_blockers(service,db,item_id,task,attempt):
    from .execution_constraints import blockers
    from .partner_task import codex_workspace_preflight_failed, subscription_rejection
    reasons=blockers(service,db,task,attempt)
    cooperative=task['spec'].get('cooperative') or {}
    pdca = str(cooperative.get('unit_key','')).startswith('pdca_')
    if ('REMOTE_UNKNOWN' in reasons and cooperative.get('item_id')==item_id and
            ((pdca and subscription_rejection(db,task,attempt)) or
             ((pdca or cooperative.get('discussion')) and codex_workspace_preflight_failed(db,task,attempt)))):
        reasons.remove('REMOTE_UNKNOWN')
    return reasons


def assignments(db,plan):
    if not plan.get('pdca'):
        return {}
    rows=db.execute("""SELECT data FROM collaboration WHERE kind=? AND json_extract(data,'$.plan_id')=?""",(KIND,plan['id']))
    return {r['unit_key']:r for raw, in rows for r in [json.loads(raw)] if r['plan_version']==plan['version']}


def effective(plan,choices):
    if not choices:
        return plan
    units=[{**u,'member':choices[u['key']]['member']} if u['key'] in choices else u for u in plan['units']]
    return {**plan,'units':units}


def details(service,db,plan,retry):
    proof=retry['subscription_rejection']
    task=service.store.task(retry['task_id'],db)
    spec=task['spec']
    binding=spec['partner_connection']
    original={k:spec[k] for k in ('provider','model','effort','tier')}
    original.update(connection_id=binding['id'],connection_revision=str(binding['revision']))
    from .store import digest
    connections=[]
    identities=[]
    for c in projection(db,service.locations)['connections']:
        if not c['available'] or not any(m['id']==spec['access'] and m['supported'] for m in c['permission_modes']):
            continue
        connections.append({k:c[k] for k in ('id','revision','provider','choice_label','model','effort','turn_models')})
        identities.append({k:c.get(k) for k in ('id','revision','provider','account_id','secret_version','auth_generation',
                                                 'release_id','route','api_provider','model','effort','turn_models')})
    unit=next(u for u in plan['units'] if u['key']==retry['unit']['key'])
    member=assignments(db,plan).get(unit['key'],unit)['member']
    try:
        selection=service.resources.selection(db,member['reference']['member_id'])
        available=selection['reference']==member['reference']
        actual=selection['connection']
        available=available and all(actual.get(k)==binding.get(k) for k in
            ('id','revision','account_id','secret_version','auth_generation','release_id','route','api_provider','model','effort'))
    except ValueError:
        available=False
    _,stage,number=unit['key'].split('_')
    return {'source':proof['message'],'round':int(number),'stage':stage,'original':original,
            'original_available':available,'connections':connections,'selection_version':digest(sorted(identities,key=lambda c:c['id']))}


def confirm(service,db,item,plan,retry,recovery_id,choice):
    source=service.store.task(retry['task_id'],db)
    if not isinstance(choice,dict) or not any(c['id']==choice.get('connection_id')
            and c['revision']==choice.get('connection_revision') for c in details(service,db,plan,retry)['connections']):
        raise ValueError('请选择当前可用且支持原授权的工作连接与版本。')
    member=work_pdca.member(service,db,choice)
    if not member.get('partner_connection'):
        raise ValueError('替代成员须使用明确的官方伙伴连接。')
    fixed_access(source['spec']['access'],(member,))
    stage=retry['unit']['key']
    saved={'id':'stage-member:'+plan['id']+':'+stage,'plan_id':plan['id'],'plan_version':plan['version'],
           'item_id':item['id'],'unit_key':stage,'recovery_id':recovery_id,'retry_of':retry['retry_of'],
           'refused_attempt_id':retry['subscription_rejection']['attempt_id'],'member':member,'command_id':service.command_identity}
    service.collaboration.put(db,KIND,saved)
    service.store.event(None,None,'cooperation_stage_member_confirmed',
        {k:saved[k] for k in ('item_id','plan_id','plan_version','unit_key','recovery_id','retry_of','command_id')}|
        {'member_reference':member['reference']},db)
