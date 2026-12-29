"""Visible text projections shared by Markdown export and independent chat branches."""
from collections import defaultdict
from dataclasses import dataclass
import json

from . import memory_privacy
from .discussion_rooms import KIND as ROOM
from .workspace_collaboration import catalog_records
from .workspace_context import attempt_original
from .workspace_work import delivery_attempts, delivery_manifest


PARTNERS = {'codex': 'ChatGPT', 'deepseek': 'DeepSeek', 'claude': 'Claude', 'kimi': 'Kimi',
            'qwen': 'Qwen', 'gemini': 'Gemini', 'glm': 'GLM', 'grok': 'Grok'}


@dataclass(frozen=True)
class Entry:
    at: float
    side: str
    role: str
    text: str
    provider: str = ''
    label: str = ''
    source_ids: tuple = ()

    def heading(self):
        author = '你' if self.role == 'user' else PARTNERS.get(self.provider, 'Workdesk')
        return (self.label or self.side.capitalize()) + ' · ' + author


def message_body(message):
    parts = ['\n'.join('> ' + line for line in quote['text'].splitlines())
             for quote in message.get('quotes', []) if quote.get('text')]
    if message.get('text'):
        parts.append(message['text'])
    choice = message.get('choice') or {}
    if choice.get('question') and choice['question'] != message.get('text'):
        parts.append(choice['question'])
    if choice.get('options'):
        parts.append('\n'.join('- ' + ' · '.join(filter(None, (o['label'], o.get('detail'))))
                               for o in choice['options']))
    for attachment in [*message.get('object_references', []), *message.get('output_images', [])]:
        if attachment.get('file'):
            parts.append('文件 · ' + attachment['file'])
    return '\n\n'.join(parts)


def entries(service, db, chat_id, selected=None, *, for_handoff=False):
    groups = defaultdict(list)
    message_ids = set()

    def add(channel, at, side, role, text, provider='', label='', source_id='', ancestors=()):
        if (selected is None or channel == selected) and isinstance(text, str) and text.strip():
            sources = (source_id, *ancestors) if source_id else ()
            groups[channel].append(Entry(at or 0, side, role, text, provider, label, sources))

    rows = db.execute("""SELECT data FROM collaboration WHERE kind=? AND data->>'$.location.chat_id'=?
        AND (? IS NULL OR data->>'$.location.channel'=?)""", (ROOM, chat_id, selected, selected))
    for raw, in rows:
        room = json.loads(raw)
        channel = room['location']['channel']
        for chapter in room.get('chapters', []):
            add(channel, chapter['at'], 'chat', 'system',
                '\n\n'.join(filter(None, (chapter['title'], chapter.get('handoff_note')))), label='续篇')
        for msg in memory_privacy.shared_messages(room) if for_handoff else room['messages']:
            message_ids.add(msg['id'])
            side = (msg.get('location') or room['location']).get('side', 'chat')
            add(channel, msg['at'], side, msg['role'], message_body(msg),
                (msg.get('member') or {}).get('provider', ''), msg.get('branch_label', ''), msg['id'],
                msg.get('branch_source_ids', ()))

    visible = service.work_records.visible('task', "json_extract(c.data, '$.task_id')")
    rows = db.execute(f"""SELECT c.data FROM collaboration c WHERE c.kind='workspace_work' AND {visible}
        AND ((c.data->>'$.origin.chat_id'=? AND (? IS NULL OR c.data->>'$.origin.channel'=?))
        OR EXISTS (SELECT 1 FROM json_each(c.data,'$.instructions') i WHERE i.value->>'$.origin.chat_id'=?
        AND (? IS NULL OR i.value->>'$.origin.channel'=?)))""", (chat_id, selected, selected) * 2)
    for raw, in rows:
        work = json.loads(raw)
        if for_handoff and memory_privacy.protected_work(work):
            continue
        owner = work['origin']
        for instruction in work['instructions']:
            origin = instruction.get('origin') or owner
            if origin['chat_id'] == chat_id and instruction.get('source_message_id') not in message_ids:
                add(origin['channel'], instruction['at'], 'work', 'user', instruction['text'], source_id=work['id'])
            if owner['chat_id'] != chat_id or (selected is not None and owner['channel'] != selected):
                continue
            attempt_id = instruction['attempt_id']
            for reply in attempt_original(db, work['task_id'], attempt_id):
                add(owner['channel'], reply['at'], 'work', 'assistant', reply['text'], work['partner_id'], source_id=work['id'])
            version = work['versions'].get(attempt_id)
            if version and attempt_id in delivery_attempts(work):
                names = delivery_manifest(work, version)
                if names:
                    add(owner['channel'], version['at'], 'work', 'system', '交付文件\n' + '\n'.join('- ' + name for name in names),
                        source_id=work['id'])
        for entry in work.get('supplements', []):
            if for_handoff and memory_privacy.rules(entry):
                continue
            if entry['origin']['chat_id'] == chat_id:
                add(entry['origin']['channel'], entry['at'], 'work', 'user', entry['text'], label='已排队的补充', source_id=work['id'])

    for item in catalog_records(service, db, chat_id, selected, full_answers=True):
        if for_handoff and (item.get('restricted') or item.get('memory_policy_version') != 3
                            and memory_privacy.identify(item['requirement'])):
            continue
        channel = item['origin']['channel']
        add(channel, item['created'], 'work', 'user', item['requirement'], label='协作')
        for turn in item['turns']:
            body = turn['answer']
            if turn.get('file'):
                body += '\n\n交付文件 · ' + turn['file']
            add(channel, turn['at'], 'work', 'assistant', body.strip(), turn['provider'], '协作')

    for rows in groups.values():
        rows.sort(key=lambda entry: entry.at)
    return groups


def transcript(service, chat_id):
    with service.store.read() as db:
        chat = service.workspace_chats.chat(db, chat_id)
        groups = entries(service, db, chat_id)
    parts = ['# ' + chat['title']]
    if (chat.get('handoff') or {}).get('note'):
        parts.extend(['## 交接说明', chat['handoff']['note']])
    channels = sorted(groups, key=lambda key: (key != 'group', key))
    for channel in channels:
        parts.append('## ' + ('全员群聊' if channel == 'group' else PARTNERS.get(channel, '伙伴') + ' 私聊'))
        for entry in groups[channel]:
            parts.extend(['### ' + entry.heading(), entry.text])
    return {'markdown': '\n\n'.join(parts) + '\n', 'channels': channels}
