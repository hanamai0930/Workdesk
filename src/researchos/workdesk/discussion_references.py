"""Read-only local record references, frozen at the user message transaction."""
from copy import deepcopy
import json
import re
import time
from urllib.parse import quote,unquote,urlsplit

from . import memory_privacy
from .store import canonical,digest,uid


KINDS={'task','cooperation','chat','dialogue','discussion'}
SNAPSHOT='discussion_reference_snapshot'


def workspace_message_href(location, message_id=None):
    side = 'work' if location.get('side') == 'work' else 'chat'
    href = '#workspace/' + '/'.join(quote(part, safe='') for part in (location['chat_id'], location['channel'], side))
    return href + '/message/' + quote(message_id, safe='') if message_id else href


def selected_text(room, refs):
    """Freeze the exact original and Unicode code point range selected by Human."""
    from .discussion_rooms import text_hash

    if not isinstance(refs, list) or len(refs) > 12:
        raise ValueError('请选择最多 12 个消息片段。')
    messages = {message['id']: message for message in room['messages']}
    protected = memory_privacy.room_markers(room) if refs else {}
    frozen = []
    seen = set()
    for ref in refs:
        if not isinstance(ref, dict) or set(ref) != {'message_id', 'revision', 'text_sha256', 'start', 'end'}:
            raise ValueError('消息片段缺少原文版本或选区。')
        message_id = ref['message_id']
        if not isinstance(message_id, str) or message_id not in messages:
            raise ValueError('所引消息不在当前聊天位置。')
        message = messages[message_id]
        original, start, end = message['text'], ref['start'], ref['end']
        if type(ref['revision']) is not int or ref['revision'] != message['revision'] or ref['text_sha256'] != text_hash(original):
            raise ValueError('所引消息版本已变化，请重新选取。')
        if type(start) is not int or type(end) is not int or not 0 <= start < end <= len(original):
            raise ValueError('消息片段选区超出原文。')
        marker = protected.get(message_id)
        if marker:
            # Never freeze the entire original merely because the user selected
            # a public sentence next to a private one.
            visible = memory_privacy.project(message, marker)
            if not visible or any(s['start'] < end and s['end'] > start for s in marker['spans']):
                raise ValueError('所选片段含受限内容，请只选择可以共享的部分。')
            message = visible
        key = (message_id, start, end)
        if key in seen:
            raise ValueError('同一个消息片段只需引用一次。')
        seen.add(key)
        value = {**ref, 'room_id': room['id'], 'text': original[start:end], 'original_text': message['text'],
                 **{key: deepcopy(message[key]) for key in ('role', 'at', 'member', 'source') if key in message}}
        if room.get('location'):
            value.update(location=room['location'].copy(), href=workspace_message_href(room['location'], message_id))
        frozen.append(value)
    if sum(len(item['original_text']) for item in frozen) > 100000:
        raise ValueError('引用原文过长，请减少所选消息。')
    return frozen


def title_key(text):
    return re.sub(r'\s+','',text).casefold()


def source_project(service,db,kind,identity,project):
    scope=db.execute('SELECT project_id FROM record_scopes WHERE kind=? AND record_id=?',(kind,identity)).fetchone()
    project=scope[0] if scope else project
    if project:
        service.work_records.guard_project(db,project)
        if not db.execute('SELECT 1 FROM projects WHERE id=?',(project,)).fetchone():
            raise ValueError('引用来源的项目已不存在。')
    return project


def directory(service,db,query=''):
    if not isinstance(query,str) or len(query)>200:
        raise ValueError('引用搜索文字最多200字。')
    records=[]
    protected_titles=set()
    reviewed_titles = {row[0]: row[1] for row in db.execute("""SELECT id, data->>'$.title'
        FROM collaboration WHERE kind='workspace_chat' AND data->>'$.title_policy_version'=2
        AND data->>'$.title_source_command' IS NOT NULL""")}
    work_titles = {row[0]: (row[1],row[2]) for row in db.execute("""SELECT data->>'$.task_id',
        data->>'$.title', data->>'$.privacy_review' FROM collaboration WHERE kind='workspace_work'""")}
    restricted = {row[0] for row in db.execute("""SELECT coalesce(data->>'$.task_id',data->>'$.item_id')
        FROM collaboration WHERE kind IN ('workspace_work','workspace_collaboration')
        AND json_extract(data,'$.memory_privacy') IS NOT NULL""")}
    for row in db.execute("""SELECT i.id,i.title,i.project_id,i.state,i.revision,i.updated,c.data
            FROM work_items i JOIN collaboration c ON c.kind='work_cooperation_conversation'
            AND c.id='cooperation-conversation:'||i.id ORDER BY i.updated DESC"""):
        chat=json.loads(row['data'])
        display=service.work_records.display(db,'item',row['id'])
        if display.get('deleted') or row['id'] in restricted:
            continue
        records.append({'kind':'cooperation','id':row['id'],'title':display.get('title') or row['title'],
            'project_id':display.get('project',row['project_id']),'state':chat.get('state',row['state']),
            'revision':digest([row['revision'],chat.get('revision'),display]),'updated':row['updated'],
            'href':'#work-items/conversation/'+row['id']})
    for row in service.work_records.task_rows(db,all_rows=True):
        meta=json.loads(row['cooperative']) if isinstance(row.get('cooperative'),str) else row.get('cooperative') or {}
        work_title, review = work_titles.get(row['id'], (None,None))
        if meta.get('memory_privacy') or row['id'] in restricted or review not in (None,'resolved'):
            continue
        if (row.get('work_mode')=='cooperative' or meta) and not meta.get('room_id'):
            continue
        display=service.work_records.display(db,'task',row['id'])
        if display.get('deleted'):
            continue
        view=service.work_records.view(db,'task',row,display)
        records.append({'kind':'task','id':row['id'],'title':display.get('title') or work_title or view['title'],
            '_reviewed': review == 'resolved' and not display.get('title'), 'project_id':view['project'],
            'state':row['state'],'revision':view['revision'],'updated':row['updated'],'href':'#work/task/'+row['id']})
    for kind,stored,href in [('chat','ui_chat','#chat/'),('dialogue','dialogue','#work/dialogue/'),('discussion','discussion_room','#discussion/')]:
        for row in service.collaboration.all(db,stored):
            if row.get('deleted') or row.get('state')=='DELETED':
                continue
            if kind == 'discussion':
                # A user can tighten the scope after a task has completed.
                hidden = memory_privacy.room_markers(row)
                if hidden:
                    place = (row.get('location') or {}).get('chat_id')
                    if place:
                        protected_titles.add(place)
                restricted.update(m['source']['task_id'] for m in row.get('messages', ())
                                  if m['id'] in hidden and (m.get('source') or {}).get('task_id'))
            if kind=='chat' and db.execute("SELECT 1 FROM collaboration WHERE kind='ui_chat_deleted' AND json_extract(data,'$.chat_id')=?",(row['id'],)).fetchone():
                continue
            display=service.work_records.display(db,kind,row['id'])
            if display.get('deleted'):
                continue
            records.append({'kind':kind,'id':row['id'],'title':display.get('title') or row.get('title') or '未命名聊天',
                '_chat':(row.get('location') or {}).get('chat_id'),
                '_reviewed':kind=='chat' and bool(row.get('title_source_message')) and not display.get('title'),
                'project_id':display.get('project',row.get('project_id',row.get('project'))),
                'state':'RUNNING' if row.get('pending') else row.get('state','SAVED'),
                'revision':row.get('revision',0),'updated':row.get('updated',row.get('created',0)),'href':href+row['id']})
    visible=[]
    checked_titles={}
    for entry in records:
        if entry['kind'] == 'task' and entry['id'] in restricted:
            continue
        place = entry.pop('_chat', None)
        if place in protected_titles:
            # A sibling channel may still carry an old automatic title after
            # its source has been restricted. Resolve the current chat once.
            if place not in checked_titles:
                try:
                    checked_titles[place] = service.workspace_chats.chat(db, place)['title']
                except ValueError:
                    checked_titles[place] = '未命名聊天'
            entry['title'] = checked_titles[place]
        reviewed = entry.pop('_reviewed', False)
        if place in reviewed_titles:
            entry['title'] = reviewed_titles[place]
        elif not reviewed:
            entry['title'] = memory_privacy.public_text(entry['title'], '未命名记录')
        try:
            entry['project_id']=source_project(service,db,'item' if entry['kind']=='cooperation' else entry['kind'],entry['id'],entry['project_id'])
        except ValueError:
            continue
        if query and title_key(query) not in title_key(entry['title']) and query not in entry['id']:
            continue
        project=db.execute('SELECT name FROM projects WHERE id=?',(entry['project_id'],)).fetchone() if entry['project_id'] else None
        entry['project_name']=project[0] if project else None
        entry['reference']={'kind':entry['kind'],'id':entry['id'],'mode':'related'}
        visible.append(entry)
    return sorted(visible,key=lambda r:r.get('updated') or 0,reverse=True)


def catalog(service,query=''):
    with service.store.read() as db:
        rows=directory(service,db,query)
    return {'references':rows[:100],'has_more':len(rows)>100,'no_dispatch':True}


def link_reference(link):
    parsed=urlsplit(link.rstrip(')>]。，；;'))
    if parsed.scheme and (parsed.scheme not in ('http','https') or parsed.hostname not in ('localhost','127.0.0.1','::1')):
        raise ValueError('引用链接须指向本机 Workdesk 记录。')
    fragment=unquote(parsed.fragment) if parsed.fragment else link.lstrip('#')
    routes=[(r'work-items/(?:conversation|item)/([^/?#]+)','cooperation'),
            (r'(?:work|control)/task/([^/?#]+)','task'),(r'chat/([^/?#]+)','chat'),
            (r'work/dialogue/([^/?#]+)','dialogue'),(r'discussion/([^/?#]+)','discussion')]
    for pattern,kind in routes:
        match=re.match('^'+pattern+r'(?:[/?].*)?$',fragment)
        if match:
            return {'kind':kind,'id':match[1],'mode':'related'}
    raise ValueError('该链接没有指向可引用的本机任务或聊天。')


_NEW_TITLE = re.compile(
    r'(?:新开|另开|新建|创建|开设|建|(?<!打)开)\s*[一个条新的空白独立群私]*\s*(?:聊天|对话|讨论室)'
    r'\s*[「“《"\x27][^」”》"\x27]{1,160}[」”》"\x27]')


def from_text(service,db,text,candidates):
    text = _NEW_TITLE.sub(' ', text)
    found=[]
    for match in re.finditer(r'(?:https?://[^\s<>"\x27]+)?#(?:work-items/(?:conversation|item)|(?:work|control)/task|chat|work/dialogue|discussion)/[^\s<>"\x27]+',text):
        parsed=urlsplit(match[0])
        if parsed.scheme and parsed.hostname not in ('localhost','127.0.0.1','::1'):
            continue
        found.append(link_reference(match[0]))
    requests=re.findall(r'(合作任务|独立任务|工作任务|任务|聊天|对话|讨论室)\s*[「“《"\x27]([^」”》"\x27]{1,160})[」”》"\x27]',text)
    for label,title in requests:
        kinds=({'task','cooperation'} if '任务' in label else {'discussion'} if label=='讨论室' else
               {'chat'} if label=='聊天' else {'chat','dialogue','discussion','cooperation'})
        eligible=[r for r in candidates if r['kind'] in kinds]
        hits=[r for r in eligible if title_key(r['title'])==title_key(title)]
        if not hits:
            hits=[r for r in eligible if len(title_key(title))>=2 and title_key(title) in title_key(r['title'])]
        if len(hits)!=1:
            if hits:
                choices='；'.join(r['title']+'（'+str(r.get('project_name') or '未归项目')+'，'+r['id'][:8]+'）' for r in hits[:5])
                raise ValueError('所指名称有多条记录，请补充项目或引用链接：'+choices)
            raise ValueError('本机没有找到所指任务或聊天「'+title+'」。请核对名称或粘贴引用链接。')
        found.append(hits[0]['reference'])
    # An unquoted, unmistakable existing title is sufficient when the user
    # explicitly calls it a task/chat. Generic conversational nouns are not.
    for entry in candidates:
        if requests:
            break
        title=entry['title']
        if len(title_key(title))<3:
            continue
        at=text.casefold().find(title.casefold())
        if at<0 or not re.search(r'任务|聊天|对话|讨论|工作',text[max(0,at-14):at+len(title)+14]):
            continue
        same=[r for r in candidates if title_key(r['title'])==title_key(title)]
        if len(same)>1:
            raise ValueError('「'+title+'」有重名记录，请补充项目或引用链接。')
        found.append(entry['reference'])
    return found


def public_messages(service,db,kind,row):
    result=[]
    messages=list(row.get('messages',[]))
    if kind=='chat' and row.get('route')!='api':
        messages.extend(row.get('saved_openings',[]))
        if row.get('prompt') and not any(m.get('content',m.get('text'))==row['prompt'] for m in messages):
            messages.append({'id':'opening:'+row['id']+':'+digest(row['prompt'])[:16],
                'revision':1,'role':'human','content':row['prompt'],'created':row.get('updated',row.get('created'))})
    for i,message in enumerate(memory_privacy.shared_messages({**row, 'messages': messages})):
        role=message.get('role','assistant')
        text=message.get('text',message.get('content',''))
        if not text and message.get('task_id'):
            service.work_records.guard(db,'task',message['task_id'])
            attempts=[service.store.attempt_row(r) for r in db.execute('SELECT * FROM attempts WHERE task_id=? ORDER BY started,id',(message['task_id'],))]
            text=(attempts[-1].get('result') or {}).get('answer','') if attempts else ''
        if not isinstance(text,str) or not text:
            continue
        result.append({'id':message.get('id') or kind+':'+str(i),'revision':message.get('revision',1),
            'role':role,'text':text,'at':message.get('at',message.get('created'))})
    return result


def snapshot(service,db,entry):
    kind,identity=entry['kind'],entry['id']
    data={'kind':kind,'id':identity,'title':entry['title'],'href':entry['href'],'project_id':entry['project_id'],
          'revision':entry['revision'],'state':entry['state'],'messages':[]}
    if kind=='cooperation':
        service.work_records.guard(db,'item',identity)
        item=service.work_items.item(db,identity)
        row=service.cooperation_conversation.stored(db,identity)
        flow=service.work_flows.current(db,identity)
        from .cooperation_activity import transcript
        messages,turns=transcript(service,db,item,row['messages'])
        data['messages']=public_messages(service,db,kind,{'messages':messages})
        for turn in turns:
            if turn.get('text') and not turn.get('represented_by_message'):
                data['messages'].append({'id':turn['id'],'revision':1,'role':'assistant','text':turn['text'],
                    'at':turn.get('started_at'),'round':turn.get('round'),'stage':turn['stage'],'state':turn['state'],
                    'provider':turn['provider'],'model':turn['model']})
        data['current']={k:item[k] for k in ('goal','progress','next_step','acceptance','constraints_text')}
        data['current']['flow_state']=flow.get('state') if flow else row['state']
        data['stages']=[{k:t.get(k) for k in ('id','round','stage','state','provider','model','started_at','ended_at')} for t in turns]
        data['delivery']=deepcopy((flow or {}).get('delivery'))
    elif kind=='task':
        service.work_records.guard(db,'task',identity)
        task=service.store.task(identity,db)
        if task['spec'].get('interaction')=='chat':
            raise ValueError('该执行属于Chat，请引用对应聊天记录。')
        meta=task['spec'].get('cooperative') or {}
        source = db.execute("SELECT data FROM collaboration WHERE kind='workspace_work' AND id=?",
                            ('workspace-work:' + identity,)).fetchone()
        work = json.loads(source[0]) if source else None
        if (meta.get('memory_privacy') or work and memory_privacy.protected_work(work) or
                not work and not meta and memory_privacy.identify(task['spec']['goal'])):
            raise ValueError('受限原文不能转作其他聊天的引用。')
        if meta.get('item_id'):
            raise ValueError('这是合作中的内部执行，请引用所属合作任务。')
        # The execution prompt includes excerpts from other rooms. Only the
        # original instruction belongs to the referenced Work task.
        goal = task['spec']['goal'] if not meta else '讨论中的直接执行'
        if work:
            goal = work['instructions'][0]['text']
            data['workspace_instruction_id'] = work['instructions'][0]['id']
        data['current']={'state':task['state'],'provider':task['spec']['provider'],'model':task['spec']['model'],
            'goal':goal}
        data['messages']=[{'id':identity+':goal','revision':1,'role':'user','text':data['current']['goal']}]
        attempts=[service.store.attempt_row(r) for r in db.execute('SELECT * FROM attempts WHERE task_id=? ORDER BY started,id',(identity,))]
        for attempt in attempts:
            result=attempt.get('result') or {}
            answer=result.get('answer') or ''
            if answer:
                from .discussion_actions import prose_prefix
                answer=prose_prefix(answer)
                data['messages'].append({'id':attempt['id'],'revision':1,'role':'assistant','text':answer,
                    'state':attempt['state'],'at':attempt['started']})
        data['current']['latest_attempt']=({k:attempts[-1].get(k) for k in ('id','state','started','session_id')} if attempts else None)
        results=[r for r in service.collaboration.all(db,'work_result') if r['task_id']==identity]
        data['delivery']=[{'id':r['id'],'revision':r['revision'],'manifest':r['snapshot']['manifest']} for r in results]
    else:
        stored={'chat':'ui_chat','dialogue':'dialogue','discussion':'discussion_room'}[kind]
        row=service.collaboration.get(db,stored,identity)
        data['messages']=public_messages(service,db,kind,row)
        if kind=='chat' and row.get('route')!='api':
            data['availability']='仅本机保存的正文和开场；未读取官网或云端聊天历史。'
        if kind=='discussion':
            hidden = memory_privacy.room_markers(row)
            data['drafts']=[{k:d[k] for k in ('id','revision','text','work_item_id') if k in d}
                            for d in row.get('drafts',[]) if not any(mid in hidden for mid in d.get('message_ids',()))]
    return data


def text_reference_requested(text):
    if re.search(r'#(?:work-items/(?:conversation|item)|(?:work|control)/task|chat|work/dialogue|discussion)/',text):
        return True
    if re.search(r'(?:任务|聊天|对话|讨论室)\s*[「“《"\x27]',text):
        return True
    return bool(re.search(r'任务|聊天|对话|讨论室|工作记录',text) and re.search(
        r'引用|参考|查看|看一下|请看|读取|请读|对照|比较|提到的|说的|进展|状态|到哪|哪一步',text))


def followup_references(room,text):
    if re.search(r'换(?:个|一个)?话题|另(?:个|一个)话题|聊(?:点)?别的|(?:先|暂时)?不(?:再)?(?:聊|讨论|谈)|先放(?:下|一边|着)',text):
        return [],None
    task=bool(re.search(r'(?:这个|该|这项|那个|刚(?:才)?引用的|刚才的)(?:工作)?任务|这项工作',text))
    chat=bool(re.search(r'(?:这个|该|这次|那个|刚(?:才)?引用的|刚才的)(?:对话|聊天|讨论|记录)|刚引用的那段',text))
    generic=bool(re.fullmatch(r'\s*(?:那|那么)?它?(?:现在|目前)(?:(?:呢|怎么样|如何|到哪|进展呢|进展怎么样|到哪一步)了?)?[?？。！!\s]*',text))
    if not (task or chat or generic):
        return [],None
    last=next((m for m in reversed(room['messages']) if m.get('role')=='user'),None)
    if not last or not last.get('references'):
        return [],None
    refs=last['references']
    if task:
        refs=[r for r in refs if r['kind'] in ('task','cooperation')]
    elif chat:
        refs=[r for r in refs if r['kind'] in ('chat','dialogue','discussion','cooperation')]
    named=[r for r in refs if len(title_key(r['title']))>=2 and title_key(r['title']) in title_key(text)]
    if named:
        refs=named
    if len(refs)>1:
        raise ValueError('刚才引用了多项记录，请说明要接着看的名称或补充对应引用，暂不猜选。')
    if not refs:
        return [],None
    ref=refs[0]
    value={'kind':ref['kind'],'id':ref['id'],'mode':'current' if ref['kind'] in ('task','cooperation') else 'related',
           'project_id':ref['project_id']}
    if re.search(r'那段|这段|该片段',text):
        value['message_ids']=[a['id'] for a in ref.get('anchors',[])]
    return [value],last['id']


def resolve(service,db,room,message,text,requested=None,*,explicit_only=False):
    if not explicit_only:
        text = _NEW_TITLE.sub(' ', text)
    if requested is None:
        requested=[]
    if not isinstance(requested,list) or len(requested)>8:
        raise ValueError('每条消息最多引用8项本机任务或聊天。')
    inherited=None
    explicit=explicit_only or bool(re.search(r'#(?:work-items/|work/task/|control/task/|chat/|work/dialogue/|discussion/)|(?:任务|聊天|对话|讨论室)\s*[「“《"\x27]',text))
    if not requested and not explicit:
        requested,inherited=followup_references(room,text)
    textual=not explicit_only and text_reference_requested(text)
    if not requested and not textual:
        return []
    candidates=directory(service,db)
    refs=deepcopy(requested)+(from_text(service,db,text,[r for r in candidates if not (r['kind']=='discussion' and r['id']==room['id'])]) if textual else [])
    resolved=[]
    seen=set()
    whole=not explicit_only and bool(re.search(r'(?:整次|整个|完整|全部)(?:的)?(?:聊天|对话|讨论|记录)|聊天全文|对话全文',text))
    for ref in refs:
        if not isinstance(ref,dict) or set(ref)-{'kind','id','mode','revision','project_id','message_ids'}:
            raise ValueError('引用对象格式无效。')
        kind,identity=ref.get('kind'),ref.get('id')
        if kind not in KINDS or not isinstance(identity,str):
            raise ValueError('引用对象身份无效。')
        if (kind,identity) in seen:
            continue
        seen.add((kind,identity))
        entry=next((r for r in candidates if r['kind']==kind and r['id']==identity),None)
        if not entry:
            raise ValueError('所引用记录已删除、不在当前资料库或不可读取。')
        if ref.get('project_id',entry['project_id'])!=entry['project_id']:
            raise ValueError('所引用记录不属于指定项目范围。')
        mode='whole' if whole else ref.get('mode','related')
        if mode not in ('whole','related','current'):
            raise ValueError('请选择整次记录、相关片段或当前状态。')
        if mode=='whole' and 'revision' in ref and ref['revision']!=entry['revision']:
            raise ValueError('整次聊天的版本已变化，请刷新引用后发送。')
        data=snapshot(service,db,entry)
        if ref.get('message_ids'):
            ids=ref['message_ids']
            if not isinstance(ids,list) or len(ids)>100 or any(not isinstance(i,str) for i in ids):
                raise ValueError('引用片段选择无效。')
            selected=[m for m in data['messages'] if m['id'] in ids]
            if len(selected)!=len(set(ids)):
                raise ValueError('所选来源消息已变化。')
            data['messages']=selected
        from .discussion_rooms import topic_terms,excerpt,text_hash
        if mode=='current':
            data['messages']=data['messages'][-2:]
        elif mode=='related':
            terms=topic_terms(text)
            ranked=sorted(enumerate(data['messages']),key=lambda p:(sum(t in p[1]['text'].lower() for t in terms),p[0]),reverse=True)
            indexes={i for i,_ in ranked[:6]}
            messages=[]
            for i,m in enumerate(data['messages']):
                if i not in indexes:
                    continue
                value=deepcopy(m)
                value['text'],cut=excerpt(m['text'],terms,1600)
                if cut:
                    value['excerpt']=cut
                value['original_text_sha256']=text_hash(m['text'])
                messages.append(value)
            data['messages']=messages
            if 'drafts' in data:
                data['drafts']=data['drafts'][-2:]
        if len(resolved)>=8:
            raise ValueError('每条消息最多引用8项本机任务或聊天。')
        captured=time.time()
        hash_=digest(data)
        saved={'id':'discussion-reference:'+uid(),'room_id':room['id'],'message_id':message['id'],
               'captured_at':captured,'snapshot_hash':hash_,'snapshot':data,'mode':mode}
        service.collaboration.put(db,SNAPSHOT,saved)
        resolved.append({k:entry[k] for k in ('kind','id','title','href','project_id','revision')}|
            {'mode':mode,'captured_at':captured,'snapshot_hash':hash_,'snapshot_id':saved['id'],
             **({'continued_from_message_id':inherited} if inherited else {}),
             'anchors':[{'id':m['id'],'revision':m.get('revision',1),
                'text_sha256':m.get('original_text_sha256') or text_hash(m['text']),
                'excerpt':m['text'][:200],**({'start':m['excerpt']['start'],'end':m['excerpt']['end']} if m.get('excerpt') else {})}
                for m in data['messages']]})
    return resolved


def prompt_context(service,db,refs):
    if not refs:
        return []
    result=[]
    candidates=directory(service,db)
    for ref in refs:
        if ref.get('unavailable') or not ref.get('snapshot_id'):
            raise ValueError('引用来源已删除或不可读取，请重新引用其他记录。')
        entry = next((r for r in candidates if r['kind']==ref['kind'] and r['id']==ref['id'] and r['project_id']==ref['project_id']), None)
        if not entry:
            raise ValueError('引用来源已删除或项目范围已变化，请重新引用。')
        saved=service.collaboration.get(db,SNAPSHOT,ref['snapshot_id'])
        if saved['snapshot_hash']!=ref['snapshot_hash'] or digest(saved['snapshot'])!=ref['snapshot_hash']:
            raise ValueError('本机引用快照已变化，请重新引用。')
        if ref['kind']=='task' and not saved['snapshot'].get('workspace_instruction_id'):
            # Legacy Work snapshots may contain the complete execution prompt.
            if db.execute("SELECT 1 FROM collaboration WHERE kind='workspace_work' AND id=?",
                          ('workspace-work:' + ref['id'],)).fetchone():
                raise ValueError('旧任务引用含执行上下文，请重新引用原任务。')
        if ref['kind'] in ('discussion', 'chat', 'dialogue'):
            from .discussion_rooms import text_hash
            kind = {'discussion':'discussion_room', 'chat':'ui_chat', 'dialogue':'dialogue'}[ref['kind']]
            row = service.collaboration.get(db, kind, ref['id'])
            hidden = memory_privacy.room_markers(row)
            if hidden:
                visible = {m['id']:m['text'] for m in public_messages(service, db, ref['kind'], row)}
                for item in saved['snapshot']['messages']:
                    if item['id'] not in hidden:
                        continue
                    expected = item.get('original_text_sha256') or text_hash(item['text'])
                    if item['id'] not in visible or text_hash(visible[item['id']]) != expected:
                        raise ValueError('原文阅读权限已收窄，请重新引用可共享的片段。')
        # Do not modify a frozen snapshot or replay a title whose source
        # is no longer public. Preserve ordinary renames.
        if (ref['kind'] in ('discussion', 'chat', 'dialogue') and saved['snapshot'].get('title') != entry['title']
                and (hidden or entry['title'] in ('新聊天', '未命名聊天', '未命名记录'))):
            raise ValueError('原文阅读权限已收窄，请重新引用可共享的片段。')
        result.append({'captured_at':saved['captured_at'],'snapshot_hash':saved['snapshot_hash'],'mode':saved['mode'],
                       'content':saved['snapshot']})
    if len(canonical(result))>140000:
        raise ValueError('引用的整次记录过长，请改为相关片段或缩小引用范围。')
    return result


def display_references(service,db,refs,visible=None):
    if visible is None:
        visible={(r['kind'],r['id'],r['project_id']) for r in directory(service,db)}
    result=[]
    for ref in refs:
        value=deepcopy(ref)
        if (ref['kind'],ref['id'],ref['project_id']) not in visible:
            value.update(unavailable=True,anchors=[],availability='来源已删除或不可读取；旧引用正文停止提供。')
        result.append(value)
    return result


def purge_chat_references(service,db,ids):
    """Remove cached Chat text in the caller's existing chat.delete transaction.

    Historical native execution inputs and already-written room replies remain
    their own records; this function removes snapshots and reference previews.
    """
    ids=set(ids)
    if not ids:
        return {'snapshots':0,'rooms':0}
    if any(not isinstance(i,str) or not i for i in ids):
        raise ValueError('待清理的聊天身份无效。')
    where="kind=? AND json_extract(data,'$.snapshot.kind')='chat' AND json_extract(data,'$.snapshot.id') IN ("+','.join('?' for _ in ids)+')'
    args=[SNAPSHOT,*sorted(ids)]
    cached=[r[0] for r in db.execute('SELECT id FROM collaboration WHERE '+where,args)]
    db.execute('DELETE FROM collaboration WHERE '+where,args)
    changed=0
    for room in service.collaboration.all(db,'discussion_room'):
        dirty=False
        records=[*room.get('messages',[]),*room.get('action_messages',[]),*room.get('drafts',[])]
        if room.get('pending'):
            records.append(room['pending'])
        for record in records:
            for ref in record.get('references',[]):
                if ref.get('kind')=='chat' and ref.get('id') in ids:
                    ref.update(title='已删除的聊天',anchors=[],unavailable=True,
                               availability='来源聊天已删除；缓存正文与引用预览已清理。')
                    ref.pop('snapshot_id',None)
                    ref.pop('snapshot_hash',None)
                    dirty=True
        if dirty:
            room['revision']+=1
            room['updated']=time.time()
            service.collaboration.put(db,'discussion_room',room)
            changed+=1
    return {'snapshots':len(cached),'rooms':changed}
