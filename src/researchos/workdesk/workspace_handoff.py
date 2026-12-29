"""Execute explicit Human requests to open a separate workspace chat."""

import re
import time
from urllib.parse import quote

from .contracts import bounded_text
from .cooperation_followup_members import ALIASES, connection_choices
from .store import ACTIVE, UNKNOWN
from .workspace_context import chapter_work, decision_references
from .workspace_decisions import effective, work_record


OPEN = 'workspace-chat.handoff'
PREFIX = re.compile(r'^(?:(?:下面|接下来|现在|请|先|帮我|给我)\s*){0,5}'
                    r'(?:另开|转个|切到|开个|开一条|新开|新建|开|转)\s*'
                    r'(?:一个|一条|个)?\s*(?:新聊天|新聊|另一条聊天|一条聊|条聊|聊天)(?![记史])')
CLAUSE = r'(?:^|[\n。；;，,、])\s*'
EFFORT = {'默认': 'default', '低': 'low', '中': 'medium', '高': 'high', '极高': 'xhigh', '最高': 'max'}


def option(text, label):
    match = re.search(CLAUSE + r'(?:' + label + r')\s*(?:为|设为|[:：=])?\s*'
                      r'(?:「([^」]+)」|“([^”]+)”|"([^"]+)"|([^\r\n。；;，,、]+))', text, re.I)
    return next((item.strip() for item in match.groups() if item is not None), '') if match else ''


def intent(text):
    prefix = PREFIX.match(text)
    if prefix is None:
        raise ValueError('请直接说明要另开新聊天。')
    rest = text[prefix.end():].lstrip('吧，,、。；; \n')
    next_turn = re.search(CLAUSE + r'(?:在(?:新聊天|里面|新聊)(?:中|里)?\s*)?(?:接着|继续)\s*(.*)\Z', rest, re.S)
    config = rest[:next_turn.start()] if next_turn else rest
    title = option(config, r'(?:新聊天)?(?:名称|标题|名字)|叫做|叫')
    model = option(config, r'模型型号|模型|型号|使用(?:模型)?|用')
    effort = option(config, r'思考强度|推理强度|思考')
    if re.fullmatch(r'(?:(?:和|与|及)?(?:思考|推理)?强度)?(?:不变|相同|照旧|沿用当前)',model):
        model = ''
    if effort in ('不变','相同','照旧','沿用当前'):
        effort = ''
    # A request posing a question should not mutate the workspace.
    if re.search(r'(?:不用|不要|别|先不)(?:帮我)?(?:另开|新建|创建)', config) or (
            next_turn is None and re.search(r'[？?]|(?:怎么|会不会|是不是|可以吗)\s*$', config)):
        raise ValueError('若要创建聊天，请明确说「帮我另开一条聊」。')
    goal = next_turn.group(1).strip() if next_turn else ''
    if next_turn and not goal:
        raise ValueError('请说明要在新聊天继续做的事。')
    return title, model, (EFFORT.get(effort, effort.lower()) if effort else ''), goal


def normalized(value):
    return re.sub(r'[\s_.\-]+', '', value.casefold())


def next_title(db, project_id, original, requested):
    base = re.sub(r'_\d+$', '', original)
    if requested:
        alias = re.fullmatch(r'(?:本聊天|当前聊天)_(\d+)', requested)
        return bounded_text(base + '_' + alias[1] if alias else requested, '聊天名称', 160)
    titles = {title for title, in db.execute("""SELECT json_extract(data,'$.title') FROM collaboration
        WHERE kind='workspace_chat' AND json_extract(data,'$.project_id')=?""", (project_id,))}
    number = 2
    while f'{base[:150]}_{number}' in titles:
        number += 1
    return f'{base[:150]}_{number}'


def destination_member(service, db, payload, model, effort, *, connection_info=None):
    rows = connection_choices(service, db, 'workspace')
    picked = payload.get('connection_id')
    if picked:
        rows = [row for row in rows if row['id'] == picked and str(row['revision']) == str(payload.get('connection_revision'))]
        if not rows:
            raise ValueError('所选连接已变化，请重新核对。')
    elif not model and payload['channel'] != 'group':
        rows = [row for row in rows if row['provider'] == payload['channel']]
    candidates = []
    for row in rows:
        default = row.get('model')
        for item in row['turn_models']:
            matched = model and normalized(model) in {normalized(item['id']), normalized(item.get('name') or item['id'])}
            if matched or (not model and item['id'] == default):
                candidates.append((row, item))
    if not candidates:
        raise ValueError(f'当前连接未提供型号「{model}」。' if model else '请选择新聊天要使用的伙伴和连接。')
    if len(candidates) > 1 and not picked:
        if model:
            owner = next((provider for provider, names in ALIASES.items()
                          if any(normalized(model).startswith(normalized(name)) for name in names)), None)
            owning = [(row, item) for row, item in candidates if row['provider'] == owner]
            if owning:
                candidates = owning
        preferred = service.resources.public_catalog(db).get('preferred_routes', {})
        defaults = [(row, item) for row, item in candidates if row['route'] == preferred.get(row['provider'])]
        if len({row['provider'] for row, _ in candidates}) == 1 and len(defaults) == 1:
            candidates = defaults
    if len(candidates) != 1:
        raise ValueError('有多个连接符合要求，请在「模型与思考」选择要使用的连接。')
    row, item = candidates[0]
    if connection_info is not None:
        connection_info.update(release=row.get('release_id'), route=row.get('route'), name=row.get('choice_label') or row.get('name'))
    effort = effort or (row.get('effort') if item['id'] == row.get('model') else None) or item.get('default_effort') or 'default'
    if effort != 'default' and effort not in (item.get('efforts') or ()):
        raise ValueError(f'型号「{item["id"]}」未提供所要求的思考强度「{effort}」。')
    tiers = item.get('tiers') or ('standard',)
    if payload.get('tier') == 'fast' and ('fast' not in tiers or
            row['provider'] != 'codex' or row.get('route') != 'account' or
            payload.get('selected_model') != item['id'] or payload.get('selected_effort') != effort):
        raise ValueError('新聊天的型号、思考强度或快速模式与本轮设置不符，请重新选择。')
    return {'provider': row['provider'], 'model': item['id'], 'effort': effort,
            'tier': payload.get('tier') or ('standard' if 'standard' in tiers else tiers[0]),
            'connection_id': row['id'], 'connection_revision': str(row['revision'])}


def execute(service, db, payload):
    required = {'chat_id', 'channel', 'revision', 'side', 'text'}
    speed = {'tier', 'selected_model', 'selected_effort'}
    optional = {'work_id', 'connection_id', 'connection_revision', 'quotes', 'object_references', 'targets', 'method', 'partner_access'} | speed
    if (not required <= set(payload) <= required | optional or payload['side'] not in ('chat', 'work')
            or ('connection_id' in payload) != ('connection_revision' in payload)):
        raise ValueError('请核对新聊天指令的来源和所选连接。')
    text = bounded_text(payload['text'], '新聊天指令', 16000)
    from .memory_privacy import identify
    if identify(text):
        raise ValueError('新聊天交接不能包含受限内容。请在对应的伙伴私聊中接续。')
    title, model, effort, goal = intent(text)
    if speed.intersection(payload):
        if payload.get('tier') not in ('fast','standard') or not payload.get('connection_id') or payload.get('work_id'):
            raise ValueError('请为新聊天核对型号、思考强度与速度模式。')
        selected = bounded_text(payload.get('selected_model'), '模型型号', 200)
        previous = bounded_text(payload.get('selected_effort'), '思考强度', 200)
        if not model or normalized(model)==normalized(selected) or payload['tier']=='fast':
            model,effort = model or selected,effort or previous
    chats = service.workspace_chats
    original = chats.chat(db, payload['chat_id'])
    room = chats.room(db, original['id'], payload['channel'])
    if type(payload['revision']) is not int or payload['revision'] != room['revision']:
        raise ValueError('来源聊天已更新，请刷新后核对。')
    project_id = original['project_id']
    work_id = payload.get('work_id')
    if 'partner_access' in payload and (not payload.get('connection_id') or work_id
            or not isinstance(payload['partner_access'], dict) or chats.locations.kind(db, project_id) == 'pure'):
        raise ValueError('请为新聊天选择明确的工作端后再设置权限。')
    context_room = room
    selection_side = payload['side']
    linked = False
    if work_id is not None:
        work = work_record(db, service, project_id, work_id)
        origin = work['origin']
        context_room = chats.room(db, origin['chat_id'], origin['channel'])
        selection_side = 'work'
    pending = chapter_work(service, db, context_room, work_id)
    linked = bool(goal) and any(item['state'] in ACTIVE | UNKNOWN for item in pending)
    dispatch_side = payload['side']
    if work_id:
        dispatch_side = 'work'
    if dispatch_side == 'work' and goal and not linked:
        chats.locations.require_work(db, project_id)
    if work_id and goal and not linked:
        spec = service.store.task(work['task_id'], db)['spec']
        binding = spec.get('partner_connection') or {}
        member = {'provider': spec['provider'], 'model': spec['model'], 'effort': spec['effort'],
                  'tier': 'standard', 'connection_id': binding.get('id'),
                  'connection_revision': str(binding.get('revision'))}
        if model or effort or 'connection_id' in payload:
            selected = {**payload, 'connection_id': payload.get('connection_id', binding.get('id')),
                        'connection_revision': payload.get('connection_revision', binding.get('revision'))}
            candidate = destination_member(service, db, selected, model or spec['model'], effort or spec['effort'])
            if any(candidate[key] != member[key] for key in ('model', 'effort', 'connection_id', 'connection_revision')):
                raise ValueError('原任务续作沿用原连接、型号和思考强度。若需改用新配置，请从未选择原任务的输入区另开。')
    else:
        member = destination_member(service, db, payload, model, effort) if (goal and not linked or model or effort) else None
    derived_title = not title or re.fullmatch(r'(?:本聊天|当前聊天)_\d+', title)
    title = next_title(db, project_id, original['title'], title)
    source = {'chat_id': context_room['location']['chat_id'], 'channel': context_room['location']['channel'],
              'side': selection_side, 'revision': context_room['revision'],
              'note': '用户要求另开聊天。'}
    if work_id:
        source['work_id'] = work_id
    if goal or linked:
        destination = chats.create(db, {'project_id': project_id, 'title': title, 'handoff': source})['chat']
        context_chat = context_room['location']['chat_id']
        rules = effective(db, service, project_id, context_chat, work_id)
        destination['handoff'].update(pending_work=pending, decision_refs=decision_references(rules),
                                      carry_scope={'chat_id': context_chat, **({'work_id': work_id} if work_id else {})})
    else:
        destination = chats.create(db, {'project_id': project_id, 'title': title})['chat']
    channel = member['provider'] if member else payload['channel']
    if derived_title:
        destination['derived_title_from'] = original.get('title_source_command') or original.get('derived_title_from')
    if member:
        destination['initial_turn'] = {**member, 'side': dispatch_side}
        destination.update(last_channel=channel,last_side=dispatch_side)
    chats.s.collaboration.put(db, 'workspace_chat', destination)
    href = '#workspace/' + '/'.join(quote(part, safe='') for part in (destination['id'], channel, dispatch_side))
    detail = {'id': destination['id'], 'href': href, 'status': 'linked' if linked else 'created',
              'command_text': text, 'title': title, 'at': time.time(), 'side': payload['side']}
    if member:
        detail['member'] = member
    if work_id and 'handoff' in destination:
        detail['original_work_href'] = destination['handoff']['href']
    dispatch = {}
    if goal and not linked:
        arguments = {'chat_id': destination['id'], 'channel': channel, 'text': goal,
                     **{key: payload[key] for key in ('object_references', 'method') if key in payload}}
        if work_id:
            from .workspace_work import work_files

            if work_files(work) and 'targets' not in payload:
                raise ValueError('请在 Work 选择要接续的原任务，核对当前交付文件版本后再另开聊天。')
            dispatch = service.workspace_work.follow_up(db, {**arguments, 'id': work_id, 'side': 'work',
                'references': payload.get('quotes', []), 'deliver': True,
                'targets': payload.get('targets', [])})
        elif dispatch_side == 'work':
            permissions = {}
            if 'partner_access' in payload:
                from .partner_connections import selected as selected_connection
                from .workspace_chats import message_permissions

                binding = selected_connection(db, member['connection_id'], member['connection_revision'], service.locations)
                access = message_permissions(payload, [member], {binding['id']: binding}, 'work')
                permissions['work_access'] = access[member['provider']]
                if payload['partner_access'].get(member['provider'], {}).get('confirm_full_access') is True:
                    permissions['confirm_full_access'] = True
            dispatch = service.workspace_work.send(db, {**arguments, 'side': 'work',
                'targets': payload.get('targets', []), 'references': payload.get('quotes', []), 'deliver': True,
                'partner_id': member['provider'], 'model': member['model'], 'effort': member['effort'], 'tier': member['tier'],
                'connection_id': member['connection_id'], 'connection_revision': member['connection_revision'],
                **permissions})
            detail['href'] = href + '/task/' + quote(dispatch['id'], safe='')
        else:
            if 'partner_access' in payload:
                arguments['partner_access'] = payload['partner_access']
            dispatch = chats.message(db, {**arguments, 'revision': 0, 'mentions': [member], 'quotes': payload.get('quotes', [])})
            if not dispatch.get('launch_attempt'):
                raise ValueError('新聊天的首轮没有成功登记，请核对所选伙伴。')
        detail['status'] = 'started'
    room.setdefault('handoff_receipts', []).append(detail)
    chats.s.discussion_rooms.save(db, room)
    return {**dispatch, **detail, **({'no_dispatch': True} if not dispatch else {})}
