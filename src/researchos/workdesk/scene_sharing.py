"""Share scene instructions with named dependencies and explicit local bindings."""
from .store import digest

def package_for(service,db,id,revision):
    row=service.c.get(db,'scene_preset',id)
    if revision != row['revision']:
        raise ValueError('场景版本变化，请重新读取。')
    deps=[]
    for field,kind in [('capabilities','capability'),('extensions','extension')]:
        for key in row[field]:
            item=service.c.get(db,kind,key)
            deps.append({'kind':kind,'name':item['name'],'revision':item['revision']})
    return {'format':'workdesk-scene/1','source_revision':revision,
            **{k:row[k] for k in ('name','scene','prompt','output')},'dependencies':deps}

def reviewed(service,db,p):
    package=p.get('package')
    if not isinstance(package,dict) or set(package)!={'format','source_revision','name','scene','prompt','output','dependencies'} or package['format']!='workdesk-scene/1':
        raise ValueError('场景包字段或格式无效。')
    for key,size in [('name',100),('source_revision',160),('scene',64),('prompt',16000),('output',4000)]:
        if not isinstance(package[key],str) or len(package[key])>size:raise ValueError('场景包内容无效。')
    deps=package['dependencies'];bindings=p.get('bindings',[])
    if not isinstance(deps,list) or len(deps)>60 or not isinstance(bindings,list) or len(deps)!=len(bindings):
        raise ValueError('请为每项依赖选择本机连接或能力。')
    fields={'capability':'capabilities','extension':'extensions'}
    payload={k:package[k] for k in ('name','scene','prompt','output')}
    payload.update(capabilities=[],extensions=[])
    actual=[]
    for dep,b in zip(deps,bindings):
        if not isinstance(dep,dict) or set(dep)!={'kind','name','revision'} or any(not isinstance(x,str) or not x or len(x)>256 for x in dep.values()) or dep['kind'] not in fields:
            raise ValueError('场景依赖无效。')
        if not isinstance(b,dict) or set(b)!={'id','revision'}:raise ValueError('本机绑定无效。')
        row=service.c.get(db,dep['kind'],b['id'])
        if not row['enabled'] or row['revision']!=b['revision']:raise ValueError('本机依赖已变化或已停用，请重新预览。')
        payload[fields[dep['kind']]].append(b['id'])
        actual.append({'kind':dep['kind'],'id':b['id'],'revision':row['revision'],'name':row['name']})
    if p.get('id'):
        old=service.entry(db,p)
        payload.update(id=old['id'],revision=old['revision'])
    receipt=service.save(db,payload)
    row=receipt['preset']
    service.c.put(db,'scene_shared_revision',{'id':'shared:'+row['revision'],'owner':row['id'],
        'revision':row['revision'],'source_revision':package['source_revision'],'package':package,
        'bindings':actual,'digest':digest(package)})
    return {**receipt,'source_revision':package['source_revision'],'digest':digest(package)}
