"""Translate only model controls advertised by this native session."""
from __future__ import annotations

import re


def choices(option):
    result=[]
    for item in option.get('options',[]):
        if 'options' in item:
            result.extend(choices(item))
        elif isinstance(item.get('value'),str):
            result.append({'id':item['value'],'name':item.get('name') or item['value']})
    return result


def acp_catalog(session):
    configs=session.get('configOptions') or []
    model=next((c for c in configs if c.get('category')=='model' and c.get('type')=='select'),{})
    effort=next((c for c in configs if c.get('category')=='thought_level' and c.get('type')=='select'),{})
    native=session.get('models') or {}
    models=choices(model) or [{'id':m['modelId'],'name':m.get('name') or m['modelId']}
                              for m in native.get('availableModels',[]) if isinstance(m.get('modelId'),str)]
    active=model.get('currentValue') or native.get('currentModelId')
    for entry in models:
        if entry['id']==active:
            entry.update(efforts=[c['id'] for c in choices(effort)],default_effort=effort.get('currentValue'))
    return models,active,model,effort


class ModelSelectionRejected(ValueError):
    """The account session rejected a local selection before session/prompt."""


def grok_model(model):
    return isinstance(model, str) and re.fullmatch(r'grok-[a-z0-9]+(?:[.-][a-z0-9]+)*', model) is not None


def apply_acp_models(rpc,session_id,session,requested,effort):
    entries,active,model_option,effort_option=acp_catalog(session)
    if requested and requested!='official-default' and requested!=active:
        if not any(item['id']==requested for item in entries):
            raise ModelSelectionRejected('当前官方会话没有提供所选型号。')
        if model_option:
            receipt=rpc.request('session/set_config_option',{'sessionId':session_id,'configId':model_option['id'],'value':requested})
            entries,active,_,effort_option=acp_catalog(receipt)
            if active!=requested:
                raise ModelSelectionRejected('官方会话未确认所选型号。')
        else:
            rpc.request('session/set_model',{'sessionId':session_id,'modelId':requested})
            active=requested
            effort_option={}
    if effort and effort!='default' and effort!=effort_option.get('currentValue'):
        if effort not in [c['id'] for c in choices(effort_option)]:
            raise ModelSelectionRejected('当前官方会话没有提供所选思考强度。')
        receipt=rpc.request('session/set_config_option',{'sessionId':session_id,'configId':effort_option['id'],'value':effort})
        entries,active,_,resolved=acp_catalog(receipt)
        if resolved.get('currentValue')!=effort:
            raise ModelSelectionRejected('官方会话未确认所选思考强度。')
    return entries,active


def claude_catalog(response):
    return [{'id':m['value'],'name':m.get('displayName') or m['value'],
             'efforts':m.get('supportedEffortLevels') or []}
            for m in response.get('models',[]) if isinstance(m,dict) and isinstance(m.get('value'),str)]


def zcode_models(snapshot):
    settings=snapshot.get('settings') or {}
    models=settings.get('model') or {}
    active=models.get('current') or (snapshot.get('session') or {}).get('model') or {}
    if not active.get('providerId'):
        return [],None,{}
    result=[]
    refs={}
    for item in models.get('available',[]):
        ref=item.get('ref') or {}
        if ref.get('providerId')!=active['providerId'] or not ref.get('modelId') or item.get('disabledReason'):
            continue
        levels=item.get('reasoning') or {}
        if ref['modelId']==active.get('modelId'):
            thought=settings.get('thoughtLevel') or {}
            if thought.get('enabled'):
                levels={'levels':thought.get('available') or [],'defaultLevel':thought.get('defaultLevel')}
        result.append({'id':ref['modelId'],'name':item.get('label') or ref['modelId'],
                       'efforts':[v['value'] for v in levels.get('levels',[])],'default_effort':levels.get('defaultLevel')})
        refs[ref['modelId']]={'providerId':active['providerId'],'modelId':ref['modelId']}
    return result,active.get('modelId'),refs

def codex_tiers(model):
    """Use only the selected official model's advertised account capability."""
    services = model.get('serviceTiers') or model.get('service_tiers') or []
    legacy = model.get('additionalSpeedTiers') or model.get('additional_speed_tiers') or []
    fast = (isinstance(services, list) and any(
        isinstance(item, dict) and item.get('id') in ('fast', 'priority') for item in services
    )) or (isinstance(legacy, list) and 'fast' in legacy)
    return ['standard', 'fast'] if fast else ['standard']


def codex_protocol_catalog(rpc):
    entries=[]
    cursor=None
    seen=set()
    while True:
        page=rpc.request('model/list',{'includeHidden':False,'limit':100,**({'cursor':cursor} if cursor else {})})
        for item in page.get('data',[]):
            if not isinstance(item.get('model'),str) or not item['model'] or item.get('hidden'):
                continue
            entries.append({'id':item['model'],'name':item.get('displayName') or item['model'],'is_default':item.get('isDefault') is True,
                            'efforts':[e['reasoningEffort'] for e in item.get('supportedReasoningEfforts',[]) if isinstance(e.get('reasoningEffort'),str)],
                            'default_effort':item.get('defaultReasoningEffort'),'tiers':codex_tiers(item)})
        cursor=page.get('nextCursor')
        if not cursor:
            break
        if not isinstance(cursor,str) or cursor in seen or len(seen) >= 100:
            raise ValueError('官方型号目录分页未完整返回。')
        seen.add(cursor)
    return sorted(entries,key=lambda m:not m['is_default'])
