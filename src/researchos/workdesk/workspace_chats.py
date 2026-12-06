"""Stable workspace chat locations backed by the native discussion rooms."""
import json
import time
from uuid import NAMESPACE_URL, uuid5

from .contracts import bounded_text
from .cooperation_followup_members import ALIASES
from .discussion_references import selected_text
from .discussion_rooms import KIND as ROOM, MESSAGE as DISCUSSION_MESSAGE, text_hash
from .store import uid


KIND = 'workspace_chat'
CREATE = 'workspace-chat.create'
MESSAGE = 'workspace-chat.message'
CHANNELS = ('group', *ALIASES)


class WorkspaceChats:
    def __init__(self, service):
        self.s = service

    def handlers(self):
        return {CREATE: self.create, MESSAGE: self.message}

    def chat(self, db, identity):
        if not isinstance(identity, str):
            raise ValueError('请选择工作区聊天。')
        chat = self.s.collaboration.get(db, KIND, identity)
        self.s.work_items.project(db, chat['project_id'])
        return chat

    def room(self, db, chat_id, channel):
        chat = self.chat(db, chat_id)
        if channel not in CHANNELS:
            raise ValueError('请选择全员群或伙伴私聊。')
        identity = str(uuid5(NAMESPACE_URL, 'workdesk-workspace-chat:' + chat_id + ':' + channel))
        row = db.execute('SELECT data FROM collaboration WHERE kind=? AND id=?', (ROOM, identity)).fetchone()
        if row:
            return json.loads(row['data'])
        return {'id': identity, 'revision': 0, 'title': chat['title'], 'project_id': chat['project_id'],
                'location': {'chat_id': chat_id, 'channel': channel, 'side': 'chat'},
                'members': list(ALIASES) if channel == 'group' else [channel],
                'participants': [], 'messages': [], 'drafts': [], 'links': [], 'pending': None,
                'queue': [], 'history': [], 'problem': None, 'created': chat['created'], 'updated': chat['updated']}

    def create(self, db, payload):
        if set(payload) != {'project_id', 'title'} or not payload['project_id']:
            raise ValueError('请选择工作区并填写聊天名称。')
        now = time.time()
        chat = {'id': uid(), 'project_id': self.s.work_items.project(db, payload['project_id']),
                'title': bounded_text(payload['title'], '聊天名称', 160), 'created': now, 'updated': now}
        self.s.collaboration.put(db, KIND, chat)
        return {'id': chat['id'], 'chat': chat, 'no_dispatch': True}

    def prepare_context(self, payload):
        self.s.discussion_rooms.memory_contexts = {}
        if not payload.get('mentions'):
            return
        try:
            with self.s.store.read() as db:
                room = self.room(db, payload.get('chat_id'), payload.get('channel'))
        except ValueError:
            return  # Validate the location in the command transaction after receipt lookup.
        if room['revision']:
            self.s.discussion_rooms.prepare_context(DISCUSSION_MESSAGE, {**payload, 'id': room['id']})

    def message(self, db, payload):
        required = {'chat_id', 'channel', 'revision', 'text', 'mentions'}
        if not required <= set(payload) <= required | {'references', 'quotes'}:
            raise ValueError('聊天消息字段无效。')
        room = self.room(db, payload['chat_id'], payload['channel'])
        if type(payload['revision']) is not int or payload['revision'] != room['revision']:
            raise ValueError('聊天已更新，请刷新后核对。')
        raw = payload['mentions']
        if not isinstance(raw, list):
            raise ValueError('请选择本条消息点名的伙伴。')
        mentions = self.s.discussion_rooms.members(db, raw) if raw else []
        providers = [member['provider'] for member in mentions]
        if len(set(providers)) != len(providers) or any(provider not in room['members'] for provider in providers):
            raise ValueError('请为每位接话伙伴选择一个连接，并核对此聊天入口。')
        text = bounded_text(payload['text'], '聊天消息', 16000)
        quotes = selected_text(room, payload['quotes']) if 'quotes' in payload else []
        receipt = self.s.discussion_rooms.post(db, room, text, mentions, mentions,
                                               payload.get('references'), quotes)
        chat = self.chat(db, payload['chat_id'])
        chat['updated'] = room['updated']
        self.s.collaboration.put(db, KIND, chat)
        return receipt

    def catalog(self, identity=None, channel=None):
        try:
            records_bytes = self.s.store.path.stat().st_size
        except OSError:
            records_bytes = None
        with self.s.store.read() as db:
            projects = [{k: project[k] for k in ('id', 'name', 'root')}
                        for project in self.s.work_records.projects(db)]
            visible = {project['id'] for project in projects}
            value = {'projects': projects, 'channels': CHANNELS,
                     'chats': [chat for chat in self.s.collaboration.all(db, KIND) if chat['project_id'] in visible],
                     'connections': self.s.resources.public_catalog(db), 'records_bytes': records_bytes, 'no_dispatch': True}
            if identity is None:
                return value
            chat = self.chat(db, identity)
            room = self.room(db, identity, channel or 'group')
            for message in room['messages']:
                message['text_sha256'] = text_hash(message['text'])
            self.s.discussion_rooms.enrich_pending(db, room)
            return {**value, 'chat': chat, 'channel': room['location']['channel'], 'room': room}
