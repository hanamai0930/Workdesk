"""Workspace Chat and Work ownership for Markdown assignments to a native partner."""
from difflib import unified_diff
from hashlib import sha256
import json
from pathlib import Path
import time

from . import workspace
from .contracts import bounded_text
from .discussion_references import workspace_message_href
from .discussion_rooms import text_hash
from .result_records import delivered_answer
from .store import ACTIVE, UNKNOWN, digest
from .workspace_objects import locator


SEND = 'workspace-work.send'
FOLLOW_UP = 'workspace-work.follow-up'
UNDO = 'workspace-work.undo'
COMMANDS = {SEND, FOLLOW_UP, UNDO}
KIND = 'workspace_work'
INPUT_KIND = 'workspace_work_round_input'


def version_of(record):
    return {key: record[key] for key in ('sha256', 'bytes')}


def checked_text(root, name, expected):
    value = workspace.read_text(root, name)
    if version_of(value) != expected:
        raise ValueError('保存的 Markdown 文件与记录版本不符。')
    return value


def compare_text(before, after, left, right):
    name = before['file']
    lines = unified_diff(before['content'].splitlines(True), after['content'].splitlines(True),
                         fromfile=f'{name}（{left}）', tofile=f'{name}（{right}）')
    return ''.join(line if line.endswith('\n') else line + '\n\\ No newline at end of file\n' for line in lines)


class WorkspaceWork:
    def __init__(self, service):
        self.s = service
        self.c = service.collaboration

    def handlers(self):
        return {SEND: self.send, FOLLOW_UP: self.follow_up, UNDO: self.undo}

    def send(self, db, payload):
        return self.launch(db, payload, None)

    def follow_up(self, db, payload):
        return self.launch(db, payload, self.c.get(db, KIND, payload.get('id')))

    def launch(self, db, payload, work):
        fields = {'chat_id', 'channel', 'side', 'text', 'sha256', 'references', 'object_references', 'deliver'}
        if work:
            fields.add('id')
        else:
            fields.update({'file', 'partner_id', 'connection_id', 'connection_revision',
                           'model', 'effort', 'work_access', 'confirm_full_access', 'method'})
        side = payload.get('side')
        deliver = payload.get('deliver', True)
        if set(payload) - fields or side not in ('chat', 'work') or type(deliver) is not bool:
            raise ValueError('请核对委托指令和发起位置。')
        text = bounded_text(payload.get('text'), '委托指令')
        chat = self.s.workspace_chats.chat(db, payload.get('chat_id'))
        room = self.s.workspace_chats.room(db, chat['id'], payload.get('channel'))
        project_id = chat['project_id']
        self.s.workspace_chats.locations.require_work(db, project_id)
        project = self.s.file_inspector.project(db, project_id)
        if work and work['project_id'] != project_id:
            raise ValueError('请在任务所属工作区补充指令。')
        name = workspace.relative(work['file'] if work else payload.get('file'))
        if Path(name).suffix.lower() not in ('.md', '.markdown'):
            raise ValueError('请选择一份 Markdown 项目文件。')
        workspace.select_files(project['root'], [name], self.s.locations.data, directories=False)
        current = workspace.read_text(project['root'], name)
        if current['sha256'] != payload.get('sha256'):
            raise ValueError('目标文件已变化，请重新查看当前版本后再发送。')
        self.check_target_available(db, project_id, name)

        origin = {'chat_id': chat['id'], 'channel': payload['channel'], 'side': side}
        references = self.s.workspace_chats.quotes(db, room, payload.get('references', []))
        objects = self.object_references(db, project_id, payload.get('object_references', []))
        reply_to = {ref['source'].get('in_reply_to') for ref in references if isinstance(ref.get('source'), dict)} - {None}
        candidates = [message for message in room['messages'] if message.get('role') == 'assistant' and
                      (message.get('source') or {}).get('in_reply_to') in reply_to]
        excerpts = [{'member': (ref.get('member') or {}).get('name'), 'text': ref['text']} for ref in references]
        goal = (text + '\n\n目标工作区文件：' + json.dumps(name, ensure_ascii=False)
                + '\n改前 SHA-256：' + current['sha256'])
        if excerpts:
            goal += '\n\n用户选定的编辑素材：\n' + json.dumps(excerpts, ensure_ascii=False)
        goal += self.object_context(objects)
        goal += ('\n在工作区中编辑该文件。完成后说明改动和交付文件。' if deliver else
                 '\n根据本轮指令处理上述文件并说明进展，整项工作在后续回合交付。')

        migration = None
        if work:
            self.s.work_records.guard(db, 'task', work['task_id'])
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
            effective = {'project_id': project_id, 'provider': partner, 'connection_id': connection,
                         'connection_revision': revision, 'goal': goal, 'files': [name], 'deliverable_files': [name]}
            for key,label in (('model','模型型号'),('effort','思考强度')):
                if key in payload:
                    effective[key] = bounded_text(payload[key],label,200)
        self.s.monitor.guard(db, effective)
        effective, resource = self.s.resources.before(db, 'independent.send', effective)
        if not work:
            binding=effective['_connection_binding']
            access=payload.get('work_access',binding.get('work_access','workspace'))
            if not any(mode['id']==access and mode['supported'] and not mode.get('requires_computer_window')
                       for mode in binding.get('permission_modes',())):
                raise ValueError('请选择此文件委托支持的 Work 权限。')
            if access=='full' and payload.get('confirm_full_access') is not True:
                raise ValueError('请确认本轮的完全访问权限。')
            effective['access']=access
        if payload.get('method') is not None:
            from .workspace_methods import apply_method
            effective, selected_preset = apply_method(self.s, db, effective, payload['method'])
            result = self.s.scenes.send(db, effective, selected_preset=selected_preset)
        elif migration:
            result = self.s.file_inspector.send(db, effective, workspace_relocated=True)
        else:
            result = self.s.file_inspector.send(db, effective)
        result = self.s.resources.complete(db, result, resource)
        task = self.s.store.task(result['task_id'], db)
        if not work and task['spec']['materials'].get(name) != version_of(current):
            raise ValueError('准备执行时目标文件已变化，请重新查看当前版本。')

        instruction = {'id': self.s.command_identity, 'origin': origin, 'text': text, 'references': references,
                       'at': time.time(), 'attempt_id': result['launch_attempt'], 'baseline': version_of(current), 'deliver': deliver}
        if objects:
            instruction['object_references'] = objects
        spec=task['spec']
        binding=spec.get('partner_connection',{})
        access=spec.get('access')
        access_mode=next((mode for mode in binding.get('permission_modes',()) if mode['id']==access),{})
        instruction['configuration']={'model':spec['model'],'effort':spec['effort'],'work_access':access,
                                      'work_access_label':access_mode.get('label'),
                                      'source_label':binding.get('source_label')}
        if work:
            self.c.put(db, INPUT_KIND, {**current, 'id': 'workspace-work-input:' + instruction['attempt_id']})
        else:
            work = {'id': 'workspace-work:' + task['id'], 'task_id': task['id'], 'project_id': project_id,
                    'origin': origin, 'title': text[:100], 'file': name, 'partner_id': task['spec']['provider'],
                    'created': instruction['at'], 'instructions': [], 'source_messages': [], 'versions': {}, 'delivery': None}
        work['instructions'].append(instruction)
        existing = {message['id'] for message in work['source_messages']}
        for message in candidates:
            if message['id'] not in existing:
                location = message.get('location') or {**origin, 'side': 'chat'}
                work['source_messages'].append({**message, 'location': location,
                                                'text_sha256': text_hash(message['text']),
                                                'href': workspace_message_href(location, message['id'])})
        self.c.put(db, KIND, work)
        return {**result, 'id': work['id']}

    def check_target_available(self, db, project_id, name, *, include_collaboration=True):
        rows = db.execute("""SELECT json_extract(c.data,'$.file'), t.state FROM collaboration c JOIN tasks t
            ON t.id=json_extract(c.data,'$.task_id') WHERE c.kind=? AND t.project_id=?""", (KIND, project_id))
        if any(row[0].casefold() == name.casefold() and row[1] in ACTIVE | UNKNOWN for row in rows):
            raise ValueError('此文件还有在途或待核对的工作，请先核对执行状态再发送。')
        if include_collaboration:
            from .workspace_collaboration import output_reserved
            if output_reserved(db, project_id, name):
                raise ValueError('此文件已交给伙伴协作，请等交付或暂停。')

    def object_references(self, db, project_id, references):
        if not isinstance(references, list) or len(references) > 8:
            raise ValueError('每条消息最多引用 8 个文件对象。')
        if not references:
            return []
        project = self.s.file_inspector.project(db, project_id)
        result = []
        for reference in references:
            if not isinstance(reference, dict):
                raise ValueError('文件对象引用格式有误。')
            fields = reference.copy()
            file = workspace.relative(fields.pop('file', None))
            expected = fields.pop('sha256', None)
            archived = fields.pop('version', None)
            if archived is None:
                workspace.select_files(project['root'], [file], self.s.locations.data, directories=False)
                source = workspace.read_blob(project['root'], file)
                raw = source['raw']
            else:
                if (not isinstance(archived, dict) or set(archived) != {'id', 'attempt_id', 'tab'}
                        or archived['tab'] not in ('before', 'after')):
                    raise ValueError('请选择已固定的任务文件版本。')
                work = self.c.get(db, KIND, archived['id'])
                if work['project_id'] != project_id or work['file'] != file:
                    raise ValueError('所选文件版本不属于这个工作区。')
                self.s.work_records.guard(db, 'task', work['task_id'])
                before, after = self.version_pair(db, work, archived['attempt_id'])
                source = before if archived['tab'] == 'before' else after
                if source is None:
                    raise ValueError('找不到所选交付版本。')
                raw = source['content'].encode('utf-8')
            if source['sha256'] != expected:
                raise ValueError('所选文件版本已变化，请从右栏重新选择。')
            frozen = {**reference, 'text': locator(raw, file, fields)}
            if frozen not in result:
                result.append(frozen)
        return result

    @staticmethod
    def object_context(objects):
        if not objects:
            return ''
        return '\n\n用户引用的文件对象（按所选文件版本定位）：\n' + json.dumps(objects, ensure_ascii=False)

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
            value = workspace.read_text(attempt['workspace'], work['file'])
            if version_of(value) != instruction['baseline']:
                raise ValueError('派发前目标文件已变化，请重新查看当前版本后继续。')

    def capture(self, db, task, attempt, result):
        work, instruction = self.linked(db, task, attempt)
        if instruction is None or attempt['id'] in work['versions']:
            return
        name = work['file']
        expected = result['snapshot']['manifest'].get(name)
        result_data = attempt['result'] or {}
        if not expected or attempt.get('stop_requested') or result_data.get('stop_requested'):
            return
        checked_text(self.s.locations.data / 'results' / result['id'].split(':')[1] / 'files', name, expected)
        version = {'at': result_data['ended_at'], 'result_id': result['id'], 'snapshot_hash': result['snapshot_hash'],
                   'attempt_id': attempt['id'], **expected}
        work['versions'][attempt['id']] = version
        original = work['instructions'][0]['baseline']
        if instruction['deliver'] and expected != original and work['delivery'] is None:
            work['delivery'] = version
            self.s.store.event(task['id'], attempt['id'], 'workspace_work_delivered',
                               {'work_id': work['id'], 'origin': work['origin'], 'delivery': version}, db)
        self.c.put(db, KIND, work)

    def catalog(self, chat_id=None, identity=None):
        with self.s.store.read() as db:
            if identity:
                work = self.c.get(db, KIND, identity)
                self.s.work_records.guard(db, 'task', work['task_id'])
                rounds = [self.round(db, work, item) for item in work['instructions']]
                return {'work': {**work, 'state': rounds[-1]['state'], 'rounds': rounds}}
            self.s.workspace_chats.chat(db, chat_id)
            tasks, receipts = [], []
            for row in db.execute("SELECT data FROM collaboration WHERE kind=? AND json_extract(data,'$.origin.chat_id')=? ORDER BY updated DESC",
                                  (KIND, chat_id)):
                work = json.loads(row[0])
                if self.s.work_records.display(db, 'task', work['task_id']).get('deleted'):
                    continue
                state = self.round_state(work, work['instructions'][-1], self.s.store.attempt(work['instructions'][-1]['attempt_id'], db))
                tasks.append({**{key: work[key] for key in ('id', 'task_id', 'origin', 'title', 'file', 'partner_id', 'created', 'delivery')},
                              'state': state})
                if work['delivery']:
                    receipts.append({'id': 'delivery:' + work['id'], 'work_id': work['id'], 'channel': work['origin']['channel'],
                                     'at': work['delivery']['at'], 'text': '已交付《' + Path(work['file']).name + '》'})
            from .workspace_collaboration import delivery_receipts
            receipts.extend(delivery_receipts(self.s, db, chat_id))
            return {'tasks': tasks, 'receipts': sorted(receipts, key=lambda item: (item['at'], item['id']))}

    def round_state(self, work, instruction, attempt):
        state = attempt['state']
        if state != 'COMPLETED':
            return state
        version = work['versions'].get(attempt['id'])
        if not version:
            return 'DELIVERY_PENDING' if instruction['deliver'] else 'ROUND_COMPLETE'
        if not instruction['deliver']:
            return 'ROUND_COMPLETE'
        if version_of(version) == work['instructions'][0]['baseline']:
            return 'NO_FILE_CHANGE'
        return 'DELIVERED'

    def round(self, db, work, instruction):
        attempt = self.s.store.attempt(instruction['attempt_id'], db)
        event = db.execute("SELECT payload FROM events WHERE attempt_id=? AND kind='work_result_capture_pending' ORDER BY seq DESC LIMIT 1",
                           (attempt['id'],)).fetchone()
        result = attempt['result'] or {}
        errors = result.get('errors') or []
        problem = json.loads(event[0]).get('reason') if event else next(
            (str(error['message']) for error in errors if isinstance(error, dict) and 'message' in error), None)
        version = work['versions'].get(attempt['id'])
        delivery = work['delivery'] if version and version == work['delivery'] else None
        run_id = result.get('partner_run_id')
        if not run_id and attempt['state'] in ACTIVE:
            row = db.execute("""SELECT id FROM core_partner_objects WHERE kind='run'
                AND json_extract(data,'$.parent_task_id')=? AND json_extract(data,'$.parent_attempt_id')=?""",
                             (work['task_id'], attempt['id'])).fetchone()
            if row:
                run_id = row['id']
        return {'attempt_id': attempt['id'], 'state': self.round_state(work, instruction, attempt),
                'answer': delivered_answer(db, attempt), 'run_id': run_id, 'version': version,
                'delivery': delivery, 'problem': problem}

    def version_pair(self, db, work, attempt_id):
        instruction = next((item for item in work['instructions'] if item['attempt_id'] == attempt_id), None)
        if not instruction:
            raise ValueError('此回合不属于该工作。')
        name = work['file']
        if instruction == work['instructions'][0]:
            before = checked_text(self.s.locations.data / 'tasks' / work['task_id'] / 'input', name, instruction['baseline'])
        else:
            record = self.c.get(db, INPUT_KIND, 'workspace-work-input:' + attempt_id)
            before = {key: record[key] for key in ('file', 'sha256', 'bytes', 'content')}
            raw = before['content'].encode('utf-8')
            expected = {'bytes': len(raw), 'sha256': sha256(raw).hexdigest()}
            if before['file'] != name or version_of(before) != expected or instruction['baseline'] != expected:
                raise ValueError('保存的回合原稿与记录版本不符。')
        version = work['versions'].get(attempt_id)
        if not version:
            return before, None
        result = self.c.get(db, 'work_result', version['result_id'])
        if (result['task_id'], result['attempt_id'], result['snapshot_hash'], digest(result['snapshot'])) != (
                work['task_id'], attempt_id, version['snapshot_hash'], version['snapshot_hash']):
            raise ValueError('交付快照与记录版本不符。')
        after = checked_text(self.s.locations.data / 'results' / result['id'].split(':')[1] / 'files', name, version_of(version))
        return before, after

    def version(self, identity, attempt_id):
        with self.s.store.read() as db:
            work = self.c.get(db, KIND, identity)
            self.s.work_records.guard(db, 'task', work['task_id'])
            before, after = self.version_pair(db, work, attempt_id)
            value = {'before': before, 'after': after, 'diff': compare_text(before, after, '改前', '交付') if after else ''}
            if not after:
                return value
            try:
                project = self.s.file_inspector.project(db, work['project_id'])
                workspace.select_files(project['root'], [work['file']], self.s.locations.data, directories=False)
                current = workspace.read_text(project['root'], work['file'])
                value.update(current={**version_of(current)}, current_diff=compare_text(after, current, '交付', '当前'))
                self.check_target_available(db, work['project_id'], work['file'])
            except (ValueError, OSError) as exc:
                value['undo_block'] = str(exc)
            else:
                if after['sha256'] != current['sha256']:
                    value['undo_block'] = '当前文件已有其他改动，请先查看交付与当前的差异。'
                elif before['sha256'] == after['sha256']:
                    value['undo_block'] = '本轮没有文件改动。'
                else:
                    value['can_undo'] = True
            return value

    def undo(self, db, payload):
        if set(payload) != {'id', 'attempt_id', 'sha256', 'confirm'} or payload.get('confirm') is not True:
            raise ValueError('请确认要撤销的文件版本。')
        work = self.c.get(db, KIND, payload.get('id'))
        self.s.work_records.guard(db, 'task', work['task_id'])
        project = self.s.file_inspector.project(db, work['project_id'])
        self.check_target_available(db, work['project_id'], work['file'])
        workspace.select_files(project['root'], [work['file']], self.s.locations.data, directories=False)
        before, after = self.version_pair(db, work, payload.get('attempt_id'))
        if not after or after['sha256'] != payload.get('sha256') or version_of(before) == version_of(after):
            raise ValueError('请重新核对要撤销的修改。')
        if workspace.read_text(project['root'], work['file'])['sha256'] != after['sha256']:
            raise ValueError('当前文件已有其他改动，请查看差异。')
        mutation = workspace.replace_blob(project['root'], work['file'], before['content'].encode('utf-8'),
                                          after['sha256'], [work['file']])
        receipt = {'work_id': work['id'], 'file': work['file'], 'before_undo': version_of(after),
                   'after_undo': version_of(before), 'preserved': mutation['displaced_version']}
        self.s.store.event(work['task_id'], payload['attempt_id'], 'workspace_work_undone', receipt, db)
        return receipt
