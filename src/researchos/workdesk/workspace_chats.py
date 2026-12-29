"""Stable workspace chat locations backed by the native discussion rooms."""
import json
import time
from uuid import NAMESPACE_URL, uuid5

from .contracts import bounded_text
from .cooperation_followup_members import ALIASES
from .discussion_references import selected_text
from .discussion_rooms import KIND as ROOM, MESSAGE as DISCUSSION_MESSAGE, text_hash
from .store import ACTIVE, UNKNOWN, canonical, digest, uid
from .workspace_locations import WorkspaceLocations
from . import workspace_chat_management as management
from . import memory_privacy, workspace_chat_api, workspace_delegation, workspace_actions
from .workspace_replies import SETTLE, STOP, WAKE, WorkspaceReplies


KIND = 'workspace_chat'
CREATE = 'workspace-chat.create'
MESSAGE = 'workspace-chat.message'
CONTINUE = 'workspace-chat.continue'
CHANNELS = ('group', *ALIASES)


def message_permissions(payload, mentions, bindings, *, answer_to=None):
    """Resolve each selected connection once, before a group can start or queue any turns."""
    choices = payload.get('partner_access', {})
    if set(choices) - {member['provider'] for member in mentions}:
        raise ValueError('权限设置与本次点名的伙伴不符，请重新选择。')
    result = {}
    for member in mentions:
        if member.get('api_reason'):
            continue  # The text-only fallback cannot receive native execution privileges.
        partner = member['provider']
        connection = bindings.get(member['connection_id'], {})
        default = connection.get('work_access', 'workspace')
        option = choices.get(partner, {'access': default})
        if answer_to is not None:
            # Answering a choice never widens a prior restriction or repeats a one-off grant.
            previous = answer_to.get('partner_access', {}).get(partner, 'workspace')
            if previous == 'workspace' or previous == 'auto' and default == 'full':
                option = {'access': previous}
        if 'work_access' in payload:
            # Older clients sent this field for single-partner assignments only.
            option = {'access': payload['work_access']}
            if payload.get('confirm_full_access') is True:
                option['confirm_full_access'] = True
            elif option['access'] == 'full':
                option['access'] = default
        if (not isinstance(option, dict) or set(option) - {'access', 'inherited', 'confirm_full_access'}
                or option.get('access') not in ('workspace', 'auto', 'full')
                or 'inherited' in option and (option['inherited'] is not True or 'confirm_full_access' in option)
                or 'confirm_full_access' in option and
                (option['access'] != 'full' or option['confirm_full_access'] is not True)):
            raise ValueError('请核对每位伙伴的操作权限和本轮确认。')
        access = option['access']
        if option.get('inherited') and access != default:
            raise ValueError('伙伴默认权限已变化，请刷新后核对本轮权限。')
        modes = connection.get('permission_modes', ())
        if (access != 'workspace' or modes) and not any(
                mode.get('id') == access and mode.get('supported') is True
                and not mode.get('requires_computer_window') for mode in modes):
            raise ValueError('当前工作端不支持为这位伙伴选择的权限。')
        if access == 'full' and default != 'full' and option.get('confirm_full_access') is not True:
            raise ValueError('请在 Chat 配置中为对应伙伴确认完全访问权限。')
        result[partner] = access
    return result


class WorkspaceChats:
    def __init__(self, service):
        self.s = service
        self.replies = WorkspaceReplies(service)
        self.locations = WorkspaceLocations(service)

    def handlers(self):
        from .workspace_decisions import save, archive
        from .workspace_handoff import OPEN, execute

        return {CREATE: self.create, MESSAGE: self.message, CONTINUE: self.continue_chat,
                'workspace-chat.organize': self.organize,
                'workspace-chat.organize-many': self.organize_many,
                'workspace-chat.branch': lambda db, payload: management.branch(self, db, payload),
                'workspace-chat.delete': lambda db, payload: management.delete(self, db, payload),
                'workspace-chat.section-create': lambda db, payload: management.create_section(self, db, payload),
                OPEN: lambda db, payload: execute(self.s, db, payload),
                'workspace-decision.save': lambda db, payload: save(db, self.s, payload),
                'workspace-decision.archive': lambda db, payload: archive(db, self.s, payload),
                SETTLE: self.replies.settle, WAKE: self.replies.wake, STOP: self.replies.stop,
                workspace_actions.FORWARD: lambda db, p: workspace_actions.forward(self.replies, db, p),
                workspace_actions.DECIDE: lambda db, p: workspace_actions.decide(self.replies, db, p),
                workspace_actions.RETRY: lambda db, p: workspace_actions.retry_arrangement(self.replies, db, p),
                workspace_actions.PROFILE: lambda db, p: workspace_actions.save_profile(self.s, db, p), **self.locations.handlers()}

    def chat(self, db, identity):
        if not isinstance(identity, str):
            raise ValueError('请选择工作区聊天。')
        chat = self.s.collaboration.get(db, KIND, identity)
        self.s.work_items.project(db, chat['project_id'])
        # A legacy auto-title can contain only the first line of a secret,
        # without the directive that follows. Recheck its source before use.
        if chat.get('title_source_command') and chat.get('title_policy_version') != 2:
            rooms = [str(uuid5(NAMESPACE_URL, 'workdesk-workspace-chat:' + identity + ':' + name)) for name in CHANNELS]
            original = db.execute("""SELECT m.value FROM collaboration c, json_each(c.data,'$.messages') m
                WHERE c.kind=? AND c.id IN (SELECT value FROM json_each(?)) AND m.value->>'$.command_id'=?
                AND m.value->>'$.role'='user' LIMIT 1""", (ROOM, json.dumps(rooms), chat['title_source_command'])).fetchone()
            if not original:
                original = db.execute("""SELECT m.value FROM commands q JOIN collaboration c
                    ON c.id=q.receipt->>'$.id' AND c.kind='workspace_work', json_each(c.data,'$.instructions') m
                    WHERE q.id=? AND m.value->>'$.id'=q.id LIMIT 1""", (chat['title_source_command'],)).fetchone()
            if original:
                source = json.loads(original[0])
                if memory_privacy.rules(source):
                    chat['title'] = '新聊天'
            else:
                chat['title'] = '新聊天'
        return self.sidebar_defaults(chat)

    @staticmethod
    def sidebar_defaults(chat):
        chat.setdefault('organize_revision', 0)
        chat.setdefault('pinned', False)
        chat.setdefault('unread', False)
        chat.setdefault('archived', False)
        return chat

    def organizing(self, db, payload):
        chat = self.chat(db, payload.get('chat_id'))
        if type(payload.get('revision')) is not int or payload['revision'] != chat['organize_revision']:
            raise ValueError('聊天信息已更新，请重新打开菜单。')
        return chat

    def organize(self, db, payload):
        fields = set(payload) - {'chat_id', 'revision'}
        if len(fields) != 1 or not fields <= {'title', 'pinned', 'unread', 'archived', 'section', 'sidebar_project_id'}:
            raise ValueError('请选择一项聊天操作。')
        chat = self.organizing(db,payload)
        field = fields.pop()
        if field == 'title':
            title = bounded_text(payload[field], '聊天名称', 160)
            chat['title'] = title
            chat.pop('title_from_first_message', None)
            chat.pop('title_source_command', None)
            chat.pop('derived_title_from', None)
            if chat['project_id'] and self.locations.kind(db, chat['project_id']) == 'pure':
                db.execute('UPDATE projects SET name=? WHERE id=?', (title[:100], chat['project_id']))
            db.execute("""UPDATE collaboration SET data=json_set(data,'$.title',?)
                          WHERE kind=? AND data->>'$.location.chat_id'=?""", (title, ROOM, chat['id']))
        elif field == 'sidebar_project_id':
            management.move(self, db, chat, payload[field])
        elif field == 'section':
            if payload[field] == '':
                chat.pop('section',None)
            else:
                chat['section'] = management.create_section(self,db,{'name':payload[field]})['name']
        else:
            if type(payload[field]) is not bool:
                raise ValueError('请选择有效的聊天状态。')
            chat[field] = payload[field]
        chat['organize_revision'] += 1
        # Organizing a row does not count as new conversation activity.
        db.execute('UPDATE collaboration SET data=? WHERE kind=? AND id=?', (canonical(chat), KIND, chat['id']))
        self.s.collaboration.directory_changed(db)
        return {'id': chat['id'], 'chat': chat, 'no_dispatch': True}

    def organize_many(self, db, payload):
        # A section is a local view. Apply only the exact rows shown at confirmation,
        # in one command transaction, never to newly arrived or moved conversations.
        items = payload.get('chats')
        if (set(payload) != {'action', 'chats'} or payload['action'] not in ('read', 'archive')
                or not isinstance(items, list) or not items):
            raise ValueError('请选择要整理的聊天。')
        edit = {'archived': True} if payload['action'] == 'archive' else {'unread': False}
        for item in items:
            if not isinstance(item, dict) or set(item) != {'chat_id', 'revision'}:
                raise ValueError('请重新选择要整理的聊天。')
            self.organize(db, {**item, **edit})
        return {'count': len(items), 'no_dispatch': True}

    def room(self, db, chat_id, channel):
        chat = self.chat(db, chat_id)
        return self._room(db, chat, channel)

    def _room(self, db, chat, channel):
        chat_id = chat['id']
        if channel not in CHANNELS:
            raise ValueError('请选择全员群或伙伴私聊。')
        identity = str(uuid5(NAMESPACE_URL, 'workdesk-workspace-chat:' + chat_id + ':' + channel))
        row = db.execute('SELECT data FROM collaboration WHERE kind=? AND id=?', (ROOM, identity)).fetchone()
        if row:
            return {**json.loads(row['data']), 'title': chat['title']}
        return {'id': identity, 'revision': 0, 'title': chat['title'], 'project_id': chat['project_id'],
                'location': {'chat_id': chat_id, 'channel': channel, 'side': 'chat'},
                'members': list(ALIASES) if channel == 'group' else [channel],
                'participants': [], 'messages': [], 'drafts': [], 'links': [], 'pending': None,
                'queue': [], 'history': [], 'problem': None, 'created': chat['created'], 'updated': chat['updated']}

    def create(self, db, payload):
        if 'project_id' not in payload or set(payload) - {'project_id', 'title', 'location', 'handoff', 'channel'}:
            raise ValueError('请选择聊天位置。')
        if payload.get('channel', 'group') not in CHANNELS:
            raise ValueError('请选择有效的聊天频道。')
        if 'handoff' in payload and ('location' in payload or 'title' not in payload):
            raise ValueError('后续聊天须在原工作区内创建并命名。')
        now = time.time()
        title = bounded_text(payload['title'], '聊天名称', 160) if 'title' in payload else '新聊天'
        chat = {'id': uid(), 'project_id': self.locations.chat_project(db, {**payload, 'title': title}),
                'title': title, 'created': now, 'updated': now}
        if 'channel' in payload:
            chat.update(last_channel=payload['channel'], last_side='chat')
        if 'title' not in payload:
            chat['title_from_first_message'] = True
        if 'handoff' in payload:
            chat['handoff'] = self.follow_on_source(db, chat['project_id'], payload['handoff'])
        self.s.collaboration.put(db, KIND, self.sidebar_defaults(chat))
        return {'id': chat['id'], 'chat': chat, 'channel': payload.get('channel', 'group'), 'no_dispatch': True}

    def note_activity(self, db, chat, text, channel, side, marker=None):
        if chat.pop('title_from_first_message', False):
            chat['title_source_command'] = self.s.command_identity
            chat['title_policy_version'] = 2
            public = memory_privacy.project({'text': text}, marker or memory_privacy.identify(text, channel))
            text = public['text'] if public else '新聊天'
            line = next(line.strip() for line in text.splitlines() if line.strip())
            chat['title'] = line if len(line) <= 36 else line[:35].rstrip() + '…'
            chat['organize_revision'] = chat.get('organize_revision', 0) + 1
            if chat['project_id'] and self.locations.kind(db, chat['project_id']) == 'pure':
                db.execute('UPDATE projects SET name=? WHERE id=?', (chat['title'], chat['project_id']))
        chat.update(last_channel=channel, last_side=side)
        self.s.collaboration.put(db, KIND, chat)

    def resolve_title(self, db, room, message):
        """Publish only the reviewed first line, without overwriting a later rename."""
        if not message.get('command_id') or not room.get('location'):
            return
        chat = self.chat(db, room['location']['chat_id'])
        if chat.get('title_source_command') != message['command_id']:
            return
        visible = memory_privacy.project(message, memory_privacy.rules(message))
        text = visible.get('text', '') if visible else ''
        line = next((part.strip() for part in text.splitlines() if part.strip()), '新聊天')
        title = line if len(line) <= 36 else line[:35].rstrip() + '…'
        room['title'] = title
        if chat['title'] == title:
            return
        chat['title'] = title
        if chat['project_id'] and self.locations.kind(db, chat['project_id']) == 'pure':
            db.execute('UPDATE projects SET name=? WHERE id=?', (title, chat['project_id']))
        db.execute("""UPDATE collaboration SET data=json_set(data,'$.title',?)
                      WHERE kind=? AND data->>'$.location.chat_id'=?""", (title, ROOM, chat['id']))
        self.s.collaboration.put(db, KIND, chat)

    def protect_title(self, db, room, message):
        """Tighten automatic copies of this turn, preserving user renames."""
        if not room.get('location'):
            return
        chat = self.chat(db, room['location']['chat_id'])
        generated = bool(message.get('command_id') and chat.get('title_source_command') == message['command_id'])
        if message.get('id'):
            from .privacy_copies import restrict_workspace_copies
            restrict_workspace_copies(self, db, room, message)
        if generated:
            self.organize(db, {'chat_id': chat['id'], 'revision': chat['organize_revision'], 'title': '新聊天'})
            room['title'] = '新聊天'

    def follow_on_source(self, db, project_id, value):
        required = {'chat_id', 'channel', 'side', 'revision', 'note'}
        if (not isinstance(value, dict) or not required <= set(value) <= required | {'work_id'}
                or value['side'] not in ('chat', 'work')):
            raise ValueError('请核对后续聊天的来源。')
        source = self.chat(db, value['chat_id'])
        if source['project_id'] != project_id or project_id is None and value['side'] != 'chat':
            raise ValueError('后续聊天须在原工作区内创建。')
        room = self.room(db, source['id'], value['channel'])
        if type(value['revision']) is not int or value['revision'] != room['revision']:
            raise ValueError('来源聊天已更新，请重新核对交接内容。')
        note = bounded_text(value['note'], '交接说明', 4000)
        if memory_privacy.identify(note):
            raise ValueError('交接说明会在新聊天中使用，请移除受限内容。')
        from .workspace_context import follow_on_originals
        href, references = follow_on_originals(db, room, value['side'], value.get('work_id'))
        return {'chat_id': source['id'], 'title': source['title'], 'note': note,
                'title_source_command':source.get('title_source_command') or source.get('derived_title_from'),
                'href': href, 'references': references}

    def prepare_context(self, payload):
        self.s.discussion_rooms.memory_contexts = {}
        if not payload.get('chat_id') or not payload.get('mentions'):
            return
        try:
            with self.s.store.read() as db:
                room = self.room(db, payload.get('chat_id'), payload.get('channel'))
        except ValueError:
            return  # Validate the location in the command transaction after receipt lookup.
        if room['revision']:
            self.s.discussion_rooms.prepare_context(DISCUSSION_MESSAGE, {**payload, 'id': room['id']})

    def message(self, db, payload, *, forwarded=None, scheduled_by=None, confirmed_first=False):
        # A first send owns both records and one command receipt. Never change the
        # caller's payload: its original digest identifies retries of this send.
        if 'chat_id' not in payload and 'project_id' in payload:
            payload = dict(payload)
            creation = {'project_id': payload.pop('project_id'), 'channel': payload.get('channel')}
            payload['chat_id'] = self.create(db, creation)['id']
        required = {'chat_id', 'channel', 'revision', 'text', 'mentions'}
        if not required <= set(payload) <= required | {'references','quotes','mode','cooperation','retry_arrangement_once','delivery_source','discussion_rounds','object_references','local_files','method','side','choice','work_access','confirm_full_access','partner_access','memory_scope','task_plan'}:
            raise ValueError('聊天消息字段无效。')
        room = self.room(db, payload['chat_id'], payload['channel'])
        if type(payload['revision']) is not int or payload['revision'] != room['revision']:
            raise ValueError('聊天已更新，请刷新后核对。')
        raw = payload['mentions']
        side = payload.get('side', 'chat')
        pure = self.locations.kind(db, room['project_id']) == 'pure'
        if side not in ('chat', 'work') or side == 'work' and pure:
            raise ValueError('请选择可用的会话位置。')
        local_files = 'local_files' in payload
        if local_files and (not pure or side != 'chat' or forwarded is not None or 'object_references' in payload):
            raise ValueError('本机附件仅可直接发到独立聊天，不能与项目引用混用。')
        if 'partner_access' in payload and (not raw
                or not isinstance(payload['partner_access'], dict)):
            raise ValueError('仅可为本轮已点名的伙伴设置操作权限。')
        if 'work_access' in payload or 'confirm_full_access' in payload:
            if (side != 'chat' or not isinstance(raw, list) or len(raw) != 1
                    or pure or 'partner_access' in payload
                    or payload.get('work_access') not in ('workspace','auto','full')
                    or 'confirm_full_access' in payload and
                    (payload['work_access'] != 'full' or payload['confirm_full_access'] is not True)):
                raise ValueError('请为工作区内的一位伙伴选择本次委托的权限。')
        choice_reply = None
        if 'choice' in payload:
            from .workspace_turn_choices import resolve as resolve_choice

            if raw != [] or payload['text'] != '' or set(payload) - required - {'side', 'choice'}:
                raise ValueError('选择只提交本次的决定。')
            choice_reply, answer = resolve_choice(room, payload['choice'])
            if choice_reply.get('location', {}).get('side', 'chat') != side:
                raise ValueError('请在原会话位置答复。')
            # Answering an already finished turn starts a new request. Keep the
            # connection and reasoning, but never repeat a one-turn priority charge.
            original = choice_reply['member']
            raw = [{**original, 'tier':'standard'} if original.get('tier') == 'fast' else original]
            # A native partner can ask a clarifying question before deciding on an action.
            # Bind only the original roster. Do not replay a previous one-turn grant.
            origin = next((m for m in room['messages'] if m['id'] == choice_reply['source']['in_reply_to']), {})
            if origin.get('flow'):
                roster = [{'member': person['member']['reference'],
                           'scope': 'discuss' if person['scope'] == 'discuss' else 'confirm',
                           'permission': {'access': 'workspace'}}
                          for name, person in origin['flow']['people'].items()
                          if name != choice_reply['member']['provider']]
                payload = {**payload, 'cooperation': roster}
            text = '关于「' + choice_reply['choice']['question'] + '」，我的选择是：' + answer
        else:
            text = bounded_text(payload['text'], '聊天消息', 16000)
        if not isinstance(raw, list):
            raise ValueError('请选择本条消息点名的伙伴。')
        user_text = text
        if 'task_plan' in payload:
            if 'cooperation' in payload or 'delivery_source' in payload or forwarded is not None:
                raise ValueError('任务草稿仅供当前对话讨论，请单独发送。')
            text, plan_title = self.s.ui_features.task_plans.append_for_discussion(
                db, payload['task_plan'], self.chat(db, payload['chat_id']), user_text)
        bindings = {}
        mentions = workspace_chat_api.resolve_members(self.s, db, raw, 'work' if 'cooperation' in payload else side, bindings=bindings) if raw else []
        providers = [member['provider'] for member in mentions]
        mode = payload.get('mode','parallel')
        if len(set(providers)) != len(providers) or any(provider not in room['members'] for provider in providers):
            raise ValueError('请为每位接话伙伴选择一个连接，并核对此聊天入口。')
        collaborative = 'cooperation' in payload
        if 'retry_arrangement_once' in payload and (not collaborative or type(payload['retry_arrangement_once']) is not bool):
            raise ValueError('请核对本轮安排的重试设置。')
        if collaborative and (mode != 'parallel' or len(mentions) != 1):
            raise ValueError('请选定一位当前接话伙伴发起协作。')
        if mode not in ('parallel','relay','discussion'):
            raise ValueError('请选择分别回复、按顺序接力或相互讨论。')
        rounds=payload.get('discussion_rounds',1)
        if mode=='discussion':
            if room['location']['channel']!='group' or len(mentions)<2 or type(rounds) is not int or not 1<=rounds<=3 or 'discussion_rounds' not in payload:
                raise ValueError('相互讨论需要点名至少两位伙伴，并明确选择 1 至 3 轮。')
        elif 'discussion_rounds' in payload:
            raise ValueError('仅相互讨论可指定讨论轮数。')
        from .discussion_references import resolve
        msg = {'id':uid(),'revision':1,'role':'user','text':text,'at':time.time(),'command_id':self.s.command_identity,
               'location':{**room['location'], 'side': side},'mentions':mentions,'mode':mode}
        if scheduled_by:
            msg['scheduled_by'] = scheduled_by
        if 'task_plan' in payload:
            msg['task_plan'] = True
            msg['task_plan_title'] = plan_title
        scope = payload.get('memory_scope', 'auto')
        if providers:
            if scope == 'pair' and len(providers) != 1:
                raise ValueError('仅两人可读的消息只能交给当前私聊伙伴。')
            memory_privacy.begin_review(msg, payload['channel'], providers[0], scope=scope)
        else:
            memory_privacy.bind_user(msg, payload['channel'], recipients=providers, scope=scope)
        if choice_reply:
            memory_privacy.inherit(msg, memory_privacy.rules(choice_reply))
        chat = self.chat(db, payload['chat_id'])
        self.note_activity(db, chat, text, payload['channel'], side, msg.get('memory_privacy'))
        room['title'] = chat['title']
        prior = None if providers else memory_privacy.restrict_previous(room, msg)
        if prior:
            self.protect_title(db, room, prior)
            if prior.get('work_id'):
                work = self.s.collaboration.get(db, 'workspace_work', prior['work_id'])
                memory_privacy.inherit(work, prior['memory_privacy'])
                self.s.collaboration.put(db, 'workspace_work', work)
            # Rechecking references and memory below must see the new scope.
            self.s.collaboration.put(db, ROOM, room)
        if choice_reply:
            choice_reply['choice']['answer_id'] = msg['id']
            msg['choice_reply'] = choice_reply['id']
        if mode=='discussion':
            msg['discussion_rounds']=rounds
        msg['references'] = [] if confirmed_first else resolve(self.s,db,room,msg,user_text,payload.get('references'))
        msg['quotes'] = self.quotes(db,room,payload.get('quotes',[]))
        if payload.get('object_references'):
            if room['project_id'] is None:
                raise ValueError('请先选择项目，再引用项目文件。')
            msg['object_references'] = self.s.workspace_work.object_references(db,room['project_id'],payload['object_references'])
        if forwarded:
            msg['forward_origin'] = forwarded
        room['messages'].append(msg)
        # The selected partner decides what the request needs. Only explicit actions create Work.
        if side == 'chat' and not collaborative:
            mentions = [workspace_chat_api.route(self.s, db, member, execution=False)
                        for member in mentions]
            if confirmed_first:
                if len(mentions) != 1 or mentions[0].get('api_reason'):
                    raise ValueError('已确认的工作端不可用，未自动改用聊天 API。')
                msg['confirmed_first'] = True
                if isinstance(confirmed_first,dict):
                    msg['sent_by']=confirmed_first
            msg['mentions'] = mentions
        # Older clients did not offer execution in a standalone chat. An absent
        # choice there must not inherit a possibly wider connection default.
        permissions = {}
        if not pure or payload.get('partner_access'):
            original = origin if choice_reply else None
            if forwarded:
                source = next(m for m in room['messages'] if m['id'] == forwarded['target'])
                original = {'partner_access': {key: person['access'] for key, person in source['flow']['people'].items()}}
            permissions = message_permissions(payload, mentions, bindings, answer_to=original)
            if pure:
                permissions = {k:v for k,v in permissions.items() if k in payload['partner_access']}
            if permissions:
                msg['partner_access'] = permissions
        if collaborative:
            # The composer also offers possible guests for one-to-one conversations.
            # A restricted turn keeps its original recipient and cannot invite guests.
            roster = [] if msg.get('privacy_floor') else payload['cooperation']
            workspace_actions.initialize(self.s, db, room, msg, roster, pure, bindings)
            if side == 'work':
                if not msg.get('flow'):
                    raise ValueError('伙伴自主协作已关闭，当前委托还没有发送。')
                self.locations.require_work(db,room['project_id'])
                msg['execution_side'] = 'work'
            if msg.get('flow') and payload.get('retry_arrangement_once') and not pure:
                msg['flow']['retry_arrangement_once'] = True
        if 'delivery_source' in payload:
            from .workspace_project import SOURCE_LINE, formal
            origin = payload['delivery_source']
            if (not msg.get('flow') or pure or side!='chat' or payload['channel']!='group'
                    or not formal(self.s,db,room['project_id']) or not isinstance(origin,str)
                    or not SOURCE_LINE.fullmatch(origin)):
                raise ValueError('请在项目群聊选定一位可接续工作的伙伴，或取消交付引用。')
            msg['delivery_source'] = origin
        if 'method' in payload:
            from .workspace_methods import apply_method
            direct = bool(msg.get('flow') and not pure and permissions.get(providers[0]) == 'full')
            apply_method(self.s, db, {}, payload['method'], tools=direct)
            msg['method'] = payload['method']
        if (local_files or workspace_chat_api.has_uploaded_files(msg)) and any(member.get('api_reason') for member in mentions):
            raise ValueError('纯文字 API 无法读取本机附件，请选择可用的工作端或移除附件。')
        if local_files:
            msg['object_references'] = self.s.workspace_work.chat_attachments(db, room['project_id'], payload['local_files'])
        known = {member['reference']['connection_id'] for member in room['participants']}
        room['participants'].extend(member for member in mentions if member['reference']['connection_id'] not in known)
        self.replies.queue(room,msg,mentions,mode,rounds)
        receipt = self.replies.advance(db,room)
        chat = self.chat(db, payload['chat_id'])
        chat['updated'] = room['updated']
        self.s.collaboration.put(db, KIND, chat)
        return {**receipt,'message_id':msg['id'],'chat_id':chat['id'],'channel':payload['channel'],
                'project_id':chat['project_id']}

    def quotes(self,db,room,references):
        if not isinstance(references,list) or len(references)>12:
            raise ValueError('请选择最多 12 个消息片段。')
        grouped = {}
        for ref in references:
            if not isinstance(ref,dict):
                raise ValueError('消息片段缺少原文版本或选区。')
            place = (ref.get('chat_id',room['location']['chat_id']),ref.get('channel',room['location']['channel']),ref.get('side','chat'))
            if any(not isinstance(part,str) for part in place):
                raise ValueError('引用的聊天位置无效。')
            grouped.setdefault(place,[]).append({k:v for k,v in ref.items() if k not in ('chat_id','channel','side')})
        frozen = []
        for (chat_id,channel,side),refs in grouped.items():
            source = self.room(db,chat_id,channel)
            if source['project_id']!=room['project_id']:
                raise ValueError('请选择当前工作区的聊天原文。')
            if side=='chat':
                frozen.extend(selected_text({**source,'messages':[msg for msg in source['messages']
                              if msg.get('location', {}).get('side', 'chat') == 'chat']},refs))
            elif side=='work':
                from .workspace_context import originals
                wanted = {ref.get('message_id') for ref in refs if isinstance(ref.get('message_id'),str)}
                location={**source['location'],'side':'work'}
                messages = {msg['id']:(msg,href) for place,msg,href in originals(db,source) if place==location and msg['id'] in wanted}
                for item in selected_text({**source,'location':location,'messages':[msg for msg,_ in messages.values()]},refs):
                    frozen.append({**item,'href':messages[item['message_id']][1]})
            else:
                raise ValueError('请选择 Chat 或 Work 原文。')
        if sum(len(item['original_text']) for item in frozen)>100000:
            raise ValueError('引用原文过长，请减少所选消息。')
        return frozen

    def chapter_anchor(self, db, room):
        if room.get('pending') or room.get('reply_active') or room.get('reply_queue') or any(
                r['status'] == 'action_pending' for r in room.get('replies', [])):
            return None
        place = room['location']
        newest = max(room['messages'], key=lambda message: message['at'], default=None)
        for raw, state in db.execute("""SELECT c.data,a.state FROM collaboration c JOIN attempts a
            ON a.id=json_extract(c.data,'$.instructions[#-1].attempt_id')
            WHERE c.kind='workspace_work' AND json_extract(c.data,'$.origin.chat_id')=?
            AND json_extract(c.data,'$.origin.channel')=?""", (place['chat_id'], place['channel'])):
            work = json.loads(raw)
            if self.s.work_records.display(db, 'task', work['task_id']).get('deleted'):
                continue
            if state in ACTIVE or state in UNKNOWN:
                return None
            instruction = work['instructions'][-1]
            if newest is None or instruction['at'] > newest['at']:
                newest = instruction
        from .workspace_collaboration import catalog_records
        for team in catalog_records(self.s, db, place['chat_id'], place['channel'], anchors_only=True):
            attempts = db.execute("""SELECT a.state FROM collaboration u JOIN attempts a
                ON a.id=json_extract(u.data,'$.attempt_id') WHERE u.kind='work_unit_run'
                AND json_extract(u.data,'$.item_id')=?""", (team['id'],))
            if team['state'] in ('SCHEDULED', 'RUNNING') or any(state in ACTIVE | UNKNOWN for state, in attempts):
                return None
            if newest is None or team['created'] > newest['at']:
                newest = {'id': team['id'], 'at': team['created']}
        chapters = room.get('chapters') or []
        return newest if newest and (not chapters or newest['at'] > chapters[-1]['at']) else None

    def continue_chat(self,db,payload):
        required={'chat_id','channel','revision','title'}
        if not required<=set(payload)<=required|{'handoff_note','work_id'}:
            raise ValueError('请填写续篇标题。')
        room = self.room(db,payload['chat_id'],payload['channel'])
        if type(payload['revision']) is not int or payload['revision']!=room['revision']:
            raise ValueError('聊天已更新，请刷新后核对。')
        anchor = self.chapter_anchor(db, room)
        if anchor is None:
            raise ValueError('当前篇有新的 Chat 或 Work 记录，且执行已结束后，才可开启续篇。')
        chapters = room.setdefault('chapters',[])
        note=payload.get('handoff_note','')
        if not isinstance(note,str) or len(note)>4000:
            raise ValueError('续篇交接说明最多 4,000 字。')
        if memory_privacy.identify(note):
            raise ValueError('续篇交接说明不能包含受限内容。')
        from .workspace_context import chapter_handoff, chapter_work, decision_references
        from .workspace_decisions import context

        work_id = payload.get('work_id')
        pending = chapter_work(self.s, db, room, work_id)
        decisions, hidden = context(db, self.s, room['project_id'], room['location']['chat_id'], work_id)
        chapter = {'id':uid(),'title':bounded_text(payload['title'],'续篇标题',160),'at':time.time(),
                   'previous_message_id':anchor['id'],'number':len(chapters)+2,
                   'handoff_note':note.strip(),'handoff':chapter_handoff(db,room,hidden),
                   'decision_refs':decision_references(decisions),'pending_work':pending}
        if work_id is not None:
            chapter['work_id'] = work_id
        chapters.append(chapter)
        self.s.discussion_rooms.save(db,room)
        return {'id':room['id'],'chapter':chapter,'no_dispatch':True}

    def search(self,identity,channel,query):
        from .workspace_context import search
        with self.s.store.read() as db:
            room = self.room(db,identity,channel or 'group')
            return {'records':search(db,room,str(query or '')[:180]),'no_dispatch':True}

    def catalog_chats(self, db, visible, rows=None):
        if rows is None:
            rows = self.s.collaboration.all(db, KIND)
        chats = [self.sidebar_defaults(row) for row in rows
                 if row['project_id'] is None or row['project_id'] in visible]
        legacy = {row['id']: row for row in chats if not row.get('last_channel') or not row.get('last_side')}
        if not legacy:
            return chats
        # Pull only locations and event times. Old private rooms and standalone Work
        # deliveries can exist without a single message in the group conversation.
        rows = db.execute("""
            WITH events(chat, channel, side, at, priority) AS (
                SELECT data->>'$.location.chat_id', data->>'$.location.channel',
                       coalesce(data->>'$.messages[#-1].location.side', 'chat'),
                       data->>'$.messages[#-1].at', 1
                FROM collaboration INDEXED BY room_by_chat WHERE kind='discussion_room'
                AND data->>'$.location.chat_id' IN (SELECT value FROM json_each(?1))
                UNION ALL
                SELECT data->>'$.origin.chat_id', data->>'$.origin.channel',
                       coalesce(data->>'$.display_side', 'work'),
                       max(coalesce(data->>'$.instructions[#-1].at',0),
                           coalesce(data->>'$.delivery.at',0),coalesce(data->>'$.created',0)), 2
                FROM collaboration WHERE kind='workspace_work'
                UNION ALL
                SELECT data->>'$.origin.chat_id', data->>'$.origin.channel',
                       coalesce(data->>'$.origin.side','work'),
                       coalesce(data->>'$.at',data->>'$.created'), 2
                FROM collaboration WHERE kind IN ('workspace_collaboration','workspace_collaboration_receipt')
            )
            SELECT chat, channel, side FROM events WHERE at>0 AND chat IN (SELECT value FROM json_each(?1))
            ORDER BY at DESC, priority DESC, channel, side
        """, (json.dumps(list(legacy)),))
        for chat_id, channel, side in rows:
            chat = legacy.get(chat_id)
            if chat is None or channel not in CHANNELS or side not in ('chat', 'work'):
                continue
            if chat.get('last_channel', channel) != channel or chat.get('last_side', side) != side:
                continue
            chat.update(last_channel=channel, last_side=side)
            del legacy[chat_id]
        for chat in legacy.values():
            chat.setdefault('last_channel','group')
            chat.setdefault('last_side','chat')
        return chats

    @staticmethod
    def _working_chats(db):
        # Read live attempts even when the directory version did not change.
        # Follow identifiers, never historical room status, pending queues or a
        # stale "unknown" receipt after the local process has already exited.
        rows = db.execute("""
            WITH live AS MATERIALIZED (
                SELECT id,task_id FROM attempts
                WHERE stop_requested=0 AND state IN ('RESERVED','SEND_INTENT','RUNNING')
            ), owners(chat) AS (
                SELECT r.data->>'$.location.chat_id'
                FROM collaboration r INDEXED BY room_replies, json_each(r.data,'$.reply_active') q
                LEFT JOIN collaboration t ON t.kind='ui_chat_turn' AND t.id=q.value->>'$.api_turn_id'
                WHERE r.kind='discussion_room'
                  AND (json_array_length(r.data,'$.reply_active')>0 OR json_array_length(r.data,'$.reply_queue')>0)
                  AND (q.value->>'$.attempt_id' IN (SELECT id FROM live)
                    OR (t.data->>'$.chat_id'=r.id AND t.data->>'$.state' IN ('RESERVED','SEND_INTENT','RUNNING')
                        AND coalesce(t.data->>'$.stop_requested',0)=0))
                UNION
                SELECT r.data->>'$.location.chat_id' FROM collaboration r INDEXED BY room_pending
                WHERE r.kind='discussion_room' AND json_extract(r.data,'$.pending.attempt_id') IS NOT NULL
                  AND json_extract(r.data,'$.pending.attempt_id') IN (SELECT id FROM live)
                UNION
                SELECT coalesce(w.data->>'$.instructions[#-1].origin.chat_id',w.data->>'$.origin.chat_id')
                FROM live a JOIN collaboration w ON w.kind='workspace_work' AND w.id='workspace-work:'||a.task_id
                UNION
                SELECT c.data->>'$.origin.chat_id' FROM live a
                JOIN collaboration u ON u.kind='work_unit_run' AND u.id='unit-run:'||a.id
                JOIN collaboration c ON c.kind='workspace_collaboration'
                    AND c.id='workspace-collaboration:'||(u.data->>'$.item_id')
            )
            SELECT chat FROM owners WHERE chat IS NOT NULL ORDER BY chat
        """)
        return [row[0] for row in rows]

    def _directory(self, db, scope, version, offset):
        # Project registration and path changes also happen outside workspace
        # commands. Include the visible project revisions in the same snapshot.
        projects = self.locations.catalog(db, measure=False)
        stamp = digest([db.execute("SELECT value FROM meta WHERE key='workspace_directory'").fetchone()[0],
                        [p['revision'] for p in projects]])
        if scope == 'recent' and version == stamp:
            return {'unchanged': True, 'version': stamp, 'no_dispatch': True}
        if scope == 'directory' and version and stamp != version:
            return {'restart': True, 'no_dispatch': True}
        if not str(offset).isdecimal() or len(str(offset)) > 9:
            raise ValueError('聊天目录位置无效。')
        offset = 0 if scope == 'recent' else int(offset)
        size = 96 if scope == 'recent' else 768
        # Keep the first paint bounded. Later pages belong to exactly the same
        # directory version, including renames/deletions with no timestamp change.
        visible = {p['id'] for p in projects}
        rows = list(db.execute("""SELECT data FROM collaboration WHERE kind='workspace_chat'
            ORDER BY updated DESC,rowid LIMIT ? OFFSET ?""", (size+1, offset)))
        values = [json.loads(row[0]) for row in rows[:size]]
        more = len(rows)>size
        if more and scope == 'recent':
            # A recent archive or a pure chat must not hide the actual resume target.
            for work in (False, True):
                eligible = {p['id'] for p in projects if not p['archived'] and not p.get('archived_by_parent')
                            and (not work or p['kind'] != 'pure')}
                if work and not eligible:
                    continue
                latest = db.execute("""SELECT data FROM collaboration INDEXED BY chat_by_activity WHERE kind='workspace_chat'
                    AND coalesce(data->>'$.archived',0)=0 AND
                    ((?=0 AND data->>'$.project_id' IS NULL) OR coalesce(data->>'$.workspace_owner_id',data->>'$.project_id') IN (SELECT value FROM json_each(?)))
                    ORDER BY data->>'$.updated' DESC,updated DESC LIMIT 1""",
                    (int(work),json.dumps(sorted(eligible)))).fetchone()
                if latest:
                    item = json.loads(latest[0])
                    if not any(c['id']==item['id'] for c in values):
                        values.append(item)
        result = {'chats': self.catalog_chats(db, visible, values), 'version': stamp,
                  'next': offset+size if more else None, 'no_dispatch': True}
        if scope == 'recent':
            result.update(projects=projects, sections=sorted(x['name'] for x in self.s.collaboration.all(db,management.SECTION)))
        return result

    def catalog(self, identity=None, channel=None, *, scope=None, version=None, offset=0):
        if scope not in (None, 'room', 'recent', 'directory', 'archives', 'options', 'projects', 'project-removal', 'space', 'space-summary'):
            raise ValueError('请选择有效的工作区内容。')
        if scope == 'room' and not identity:
            raise ValueError('请选择工作区聊天。')
        try:
            records_bytes = self.s.store.path.stat().st_size
        except OSError:
            records_bytes = None
        with self.s.store.read() as db:
            if scope in ('recent', 'directory'):
                page = self._directory(db, scope, version, offset)
                if scope == 'recent':
                    page['working_chat_ids'] = self._working_chats(db)
                return page
            value = {'no_dispatch': True}
            if scope == 'archives':
                projects = self.locations.catalog(db, measure=False)
                archived = [p['id'] for p in projects if p.get('archived') or p.get('archived_by_parent')]
                rows = db.execute("""SELECT data FROM collaboration WHERE kind='workspace_chat'
                    AND (data->>'$.archived' OR coalesce(data->>'$.workspace_owner_id',data->>'$.project_id')
                        IN (SELECT value FROM json_each(?))) ORDER BY updated DESC""", (json.dumps(archived),))
                return {**value, 'projects': projects, 'chats': self.catalog_chats(
                    db, {p['id'] for p in projects}, (json.loads(row[0]) for row in rows))}
            if scope == 'project-removal':
                return self.s.projects_manager.removal_preview(db, identity)
            if scope == 'projects':
                return {**value, 'projects': self.locations.catalog(db, measure=False)}
            if scope is None:
                projects = self.locations.catalog(db)
                value.update(projects=projects, channels=CHANNELS,
                             sections=sorted(x['name'] for x in self.s.collaboration.all(db,management.SECTION)),
                             chats=self.catalog_chats(db, {p['id'] for p in projects}))
            if scope in (None, 'space', 'space-summary'):
                space = self.locations.space.status(db, records_bytes, backups=scope != 'space-summary')
                value.update(space={'backups_bytes': None, **space}, records_bytes=records_bytes)
            if scope in (None, 'options'):
                value['connections'] = self.s.resources.public_catalog(db)
                value['partner_profiles'] = workspace_actions.profiles(db)
                value['chat_api'] = workspace_chat_api.catalog(self.s, db, value['connections'])
            if identity is None or scope not in (None, 'room'):
                return value
            chat = self.chat(db, identity)
            room = self._room(db, chat, channel or 'group')
            self.s.results.images.room(db, room, room['messages'])
            from .workspace_chat_files import decorate
            for message in room['messages']:
                decorate(self.s, db, room, message)
                message['text_sha256'] = text_hash(message['text'])
                if message.get('has_controls'):
                    from .workspace_control import views
                    message['controls'] = views(self.s, db, message['id'], chat_id=chat['id'], channel=room['location']['channel'])
            self.s.discussion_rooms.enrich_pending(db, room)
            self.replies.enrich(db,room)
            workspace_actions.enrich_history(db, room)
            room['work_delegations'] = workspace_delegation.work_records(room)
            from .workspace_compaction import observations, room_attempts
            room['compactions'] = [event for observed in observations(db, room_attempts(room)).values()
                                   for event in observed['events']]
            room['can_continue'] = self.chapter_anchor(db, room) is not None
            return {**value, 'chat': chat, 'channel': room['location']['channel'], 'room': room}
