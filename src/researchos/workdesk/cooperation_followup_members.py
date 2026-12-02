"""Editable, exact assignments for newly confirmed successor rounds only."""
from copy import deepcopy
import re

from . import work_pdca
from .execution_resources import PDCA_MODEL_FIELDS
from .teamwork import fixed_access


ALIASES = {
    'codex': ('codex', 'gpt'), 'deepseek': ('deepseek', '深度求索'),
    'claude': ('claude', '克劳德'), 'kimi': ('kimi', '月之暗面'),
    'qwen': ('qwen', '通义', '千问'), 'gemini': ('gemini', '双子'),
    'glm': ('glm', '智谱'), 'grok': ('grok',),
}
STAGE_NAMES = {'plan': ('P', '计划'), 'do': ('D', '执行'), 'check': ('C', '检查'), 'act': ('A', '改进')}


def choice(member):
    ref = member['reference']
    return {**{k: member[k] for k in ('provider','model','effort','tier')},
            'connection_id':ref['connection_id'], 'connection_revision':str(ref['connection_revision']),
            'name':member['name'], 'reference':ref}


def connection_choices(service, db, access):
    data=service.resources.catalog(db)
    endpoints={p['id']:p for p in data['endpoints']}
    result=[]
    for c in data['connections']:
        if not c['available']:
            continue
        from .native_permissions import catalog
        modes=c.get('permission_modes') or catalog(c['provider'])
        if not any(m['id']==access and m.get('supported',True) for m in modes):
            continue
        models=c.get('turn_models')
        if models is None:
            models=[{'id':m['model'],'name':m.get('display_name',m['model']),
                     'efforts':m.get('selection_efforts',m.get('efforts',[])),
                     'default_effort':m.get('default_effort','default')}
                    for m in endpoints[c['provider']]['model_catalog']['models'] if m.get('runnable')]
        result.append({k:c.get(k) for k in ('id','revision','provider','name','choice_label','model','effort','route','api_provider','api_name')} |
                      {'tier':'standard' if c.get('kind')=='partner_connection' else None,'turn_models':models})
    return result


def initial(service, db, row, plan, count, feedback):
    refs=(row['formal'].get('round_configs') or [{'stages':row['formal']['stages']}])[-1]['stages']
    def existing(ref):
        try:
            return choice(service.teamwork.member(db,ref))
        except ValueError:
            saved=next((u['member'] for u in plan['units'] if u['member']['reference']==ref),None)
            if not saved and (plan.get('coordinator') or {}).get('reference')==ref:
                saved=plan['coordinator']
            return choice(saved) if saved else None
    stages={stage:existing(refs[stage]) for stage in work_pdca.STAGES}
    coordinator=existing(row['formal'].get('coordinator',refs['plan']))
    start=row.get('round_offset',0)+row['formal']['rounds']+1
    assignments={'coordinator':coordinator,'round_configs':[
        {'round':start+i,'goal':feedback,'stages':deepcopy(stages)} for i in range(count)]}
    connections=connection_choices(service,db,row['authorization']['access'])
    warnings=[]
    apply_language(assignments,feedback,connections,warnings,fixed=row['mode']=='fixed')
    if row['mode']=='fixed' and count:
        assignments['coordinator']=deepcopy(assignments['round_configs'][0]['stages']['plan'])
    # The saved original choice and the last successful replacement are facts,
    # not an implicit request to repeat a rejected model or change the roster.
    from .partner_task import subscription_rejection
    runs=service.work_units.rows(db,row['item_id'])
    for run in runs:
        if not run.get('task_id') or not run.get('attempt_id'):
            continue
        task=service.store.task(run['task_id'],db)
        attempt=service.store.attempt(run['attempt_id'],db)
        proof=subscription_rejection(db,task,attempt)
        if not proof:
            continue
        stage=run['unit_key'].split('_')[1] if run['unit_key'].startswith('pdca_') else None
        if stage not in work_pdca.STAGES:
            continue
        completed=next((r for r in reversed(runs) if r['unit_key']==run['unit_key'] and
                        r.get('attempt_id') and service.store.attempt(r['attempt_id'],db)['state']=='COMPLETED'),None)
        extra=''
        if completed:
            spec=service.store.task(completed['task_id'],db)['spec']
            extra=f"；该阶段上次完成者为 {spec['provider']} · {spec['model']}"
        warnings.append({'path':'round_configs.0.stages.'+stage,'message':proof['message']+extra})
    return assignments,connections,warnings


def apply_language(assignments, text, connections, warnings, *, fixed=False):
    """Apply only explicit replacement clauses; ambiguity remains visible and unset."""
    for clause in re.split(r'[。；;\n]|[,，、](?=\s*(?:第|[PDCA](?![A-Za-z])|计划|执行|检查|改进|负责人|主持人))',text,flags=re.I):
        replacement=re.search(r'(?:改(?:为|成|用)|换(?:为|成|用)?|交给|让|由|使用|用)\s*(.+)',clause,re.I)
        if not replacement:
            continue
        target=clause[:replacement.start()]
        if (re.search(r'不要|不用|不必|无需|别|如果|假如|下次|以后|之后',target)
                or clause.strip().endswith(('?','？'))):
            continue
        wanted=replacement[1].strip().lower()
        stages=[s for s,names in STAGE_NAMES.items() if any(
            re.search(r'(?<![A-Za-z])'+re.escape(n)+r'(?![A-Za-z])',target,re.I) for n in names)]
        leader=bool(re.search(r'负责人|主持人|协调者',target))
        if leader and fixed:
            stages=list(dict.fromkeys([*stages,'plan']))
        if not stages and not leader:
            continue
        mentions=[(wanted.index(n),p) for p,names in ALIASES.items() for n in names if n in wanted]
        provider=min(mentions)[1] if mentions else None
        candidates=[c for c in connections if c['provider']==provider]
        if any(k in wanted for k in ('api','接口')):
            candidates=[c for c in candidates if c.get('route')=='api' or 'api' in str(c.get('choice_label','')).lower()]
        elif any(k in wanted for k in ('官方账号','官方登录','订阅')):
            candidates=[c for c in candidates if c.get('route')=='account' or not c.get('route') and 'api' not in str(c.get('choice_label','')).lower()]
        named=[c for c in candidates if str(c.get('name') or '').lower() in wanted or
               str(c.get('choice_label') or '\x00').lower() in wanted]
        candidates=named or candidates
        selected=None
        if len(candidates)==1:
            c=candidates[0]
            models=[m for m in c['turn_models'] if m['id'].lower() in wanted or
                    str(m.get('name') or '\x00').lower() in wanted]
            if not models and len(c['turn_models'])==1:
                models=c['turn_models']
            if len(models)==1:
                model=models[0]
                selected={'provider':c['provider'],'model':model['id'],
                          'effort':model.get('default_effort') or c.get('effort') or 'default',
                          'tier':c.get('tier') or 'standard',
                          'connection_id':c['id'],'connection_revision':str(c['revision'])}
        number=re.search(r'第\s*([0-9一二三四五六七八九十]+)\s*轮',target)
        wanted_round=None
        if number:
            raw=number[1]
            wanted_round=int(raw) if raw.isdecimal() else {'一':1,'二':2,'三':3,'四':4,'五':5,'六':6,'七':7,'八':8,'九':9,'十':10}.get(raw)
        targets=[('coordinator',assignments,'coordinator')] if leader else []
        for i,round_ in enumerate(assignments['round_configs']):
            if wanted_round is None or round_['round']==wanted_round:
                targets.extend((f'round_configs.{i}.stages.{stage}',round_['stages'],stage) for stage in stages)
        for path,obj,key in targets:
            obj[key]=deepcopy(selected)
            if selected is None:
                warnings.append({'path':path,'message':'请为「'+replacement[1].strip()+'」补选明确的连接和型号。'})


def freeze(service, db, row, proposal, submitted):
    expected=proposal['assignments']
    if (not isinstance(submitted,dict) or set(submitted)!={'coordinator','round_configs'} or
            not isinstance(submitted['round_configs'],list) or
            len(submitted['round_configs'])!=len(expected['round_configs'])):
        raise ValueError('新增轮次的成员设置已变化，请重新预览。')
    def resolve(value,path,original):
        if not isinstance(value,dict) or set(value)-PDCA_MODEL_FIELDS-{'name','reference'}:
            raise ValueError(path+'：请选择明确的连接和型号。')
        try:
            # Preserve a still current original member identity when untouched.
            if value==original and value.get('reference'):
                member=work_pdca.member(service,db,value['reference'])
            else:
                member=work_pdca.member(service,db,{k:value.get(k) for k in PDCA_MODEL_FIELDS})
            fixed_access(row['authorization']['access'],(member,))
            return member['reference']
        except (ValueError,KeyError) as exc:
            raise ValueError(path+'：'+str(exc)) from None
    configs=[]
    for i,(value,old) in enumerate(zip(submitted['round_configs'],expected['round_configs'])):
        if (not isinstance(value,dict) or set(value)-{'round','goal','stages'} or value.get('round')!=old['round']
                or not isinstance(value.get('goal'),str) or len(value['goal'])>4000
                or not isinstance(value.get('stages'),dict) or set(value['stages'])!=set(work_pdca.STAGES)):
            raise ValueError(f'第 {old["round"]} 轮的目标或成员设置无效。')
        configs.append({'goal':value['goal'],'stages':{stage:resolve(value['stages'][stage],
            f'第 {old["round"]} 轮 {stage}',old['stages'][stage]) for stage in work_pdca.STAGES}})
    coordinator=(configs[0]['stages']['plan'] if row['mode']=='fixed' else
                 resolve(submitted['coordinator'],'负责人／主持人',expected['coordinator']))
    return {'coordinator':coordinator,'round_configs':configs}
