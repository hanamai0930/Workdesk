"""Workspace operations available to the current addressed partner.

Prepare runs twice (proposal and authorization check). Only the host resolves identifiers,
bindings, destinations and file versions. No model-supplied paths or command names.
"""
import json
from pathlib import Path
from urllib.parse import quote

from . import memory_privacy
from .cooperation_followup_members import ALIASES
from .plan_journal import PLAN, _href
from .resource_space import fold
from .store import ACTIVE, UNKNOWN, digest
from .task_plans import TaskPlans
from .workspace_handoff import destination_member
from .workspace_work import delivery_manifest, display_title
from .workspace_transcript import PARTNERS

GUIDE = (
    'project_create 新建托管项目(title)，同时开聊天则 target 写聊天标题。登记已有项目用change=登记。'
    'chat_create 新建聊天(title)，默认在当前项目或独立聊天，target 仅填用户指定的已有项目全名。'
    '接续给自己时省略 partner，沿用本轮连接、型号和强度。换人时 partner 只写接收伙伴名，群聊另写 change=群聊，只点名一人。'
    '由你区分原处回答和委托新聊天的内容。只开空白聊天、预选伙伴或要求先别发时省略 content。'
    '同时让你总结当前进度，未指定交给新聊天时，直接在这里回答。要求简短就用一两句说清进度和待办。'
    '指定新聊天接任务或接收消息时，content 写直接发给接收伙伴的完整首条正文，勿在这里代做或让用户重发。'
    '明确要求空白续接并继续做时仍用 chat_create，由你在 content 交代目标、进度、待办、约束和允许传递的文件版本，不搬运旧历史。'
    '新聊天需用工具、出图或改文件时同一条加 execution=work，可选 file 为一个项目相对交付文件。不要同时申请另一轮。'
    'project_organize / chat_organize 整理当前项目或聊天(change=置顶/取消置顶/归档/取消归档/重命名，改名写title)。'
    'chat_organize(change=转入项目,target项目名称)在指定项目创建当前聊天分支。chat_continue 开续篇(title,可选content交接说明)。draft_save 存草稿(title,content)。'
    'knowledge_create 收录共享知识(title,content,target方向)，knowledge_edit 追加(target原题,content,可选title方向)。'
    'resource_collect 收藏已交付文件(target相对文件名)或新建资料页(title,content)，change=整理时target指原资料名，title为目标方向，content为出处备注。'
    'resource_trash / resource_restore 回收或恢复(target资料全名)。work_stop 停止本对话工作(target准确标题)。'
)
INSPECT = {'project_find', 'source_find', 'draft_get', 'run_find', 'plan_history'}
FIELDS = {
    'project_create':'title target partner change content execution file',
    'chat_create':'title target partner change content execution file',
    'work_request':'title content file',
    'project_organize':'change title target', 'chat_organize':'change title target',
    'chat_continue':'title content', 'draft_save':'title content target',
    'knowledge_create':'title content target', 'knowledge_edit':'title content target',
    'resource_collect':'title content target change', 'resource_trash':'target',
    'resource_restore':'target', 'work_stop':'target',
}


def one(items, label):
    if not items:
        raise ValueError('未找到' + label + '，请核对名称和所在位置。')
    if len(items) != 1:
        raise ValueError('有多个同名' + label + '，请在原页面选定具体对象。')
    return items[0]


def required(args, key, label):
    if not args.get(key):
        raise ValueError('请说明' + label + '。')
    return args[key]


def projects(service, db):
    return [row for row, meta in service.work_records.project_rows(db)
            if meta.get('workspace_kind') != 'pure' and not meta.get('removed') and not meta.get('directory_execution_only')]


def current_project(service, db, source, *, archived=False):
    if source['project_id'] and service.workspace_chats.locations.kind(db,source['project_id'])!='pure':
        row = one([p for p in projects(service, db) if p['id'] == source['project_id']], '当前项目')
        if row['archived'] and not archived:
            raise ValueError('项目已归档，请先核对项目。')
        return row


def named_group_work(work, source, text):
    # In group Chat only, a Human can name their own running task for a status
    # card or stop proposal. No transcript or result is returned to another model.
    if (source['channel'] != 'group' or not source.get('message_ref') or not text
            or work.get('automatic_title') or work.get('privacy_floor')
            or work.get('memory_privacy') != {'forbidden':True,'pending':True}):
        return False
    *past, current = work['instructions']
    if (current.get('privacy_floor') or current.get('memory_privacy') != work['memory_privacy']
            or any(memory_privacy.rules(i) for i in past)):
        return False
    return any(left + work['title'] + right in text for left,right in ('「」','“”','《》','""'))


def work_rows(service, db, source, *, active=False, user_text=''):
    for raw, in db.execute("""SELECT data FROM collaboration WHERE kind='workspace_work'
            AND data->>'$.origin.chat_id'=? AND data->>'$.origin.channel'=? AND data->>'$.project_id'=?
            ORDER BY updated DESC""", (source['chat_id'], source['channel'], source['project_id'])):
        work = json.loads(raw)
        if work['task_id'] == source.get('task_id') or service.work_records.display(db, 'task', work['task_id']).get('deleted'):
            continue
        # Never use another channel's titles or reveal a protected transcript.
        if work.get('privacy_floor') or (memory_privacy.protected_work(work) and not (
                active and work.get('privacy_review') == 'pending' and
                (source['channel'] == work['partner_id'] == source['partner'] or named_group_work(work,source,user_text)))):
            continue
        attempt = service.store.attempt(work['instructions'][-1]['attempt_id'], db)
        if active and (attempt['state'] not in ACTIVE or attempt['stop_requested']):
            continue
        yield work, attempt


def inspect(service, db, source, action, args, text):
    query = args.get('query', '')
    project_id = source['project_id']
    if action == 'project_find':
        p = current_project(service, db, source)
        if query and query in text:
            found = [row for row in projects(service,db) if row['name']==query]
            return {'name':query,'matches':len(found),'href':'#projects'}
        return {'current':p['name'] if p else None}
    if action == 'run_find':
        rows = [{'title':display_title(w),'partner':w['partner_id'],'state':a['state'],
                 'href':_href({**w['origin'],'side':'work'},w['id'])}
                for w, a in work_rows(service, db, source, active=True, user_text=text)][:10]
        return {'work':rows,'href':'#monitor','summary':('以下为查询时本频道可见的工作。' if rows else '查询时本频道没有可列出的工作。')
                +'其他工作和待审批事项请在运行记录中核对。'}
    if action == 'plan_history':
        result = []
        for raw, in db.execute("""SELECT data FROM collaboration WHERE kind=? AND data->>'$.origin.chat_id'=?
                AND data->>'$.origin.channel'=? AND data->>'$.provider'=? AND data->>'$.project_id'=?
                ORDER BY updated DESC""", (PLAN,source['chat_id'],source['channel'],source['partner'],project_id)):
            plan = json.loads(raw)
            if (plan.get('work_id') != source.get('work_id') or plan.get('connection') != source.get('connection')
                    or str(plan.get('account_version')) != source.get('connection_revision')):
                continue
            if not query or query in plan['title']:
                result.append({'title':plan['title'], 'state':plan['state'], 'runs':len(plan.get('runs', [])),
                               'href':'#planning/item/'+quote(PLAN+'/'+plan['id'], safe='')})
        return {'history':result[:12]}
    if action == 'draft_get':
        if not project_id or not query or query not in text:
            raise ValueError('只可读取用户本轮指明全名的当前项目草稿。')
        rows = [json.loads(r[0]) for r in db.execute("""SELECT data FROM collaboration WHERE kind='task_plan'
                AND data->>'$.project_id'=? AND data->>'$.title'=? LIMIT 2""", (project_id, query))]
        row = one(rows, '任务草稿')
        if memory_privacy.identify(row['body']):
            raise ValueError('草稿含受限内容，请从草稿箱选择。')
        return {'title':query,'body':row['body'][:6000],'revision':row['revision'],'truncated':len(row['body'])>6000}
    if action != 'source_find':
        raise ValueError('未提供此查询。')
    if not query or query.casefold() not in text.casefold():
        raise ValueError('请按用户本轮提到的原文关键词或知识方向查找。')
    if '知识' in text or '资料' in text:
        from .memory_runtime import lookup_pages
        return lookup_pages(db,source,text,query)
    # The result contains verified links. Do not infer permission from quoted material.
    room = service.workspace_chats.room(db, source['chat_id'], source['channel'])
    from .workspace_context import search
    matches = search(db,room,query)
    return {'messages':[{'excerpt':m['text'][:360],'href':m['href']} for m in matches
                        if m.get('message_id')!=source.get('question_id') and m['text']!=text][:5]}


def member_for(service, db, source, args, connection=None):
    name = args.get('partner', source['partner']).lstrip('@＠').lower()
    provider = next((key for key, names in ALIASES.items() if name in names), name)
    if provider in ('chatgpt', 'openai'):
        provider = 'codex'
    if provider in ('group', '群聊'):
        return None
    if provider == source['partner'] and args.get('content') and (source.get('connection') or '').startswith('chat-api:'):
        raise ValueError('本轮使用聊天 API 补位，请在新聊天中核对连接后发送。')
    choice = {'channel':provider}
    model = effort = ''
    if provider == source['partner'] and source.get('connection') and not source['connection'].startswith('chat-api:'):
        choice.update(connection_id=source['connection'], connection_revision=source['connection_revision'])
        model, effort = source.get('model') or '', source.get('effort') or ''
        if source.get('tier')=='fast':
            choice.update(tier='fast',selected_model=model,selected_effort=effort)
    return destination_member(service, db, choice, model, effort, connection_info=connection)


def _member_label(member):
    if not member:
        return '群聊'
    effort = {'low':'低','medium':'中','high':'高','xhigh':'极高','max':'最高','default':'默认'}
    return ' · '.join((PARTNERS.get(member['provider'],member['provider']),member['model'],
                       effort.get(member['effort'],member['effort'])))


def conversation_snapshot(service, db, source):
    from .workspace_chat_management import branch_entries
    chat, channel = source['chat_id'], source['channel']
    entries = branch_entries(service, db, chat, channel, source.get('work_id') or source['id'])
    room = service.workspace_chats.room(db, chat, channel)
    messages = [(m['id'], m.get('revision')) for m in room['messages'] if m['id'] != source['id']]
    return entries, digest([messages, [c['id'] for c in room.get('chapters', [])], [vars(e) for e in entries]])


def archive_impact(db, source):
    pid = source['project_id']
    states = sorted(ACTIVE | UNKNOWN)
    placeholders = ','.join('?' for _ in states)
    own_attempt = source['id'] if source.get('work_id') else ''
    if db.execute(f"""SELECT 1 FROM attempts a JOIN tasks t ON a.task_id=t.id
            WHERE t.project_id=? AND a.id<>? AND a.state IN ({placeholders}) LIMIT 1""",
            (pid,own_attempt,*states)).fetchone():
        raise ValueError('项目里有运行中或结果待核对的任务。请先查看运行记录，未归档或停止任务。')
    counts = dict(db.execute("""SELECT kind,count(*) FROM collaboration
        WHERE kind IN ('workspace_chat',?) AND data->>'$.project_id'=? GROUP BY kind""", (PLAN,pid)))
    return f"涉及 {counts.get('workspace_chat',0)} 个聊天、{counts.get(PLAN,0)} 个伙伴计划。没有其他运行中或待核对的任务。"


def handoff_access(source, member):
    # A source turn cannot grant its privileges to another identity.
    if (member['provider'] == source['partner'] and member['connection_id'] == source.get('connection')
            and member['connection_revision'] == source.get('connection_revision')):
        return source.get('access','workspace')
    return 'workspace'


def work_scope(service, db, source, args, info, connection, *, temporary=False):
    from .workspace_work import target_path
    member=info['member']
    required(args,'content','工作委托正文')
    if not member or connection.get('route') not in ('account','api'):
        raise ValueError('未找到可核实的工作连接。')
    if member['provider']==source['partner'] and (not source.get('connection') or
            member['connection_id']!=source['connection'] or
            member['connection_revision']!=source['connection_revision']):
        raise ValueError('原连接不可用，请核对工作端。')
    if info['location'] and info['location']!=source['project_id']:
        raise ValueError('请在对应项目核对材料和权限后交接工作。')
    info.update(work_request=True, connection=connection, targets=[])
    if temporary:
        info['temporary']=True
        info['summary']+='将新建临时项目和工作聊天。'
    if args.get('file'):
        name=target_path(args['file'])
        current=None
        if info['location']:
            root=service.file_inspector.project(db,info['location'])['root']
            current=service.workspace_work.current_target(root,name)
        sha=current['sha256'] if current else ''
        info['targets']=[{'file':name,'sha256':sha}]
        info['summary']+='交付文件「'+name+'」'+('，原版 '+sha[:12] if sha else '，新建')+'。'
    info['access'] = handoff_access(source, member)
    info['summary'] += {'workspace':'使用工作区权限，工作端按需请求批准。',
                        'auto':'沿用官方自动审核。','full':'沿用完全访问权限。'}[info['access']] + '仅转交下方正文。'
    return info


def prepare(service, db, source, action, args):
    if action not in FIELDS or set(args)-set(FIELDS[action].split()):
        raise ValueError('操作或字段不匹配，请核对提议。')
    pid, title, target = source['project_id'], args.get('title'), args.get('target')
    project = current_project(service,db,source,archived=action=='project_organize')
    if not project:
        pid = None
    scope = project['name'] if project else '独立聊天'
    if action=='work_request':
        if not source.get('connection') or source['connection'].startswith('chat-api:'):
            raise ValueError('当前聊天没有同一条工作连接，未切换账号或计费方式。')
        if source.get('work_id') or source.get('side')!='chat':
            raise ValueError('请在原 Chat 中接续工作。')
        connection={}
        member=member_for(service,db,source,args,connection)
        route='API，可能产生费用' if connection['route']=='api' else '账号'
        who=PARTNERS.get(member['provider'],member['provider'])
        info={'title':'由 '+who+' 继续工作','location':pid,'member':member,'channel':source['channel'],
              'revision':project['revision'] if project else None,
              'summary':scope+' · '+member['model']+' · '+member['effort']+' · '+(connection.get('name') or route)+'（'+route+'）。'}
        return work_scope(service,db,source,args,info,connection,temporary=not project)
    if args.get('execution') not in (None,'work') or (args.get('file') and args.get('execution')!='work'):
        raise ValueError('请核对新聊天的执行方式和目标文件。')
    if args.get('execution') and not args.get('content'):
        raise ValueError('工作交接缺少正文。')
    if action in ('project_create', 'chat_create'):
        new = action == 'project_create'
        if new and args.get('change') in ('登记','正式','formal'):
            return {'manual':True,'title':'登记本地项目','summary':'在项目页选择已有文件夹，核对目录后登记。','href':'#projects'}
        if new and args.get('change') not in (None,'临时','托管','temporary','群聊','私聊'):
            raise ValueError('请明确选择新建临时项目或登记本地目录。')
        if not new and args.get('change') not in (None,'群聊','私聊'):
            raise ValueError('请明确选择群聊或私聊。')
        required(args, 'title', '项目名称' if new else '聊天标题')
        if new and len(title) > 100:
            raise ValueError('项目名称最多 100 字。')
        if new and any(fold(p['name']) == fold(title) for p in projects(service, db)):
            raise ValueError('已有同名项目，请选定已有项目或换一个名称。')
        if new and (args.get('partner') or args.get('content') or args.get('change')=='群聊') and not target:
            raise ValueError('请一并指定新聊天的标题。')
        if new:
            scope = title
        elif target and target != '当前项目' and not (target.casefold()=='workdesk' and
                not any(p['name'].casefold()=='workdesk' for p in projects(service,db))):
            project = one([p for p in projects(service, db) if p['name'] == target and not p['archived']], '可用项目')
            pid, scope = project['id'], project['name']
        label = target if new else title
        info = {'title':'新建项目「'+scope+'」' if new else '新建聊天「'+label+'」',
                'summary':'使用 Workdesk 管理的临时工作区。' if new else '位置为「'+scope+'」。',
                'location':None if new else pid, 'revision':project['revision'] if not new and project else None}
        if label:
            if not new and db.execute("""SELECT 1 FROM collaboration WHERE kind='workspace_chat'
                    AND data->>'$.project_id' IS ? AND data->>'$.title'=?""", (pid,label)).fetchone():
                raise ValueError('此处已有同名聊天，请核对或更名。')
            connection = {}
            member = member_for(service,db,source,args,connection)
            who = _member_label(member)
            group = args.get('change') == '群聊' or not member
            info.update(member=member, chat_title=label, channel='group' if group else member['provider'])
            info['summary'] += '新建「'+label+'」，' if new else ''
            if args.get('content'):
                if not member:
                    raise ValueError('请指定一位接收首条消息的伙伴。')
                route = 'API，可能产生费用' if connection['route']=='api' else '账号'
                label = connection['name'] or route
                if args.get('execution')=='work':
                    info['summary']+=(('全员群聊可见，只委托 ' if group else '私聊委托 ')+who+'，连接「'+label+'」('+route+')。')
                    return work_scope(service,db,source,args,info,connection,temporary=not new and not pid)
                info.update(first_message=True, connection=connection, access=handoff_access(source,member))
                info['summary'] += (('全员群聊可见，只请 ' if group else '私聊，请 ') + who +
                                    ' 回复。连接为「'+label+'」('+route+')。仅发送下方正文，不附带历史或附件。')
            else:
                info['summary'] += ('群聊，' if group and member else '') + '预选 '+who+'，不发送消息，不带入历史。'
        return info
    if action in ('chat_organize','project_organize'):
        is_chat = action == 'chat_organize'
        if not is_chat and not project:
            raise ValueError('此聊天没有可整理的项目。')
        chat = service.workspace_chats.chat(db, source['chat_id'])
        if is_chat and args.get('change') in ('转入项目','移入项目','branch'):
            destination = one([p for p in projects(service,db) if p['name']==target and not p['archived']], '目标项目')
            if destination['id']==pid:
                raise ValueError('当前聊天已经在这个项目中。')
            messages, snapshot = conversation_snapshot(service,db,source)
            return {'title':'在「'+target+'」创建聊天分支',
                    'summary':'保留原聊天。只复制当前频道可交接的 '+str(len(messages))+' 条记录，不转移文件或启动任务。',
                    'revision':chat['organize_revision'],'project':destination['id'],'target_revision':destination['revision'],
                    'snapshot':snapshot}
        old = chat['title'] if is_chat else scope
        if target and target not in (old, '当前聊天' if is_chat else '当前项目'):
            raise ValueError('只可整理当前聊天或当前项目。')
        change = args.get('change') or ('重命名' if title else '')
        if not is_chat and change in ('迁移','转正式','migrate'):
            return {'manual':True,'title':'迁移「'+scope+'」','summary':'在原工作区的项目菜单选择迁移，再核对目标目录。',
                    'href':_href(source)}
        if change in ('重命名','改名','rename'):
            changes = {'title':required(args,'title','新名称')}
            if not is_chat and any(p['id']!=pid and fold(p['name'])==fold(title) for p in projects(service,db)):
                raise ValueError('已有同名项目，请换一个名称。')
            desc = '改名为「'+title+'」'
        elif change in ('置顶','取消置顶','pin','unpin','归档','取消归档','archive','unarchive'):
            is_pin = change in ('置顶','取消置顶','pin','unpin')
            enabled = change in ('置顶','pin','归档','archive')
            changes = {'pinned' if is_pin else 'archived':enabled}
            desc = ('' if enabled else '取消') + ('置顶' if is_pin else '归档')
            if not is_chat and not is_pin:
                desc += '。'+archive_impact(db,source).rstrip('。') if enabled else '登记，不会启动旧工作或计划'
        else:
            raise ValueError('请选择重命名、置顶或归档。')
        return {'title':'整理'+('聊天' if is_chat else '项目')+'「'+old+'」', 'summary':desc+'。文件位置不变。',
                'changes':changes, 'revision':chat['organize_revision'] if is_chat else project['revision']}
    if action == 'chat_continue':
        return {'title':'开启续篇「'+required(args,'title','续篇名称')+'」','summary':'在原频道开始新篇，保留原记录。',
                'anchor':conversation_snapshot(service,db,source)[1]}
    if action == 'draft_save':
        required(args,'content','任务草稿正文')
        if target and target != scope:
            raise ValueError('只能在当前项目新建草稿。')
        return {'title':'保存新草稿「'+required(args,'title','草稿标题')+'」','summary':scope+' · 仅存入草稿箱，不开工。','project':pid}
    if action == 'knowledge_create':
        required(args,'content','要沉淀的内容')
        required(args,'target','知识方向')
        matches = [(i,r) for i,n,r in db.execute('SELECT id,title,revision FROM resource_space_collections') if fold(n)==fold(target)]
        collection = one(matches,'知识方向') if matches else None
        return {'title':'收录「'+required(args,'title','知识标题')+'」',
                'summary':('共享到已有方向' if collection else '新建共享方向')+'「'+target+'」，本资料库的其他伙伴可读。',
                'collection':list(collection) if collection else None}
    if action == 'resource_collect':
        if args.get('change') in ('整理','移动','更正出处'):
            identity, rev = one(list(db.execute("""SELECT id,revision FROM resource_space_items
                WHERE title=? AND trashed_at IS NULL LIMIT 2""", (required(args,'target','资料全名'),))), '资料')
            changes = {}
            if title:
                collection, = one(list(db.execute('SELECT id FROM resource_space_collections WHERE title=?',(title,))),'目标方向')
                changes['collection_id'] = collection
            if args.get('content'):
                changes['note'] = args['content']
            if not changes:
                raise ValueError('请指定目标方向或更正的出处说明。')
            return {'title':'整理资料「'+target+'」','summary':('移入共享方向「'+title+'」。' if title else '')
                    +('替换备注，保留原导入记录。' if 'note' in changes else '原始文件不变。'),
                    'href':'#resources/item/'+identity,'item':identity,'revision':rev,'changes':changes}
        if args.get('change') in ('替换','更新','replace'):
            return {'manual':True,'title':'核对修订版','summary':'请在资料空间另存新版。原文件及历史交付保留，未覆盖。','href':'#resources'}
        if args.get('change'):
            raise ValueError('未识别的资料变更，不会写入。')
        if not target:
            required(args,'content','资料正文')
            return {'title':'收藏资料「'+required(args,'title','资料标题')+'」','summary':'新建资料页，保存在本机资料空间。'}
        matches = []
        for work, _ in work_rows(service,db,source):
            delivery = work.get('delivery')
            if not delivery:
                continue
            manifest = delivery_manifest(work, delivery)
            if target in manifest:
                matches.append((work['id'],delivery['attempt_id'],manifest[target]['sha256']))
        work_id, attempt_id, version = one(matches,'本对话已交付的文件')
        return {'title':'收藏「'+target+'」','summary':'按已交付版本保存独立副本，原件不变。',
                'work_id':work_id,'attempt_id':attempt_id,'sha256':version}
    if action in ('knowledge_edit','resource_trash','resource_restore'):
        required(args,'target','资料全名')
        restore = action == 'resource_restore'
        rows = list(db.execute("""SELECT i.id,i.revision,c.title,i.kind,i.tags FROM resource_space_items i
                LEFT JOIN resource_space_collections c ON c.id=i.collection_id
                WHERE i.title=? AND (i.trashed_at IS NOT NULL)=? AND (? IS NULL OR c.title=?) LIMIT 2""",
                (target,int(restore),title,title)))
        identity, rev, name, kind, tags = one(rows,'资料')
        if action == 'knowledge_edit':
            required(args,'content','追加内容')
            if kind != 'page' or not name or not set(json.loads(tags)).intersection({'专业知识','长期共识'}):
                raise ValueError('只能向已有共享知识页追加，请核对方向和标题。')
        desc = {'knowledge_edit':'追加到共享知识','resource_trash':'移至回收站','resource_restore':'从回收站恢复'}[action]
        return {'title':desc+'「'+target+'」','summary':(name or '资料空间')+' · 第 '+str(rev)+' 版',
                'item':identity,'revision':rev,'href':'#resources/item/'+identity}
    if action == 'work_stop':
        required(args, 'target', '要停止的工作标题')
        user_text = ''
        if source.get('message_ref'):
            room = service.workspace_chats.room(db,source['chat_id'],source['channel'])
            user_text = next((m['text'] for m in room['messages']
                              if m['id']==source['question_id'] and m.get('role')=='user'), '')
        work, attempt = one([(w,a) for w,a in work_rows(service,db,source,active=True,user_text=user_text)
                             if display_title(w)==target], '正在运行的工作')
        return {'title':'停止「'+target+'」','summary':'只停止该次工作，不会撤回已经产生的用量。',
                'href':_href({**work['origin'],'side':'work'}, work['id']),
                'stop':{'task_id':work['task_id'],'attempt_id':attempt['id'],'owner':attempt['owner']}}
    raise ValueError('当前入口不支持此操作。')


def sent_by(source):
    return {'partner':source['partner'],'href':_href(source,source.get('work_id'),source.get('question_id'))}


def launch_work(service,db,source,args,prepared,result):
    from .workspace import task_snapshot_transaction
    member=prepared['member']
    channel=prepared['channel']
    target=result.get('created_chat',source['chat_id'])
    payload={'chat_id':target,'channel':channel,'side':'chat','display_side':'chat','text':args['content'],
             'partner_id':member['provider'],'work_access':prepared['access'],'targets':prepared['targets'],'deliver':True,
             **({'confirm_full_access':True} if prepared['access']=='full' else {}),
             'chat_revision':service.workspace_chats.room(db,target,channel)['revision'],
             **{k:member[k] for k in ('model','effort','tier','connection_id','connection_revision')}}
    if args.get('title'):
        payload['title']=args['title'][:120]
    with task_snapshot_transaction(service.locations.data/'tasks'):
        dispatch=service.workspace_work.launch(db,payload,None,transfer=sent_by(source))
    return {**result,'dispatch':dispatch,'work_id':dispatch['id'],'attempt_id':dispatch['launch_attempt'],
            'href':_href({'chat_id':target,'channel':channel,'side':'work'},dispatch['id'])}


def work_status(service,db,row):
    result=row['result']
    pending={'state':'unverified','summary':'工作结果待核实，请查看原运行。'}
    try:
        work=service.collaboration.get(db,'workspace_work',result['work_id'])
        attempt=service.store.attempt(result['attempt_id'],db)
        if (work['task_id']!=attempt['task_id'] or work['partner_id']!=row['prepared']['member']['provider']
                or service.work_records.display(db,'task',work['task_id']).get('deleted')):
            return {**pending,'href':None}
    except (KeyError,ValueError,TypeError):
        return {**pending,'href':None}
    who=PARTNERS.get(work['partner_id'],work['partner_id'])
    if attempt['state'] in ACTIVE:
        if attempt['state']=='WAITING_APPROVAL':
            return {'state':'approval','summary':who+' 正在等待工作端审批，请打开查看本次操作。'}
        if attempt['state']=='WAITING_INPUT':
            return {'state':'input','summary':who+' 正在等待你补充信息。'}
        return {'state':'working','summary':who+' 已接单，工作进行中。'}
    if attempt['state']!='COMPLETED':
        return {**pending,'summary':who+' 工作状态为 '+attempt['state']+'。请核对原运行，未重复派发。'}
    version=work.get('versions',{}).get(attempt['id']) or {}
    if memory_privacy.protected_work(work):
        return pending
    files=version.get('manifest') or {}
    if files and attempt['id'] in work.get('delivery_attempts',[]):
        return {'state':'delivered','summary':who+' 已交付 '+str(len(files))+' 个文件。请打开查看版本。'}
    return {'state':'replied','summary':who+' 已回复，请打开核对结果。'}


def send_first(service, db, source, args, prepared, result, *, retry=False):
    """Keep the destination on local rejection. Never replay an admitted turn."""
    from .workspace import task_snapshot_transaction
    chats = service.workspace_chats
    chat_id, channel = result['created_chat'], prepared['channel']
    member = prepared['member']
    if retry:
        chat = chats.chat(db, chat_id)
        info = {}
        if (chat['project_id'] != result['created_project'] or chat.get('archived')
                or chat['title'] != prepared['chat_title'] or chat.get('last_channel') != channel
                or chat.get('initial_turn') != {**member,'side':'chat'}
                or chats.room(db,chat_id,channel)['revision'] != 0
                or member_for(service,db,source,args,info) != member or info != prepared['connection']):
            raise ValueError('目标聊天或连接已变化，请打开新聊天核对。')
        if chat['project_id']:
            current_project(service,db,chat)
    db.execute('SAVEPOINT first_message')
    try:
        with task_snapshot_transaction(service.locations.data/'tasks'):
            access = prepared.get('access','workspace')
            permission = {'access':access, **({'confirm_full_access':True} if access=='full' else {})}
            dispatch = chats.message(db, {'chat_id':chat_id,'channel':channel,'revision':0,
                                          'partner_access':{member['provider']:permission},
                                          'text':args['content'],'mentions':[member]}, confirmed_first=sent_by(source))
            if not dispatch.get('launch_attempt'):
                room = chats.room(db,chat_id,channel)
                problem = next((r['problem'] for r in room.get('replies',[]) if r.get('problem')), '')
                raise ValueError(problem or '未能登记首条消息。')
    except (ValueError,OSError) as exc:
        db.execute('ROLLBACK TO first_message')
        return {**result, 'unsent':str(exc) if isinstance(exc,ValueError) else '本机暂时无法保存消息。'}
    finally:
        db.execute('RELEASE first_message')
    return {**result,'dispatch':dispatch,'message_id':dispatch['message_id'],
            'href':_href({'chat_id':chat_id,'channel':channel},message=dispatch['message_id'])}


def first_status(service, db, row):
    """Only read delivery state, never project another room's reply into the source."""
    result, prepared = row['result'], row['prepared']
    summary = result['summary']
    try:
        room = service.workspace_chats.room(db,result['created_chat'],prepared['channel'])
    except ValueError:
        return {'state':'unverified','summary':summary+'目标聊天已不可用，无法核对回复。','href':None}
    entry = next((r for r in room.get('replies',[]) if r['message_id']==result['message_id']
                  and r['member']['provider']==prepared['member']['provider']), {})
    who = PARTNERS.get(prepared['member']['provider'], prepared['member']['provider'])
    if entry.get('status')=='completed' and entry.get('reply_id') and any(
            m['id']==entry['reply_id'] and m.get('source',{}).get('in_reply_to')==result['message_id']
            for m in room['messages']):
        return {'state':'done','summary':summary+'已发送首条消息，'+who+' 已回复。'}
    if entry.get('status') in ('queued','running'):
        if entry.get('attempt_id'):
            state = db.execute("SELECT state FROM attempts WHERE id=?", (entry['attempt_id'],)).fetchone()
            if state and state[0]=='WAITING_APPROVAL':
                return {'state':'approval','summary':summary+who+' 正在等待工作端审批。'}
            if state and state[0]=='WAITING_INPUT':
                return {'state':'input','summary':summary+who+' 正在等待你补充信息。'}
        return {'state':'submitted','summary':summary+'已提交首条消息，等待 '+who+' 回复。'}
    return {'state':'unverified','summary':summary+'首条消息没有完整回复，未自动重发。请到新聊天核对。'}


def execute(service, db, source, action, args, prepared):
    chats, resources = service.workspace_chats, service.resource_space
    pid = source['project_id']
    if prepared.get('temporary'):
        title=args.get('title') or '接续工作'
        pid=chats.locations.create(db,{'kind':'temporary','name':title[:100]})['project_id']
        chat=chats.create(db,{'title':title,'project_id':pid,'channel':prepared['channel']})['chat']
        return launch_work(service,db,source,args,prepared,{'created_chat':chat['id'],'created_project':pid})
    if action=='work_request':
        return launch_work(service,db,source,args,prepared,{})
    if action in ('project_create','chat_create'):
        pid = prepared['location']
        summary = ''
        if action == 'project_create':
            pid = chats.locations.create(db, {'kind':'temporary','name':args['title']})['project_id']
            summary = '已建项目「'+args['title']+'」。'
        if 'chat_title' not in prepared:
            return {'summary':summary,'href':'#projects','created_project':pid}
        member = prepared['member']
        channel = prepared['channel']
        chat = chats.create(db,{'title':prepared['chat_title'],'project_id':pid,'channel':channel})['chat']
        if member:
            chat['initial_turn'] = {**member,'side':'chat'}
            service.collaboration.put(db,'workspace_chat',chat)
        result = {'summary':summary+'已建「'+chat['title']+'」。', 'created_project':pid, 'created_chat':chat['id'],
                  'href':_href({'chat_id':chat['id'],'channel':channel})}
        if prepared.get('work_request'):
            return launch_work(service,db,source,args,prepared,result)
        if prepared.get('first_message'):
            return send_first(service,db,source,args,prepared,result)
        result['summary'] += ('群聊，' if channel=='group' and member else '')+'已选 '+_member_label(member)+'，未发送消息。'
        return result
    if action in ('project_organize','chat_organize'):
        if action=='chat_organize' and 'snapshot' in prepared:
            from .workspace_chat_management import branch
            new = branch(chats,db,{'chat_id':source['chat_id'],'channel':source['channel'],'side':source.get('side','chat'),
                                  'revision':prepared['revision'],'project_id':prepared['project']},
                         omit_source=source.get('work_id') or source['id'])
            return {'summary':'已创建分支，原聊天保留。','href':_href({'chat_id':new['id'],'channel':source['channel'],'side':new['side']})}
        payload = {'revision':prepared['revision'], **prepared['changes']}
        if action == 'project_organize':
            service.work_records.project_record(db,dict(payload,project_id=pid))
            if prepared['changes'].get('archived') is False:
                project = current_project(service,db,source)
                if not Path(project['root']).is_dir():
                    return {'summary':'已恢复项目登记。原目录暂不可用，请先核对位置。未新建目录或启动工作。','href':'#projects'}
        else:
            chats.organize(db,dict(payload,chat_id=source['chat_id']))
        return {'summary':'已'+prepared['summary'],'href':_href(source)}
    if action == 'chat_continue':
        room = chats.room(db,source['chat_id'],source['channel'])
        chats.continue_chat(db,{'chat_id':source['chat_id'],'channel':source['channel'],'revision':room['revision'],
                              'title':args['title'],'handoff_note':args.get('content','')})
        return {'summary':'已开启续篇。','href':_href(source)}
    if action == 'draft_save':
        TaskPlans(service).save(db,{'title':args['title'],'body':args['content'],'project_id':prepared['project']})
        return {'summary':'已存入草稿箱，未开工。','href':'#drafts'}
    if action == 'work_stop':
        receipt = service._stop(db,prepared['stop'])
        if not receipt.get('registered'):
            raise ValueError('工作已结束，未发送停止请求。')
        return {'summary':'已登记停止，等待实际退出。','href':prepared['href'],'stop_receipt':receipt}
    if action == 'knowledge_create':
        payload = {'category':'专业知识','title':args['title'],'body':args['content']}
        if prepared['collection']:
            payload['collection_id'] = prepared['collection'][0]
        else:
            payload['direction'] = args['target']
        if source.get('message_ref'):
            payload['source'] = source['message_ref']
        result = resources.capture_knowledge(service,db,payload)
        summary = '已有相同条目，未重复创建。' if result.get('existing') else '已收录到共享知识。'
    elif action == 'resource_collect':
        if 'changes' in prepared:
            result = resources.update(db,{'id':prepared['item'],'revision':prepared['revision'],'changes':prepared['changes']})
            return {'summary':'已整理资料。原导入记录保留。','href':prepared['href']}
        if args.get('target'):
            result = resources.import_workspace_file(service,db,{'project_id':pid,'file':args['target'],'sha256':prepared['sha256']})
        else:
            result = resources.create(db,{'kind':'page','title':args['title'],'body':args['content']})
        summary = '已收藏资料。'
    else:
        ref = {'id':prepared['item'],'revision':prepared['revision']}
        if action == 'knowledge_edit':
            item = resources.checked_item(db, ref)
            before = item['body'] or ''
            if before.rstrip().endswith(args['content']):
                return {'summary':'已包含这段内容，未重复追加。','href':prepared['href']}
            result = resources.update(db,dict(ref,changes={'body':(before.rstrip()+'\n\n'+args['content']).lstrip()}))
            summary = '已追加知识，原内容保留。'
        elif action in ('resource_trash','resource_restore'):
            result = resources.trash(db,dict(ref,trashed=action=='resource_trash'))
            summary = '已移至回收站。' if action=='resource_trash' else '已恢复。'
        else:
            raise ValueError('当前操作无法执行。')
    return {'summary':summary, 'href':'#resources/item/'+result['item']['id']}
