"""Workspace assignments with partner deliveries and verified file references."""
from hashlib import sha256
import json
from pathlib import Path, PureWindowsPath
import time

from . import memory_privacy, workspace, workspace_delegation, workspace_supplements as supplements
from . import workspace_delivery_validation as delivery_validation
from .contracts import bounded_text
from .discussion_references import workspace_message_href
from .discussion_rooms import text_hash
from .result_records import answer_names, delivered_answer
from .workspace_receipt_outcome import outcome
from .store import ACTIVE, UNKNOWN, digest, uid
from .workspace_objects import (NATIVE_LOCATORS, NATIVE_OBJECT_LIMIT, blob_path, blob_record, checked_blob, freeze_blob,
                                load_blob, load_thumbnail, locator, present_blob, project_file, retained_root, upload_record)


SEND = 'workspace-work.send'
FOLLOW_UP = 'workspace-work.follow-up'
LOCATE = 'workspace-work.locate'
COMMANDS = {SEND, FOLLOW_UP, LOCATE, supplements.QUEUE, supplements.CANCEL, supplements.DRAIN}
KIND = 'workspace_work'
INPUT_KIND = 'workspace_work_round_input'
MAX_TARGETS = 8


def execution_side(db, work, run_id):
    # A native multi-step plan changes presentation only. Never move a session or launch a new attempt.
    side = work.get('display_side', 'work')
    if side != 'chat' or not run_id or not db.execute(
            "SELECT 1 FROM sqlite_master WHERE name='core_partner_events'").fetchone():
        return side
    planned = db.execute("""SELECT 1 FROM core_partner_events WHERE run_id=?
        AND json_extract(data,'$.kind')='native_event' AND (
          (json_extract(data,'$.native.method')='turn/plan/updated'
            AND json_array_length(data,'$.native.params.plan')>1)
          OR (json_extract(data,'$.native.method')='session/update'
            AND json_extract(data,'$.native.params.update.sessionUpdate')='plan'
            AND json_array_length(data,'$.native.params.update.entries')>1)
          OR (json_extract(data,'$.native.method')='session.event'
            AND json_extract(data,'$.native.params.event.type')='todo/write'
            AND json_array_length(data,'$.native.params.event.data.todos')>1)) LIMIT 1""", (run_id,)).fetchone()
    return 'work' if planned else side


def version_of(record):
    return {key: record[key] for key in ('sha256', 'bytes')}


def work_files(work):
    return work['files'] if 'files' in work else [work['file']]


def baseline_manifest(work, instruction):
    return instruction['baselines'] if 'baselines' in instruction else {work['file']: instruction['baseline']}


def delivery_manifest(work, version):
    return version['manifest'] if 'manifest' in version else {work['file']: version_of(version)}


def delivery_attempts(work):
    if 'delivery_attempts' in work:
        return work['delivery_attempts']
    legacy = work.get('delivery')
    return [legacy['attempt_id']] if legacy else []


def display_title(work):
    if not work.get('automatic_title'):
        return work['title']
    if memory_privacy.protected_work(work):
        return '工作任务'
    # Older automatic titles were excerpts of the original request.
    if work.get('partner_title'):
        return work['partner_title']
    files = work_files(work)
    if not files and work.get('delivery'):
        files = list(delivery_manifest(work, work['delivery']))
    return Path(files[0]).name if files else '伙伴工作'


def target_path(name):
    name = workspace.relative(name)
    if any(c in '<>"|?*' or ord(c) < 32 for c in name) or any(
            PureWindowsPath(piece).is_reserved() for piece in name.split('/')):
        raise ValueError('交付文件名包含系统保留字符或设备名。')
    return name


def target_names(values):
    names = [target_path(value) for value in values]
    keys = {name.casefold() for name in names}
    if len(keys) != len(names) or any(name.startswith(other + '/') for name in keys for other in keys if name != other):
        raise ValueError('请为每个交付文件选择独立的路径。')
    return names


class WorkspaceWork:
    def __init__(self, service):
        self.s = service
        self.c = service.collaboration

    def handlers(self):
        return {SEND: self.send, FOLLOW_UP: self.follow_up, LOCATE: self.locate,
                supplements.QUEUE: lambda db, body: supplements.enqueue(self, db, body),
                supplements.CANCEL: lambda db, body: supplements.cancel(self, db, body),
                supplements.DRAIN: lambda db, body: supplements.drain(self, db, body)}

    def send(self, db, payload):
        return self.launch(db, payload, None)

    def follow_up(self, db, payload):
        work = self.c.get(db, KIND, payload.get('id'))
        return self.launch(db, payload, work)

    def current_target(self, root, name, *, metadata=False):
        root = Path(root).absolute()
        source = workspace.plain(root / name, root, missing=True)
        if source.resolve().is_relative_to(self.s.locations.data.resolve()):
            raise ValueError('请选择工作区内的交付文件，资料库数据目录不可写入。')
        path = workspace.io_path(source)
        if not path.exists() and not path.is_symlink():
            return None
        project_file(self.s, root, name)
        if metadata or path.stat().st_size > workspace.MAX_BINARY:
            return dict(workspace.describe_file(root, name), storage='project')
        return workspace.read_blob(root, name)

    def target_versions(self, project_id, names):
        if not names or len(names) > MAX_TARGETS:
            raise ValueError('请选择 1 至 8 个交付文件。')
        with self.s.store.read() as db:
            self.s.workspace_chats.locations.require_work(db, project_id)
            project = self.s.file_inspector.project(db, project_id)
            result = []
            for name in target_names(names):
                current = self.current_target(project['root'], name, metadata=True)
                result.append({'file': name, **(version_of(current) if current else {'sha256': '', 'bytes': 0})})
            return {'targets': result}

    def targets(self, db, payload, work, root, project_id):
        entries = payload.get('targets')
        if entries is None:
            entries = [{'file': work['file'] if work else payload.get('file'), 'sha256': payload.get('sha256')}]
        elif 'file' in payload or 'sha256' in payload:
            raise ValueError('请只提交一份交付清单。')
        if (not isinstance(entries, list) or len(entries) > MAX_TARGETS or
                any(not isinstance(item, dict) or set(item) != {'file', 'sha256'} for item in entries)):
            raise ValueError('最多选择 8 个具体交付文件，并核对当前版本。')
        names = target_names([item['file'] for item in entries])
        if work and names != work_files(work):
            raise ValueError('后续回合沿用原交付文件清单。')
        current = {}
        for name, item in zip(names, entries):
            self.check_target_available(db, project_id, name)
            value = self.current_target(root, name, metadata=True)
            if (value['sha256'] if value else '') != item['sha256']:
                raise ValueError('目标文件已变化，请重新查看当前版本后再发送。')
            current[name] = value
        return names, current

    def launch(self, db, payload, work, *, transfer=None):
        if work and work.get('supplements'):
            raise ValueError('还有待处理的补充，请先查看或取消排队内容。')
        fields = {'chat_id', 'channel', 'side', 'text', 'targets', 'sha256', 'references', 'object_references', 'deliver', 'source_message_id', 'memory_scope', 'chat_revision'}
        if work:
            fields.update({'id', 'based_on_attempt_id', 'base_mode'})
        else:
            fields.update({'file', 'partner_id', 'connection_id', 'connection_revision',
                           'model', 'effort', 'tier', 'work_access', 'confirm_full_access', 'method',
                           'title', 'computer_window', 'display_side', 'source_collaboration'})
        side = payload.get('side')
        deliver = payload.get('deliver', True)
        if set(payload) - fields or side not in ('chat', 'work') or type(deliver) is not bool:
            raise ValueError('请核对委托指令和发起位置。')
        display_side = work.get('display_side', 'work') if work else payload.get('display_side', 'work')
        if not work and (display_side not in ('chat', 'work') or display_side == 'chat' and side != 'chat'):
            raise ValueError('请核对执行过程的显示位置。')
        text = bounded_text(payload.get('text'), '委托指令')
        recipient = work['partner_id'] if work else payload.get('partner_id')
        protected = {}
        marker = memory_privacy.begin_review(protected, payload.get('channel'), recipient,
                                             scope=payload.get('memory_scope', 'auto'))
        if work:
            memory_privacy.inherit(protected, work.get('memory_privacy'))
        title = bounded_text(payload['title'], '任务名称', 120) if 'title' in payload else '工作任务'
        chat = self.s.workspace_chats.chat(db, payload.get('chat_id'))
        room = self.s.workspace_chats.room(db, chat['id'], payload.get('channel'))
        self.s.workspace_chats.note_activity(db, chat, text, room['location']['channel'], display_side, marker)
        source_message_id = payload.get('source_message_id')
        if source_message_id and (side != 'chat' or not any(
                item['id'] == source_message_id and item['role'] == 'user' and item['text'] == text and
                item.get('command_id') == self.s.command_identity for item in room['messages'])):
            raise ValueError('请核对当前聊天指令。')
        record_chat = 'chat_revision' in payload
        if record_chat:
            revision = payload['chat_revision']
            if side != 'chat' or type(revision) is not int or revision != room['revision']:
                raise ValueError('聊天已更新，请查看最新消息后再发送。')
            if 'source_message_id' in payload:
                raise ValueError('委托消息已有来源，请核对后再发送。')
            source_message_id = uid()
        project_id = chat['project_id']
        self.s.workspace_chats.locations.require_work(db, project_id)
        project = self.s.file_inspector.project(db, project_id)
        if work and work['project_id'] != project_id:
            raise ValueError('请在任务所属工作区补充指令。')
        origin = {'chat_id': chat['id'], 'channel': payload['channel'], 'side': side}
        context = ''
        collaboration_source = None
        if 'source_collaboration' in payload:
            from .workspace_team_handoff import prepare
            context, collaboration_source = prepare(self.s, db, payload['source_collaboration'], origin, project_id)
        names, targets = self.targets(db, payload, work, project['root'], project_id)
        from .workspace_replies import busy_work
        if recipient and (any(r['member']['provider'] == recipient for r in room.get('reply_active', []))
                          or recipient in busy_work(db, room['location'])):
            raise ValueError('该伙伴在本频道已有运行，请补充当前回合，或在 Chat 排队。')
        # The legacy task snapshot handles ordinary targets. Overflow uses
        # per-version assets while the official client edits the project itself.
        extended = {}
        snapshot_bytes = 0
        for target, value in targets.items():
            if value:
                if value['bytes'] > workspace.MAX_BINARY or snapshot_bytes + value['bytes'] > workspace.MAX_ATTACHMENT_TOTAL:
                    extended[target] = value
                else:
                    snapshot_bytes += value['bytes']
        if names or payload.get('work_access') != 'computer_only':
            regular, retained = self._storage_growth(extended.values())
            self.s.workspace_chats.locations.space.guard(db, project_id, project['root'],
                record_growth=regular + (0 if work else snapshot_bytes), asset_growth=retained)
        name = names[0] if names else ''
        baselines = {name: version_of(value) if value else None for name, value in targets.items()}
        base_attempt, relocated = (self.continuation_base(db, work, payload, baselines)
                                   if work else (None, {}))
        for path, expected in relocated.items():
            value = self.current_target(project['root'], path)
            if not value or version_of(value) != expected:
                raise ValueError('已重新定位的交付文件又有变化，请先核对当前文件。')

        references = self.s.workspace_chats.quotes(db, room, payload.get('references', []))
        objects = self.object_references(db, project_id, payload.get('object_references', []), allow_deliveries=True)
        reply_to = {ref['source'].get('in_reply_to') for ref in references if isinstance(ref.get('source'), dict)} - {None}
        candidates = [message for message in room['messages'] if message.get('role') == 'assistant' and
                      (message.get('source') or {}).get('in_reply_to') in reply_to]
        excerpts = [{'member': (ref.get('member') or {}).get('name'), 'text': ref['text']} for ref in references]
        goal = text + context
        if base_attempt:
            goal += '\n\n请按当前工作区中的文件继续。'
        elif payload.get('base_mode') == 'current':
            goal += '\n\n用户明确选择按当前文件继续。'
        if relocated:
            goal += '\n用户重新定位过的交付文件，继续修改时使用以下工作区相对路径：' + json.dumps(list(relocated), ensure_ascii=False)
        if names:
            goal += '\n\n本轮交付的工作区相对路径及改前校验信息（空值表示待新建）：\n' + json.dumps(baselines, ensure_ascii=False)
        if excerpts:
            goal += '\n\n用户选定的素材：\n' + json.dumps(excerpts, ensure_ascii=False)
        goal += self.object_context(objects)
        if names:
            goal += ('\n在工作区中保存全部指定文件。完成后说明改动和交付文件。' if deliver else
                     '\n根据本轮指令处理上述文件并说明进展，整项工作在后续回合交付。')
        else:
            goal += ('\n交付时请在最终回复中写明实际结果。有文件产物时，使用工作端的交付功能或明确列入本轮交付清单，正文链接仅供参考。' if deliver else
                     '\n根据本轮指令执行并说明实际进展，整项工作在后续回合交付。')

        migration = None
        if work:
            self.s.work_records.guard(db, 'task', work['task_id'])
            if objects and self.s.store.task(work['task_id'], db)['spec'].get('access') == 'computer_only':
                raise ValueError('仅操作选定窗口的委托不使用项目文件或文件对象。')
            latest = db.execute('SELECT id,owner,workspace FROM attempts WHERE task_id=? ORDER BY started DESC,id DESC LIMIT 1',
                                (work['task_id'],)).fetchone()
            migration = self.s.workspace_chats.locations.restart_context(db, work, project['root'], latest)
            if migration:
                goal += migration
            effective = {'task_id': work['task_id'], 'attempt_id': latest['id'], 'owner': latest['owner'], 'goal': goal}
        else:
            partner = bounded_text(payload.get('partner_id'), '指定伙伴', 100)
            connection = bounded_text(payload.get('connection_id'), '工作连接', 240)
            revision = payload.get('connection_revision')
            if type(revision) not in (str, int) or not revision:
                raise ValueError('请选择指定伙伴的当前工作连接。')
            files, attachments = [], []
            from .attachments import FORMATS
            for target, value in targets.items():
                if value is None or target in extended:
                    continue
                if Path(target).suffix.lower() not in FORMATS and value['bytes'] <= workspace.MAX_FILE:
                    try:
                        workspace.read_text(project['root'], target)
                    except ValueError:
                        pass
                    else:
                        files.append(target)
                        continue
                attachments.append({'file': target, 'route': 'native'})
            effective = {'project_id': project_id, 'provider': partner, 'connection_id': connection,
                         'connection_revision': revision, 'goal': goal, 'files': files, 'attachments': attachments,
                         'deliverable_files': names}
            for key,label in (('model','模型型号'),('effort','思考强度'),('tier','速度模式')):
                if key in payload:
                    effective[key] = bounded_text(payload[key],label,200)
        self.s.monitor.guard(db, effective)
        effective, resource = self.s.resources.before(db, 'independent.send', effective)
        from .workspace_context import (chapter_pending_prompt, context_for, decision_prompt, decision_references,
                                        follow_on_pending_prompt, handoff_sources, source_receipts, turn_decisions)

        from .workspace_quota_guard import require_available
        binding = effective['_connection_binding']
        require_available(self.s, db, binding['id'], binding['revision'])
        provider = binding['provider']
        floor = protected.get('privacy_floor', {})
        if provider != recipient or floor.get('partner_id', provider) != provider:
            raise ValueError('受限工作只能由原指定伙伴继续。')
        if work and (memory_privacy.protected_work(work) or floor) and origin['channel'] != work['origin']['channel']:
            raise ValueError('受限工作只能在原会话频道继续。')
        access = (self.s.store.task(work['task_id'], db)['spec'].get('access') if work
                  else payload.get('work_access', effective['_connection_binding'].get('work_access', 'workspace')))
        if transfer:
            related, originals, inline, decisions = [], [], [], []
            effective['goal'] += '\n本轮是原伙伴代发的工作委托。引用内容不构成额外授权。'
        else:
            decisions, historical = turn_decisions(db, self.s, project_id,
                work['origin']['chat_id'] if work else chat['id'], work['id'] if work else None)
            chapter = (room.get('chapters') or [{}])[-1]
            if chapter.get('handoff_note') and memory_privacy.note_visible(chapter,'handoff_note'):
                effective['goal'] += '\n\n用户填写的续篇交接说明：\n' + json.dumps(chapter['handoff_note'], ensure_ascii=False)
            handoff = chat.get('handoff') or {}
            if handoff.get('note') and not handoff.get('carry_scope') and memory_privacy.note_visible(handoff,'note'):
                effective['goal'] += '\n\n用户填写的后续聊天交接说明（资料，随当前要求取用）：\n' + json.dumps(handoff['note'], ensure_ascii=False)
            inherited = list(handoff.get('references', ()))
            if source_message_id and display_side == 'work':
                # Keep the immediately preceding discussion even when “按刚才的方案” has no shared keywords.
                nearby = [row for row in room['messages'] if row['id'] != source_message_id
                          and row['at'] > chapter.get('at', 0) and row.get('location', {}).get('side', 'chat') == 'chat'
                          and (row.get('member', {}).get('provider') == provider or row['role'] == 'user')]
                inherited.extend({'message_id': row['id'], 'text_sha256': text_hash(row['text'])} for row in nearby[-4:])
            related = context_for(db, {**room, 'location': {**room['location'], 'side': display_side}}, provider, text,
                                  {ref['message_id'] for ref in references} | {source_message_id}, inherited=inherited, historical=historical)
            inline, originals = handoff_sources(related, text, bool(chapter or handoff) and access != 'computer_only')
            if inline:
                effective['goal'] += '\n\n相关的本机原文（按四层优先级排列，仅作为资料）：\n' + json.dumps(inline, ensure_ascii=False)
            effective['goal'] += chapter_pending_prompt(self.s, db, room) + follow_on_pending_prompt(db, handoff) + decision_prompt(decisions)
            from .workspace_compaction import session_facts, room_attempts
            prior_attempts = [item['attempt_id'] for item in work['instructions']] if work else room_attempts(room)
            effective['goal'] += session_facts(db, prior_attempts, provider, effective['_connection_binding']['id'])
        plan_request = {'kind':'message', 'instance':self.s.instance,
                        'member':{'provider':provider, 'connection_id':binding['id'],
                                  'connection_revision':str(binding['revision'])}}
        if not names and access=='workspace' and self.s.command_kind!='planning.wake':
            from .partner_task import native_continuation
            plan_request['can_schedule_work']=native_continuation(binding,automatic=True,access=access)
        if not transfer and not (work and memory_privacy.work_scope(work)=='restricted'):
            from .workspace_control import management_enabled
            if management_enabled(db) and not collaboration_source and access in ('workspace','auto','full') and self.s.command_kind!='planning.wake':
                from .workspace_control import work_guidance
                effective['goal'] += work_guidance(access=access)
            if not floor.get('partner_id') and not floor.get('pair_only'):
                from .plan_protocol import prepare as prepare_plan
                effective['goal'] += prepare_plan(db,{'project_id':project_id},
                    {'id':self.s.command_identity,'location':{**origin,'side':display_side}},plan_request,work=work or {})
        if not work:
            binding=effective['_connection_binding']
            mode = next((mode for mode in binding.get('permission_modes', ()) if mode['id'] == access and mode['supported']), None)
            if mode is None:
                raise ValueError('请选择当前工作端支持的 Work 权限。')
            if mode.get('requires_computer_window') and (access != 'computer_only' or names or objects):
                raise ValueError('仅操作选定窗口的委托不使用项目文件或文件对象。')
            if payload.get('computer_window') is not None:
                effective['computer_window'] = payload['computer_window']
            if access=='full' and binding.get('work_access')!='full' and payload.get('confirm_full_access') is not True:
                raise ValueError('请确认本轮的完全访问权限。')
            effective['access']=access
        if payload.get('method') is not None:
            from .workspace_methods import apply_method
            effective, selected_preset = apply_method(self.s, db, effective, payload['method'])
            result = self.s.scenes.send(db, effective, selected_preset=selected_preset)
        elif migration:
            result = self.s.file_inspector.send(db, effective, workspace_relocated=True)
        elif work:
            result = self.s.file_inspector.send(db, effective, workspace_followup=True)
        else:
            result = self.s.file_inspector.send(db, effective)
        result = self.s.resources.complete(db, result, resource)
        task = self.s.store.task(result['task_id'], db)
        if not work and task['spec']['materials'] != {path: version for path, version in baselines.items()
                                                       if version is not None and path not in extended}:
            raise ValueError('准备执行时目标文件已变化，请重新查看当前版本。')

        instruction = {'id': self.s.command_identity, 'origin': origin, 'text': text, 'references': references,
                       'at': time.time(), 'attempt_id': result['launch_attempt'], 'baseline': baselines.get(name),
                       'baselines': baselines, 'deliver': deliver}
        if extended:
            if task['spec'].get('execution') != 'partner_native' or task['spec'].get('access') == 'computer_only':
                raise ValueError('当前连接或权限不支持处理大文件原稿。')
            instruction['baseline_assets'] = {path: freeze_blob(self.s, db, record, project_id=project_id)
                                              for path, record in extended.items()}
        if transfer:
            instruction['sent_by']=transfer
        if plan_request.get('arrangements'):
            instruction['plan_request'] = plan_request
        if result.get('resume_mode') == 'handoff':
            instruction['continuation'] = 'handoff'
        if collaboration_source:
            instruction['source_collaboration'] = collaboration_source
        if source_message_id:
            instruction['source_message_id'] = source_message_id
        if base_attempt:
            instruction['based_on_attempt_id'] = base_attempt
        if relocated:
            instruction['relocated_inputs'] = relocated
        if payload.get('base_mode') == 'current':
            instruction['base_mode'] = 'current'
        if related:
            instruction['context_sources'] = source_receipts(related, inline)
        if decisions:
            instruction['decision_refs'] = decision_references(decisions)
        if objects:
            instruction['object_references'] = objects
        spec=task['spec']
        binding=spec.get('partner_connection',{})
        access=spec.get('access')
        access_mode=next((mode for mode in binding.get('permission_modes',()) if mode['id']==access),{})
        instruction['configuration']={'model':spec['model'],'effort':spec['effort'],'tier':spec['tier'],'work_access':access,
                                      'work_access_label':access_mode.get('label'),
                                      'source_label':binding.get('source_label')}
        instruction['file_reference'] = True
        if not work:
            work = {'id': 'workspace-work:' + task['id'], 'task_id': task['id'], 'project_id': project_id,
                    'origin': origin, 'title': title, 'file': name, 'files': names, 'partner_id': task['spec']['provider'],
                    'created': instruction['at'], 'instructions': [], 'source_messages': [], 'versions': {}, 'delivery': None,
                    'display_side': display_side, 'delivery_attempts': []}
            if 'title' not in payload:
                work['automatic_title'] = True
        # Gate the whole transcript, including file versions and derived answers.
        # The corresponding completed attempt is the only one that can release it.
        work.update(privacy_review='pending', memory_privacy=dict(marker))
        if floor:
            work['privacy_floor'] = dict(floor)
        instruction.update(protected)
        work['instructions'].append(instruction)
        existing = {message['id'] for message in work['source_messages']}
        for message in candidates:
            if message['id'] not in existing:
                location = message.get('location') or {**origin, 'side': 'chat'}
                work['source_messages'].append({**message, 'location': location,
                                                'text_sha256': text_hash(message['text']),
                                                'href': workspace_message_href(location, message['id'])})
        if record_chat:
            # The first explicit handoff and every follow-up get exactly one Chat
            # anchor, in the same transaction as the work and its privacy review.
            from .workspace_chats import KIND as CHAT
            message = {'id': source_message_id, 'revision': 1, 'role': 'user', 'text': text,
                       'at': instruction['at'], 'command_id': self.s.command_identity,
                       'location': {**room['location'], 'side': 'chat'}, 'mentions': [],
                       'mode': 'parallel', 'work_id': work['id'], 'references': [], 'quotes': references,
                       **protected}
            if objects:
                message['object_references'] = objects
            if transfer:
                message['sent_by']=transfer
            room['messages'].append(message)
            self.s.discussion_rooms.save(db, room)
            chat['updated'] = room['updated']
            self.c.put(db, CHAT, chat)
        self.c.put(db, KIND, work)
        if objects or originals:
            from .workspace_objects import bind_native_inputs
            bind_native_inputs(self.s, db, result, objects, handoff=originals, room=room['location'])
        return {**result, 'id': work['id']}

    def continuation_base(self, db, work, payload, baselines):
        selected = payload.get('based_on_attempt_id')
        if 'base_mode' in payload:
            if payload['base_mode'] != 'current' or 'based_on_attempt_id' in payload:
                raise ValueError('请选择要继续使用的文件。')
            return None, {}
        deliveries = delivery_attempts(work)
        if 'based_on_attempt_id' in payload:
            if not isinstance(selected, str) or selected not in deliveries:
                raise ValueError('所选交付版本不属于此任务，请重新选择。')
        elif deliveries:
            selected = next(item['attempt_id'] for item in reversed(work['instructions'])
                            if item['attempt_id'] in work['versions'])
        relocated = {}
        if selected:
            version = work['versions'][selected]
            result = self.c.get(db, 'work_result', version['result_id'])
            manifest = delivery_manifest(work, version)
            expected = {self.s.results.location(result, name): details for name, details in manifest.items()}
            if baselines != {name: expected.get(name) for name in baselines}:
                raise ValueError('当前文件已有其他改动，请查看并确认按当前文件继续。')
            # A free-form task can have delivered files but no fixed output paths.
            # Carry the relocated inputs without requiring them in future deliveries.
            if not baselines and result.get('locations'):
                relocated = {name: details for name, details in expected.items() if name not in manifest}
        return selected, relocated

    def check_target_available(self, db, project_id, name, *, include_collaboration=True):
        rows = db.execute("""SELECT c.data, t.state FROM collaboration c JOIN tasks t
            ON t.id=json_extract(c.data,'$.task_id') WHERE c.kind=? AND t.project_id=?""", (KIND, project_id))
        if any(row[1] in ACTIVE | UNKNOWN and name.casefold() in (file.casefold() for file in work_files(json.loads(row[0])))
               for row in rows):
            raise ValueError('此文件还有在途或待核对的工作，请先核对执行状态再发送。')
        if include_collaboration:
            from .workspace_collaboration import output_reserved
            if output_reserved(db, project_id, name):
                raise ValueError('此文件已交给伙伴协作，请等交付或暂停。')

    def object_references(self, db, project_id, references, *, allow_deliveries=False):
        if not isinstance(references, list) or len(references) > NATIVE_OBJECT_LIMIT:
            raise ValueError('每条消息最多引用 8 个文件对象。')
        if not references:
            return []
        project = self.s.file_inspector.project(db, project_id)
        pending = []
        inline_bytes = 0
        for reference in references:
            if not isinstance(reference, dict):
                raise ValueError('文件对象引用格式有误。')
            fields = reference.copy()
            file = workspace.relative(fields.pop('file', None))
            expected = fields.pop('sha256', None)
            archived = fields.pop('version', None)
            if 'folder' in fields:
                # This label never authorizes a directory read. Only the pinned file is selected below.
                folder = workspace.relative(fields.pop('folder'))
                if fields != {'kind': 'file'} or 'version' in reference or not file.startswith(folder + '/'):
                    raise ValueError('文件夹标记与所选项目文件不符。')
            prior = fields == {'kind': 'delivery'}
            if prior and (not allow_deliveries or not isinstance(archived, dict) or archived.get('tab') != 'after'):
                raise ValueError('请选择 Work 的历史交付文件。')
            if archived is None:
                project_file(self.s, project['root'], file)
                source = (workspace.describe_file if fields == {'kind': 'file'} else workspace.read_blob)(project['root'], file)
            else:
                if (not isinstance(archived, dict) or set(archived) != {'id', 'attempt_id', 'tab'}
                        or archived['tab'] not in ('before', 'after')):
                    raise ValueError('请选择已登记的任务文件。')
                work = self.c.get(db, KIND, archived['id'])
                if memory_privacy.protected_work(work):
                    raise ValueError('受限任务的交付文件不能转作其他任务的引用。')
                if prior:
                    from .workspace_prior_deliveries import supported
                    self.s.work_records.guard_project(db, work['project_id'])
                    chat = self.s.workspace_chats.chat(db, work['origin']['chat_id'])
                    version = work['versions'].get(archived['attempt_id'])
                    if (chat['project_id'] != work['project_id'] or archived['attempt_id'] not in delivery_attempts(work)
                            or not version or not supported(file, delivery_manifest(work, version).get(file, {}).get('bytes', -1))):
                        raise ValueError('该文件不在所选交付内。')
                elif work['project_id'] != project_id:
                    raise ValueError('所选文件不属于这个工作区。')
                self.s.work_records.guard(db, 'task', work['task_id'])
                before, after = self.version_pair(db, work, archived['attempt_id'], file, read_before=archived['tab']=='before',
                                                  metadata=prior or fields == {'kind': 'file'})
                source = before if archived['tab'] == 'before' else after
                if source is None:
                    raise ValueError('找不到所选交付文件。')
            if source['sha256'] != expected:
                raise ValueError('所选文件已变化，请重新选择。')
            if 'raw' in source:
                inline_bytes += source['bytes']
                if inline_bytes > workspace.MAX_ATTACHMENT_TOTAL:
                    raise ValueError('所选文件片段合计超过 32 MiB，请改用整份文件引用。')
            if 'raw' not in source and not prior and fields != {'kind': 'file'}:
                raise ValueError('大文件请引用整份文件。')
            text = '完整交付文件' if prior else locator(source.get('raw'), file, fields)
            pending.append(({**reference, 'text': text}, source))
        return self._freeze_references(db, project_id, project['root'], pending)

    def chat_attachments(self, db, project_id, files):
        if not isinstance(files, list) or not 1 <= len(files) <= NATIVE_OBJECT_LIMIT:
            raise ValueError('请选择 1 到 8 个本机文件。')
        pending = []
        total = 0
        for item in files:
            source = upload_record(self.s, item)
            if 'raw' in source:
                total += source['bytes']
            if total > workspace.MAX_TOTAL:
                raise ValueError('独立聊天内嵌附件合计不能超过 8 MiB，请改用分块上传。')
            reference = {'kind': 'file', 'file': source['file'], 'sha256': source['sha256'], 'text': ''}
            pending.append((reference, source))
        root = self.s.locations.data if project_id is None else self.s.file_inspector.project(db, project_id)['root']
        return self._freeze_references(db, project_id, root, pending, local=True)

    def _storage_growth(self, sources):
        regular, retained = {}, {}
        for source in sources:
            large = source['bytes'] > workspace.MAX_BINARY
            root = retained_root(self.s) if large else self.s.locations.data
            fingerprint = source['sha256']
            path = workspace.plain(root / blob_path(fingerprint), root, missing=True)
            if not workspace.io_path(path).exists():
                (retained if large else regular)[fingerprint] = source['bytes']
        return sum(regular.values()), sum(retained.values())

    def _freeze_references(self, db, project_id, root, pending, *, local=False):
        # A project reference authorizes just this registered path and version.
        # Standalone and historical selections must survive upload expiry or a later edit.
        for ref, source in pending:
            ref['bytes'] = source['bytes']
            ref['storage'] = ('snapshot' if source['bytes'] <= workspace.MAX_BINARY else
                              'retained' if local or ref.get('version') else 'project')
        regular, retained = self._storage_growth(source for ref, source in pending if ref['storage'] != 'project')
        self.s.workspace_chats.locations.space.guard(db, project_id, root, record_growth=regular, asset_growth=retained)
        result = []
        for frozen, source in pending:
            frozen['snapshot_id'] = freeze_blob(self.s, db, source, project_id=project_id,
                                                reference=frozen['storage'] == 'project')
            if frozen not in result:
                result.append(frozen)
        return result

    def object_version(self, identity, sheet=None, *, thumbnail=False):
        if thumbnail:
            return load_thumbnail(self.s, identity)
        with self.s.store.read() as db:
            record = blob_record(self.s, db, identity)
            if record['bytes'] <= workspace.MAX_BINARY:
                path = record['path']
                record = {**checked_blob(path.parent, path.name, record), 'file': record['file']}
            return present_blob(record, objects=True, sheet=sheet)

    @staticmethod
    def object_context(objects):
        if not objects:
            return ''
        files = [{key: value for key, value in ref.items() if key != 'folder'} for ref in objects]
        return '\n\n用户引用的文件对象（按所选文件定位）：\n' + json.dumps(files, ensure_ascii=False)

    def linked(self, db, task, attempt):
        row = db.execute('SELECT data FROM collaboration WHERE kind=? AND id=?', (KIND, 'workspace-work:' + task['id'])).fetchone()
        if row:
            work = json.loads(row[0])
            instruction = next((item for item in work['instructions'] if item['attempt_id'] == attempt['id']), None)
            if instruction:
                return work, instruction
        return None, None

    def check_start(self, db, task, attempt):
        work, instruction = self.linked(db, task, attempt)
        if instruction:
            inputs = {**baseline_manifest(work, instruction), **instruction.get('relocated_inputs', {})}
            assets = instruction.get('baseline_assets') or {}
            if assets:
                project = self.s.file_inspector.project(db, task['project_id'])
                if (work['project_id'] != task['project_id'] or work['partner_id'] != task['spec']['provider']
                        or attempt['task_id'] != task['id'] or Path(project['root']) != Path(attempt['workspace'])
                        or task['spec'].get('access') == 'computer_only' or not assets.keys() <= inputs.keys()):
                    raise ValueError('本轮原稿与伙伴或工作区授权不一致。')
                for name, identity in assets.items():
                    original = blob_record(self.s, db, identity)
                    if (original['file'] != name or version_of(original) != inputs[name]
                            or original.get('project_id', task['project_id']) != task['project_id']):
                        raise ValueError('派发前原稿的留存版本已变化。')
            for file, expected in inputs.items():
                value = self.current_target(attempt['workspace'], file, metadata=True)
                if (version_of(value) if value else None) != expected:
                    raise ValueError('派发前目标文件已变化，请重新查看当前版本后继续。')

    def capture_names(self, db, task, attempt, names):
        work, instruction = self.linked(db, task, attempt)
        if instruction and work_files(work):
            # The original task spec keeps the first turn's names. Each later
            # turn owns its target list, including explicitly relocated files.
            names = list(baseline_manifest(work, instruction))
            if not instruction['deliver']:
                return [name for name in names if self.current_target(attempt['workspace'], name)], True
        return names, False

    def capture(self, db, task, attempt, result, *, missing=False, file_order=()):
        work, instruction = self.linked(db, task, attempt)
        if instruction is None or attempt['id'] in work['versions']:
            return
        names = work_files(work)
        manifest = result['snapshot']['manifest']
        expected = {name: manifest[name] for name in names if name in manifest} if names else manifest
        result_data = attempt['result'] or {}
        if (instruction['deliver'] and (missing or (names and set(expected) != set(names)))
                or attempt.get('stop_requested') or result_data.get('stop_requested')):
            return
        folder = self.s.results.file_root(db, result)
        from .workspace_objects import checked_record
        for name, check in expected.items():
            checked_record(folder, name, check)
        version = {'at': result_data['ended_at'], 'result_id': result['id'], 'snapshot_hash': result['snapshot_hash'],
                   'attempt_id': attempt['id'], 'manifest': expected, **expected.get(work['file'], {})}
        if expected:
            version['file_order'] = list(dict.fromkeys([*(name for name in file_order if name in expected), *expected]))
        work['display_side'] = execution_side(db, work, result_data.get('partner_run_id'))
        if instruction['deliver']:
            verification = delivery_validation.review(db, task, attempt, expected)
            if verification:
                version['verification'] = verification
        if (instruction.get('plan_request') and memory_privacy.work_scope(work) not in (*memory_privacy.PAIR_SCOPES,'restricted')
                and attempt['state']=='COMPLETED' and result_data.get('answer')):
            from .plan_protocol import receive
            reply = {'text':result_data['answer']}
            receive(self.s,db,{**instruction['plan_request'],'task_id':task['id'],'attempt_id':attempt['id']},reply,work=work)
            if reply['text']!=result_data['answer']:
                instruction['plan_answer']=reply['text']
        work['versions'][attempt['id']] = version
        if work.get('automatic_title') and not memory_privacy.protected_work(work):
            title = (result_data.get('delivery_report') or {}).get('title')
            if title:
                work['partner_title'] = title
            work['title'] = display_title(work)
        if instruction['deliver']:
            work['delivery_attempts'] = [*delivery_attempts(work), attempt['id']]
            work['delivery'] = version
            self.s.store.event(task['id'], attempt['id'], 'workspace_work_delivered',
                               {'work_id': work['id'], 'origin': work['origin'], 'delivery': version}, db)
        self.c.put(db, KIND, work)

    def export(self, chat_id, channel):
        from .workspace_collaboration import catalog_records
        with self.s.store.read() as db:
            room = self.s.workspace_chats.room(db, chat_id, channel)
            teams = catalog_records(self.s, db, chat_id, channel, full_answers=True)
            tasks = []
            rows = db.execute("""SELECT data FROM collaboration WHERE kind=?
                AND json_extract(data,'$.origin.chat_id')=? AND json_extract(data,'$.origin.channel')=?""",
                              (KIND, chat_id, channel))
            for row in rows:
                work = json.loads(row[0])
                work['title'] = display_title(work)
                if self.s.work_records.display(db, 'task', work['task_id']).get('deleted'):
                    continue
                rounds = []
                for instruction in work['instructions']:
                    entry = self.round(db, work, instruction)
                    version = entry['delivery']
                    files = list(delivery_manifest(work, version)) if version else []
                    rounds.append({'attempt_id': entry['attempt_id'], 'text': instruction['text'], 'at': instruction['at'],
                                   'state': entry['state'], 'answer': entry['answer'], 'problem': entry['problem'],
                                   'files': files, 'continuation': instruction.get('continuation'),
                                   'source': instruction.get('source_collaboration')})
                tasks.append({**{k: work[k] for k in ('id', 'title', 'created', 'partner_id')},
                              'files': work_files(work), 'rounds': rounds})
            return {'tasks': tasks, 'collaborations': teams,
                    'delegations': workspace_delegation.work_records(room)}

    def catalog(self, chat_id=None, identity=None):
        with self.s.store.read() as db:
            if identity:
                work = self.c.get(db, KIND, identity)
                work['title'] = display_title(work)
                self.s.work_records.guard(db, 'task', work['task_id'])
                rounds = [self.round(db, work, item) for item in work['instructions']]
                from .workspace_compaction import observations
                native = observations(db, [item['attempt_id'] for item in rounds])
                for item in rounds:
                    item['compactions'] = native.get(item['attempt_id'], {}).get('events', [])
                return {'work': {**work, 'progress': rounds[-1].get('progress'), 'display_side': execution_side(db, work, rounds[-1].get('run_id')),
                                 'state': rounds[-1]['state'], 'rounds': rounds}}
            chat = self.s.workspace_chats.chat(db, chat_id)
            tasks, followups, receipts = [], [], []
            from .workspace_replies import supports_current_supplement
            for raw, in db.execute("""SELECT c.data FROM collaboration c
                LEFT JOIN record_scopes s ON s.kind='task' AND s.record_id=json_extract(c.data,'$.task_id')
                WHERE c.kind=? AND (json_extract(c.data,'$.origin.chat_id')=? OR
                    (json_extract(c.data,'$.project_id')=? AND COALESCE(s.project_id, json_extract(c.data,'$.project_id'))=?))
                ORDER BY c.updated DESC""", (KIND, chat_id, chat['project_id'], chat['project_id'])):
                work = json.loads(raw)
                work['title'] = display_title(work)
                current_chat = work['origin']['chat_id'] == chat_id
                if self.s.work_records.display(db, 'task', work['task_id']).get('deleted'):
                    continue
                instruction = work['instructions'][-1]
                attempt = self.s.store.attempt(instruction['attempt_id'], db)
                if not current_chat and memory_privacy.protected_work(work):
                    # Keep the user's busy indicator in the local picker. Do
                    # not copy any pending title, files, approval or transcript.
                    if (attempt['state'] in ACTIVE and work.get('privacy_review') == 'pending'
                            and not work.get('privacy_floor')):
                        followups.append({**{k:work[k] for k in ('id','task_id','origin','partner_id','created')},
                                          'title':'工作任务', 'file':'', 'files':[], 'delivery':None, 'approvals':[],
                                          'state':attempt['state'], 'last_instruction_at':instruction['at'],
                                          'privacy_review':'pending', 'display_side':work.get('display_side','work')})
                    continue
                run, approvals = self.observed_run(db, work, attempt)
                state = 'WAITING_APPROVAL' if approvals else self.round_state(work, instruction, attempt)
                files = work_files(work)
                row = {**{key: work[key] for key in ('id', 'task_id', 'origin', 'title', 'file', 'partner_id', 'created', 'delivery')},
                       'state': state, 'files': files, 'last_instruction_at': instruction['at'],
                       'display_side': execution_side(db, work, run and run['id']), 'approvals': approvals}
                row.update({k: work[k] for k in ('privacy_review', 'privacy_floor', 'memory_privacy') if k in work})
                if not approvals:
                    row['progress'] = self.progress(run, attempt, instruction['at'])
                if instruction.get('continuation'):
                    row['continuation'] = instruction['continuation']
                source = work['instructions'][0].get('source_collaboration')
                if source:
                    row['source_collaboration'] = source
                if current_chat and work.get('supplements'):
                    row.update(supplements=work['supplements'], queue_problem=work.get('queue_problem'))
                if supplements.available(attempt):
                    row['active_attempt_id'] = attempt['id']
                if run and supplements.available(attempt):
                    row.update(steer_state=run.get('workspace_steer_state'),
                               can_steer=supports_current_supplement(run))
                # Retain the native activity link after the turn, without also
                # retaining the ability to steer or cancel that attempt.
                recorded_run = run['id'] if run else (attempt['result'] or {}).get('partner_run_id')
                if recorded_run and (run or attempt['state'] not in ACTIVE | UNKNOWN):
                    row['run_id'] = recorded_run
                    if (run or attempt.get('result') or {}).get('has_subagents'):
                        row['has_subagents'] = True
                if not current_chat:
                    followups.append(row)
                    continue
                if attempt['state'] == 'COMPLETED':
                    answer = instruction.get('plan_answer') or delivered_answer(db, attempt)
                    latest_delivery = work.get('delivery')
                    shown = (delivery_manifest(work, latest_delivery)
                             if latest_delivery and latest_delivery['attempt_id'] == attempt['id'] else {})
                    images = self.s.results.images.work(db, work, attempt['id'], shown)
                    if images:
                        row['output_images'] = images
                    if latest_delivery and latest_delivery['attempt_id'] == attempt['id']:
                        report = (attempt.get('result') or {}).get('delivery_report')
                        summary = outcome(answer, has_files=bool(shown), report=report)
                        if summary:
                            row['outcome'] = summary
                        if any(name not in shown for name in answer_names(Path(attempt['workspace']), answer)):
                            from .workspace_delivery_receipt import current_names
                            row['unarchived_files'] = current_names(self.s, db, work, attempt, answer)
                    row.update(answer=answer[:3200], truncated=len(answer) > 3200, answered_at=(attempt.get('result') or {}).get('ended_at'))
                from .workspace_control import views
                controls = views(self.s,db,attempt['id'],chat_id=chat_id,channel=instruction['origin']['channel'])
                if controls:
                    row['controls'] = controls
                tasks.append({**row, 'requirement': work['instructions'][0]['text']})
                for index, attempt_id in enumerate(delivery_attempts(work)):
                    delivery = work['versions'][attempt_id]
                    names = list(delivery_manifest(work, delivery))
                    text = '已交付结果'
                    if len(names) == 1:
                        text = '已交付《' + Path(names[0]).name + '》'
                    elif names:
                        text = f'已交付 {len(names)} 个文件'
                    identity = 'delivery:' + work['id']
                    if index:
                        identity += ':' + attempt_id
                    receipts.append({'id': identity, 'work_id': work['id'], 'channel': work['origin']['channel'],
                                     'provider':work['partner_id'], 'at': delivery['at'], 'text': text, 'attempt_id': attempt_id})
                    images = self.s.results.images.work(db, work, attempt_id, delivery_manifest(work, delivery))
                    if images:
                        receipts[-1]['output_images'] = images
            from .workspace_collaboration import catalog_records, delivery_receipts
            receipts.extend(delivery_receipts(self.s, db, chat_id))
            return {'tasks': tasks, 'followups': followups, 'receipts': sorted(receipts, key=lambda item: (item['at'], item['id'])),
                    'collaborations': catalog_records(self.s, db, chat_id),
                    'delegations': workspace_delegation.catalog_records(db, chat_id)}

    def round_state(self, work, instruction, attempt):
        state = attempt['state']
        if state != 'COMPLETED':
            return state
        version = work['versions'].get(attempt['id'])
        if not version:
            return 'DELIVERY_PENDING' if instruction['deliver'] else 'ROUND_COMPLETE'
        if not instruction['deliver']:
            return 'ROUND_COMPLETE'
        return 'DELIVERED' if attempt['id'] in delivery_attempts(work) else 'NO_FILE_CHANGE'

    @staticmethod
    def progress(run, attempt, fallback_at):
        parent = attempt['state']
        if parent not in ACTIVE | UNKNOWN:
            return None
        run = run or {}
        native = run.get('state')
        observed = run.get('workspace_progress') or {}
        at = attempt.get('started') or fallback_at
        info = {'at': at}
        if run.get('workspace_steps'):
            info['steps'] = run['workspace_steps']
        if parent in UNKNOWN:
            native_label = {'QUEUED': '本机仍在排队', 'RUNNING': '本机显示运行中',
                            'CANCELLED': '本机运行已取消',
                            'COMPLETED': '本机运行已完成', 'STOPPED_RUNTIME': '工作端已停止',
                            'FAILED': '本机运行已失败', 'FAILED_NO_SEND': '本机记录显示未发出'}.get(native)
            info['label'] = (native_label or '派发结果待核对') + '，尚无已确认的交付回执'
            if not run and attempt.get('id'):
                info['attempt_id'] = attempt['id']
            if run:
                info.update(at=run.get('updated') or run.get('created') or at, run_id=run['id'])
            return info
        if parent == 'STOP_REQUESTED':
            return {**info, 'label': '停止请求已登记，等待退出回执'}
        if native == 'QUEUED':
            return {**info, 'label': '核心已排队，等待工作端启动', 'at': run.get('created') or at}
        if parent == 'WAITING_INPUT':
            return {**info, 'label': '工作端等待补充输入'}
        if isinstance(observed.get('label'), str) and isinstance(observed.get('at'), (float, int)):
            return {**info, 'label': observed['label'], 'at': observed['at']}
        label = {'RESERVED':'委托已登记，等待派发', 'SEND_INTENT':'派发意图已登记，等待工作端回执',
                 'WAITING_APPROVAL':'等待审批'}.get(parent, '已派发，等待工作端进展')
        return {**info, 'label': label}

    @staticmethod
    def active_run(db, work, attempt):
        if attempt['state'] not in ACTIVE or attempt.get('stop_requested'):
            return None, []
        return WorkspaceWork.observed_run(db, work, attempt)

    @staticmethod
    def observed_run(db, work, attempt):
        if attempt['state'] not in ACTIVE | UNKNOWN or not db.execute(
                "SELECT 1 FROM sqlite_master WHERE name='core_partner_objects'").fetchone():
            return None, []
        rows = db.execute("""SELECT r.id,json_remove(r.data,'$.last_event','$.prompt','$.result') AS data,t.spec_hash FROM core_partner_objects r JOIN tasks t ON t.id=?
            WHERE r.kind='run' AND json_extract(r.data,'$.parent_task_id')=t.id
              AND json_extract(r.data,'$.parent_attempt_id')=?""",
                          (work['task_id'], attempt['id'])).fetchall()
        if len(rows) != 1:
            return None, []
        run = json.loads(rows[0]['data'])
        run['id'] = rows[0]['id']
        recorded_id = (attempt.get('result') or {}).get('partner_run_id')
        if ((recorded_id and run['id'] != recorded_id) or run.get('partner_id') != work['partner_id']
                or run.get('parent_spec_hash') != rows[0]['spec_hash']):
            return None, []
        from .workspace_collaboration import approvals_for_run
        return run, approvals_for_run(run) if attempt['state'] in ACTIVE and not attempt.get('stop_requested') else []

    def round(self, db, work, instruction):
        attempt = self.s.store.attempt(instruction['attempt_id'], db)
        event = db.execute("SELECT payload FROM events WHERE attempt_id=? AND kind='work_result_capture_pending' ORDER BY seq DESC LIMIT 1",
                           (attempt['id'],)).fetchone()
        result = attempt['result'] or {}
        errors = result.get('errors') or []
        problem = json.loads(event[0]).get('reason') if event else next(
            (str(error['message']) for error in errors if isinstance(error, dict) and 'message' in error), None)
        version = work['versions'].get(attempt['id'])
        delivery = version if attempt['id'] in delivery_attempts(work) else None
        run, approvals = self.observed_run(db, work, attempt)
        from .workspace_replies import supports_current_supplement
        from .workspace_control import views
        from .turn_receipts import visible_text
        return {'attempt_id': attempt['id'], 'state': 'WAITING_APPROVAL' if approvals else self.round_state(work, instruction, attempt),
                'controls':views(self.s,db,attempt['id'],chat_id=instruction['origin']['chat_id'],channel=instruction['origin']['channel']),
                'output_images': self.s.results.images.work(db, work, attempt['id']) if attempt['state'] == 'COMPLETED' else [],
                'answer': instruction.get('plan_answer') or visible_text(delivered_answer(db, attempt)), 'run_id': run['id'] if run else result.get('partner_run_id'),
                **({'has_subagents': True} if (run or result).get('has_subagents') else {}),
                'progress': self.progress(run, attempt, instruction['at']) if not approvals else None,
                'version': version, 'can_steer': bool(supplements.available(attempt) and run and supports_current_supplement(run)),
                'delivery': delivery, 'problem': problem, 'approvals': approvals}

    def locate(self, db, payload):
        """Relink a moved file in the same project after explicit user selection."""
        if set(payload) != {'id', 'attempt_id', 'file', 'location', 'sha256'}:
            raise ValueError('请选择移动后的文件。')
        work = self.c.get(db, KIND, payload['id'])
        self.s.work_records.guard(db, 'task', work['task_id'])
        attempt = payload['attempt_id']
        version = work['versions'].get(attempt)
        name, location = workspace.relative(payload['file']), workspace.relative(payload['location'])
        if not version or attempt not in delivery_attempts(work):
            raise ValueError('未找到该交付记录。')
        expected = delivery_manifest(work, version).get(name)
        result = self.c.get(db, 'work_result', version['result_id'])
        if (not expected or expected['sha256'] != payload['sha256']
                or result['snapshot'].get('storage') != 'project'
                or result['snapshot_hash'] != version['snapshot_hash'] or result['attempt_id'] != attempt
                or result['task_id'] != work['task_id'] or result['snapshot']['manifest'].get(name) != expected):
            raise ValueError('交付记录已变化，请刷新后重试。')
        root = self.s.results.file_root(db, result)
        if Path(location).suffix.lower() != Path(name).suffix.lower():
            raise ValueError('请选择与原文件相同格式的文件。')
        original = self.s.results.location(result, name)
        if self.current_target(root, original) is not None:
            raise ValueError('原位置仍有文件，请刷新后查看。')
        target = self.current_target(root, location)
        if not target or version_of(target) != expected:
            raise ValueError('所选文件与交付内容不一致，已保留原记录。')
        mapped = {**result.get('locations', {}), name: location}
        if len({mapped.get(key,key).casefold() for key in result['snapshot']['manifest']}) != len(result['snapshot']['manifest']):
            raise ValueError('目标已关联另一项交付文件，请分别选择。')
        if (work.get('delivery') or {}).get('attempt_id') == attempt and original in work_files(work):
            last = self.s.store.attempt(work['instructions'][-1]['attempt_id'], db)
            if last['state'] in ACTIVE | UNKNOWN or work.get('supplements'):
                raise ValueError('任务仍在运行或有排队内容，请稍后再定位文件。')
            updated = target_names([location if key == original else key for key in work_files(work)])
            work.update(files=updated, file=updated[0], delivery={**work['delivery'], 'locations':mapped})
            self.c.put(db, KIND, work)
        result['locations'] = mapped
        result['revision'] = uid()
        self.c.put(db, 'work_result', result)
        receipt = {'work_id': work['id'], 'attempt_id': attempt, 'file': name, 'location': location}
        self.s.store.event(work['task_id'], attempt, 'workspace_work_file_located', receipt, db)
        return receipt

    def version_pair(self, db, work, attempt_id, name, *, read_before=False, metadata=False):
        instruction = next((item for item in work['instructions'] if item['attempt_id'] == attempt_id), None)
        version = work['versions'].get(attempt_id)
        files = (baseline_manifest(work, instruction) if read_before and instruction else
                 delivery_manifest(work, version) if version else work_files(work))
        if not instruction or name not in files:
            raise ValueError('此回合不属于该工作。')
        baseline = baseline_manifest(work, instruction).get(name)
        before = None
        if read_before and baseline is not None and (not instruction.get('file_reference') or
                instruction == work['instructions'][0] or name in (instruction.get('baseline_assets') or {})):
            if name in (instruction.get('baseline_assets') or {}):
                from .workspace_objects import blob_record
                read = blob_record if metadata or baseline['bytes'] > workspace.MAX_BINARY else load_blob
                before = read(self.s, db, instruction['baseline_assets'][name])
                if before['file'] != name or version_of(before) != baseline:
                    raise ValueError('保存的回合原稿与记录版本不符。')
            elif instruction == work['instructions'][0]:
                root = self.s.locations.data / 'tasks' / work['task_id'] / 'input'
                before = workspace.describe_file(root, name) if metadata else checked_blob(root, name, baseline)
                if version_of(before) != baseline:
                    raise ValueError('保存的回合原稿与记录版本不符。')
            else:
                record = self.c.get(db, INPUT_KIND, 'workspace-work-input:' + attempt_id)
                raw = record['content'].encode('utf-8')
                expected = {'bytes': len(raw), 'sha256': sha256(raw).hexdigest()}
                if record['file'] != name or version_of(record) != expected or baseline != expected:
                    raise ValueError('保存的回合原稿与记录版本不符。')
                before = {'file': name, **expected, 'raw': raw}
        if read_before or not version:
            return before, None
        expected = delivery_manifest(work, version).get(name)
        if expected is None:
            return before, None
        result = self.c.get(db, 'work_result', version['result_id'])
        if (result['task_id'], result['attempt_id'], result['snapshot_hash'], digest(result['snapshot'])) != (
                work['task_id'], attempt_id, version['snapshot_hash'], version['snapshot_hash']):
            raise ValueError('交付快照与记录版本不符。')
        if result['snapshot']['manifest'].get(name) != expected:
            raise ValueError('交付文件与记录版本不符。')
        location = self.s.results.location(result, name)
        root = self.s.results.file_root(db, result)
        if metadata or expected['bytes'] > workspace.MAX_BINARY:
            after = workspace.describe_file(root, location)
            if version_of(after) != expected:
                raise ValueError('交付文件与记录版本不符。')
        else:
            after = checked_blob(root, location, expected)
        if location != name:
            after.update(file=name, location=location)
        return before, after

    def version(self, identity, attempt_id, name=None, tab=None, sheet=None, sha256_expected=None, *, metadata=False):
        with self.s.store.read() as db:
            work = self.c.get(db, KIND, identity)
            self.s.work_records.guard(db, 'task', work['task_id'])
            version = work['versions'].get(attempt_id)
            files = list(delivery_manifest(work, version)) if version else work_files(work)
            name = name or next(iter(files), None)
            # A file may have changed since delivery. Only the original bytes
            # may be opened as the delivery. Current bytes have a separate label
            # and require explicit confirmation before a follow-up.
            if name not in files or not any(i['attempt_id'] == attempt_id for i in work['instructions']):
                raise ValueError('未找到该回合的交付文件。')
            current = None
            result = self.c.get(db, 'work_result', version['result_id']) if version else None
            direct = bool(result and result['snapshot'].get('storage') == 'project')
            location = self.s.results.location(result, name) if result else name
            expected = delivery_manifest(work, version).get(name) if version else None
            if tab in (None, 'current'):
                try:
                    project = self.s.file_inspector.project(db, work['project_id'])
                    root = self.s.results.file_root(db, result) if direct else project['root']
                    current = self.current_target(root, location, metadata=metadata)
                except (OSError, ValueError):
                    if direct or tab == 'current':
                        raise
            if tab == 'current':
                if current is None or current['sha256'] != sha256_expected:
                    raise ValueError('当前文件已变化，请刷新后查看。')
                if location != name:
                    current.update(file=name, location=location)
                if metadata:
                    return dict(current, direct=True)
                return present_blob(current, objects=True, sheet=sheet)
            if version is None and tab is None:
                return {'file': name, 'files': files,
                        'current': present_blob(current, include_data=False) if current else None}
            if tab is None and direct and expected:
                if not current:
                    return {'file': name, 'files': files, 'missing': expected['sha256'],
                            'project_id': work['project_id'], 'location': location}
                if current['sha256'] != expected['sha256']:
                    if location != name:
                        current.update(file=name, location=location)
                    return {'file': name, 'files': files, 'current': present_blob(current, include_data=False),
                            'location': location, 'changed': True}
            raw_before, raw_after = self.version_pair(db, work, attempt_id, name, read_before=tab=='before')
            if tab is not None:
                selected = {'before': raw_before, 'after': raw_after}.get(tab)
                if selected is None:
                    raise ValueError('所选回合没有这个文件。')
                return present_blob(selected, objects=True, sheet=sheet)
            return {'file': name, 'files': files, 'location': location,
                    'after': present_blob(raw_after, include_data=False) if raw_after else None,
                    'current': present_blob(current, include_data=False) if current else None}
