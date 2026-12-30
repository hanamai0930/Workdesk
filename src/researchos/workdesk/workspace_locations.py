"""Local workspace directories and verified promotion to a formal directory."""
from hashlib import file_digest
import json
import os
import re
from pathlib import Path
import shutil
import stat
from tempfile import NamedTemporaryFile
import time
from uuid import NAMESPACE_URL, UUID, uuid5

from . import workspace
from .contracts import bounded_text
from .project_manager import registered_directory, same_directory
from .store import ACTIVE, UNKNOWN
from .workspace_space import GIB, WorkspaceSpace, policy, verify_volume


CREATE = 'workspace-location.create'
MIGRATE = 'workspace-location.migrate'
RELEASE = 'workspace-location.release'
MIGRATION = 'workspace_location_migration'
MANAGED = ('temporary', 'pure')


def file_version(path):
    with workspace.io_path(path).open('rb') as stream:
        return {'sha256': file_digest(stream, 'sha256').hexdigest(), 'bytes': stream.tell()}


def project_child(parent, name):
    """Create a new readable child, never merge an existing directory on promotion."""
    leaf = re.sub(r'[<>:"/\\|?*\x00-\x1f]', ' ', name).strip(' .')
    if not leaf or Path(leaf).is_reserved():
        raise ValueError('请为正式项目选择有效的文件夹名称。')
    for number in range(1, 1001):
        candidate = parent / (leaf if number == 1 else f'{leaf} ({number})')
        if not os.path.lexists(candidate):
            workspace.plain(candidate, parent, missing=True)
            return candidate
    raise ValueError('已有太多同名项目，请换一个名称。')


def tree(root, *, verify):
    files, folders = {}, []
    workspace.plain(root, root)
    queue = [root]
    while queue:
        folder = queue.pop()
        for physical in workspace.io_path(folder).iterdir():
            item = folder / physical.name
            metadata = physical.lstat()
            if stat.S_ISLNK(metadata.st_mode) or getattr(metadata, 'st_file_attributes', 0) & 0x400:
                raise ValueError('工作区含有链接或重解析点，请先核对该文件。')
            name = item.relative_to(root).as_posix()
            if verify:
                workspace.relative(name)
            if stat.S_ISDIR(metadata.st_mode):
                folders.append(name)
                queue.append(item)
            elif stat.S_ISREG(metadata.st_mode) and metadata.st_nlink == 1:
                files[name] = file_version(item) if verify else metadata.st_size
            else:
                raise ValueError('工作区含有硬链接或非常规文件，请先核对该文件。')
    return files, sorted(folders)


def copy_verified(source, target, version):
    """Publish verified bytes with an exclusive destination name."""
    try:
        existing = target.lstat()
    except FileNotFoundError:
        existing = None
    if existing:
        if file_version(target) != version:
            raise ValueError('正式目录已经有同名不同版本文件，请选择其他目录。')
        return
    temp_name = None
    try:
        with NamedTemporaryFile(dir=workspace.io_path(target.parent), prefix='.workdesk-move-',
                                suffix='.tmp', delete=False) as temporary:
            temp_name = Path(temporary.name)
            with workspace.io_path(source).open('rb') as raw:
                shutil.copyfileobj(raw, temporary)
            temporary.flush()
            os.fsync(temporary.fileno())
        if file_version(temp_name) != version:
            raise ValueError('复制期间源文件已变化，临时目录保留。')
        if os.name == 'nt':
            temp_name.rename(workspace.io_path(target))
        else:
            os.link(temp_name, target)
    finally:
        if temp_name is not None:
            temp_name.unlink(missing_ok=True)


class WorkspaceLocations:
    def __init__(self, service):
        self.s = service
        # Workspace material is intentionally outside the protected control store.
        owner = service.locations.user or service.locations.data.parent
        self.managed = owner / 'workspace-files'
        self.space = WorkspaceSpace(service, self.managed)

    def handlers(self):
        return {CREATE: self.create, MIGRATE: self.migrate, RELEASE: self.check_release,
                'workspace-location.directory': self.directory,
                'workspace-location.space-configure': self.space.configure,
                'workspace-location.reclaim-cache': self.space.reclaim,
                'workspace-location.relocate-unused': self.space.move_unused}

    def kind(self, db, project_id):
        if project_id is None:
            return 'pure'
        return self.s.work_records.project_meta(db, project_id).get('workspace_kind', 'formal')

    def require_work(self, db, project_id):
        if project_id is None:
            raise ValueError('当前聊天没有关联项目。请先选择项目，再委托文件工作。')
        if self.kind(db, project_id) == 'pure':
            raise ValueError('请先将纯聊天移入工作区，再委托文件工作。')

    def formal_path(self, raw):
        root = Path(bounded_text(raw, '正式目录', 1024))
        if not root.is_absolute() or '..' in root.parts:
            raise ValueError('请选择准确的绝对目录。')
        owner = self.s.locations.user
        protected = (self.managed, self.s.locations.data, *([owner] if owner else []))
        workspace.plain(root, Path(root.anchor), missing=True)
        resolved = root.resolve()
        for path in protected:
            path = path.resolve()
            if resolved.is_relative_to(path) or path.is_relative_to(resolved):
                raise ValueError('请选择资料库以外的正式目录。')
        return root

    def ensure_formal(self, db, raw, name):
        root = self.formal_path(raw)
        return self.s._project(db, {'root': str(root), 'name': name,
                                    'create_directory': not root.exists()})['project_id']

    def new_managed(self, db, kind, name):
        identity = str(uuid5(NAMESPACE_URL, 'workdesk-workspace-location:' + self.s.command_identity))
        source = self.managed / identity
        workspace.plain(source, Path(source.anchor), missing=True)
        if source.exists() and (not source.is_dir() or any(source.iterdir())):
            raise ValueError('此创建操作的临时目录已有文件，请先核对。')
        source.mkdir(parents=True, exist_ok=True)
        db.execute('INSERT INTO projects VALUES(?,?,?,?)', (identity, name, str(source), time.time()))
        self.s.work_records.save_project_meta(db, identity, {'scene': None, 'workspace_kind': kind})
        self.space.report = None
        return identity

    def create(self, db, payload):
        kind = payload.get('kind')
        expected = {'kind', 'name', 'root'} if kind == 'formal' else {'kind', 'name'}
        if set(payload) != expected or kind not in ('formal', 'temporary'):
            raise ValueError('请选择正式或临时工作区。')
        name = bounded_text(payload.get('name'), '工作区名称', 100)
        project_id = (self.ensure_formal(db, payload.get('root'), name) if kind == 'formal'
                      else self.new_managed(db, kind, name))
        return {'project_id': project_id, 'no_dispatch': True}

    def chat_project(self, db, payload):
        location = payload.get('location')
        if location is None:
            project_id = payload.get('project_id')
            if project_id is None:
                return None
            if not project_id:
                raise ValueError('请选择工作区。')
            self.require_work(db, project_id)
            return self.s.work_items.project(db, project_id)
        if payload['project_id'] is not None or not isinstance(location, dict):
            raise ValueError('请选择一种聊天位置。')
        kind = location.get('kind')
        if kind == 'pure' and set(location) == {'kind'}:
            name = bounded_text(payload['title'], '聊天名称', 160)[:100]
            return self.new_managed(db, kind, name)
        if kind not in ('formal', 'temporary'):
            raise ValueError('聊天位置无效。')
        return self.create(db, location)['project_id']

    def catalog(self, db, *, measure=True):
        rows = []
        problems = dict(db.execute("SELECT id,json_extract(data,'$.problem') FROM collaboration WHERE kind=?", (MIGRATION,)))
        for row, meta in self.s.work_records.project_rows(db):
            project = {key: row[key] for key in ('id', 'name', 'root', 'pinned', 'archived', 'revision')}
            kind = meta.get('workspace_kind', 'formal')
            project.update(kind=kind, parent_id=meta.get('workspace_parent_id'))
            project['directory_execution_only']=bool(meta.get('directory_execution_only'))
            project['directories']=self.directories(project,meta)
            problem = problems.get('workspace-migration:' + row['id'])
            if problem:
                project['migration_problem'] = problem
            if measure and (kind in MANAGED or project.get('migration_problem')):
                try:
                    source = Path(row['root']) if kind in MANAGED else self.managed / row['id']
                    project['local_bytes'] = sum(tree(source, verify=False)[0].values())
                except (OSError, ValueError):
                    project['local_bytes'] = None
            rows.append(project)
        # Archiving a parent changes only navigation. Keep child and chat flags intact.
        by_id = {p['id']: p for p in rows}
        for project in rows:
            parent = project['parent_id']
            seen = {project['id']}
            while parent in by_id and parent not in seen:
                if by_id[parent]['archived']:
                    project['archived_by_parent'] = True
                    break
                seen.add(parent)
                parent = by_id[parent]['parent_id']
        return sorted(rows, key=lambda project: not project['pinned'])

    @staticmethod
    def directories(project, meta):
        return [{'id':'primary','path':project['root'],'primary':True}, *meta.get('additional_directories',[])]

    def directory(self, db, payload):
        action=payload.get('action')
        fields={'project_id','revision','action','path' if action=='add' else 'directory_id'}
        if action not in ('add','remove','work') or set(payload)!=fields:
            raise ValueError('请选择项目和目录操作。')
        project=next((row for row in self.s.work_records.projects(db) if row['id']==payload['project_id']),None)
        if not project or project['revision']!=payload['revision']:
            raise ValueError('项目目录已变化，请重新打开工作区。')
        identity=project['id']
        meta=self.s.work_records.project_meta(db,identity)
        entries=self.directories(project,meta)
        if action=='add':
            if meta.get('workspace_kind') in MANAGED:
                raise ValueError('请先转为正式工作区再添加目录。')
            root=self.formal_path(payload['path'])
            if not root.is_dir():
                raise ValueError('请选择已有的工作目录。')
            if any(same_directory(entry['path'],root) for entry in entries):
                raise ValueError('该目录已在工作区中。')
            chosen={'id':self.s.command_identity,'path':str(root),'primary':False}
            entries.append(chosen)
        else:
            chosen=next((entry for entry in entries if entry['id']==payload['directory_id']),None)
            if not chosen:raise ValueError('该目录已从项目移除。')
            if action=='work':
                self.require_work(db,identity)
                root=Path(chosen['path'])
                if not root.is_dir():raise ValueError('目录不存在或不可访问。')
                workspace.plain(root, Path(root.anchor))
                execution=identity
                if not chosen['primary']:
                    self.formal_path(str(root))
                    existing=registered_directory(db,root)
                    if existing:
                        execution=existing['id']
                        self.s.work_records.guard_project(db,execution)
                        prior=self.s.work_records.project_meta(db,execution)
                        if prior.get('directory_execution_only') and not prior.get('workspace_parent_id'):
                            self.s.work_records.save_project_meta(db,execution,{'workspace_parent_id':identity})
                    else:
                        execution=self.s._project(db,{'name':root.name[:100] or str(root),'root':str(root)})['project_id']
                        self.s.work_records.save_project_meta(db,execution,{'workspace_kind':'formal','workspace_parent_id':identity,'directory_execution_only':True})
                chat=self.s.workspace_chats.create(db,{'project_id':execution,'channel':'group'})
                record=chat['chat']
                record['last_side']='work'
                if execution!=identity:
                    record['workspace_owner_id']=identity
                self.s.collaboration.put(db,'workspace_chat',record)
                return {'id':chat['id'],'project_id':execution,'channel':'group','no_dispatch':True}
            if chosen['primary']:raise ValueError('主目录保留用于原有聊天和任务。')
            entries.remove(chosen)
        self.s.work_records.save_project_meta(db,identity,{'additional_directories':entries[1:]})
        return {'project_id':identity,'directory_id':chosen['id'],'no_dispatch':True}

    def guard_idle(self, db, project_id):
        states = sorted(ACTIVE | UNKNOWN)
        slots = ','.join('?' for _ in states)
        if db.execute(f'SELECT 1 FROM tasks WHERE project_id=? AND state IN ({slots}) LIMIT 1',
                      (project_id, *states)).fetchone():
            raise ValueError('请先结束或核对此工作区的在途运行。')
        if db.execute("""SELECT 1 FROM collaboration WHERE kind='discussion_room'
            AND json_extract(data,'$.project_id')=?
            AND (json_extract(data,'$.pending') IS NOT NULL
                 OR json_array_length(data,'$.queue')>0
                 OR json_array_length(data,'$.reply_queue')>0
                 OR EXISTS (SELECT 1 FROM json_each(data,'$.reply_active')))
            LIMIT 1""", (project_id,)).fetchone():
            raise ValueError('请先结束或核对此工作区的聊天回复。')
        if db.execute("""SELECT 1 FROM collaboration c JOIN work_items w ON w.id=json_extract(c.data,'$.item_id')
            WHERE w.project_id=? AND ((c.kind='work_flow' AND json_extract(c.data,'$.state') IN ('SCHEDULED','RUNNING'))
                 OR (c.kind='work_driver' AND json_extract(c.data,'$.state')='RESERVED'
                     AND NOT EXISTS (SELECT 1 FROM collaboration x WHERE x.kind='workspace_collaboration'
                                     AND x.id='workspace-collaboration:'||w.id))) LIMIT 1""",
                      (project_id,)).fetchone():
            raise ValueError('请先暂停此工作区的合作流程及新派发。')
        if self.s.store.managed:
            if db.execute("""SELECT 1 FROM core_tool_jobs WHERE json_extract(data,'$.project_id')=?
                AND json_extract(data,'$.state') IN
                    ('QUEUED','RUNNING','STOP_REQUESTED','OUTCOME_UNKNOWN','ORPHANED_UNKNOWN','STOP_UNKNOWN') LIMIT 1""",
                          (project_id,)).fetchone():
                raise ValueError('请先结束或核对此工作区的工具作业。')

    def migrate(self, db, payload):
        fields = {'project_id', 'root', 'name'}
        if not fields <= set(payload) <= fields | {'chat_id'}:
            raise ValueError('请核对工作区、名称和正式目录。')
        project_id = self.s.work_items.project(db, payload['project_id'])
        if self.kind(db, project_id) not in MANAGED:
            raise ValueError('请选择临时工作区或纯聊天。')
        self.guard_idle(db, project_id)
        project = self.s.file_inspector.project(db, project_id)
        name = bounded_text(payload['name'], '正式工作区名称', 100)
        chat = self.s.workspace_chats.chat(db, payload['chat_id']) if 'chat_id' in payload else None
        if chat and chat['project_id'] != project_id:
            raise ValueError('聊天与本次源工作区不一致。')
        split = chat and db.execute("""SELECT 1 FROM collaboration WHERE kind='workspace_chat'
            AND id<>? AND json_extract(data,'$.project_id')=? LIMIT 1""", (chat['id'], project_id)).fetchone()
        destination_id = (str(uuid5(NAMESPACE_URL, 'workdesk-workspace-split:' + self.s.command_identity))
                          if split else project_id)
        source = self.managed / project_id
        if source != Path(project['root']) or source.parent != self.managed:
            raise ValueError('应用内工作区目录与记录不一致。')
        workspace.plain(source, Path(source.anchor))
        self.cleanup_turn_inputs(db, project_id, source)
        target = self.formal_path(payload.get('root'))
        # An existing workspace can contain a promoted workspace with the same
        # file-relative paths and a distinct, stable project identity.
        parent = registered_directory(db, target)
        parent_id = parent['id'] if parent else None
        if parent_id:
            self.s.work_records.guard_project(db, parent_id)
            target = project_child(self.formal_path(parent['root']), name)
        if registered_directory(db, target):
            raise ValueError('该目录已有其他工作区，请确认目标位置。')

        linked = self.chat_records(db, chat) if split else None
        items = linked['items'] if linked else self.collaboration_items(db, project_id)
        tracked = linked['files'] if linked else {row['output'] for row in items if row.get('output')}
        manifest, folders = self.transfer_files(source, linked)
        missing = self.missing_files(source, tracked)
        if self.missing_files(target, missing) != missing:
            raise ValueError('正式目录已有同名的关联文件，请选择其他目录。')
        growth = 0
        for relative, expected in manifest.items():
            destination = workspace.plain(target / relative, target, missing=True)
            if destination.exists():
                if not destination.is_file() or file_version(destination) != expected:
                    raise ValueError('正式目录已有同名不同版本文件，请选择其他目录。')
            else:
                growth += expected['bytes']
        if growth:
            verify_volume(target, policy(db)['volume_reserve_gib'] * GIB, growth)
        target.mkdir(exist_ok=not parent_id)
        workspace.plain(target, Path(target.anchor))
        for directory in folders:
            path = workspace.plain(target / directory, target, missing=True)
            path.mkdir(exist_ok=True)
        for relative, expected in manifest.items():
            original = workspace.plain(source / relative, source)
            destination = workspace.plain(target / relative, target, missing=True)
            if destination.exists() and not destination.is_file():
                raise ValueError('正式目录已有同名文件夹，请选择其他目录。')
            copy_verified(original, destination, expected)
        if (self.transfer_files(source, linked) != (manifest, folders)
                or self.missing_files(source, tracked) != missing
                or self.missing_files(target, missing) != missing
                or not self.matches_target(target, manifest, folders)):
            raise ValueError('核对期间文件已变化，聊天与原目录保留。')
        if linked:
            db.execute('INSERT INTO projects VALUES(?,?,?,?)', (destination_id, name, str(target), time.time()))
            for kind, record in linked['records']:
                self.s.collaboration.put(db, kind, {**record, 'project_id': destination_id})
            for task_id in linked['tasks']:
                db.execute('UPDATE tasks SET project_id=?,grant=NULL WHERE id=?', (destination_id, task_id))
                db.execute("UPDATE record_scopes SET project_id=? WHERE kind='task' AND record_id=? AND project_id=?",
                           (destination_id, task_id, project_id))
            from .workspace_decisions import move_chat

            work_ids = [record['id'] for kind, record in linked['records'] if kind == 'workspace_work']
            move_chat(db, self.s, project_id, destination_id, chat['id'], work_ids)
        else:
            db.execute('UPDATE projects SET name=?,root=? WHERE id=?', (name, str(target), project_id))
            db.execute('UPDATE tasks SET grant=NULL WHERE project_id=?', (project_id,))
        bindings = self.move_collaborations(db, items, project_id, destination_id)
        self.s.work_records.save_project_meta(db, destination_id,
                    {'workspace_kind': 'formal', 'workspace_parent_id': parent_id})
        row = {'id': 'workspace-migration:' + destination_id, 'project_id': destination_id,
               'source_project_id': project_id, 'source': str(source), 'target': str(target),
               'manifest': manifest, 'folders': folders, 'missing_files': sorted(missing),
               'task_ids': sorted(linked['tasks']) if linked else None, 'collaborations': bindings,
               'state': 'RETAINED_SHARED' if linked else 'COMMITTED', 'created': time.time()}
        self.s.collaboration.put(db, MIGRATION, row)
        self.space.report = None
        self.s.store.event(None, None, 'workspace_location_migrated', {
            'project_id': destination_id, 'source_project_id': project_id, 'from': str(source), 'to': str(target),
            'files': len(manifest), 'bytes': sum(item['bytes'] for item in manifest.values()),
        }, db)
        return {'project_id': destination_id, 'root': str(target), 'parent_id': parent_id, 'no_dispatch': True}

    @staticmethod
    def cleanup_turn_inputs(db, project_id, source):
        from .workspace_objects import cleanup_exited_native_inputs

        def reserved_present():
            return any(entry.name.lower().startswith(workspace.TURN_INPUT_PREFIX)
                       for entry in workspace.io_path(source).iterdir())

        if not reserved_present():
            return
        rows = db.execute("""SELECT a.* FROM attempts a JOIN tasks t ON t.id=a.task_id
            WHERE t.project_id=? AND EXISTS (SELECT 1 FROM events e WHERE e.attempt_id=a.id
                AND e.task_id=a.task_id AND e.kind='workspace_object_input_prepared')""", (project_id,))
        for row in rows:
            cleanup_exited_native_inputs(db, row, root=source)
        if reserved_present():
            raise ValueError('临时工作区仍有无法核对归属或退出状态的原生输入副本，已保留。请核对原回合和文件后再迁移。')

    def collaboration_items(self, db, project_id, chat_id=None):
        from .workspace_collaboration import KIND
        sql = """SELECT data FROM collaboration WHERE kind=? AND json_extract(data,'$.project_id')=?"""
        args = [KIND, project_id]
        if chat_id is not None:
            sql += " AND json_extract(data,'$.origin.chat_id')=?"
            args.append(chat_id)
        return [json.loads(raw) for raw, in db.execute(sql, args)]

    def move_collaborations(self, db, items, source, destination):
        from .workspace_collaboration import KIND
        bindings = {}
        for record in items:
            item = self.s.work_items.item(db, record['item_id'])
            if item['project_id'] != source:
                raise ValueError('协作任务与原工作区位置已变化。')
            driver = self.s.work_drivers.current(db, item['id'])
            if self.s.work_drivers.execution_issues(db, item['id'], driver):
                raise ValueError('请先核对协作单元及其工作端退出记录。')
            if driver and driver['state'] == 'RESERVED':
                self.s.work_drivers.save(db, {**driver, 'state': 'PAUSED', 'reason': 'WORKSPACE_MIGRATED'}, 'workspace_migrated')
            if source != destination:
                db.execute('UPDATE work_items SET project_id=? WHERE id=? AND project_id=?',
                           (destination, item['id'], source))
                self.s.collaboration.put(db, KIND, {**record, 'project_id': destination})
            bindings[item['id']] = record['plan']
        return bindings

    @staticmethod
    def missing_files(root, names):
        missing = set()
        for name in names:
            path = workspace.io_path(workspace.plain(root / workspace.relative(name), root, missing=True))
            if path.is_symlink():
                raise ValueError('工作区关联文件不能使用链接。')
            if not path.exists():
                missing.add(name)
        return missing

    def chat_records(self, db, chat):
        from .workspace_objects import blob_record
        from .workspace_work import delivery_manifest, work_files
        records = [('workspace_chat', chat)]
        task_ids, names, snapshots = set(), set(), set()
        items = self.collaboration_items(db, chat['project_id'], chat['id'])
        for item in items:
            task_ids.update(run['task_id'] for run in self.s.work_units.rows(db, item['item_id']))
            if item.get('output'):
                names.add(item['output'])
        for kind, raw in db.execute("""SELECT kind,data FROM collaboration WHERE
            kind='discussion_room' AND json_extract(data,'$.location.chat_id')=? OR
            kind='workspace_work' AND json_extract(data,'$.origin.chat_id')=?""", (chat['id'], chat['id'])):
            row = json.loads(raw)
            records.append((kind, row))
            if kind == 'workspace_work':
                task_ids.add(row['task_id'])
                names.update(work_files(row))
                for version in row['versions'].values():
                    names.update(delivery_manifest(row, version))
            for message in (*row.get('messages', []), *row.get('instructions', [])):
                for ref in message.get('object_references', []):
                    names.add(ref['file'])
                    if ref.get('snapshot_id'):
                        snapshots.add(ref['snapshot_id'])
                snapshots.update(message.get('baseline_assets', {}).values())
                if kind == 'discussion_room' and (message.get('source') or {}).get('task_id'):
                    task_ids.add(message['source']['task_id'])
            for reply in row.get('replies', []):
                if reply.get('attempt_id'):
                    task_ids.add(self.s.store.attempt(reply['attempt_id'], db)['task_id'])
            task_ids.update(item['task_id'] for item in row.get('history', []) if item.get('task_id'))
        for identity in task_ids:
            task = self.s.store.task(identity, db)
            if task['project_id'] != chat['project_id']:
                raise ValueError('关联运行属于其他工作区，请核对记录后再迁移。')
            names.update(task['spec'].get('materials', {}))
        for identity in snapshots:
            blob_record(self.s, db, identity)
        return {'records': records, 'tasks': task_ids, 'files': sorted(names), 'items': items}

    @staticmethod
    def transfer_files(source, linked):
        if not linked:
            return tree(source, verify=True)
        files, folders = {}, set()
        missing = WorkspaceLocations.missing_files(source, linked['files'])
        for name in linked['files']:
            if name in missing:
                continue
            path = workspace.plain(source / workspace.relative(name), source)
            files[name] = file_version(path)
            folders.update(parent.relative_to(source).as_posix() for parent in path.parents
                           if parent != source and parent.is_relative_to(source))
        return files, sorted(folders)

    def migration(self, db, project_id):
        row = db.execute('SELECT data FROM collaboration WHERE kind=? AND id=?',
                         (MIGRATION, 'workspace-migration:' + project_id)).fetchone()
        return json.loads(row[0]) if row else None

    def collaboration_move(self, db, item, plan):
        move = self.migration(db, item['project_id']) if item.get('project_id') else None
        if move and move.get('collaborations', {}).get(item['id']) == {key: plan[key] for key in ('id', 'version')}:
            source_id = move.get('source_project_id', move['project_id'])
            target = db.execute('SELECT root FROM projects WHERE id=?', (item['project_id'],)).fetchone()
            if source_id == plan['project_id'] and target and Path(target[0]) == Path(move['target']):
                return move
        return None

    def result_move(self, db, task_id, attempt_root):
        row = db.execute('SELECT project_id FROM tasks WHERE id=?', (task_id,)).fetchone()
        move = self.migration(db, row['project_id']) if row else None
        if not move or Path(move['source']) != Path(attempt_root):
            return None
        tasks = move.get('task_ids')
        if tasks is not None and task_id not in tasks:
            return None
        target = db.execute('SELECT root FROM projects WHERE id=?', (move['project_id'],)).fetchone()
        return move if target and Path(target[0]) == Path(move['target']) else None

    @staticmethod
    def matches_target(target, manifest, folders):
        return (all(workspace.plain(target / path, target).is_dir() for path in folders)
                and all(file_version(workspace.plain(target / path, target)) == expected
                        for path, expected in manifest.items()))

    def check_release(self, db, payload):
        if set(payload) != {'project_id'}:
            raise ValueError('请选择已迁移的工作区。')
        project_id = self.s.work_items.project(db, payload['project_id'])
        row = self.s.collaboration.get(db, MIGRATION, 'workspace-migration:' + project_id)
        return {'project_id': row['project_id'], 'no_dispatch': True}

    def reconcile(self, project_id=None):
        """Release only verified originals after the project and command commit."""
        with self.s.store.read() as db:
            migrations = self.s.collaboration.all(db, MIGRATION)
        for row in migrations:
            if row['state'] in ('RELEASED', 'RETAINED_SHARED') or project_id is not None and row['project_id'] != project_id:
                continue
            try:
                self.release(row)
            except (OSError, ValueError) as exc:
                row.update(state='RELEASE_PENDING', problem=str(exc))
            with self.s.store.write() as db:
                self.s.collaboration.put(db, MIGRATION, row)

    def release(self, row):
        source = Path(row['source'])
        target = Path(row['target'])
        identity = str(UUID(row['project_id']))
        if source != self.managed / identity or source.parent != self.managed:
            raise ValueError('临时目录与迁移记录不一致。')
        if source.exists():
            workspace.plain(source, Path(source.anchor))
            workspace.plain(target, Path(target.anchor))
            manifest, folders = tree(source, verify=True)
            if (not set(folders) <= set(row['folders'])
                    or any(row['manifest'].get(name) != expected for name, expected in manifest.items())
                    or not self.matches_target(target, row['manifest'], row['folders'])):
                raise ValueError('迁移后发现文件变化，原临时文件已保留。')
            for name, expected in manifest.items():
                path = workspace.plain(source / name, source)
                if file_version(path) != expected:
                    raise ValueError('临时文件已变化，原版本保留。')
                workspace.io_path(path).unlink()
            for folder in reversed(folders):
                workspace.io_path(source / folder).rmdir()
            workspace.io_path(source).rmdir()
        row.update(state='RELEASED', released=time.time())
        row.pop('problem', None)

    def restart_context(self, db, work, root, latest):
        if Path(root) == Path(latest['workspace']):
            return ''
        identity = 'workspace-migration:' + work['project_id']
        row = db.execute('SELECT data FROM collaboration WHERE kind=? AND id=?', (MIGRATION, identity)).fetchone()
        if not row:
            return ''
        from json import loads
        record = loads(row[0])
        if (Path(record['source']) != Path(latest['workspace']) or Path(record['target']) != Path(root)):
            return ''
        lines = ['工作区已迁入正式目录。本轮在新的官方会话接续同一 Workdesk 任务。',
                 '此前已登记的要求（从早到晚）：']
        for instruction in work['instructions']:
            lines.append(instruction['text'])
            lines.extend(reference['text'] for reference in instruction.get('references', []))
        from .result_records import delivered_answer
        previous = delivered_answer(db, self.s.store.attempt(latest['id'], db))
        if previous:
            lines.extend(('迁移前最后一轮答复：', previous))
        # Keep the most recent instructions within the existing goal length.
        return '\n\n' + '\n'.join(lines)[:6000]
