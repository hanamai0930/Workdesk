"""Account for files Workdesk owns and guard new space-consuming operations."""
import json
from heapq import nlargest
from os.path import normcase
from pathlib import Path
import shutil
import stat
from time import monotonic
from uuid import UUID

from . import workspace
from .store import ACTIVE, UNKNOWN, digest
from .workspace_objects import blob_path, cleanup_exited_native_inputs, retained_root


GIB = 1024 ** 3
DEFAULTS = {'warning_gib': 7, 'limit_gib': 10, 'volume_warning_gib': 15, 'volume_reserve_gib': 5}
POLICY = 'workspace-space:policy'
KIND = 'workspace_space_policy'
MOVE = 'workspace_space_move'


class SpaceConfigurationRejected(ValueError):
    """An invalid threshold was rejected before any policy write."""


def object_key(path):
    try:
        return str(UUID(path)) == path
    except (TypeError, ValueError, AttributeError):
        return False


def dir_size(root, owner):
    """Read logical stored bytes, leaving linked or inaccessible files out of the sum."""
    try:
        workspace.plain(root, owner, missing=True)
        physical = workspace.io_path(root)
        if not physical.exists():
            return 0
        pending = [physical]
        total = 0
        while pending:
            for child in pending.pop().iterdir():
                found = child.lstat()
                if stat.S_ISLNK(found.st_mode) or getattr(found, 'st_file_attributes', 0) & 0x400:
                    return None
                if stat.S_ISDIR(found.st_mode):
                    pending.append(child)
                elif stat.S_ISREG(found.st_mode) and found.st_nlink == 1:
                    total += found.st_size
                else:
                    return None
        return total
    except (OSError, ValueError):
        return None


def file_size(path, owner):
    try:
        workspace.plain(path, owner, missing=True)
        info = workspace.io_path(path).lstat()
        if stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
            return info.st_size
    except FileNotFoundError:
        return 0
    except (OSError, ValueError):
        pass
    return None


def free_space(path):
    path = Path(path).absolute()
    while path != path.parent and not path.exists():
        path = path.parent
    try:
        return shutil.disk_usage(workspace.io_path(path)).free
    except OSError:
        return None


def file_selection(info):
    return digest([info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns])


def policy(db):
    row = db.execute('SELECT data FROM collaboration WHERE kind=? AND id=?', (KIND, POLICY)).fetchone()
    return {**DEFAULTS, **json.loads(row[0])} if row else DEFAULTS.copy()


def verify_volume(path, reserve, additions=0):
    available = free_space(path)
    if available is None:
        raise ValueError('无法读取目标磁盘的可用空间，请选择可核对的目录。')
    if available < reserve + additions:
        raise ValueError('目标磁盘的可用空间不足，请在「本地空间」释放占用或选择其他磁盘。')


class WorkspaceSpace:
    def __init__(self, service, managed):
        self.s = service
        self.managed = managed
        self.data = service.locations.data
        self.report = None
        self.reported_at = 0

    def configure(self, db, payload):
        if set(payload) != set(DEFAULTS) or any(type(value) is not int or not 1 <= value <= 4096 for value in payload.values()):
            raise SpaceConfigurationRejected('请将各项阈值设为 1 到 4096 之间的整数，单位为 GiB。')
        if payload['warning_gib'] >= payload['limit_gib']:
            raise SpaceConfigurationRejected('临时空间预警值须小于临时空间上限。请修改后再保存。')
        if payload['volume_reserve_gib'] >= payload['volume_warning_gib']:
            raise SpaceConfigurationRejected('磁盘保留余量须小于磁盘余量提醒值。请修改后再保存。')
        self.s.collaboration.put(db, KIND, {'id': POLICY, **payload})
        self.report = None
        return {'configuration': payload, 'no_dispatch': True}

    def owned_projects(self, db):
        rows = db.execute("""SELECT p.id,p.name,p.root,json_extract(m.data,'$.workspace_kind'),
                                    json_extract(m.data,'$.removed')
            FROM projects p JOIN collaboration m ON m.kind='work_project' AND m.id='work-project:'||p.id
            WHERE json_extract(m.data,'$.workspace_kind') IN ('temporary','pure') ORDER BY p.id""")
        projects = []
        for identity, name, root, kind, removed in rows:
            if not object_key(identity) or Path(root) != self.managed / identity:
                size = None
            else:
                size = dir_size(Path(root), self.managed)
            projects.append({'id': identity, 'name': name, 'root': root, 'kind': kind, 'removed': bool(removed),
                             'folder_bytes': size, 'asset_bytes': 0})
        return projects

    def measure_assets(self, db, projects):
        rows = {record['id']: record for record in projects}
        if (not rows and not db.execute("SELECT 1 FROM collaboration WHERE kind='workspace_object_blob' LIMIT 1").fetchone()
                and not db.execute("SELECT 1 FROM tasks WHERE project_id='' LIMIT 1").fetchone()):
            return 0, True
        task_paths = {}
        for task_id, project_id in db.execute('SELECT id,project_id FROM tasks'):
            if (project_id in rows or project_id == '') and object_key(task_id):
                task_paths[task_id] = project_id or None
        unique = {}
        def count(project_id, path, size):
            if path not in unique:
                unique[path] = size
                if project_id is None:
                    return  # Independent chat attachments count only toward overall storage.
                if size is None:
                    rows[project_id]['asset_bytes'] = None
                elif rows[project_id]['asset_bytes'] is not None:
                    rows[project_id]['asset_bytes'] += size
        def folder(project_id, path):
            count(project_id, path, dir_size(path, self.data))
        for task_id, project_id in task_paths.items():
            folder(project_id, self.data / 'tasks' / task_id / 'input')
            folder(project_id, self.data / 'tasks' / task_id / 'chat-work')
        result_rows = db.execute("""SELECT id,json_extract(data,'$.task_id'),json_extract(data,'$.snapshot.storage')
                                    FROM collaboration WHERE kind='work_result'""")
        for identity, task_id, storage in result_rows:
            result_id = identity.removeprefix('result:')
            if task_id in task_paths and identity.startswith('result:') and len(result_id) == 64:
                try:
                    blob_path(result_id)
                except ValueError:
                    continue
                if storage == 'retained':
                    root = retained_root(self.s)
                    path = root / 'results' / result_id / 'files'
                    count(task_paths[task_id], path, dir_size(path, root))
                else:
                    folder(task_paths[task_id], self.data / 'results' / result_id / 'files')
        for identity, task_id in db.execute("""SELECT id,json_extract(data,'$.snapshot.identity.task_id')
                FROM collaboration WHERE kind='work_unit_artifact' AND data->>'$.snapshot.storage'='retained'"""):
            version = identity.removeprefix('unit-artifact:')
            if task_id in task_paths and identity.startswith('unit-artifact:') and len(version) == 64:
                try:
                    blob_path(version)
                except ValueError:
                    continue
                root = retained_root(self.s)
                path = root / 'results' / ('unit-' + version) / 'files'
                count(task_paths[task_id], path, dir_size(path, root))
        if self.s.store.managed:
            for identity, project_id in db.execute("SELECT id,json_extract(data,'$.project_id') FROM core_tool_jobs"):
                if project_id in rows and object_key(identity):
                    folder(project_id, self.data / 'results' / identity)
        snapshots = db.execute("""WITH sources AS (
            SELECT json_extract(c.data,'$.project_id') project_id,json_extract(o.value,'$.snapshot_id') blob_id
            FROM collaboration c,json_each(c.data,'$.messages') m,json_each(m.value,'$.object_references') o
            WHERE c.kind='discussion_room'
            UNION
            SELECT json_extract(c.data,'$.project_id'),json_extract(o.value,'$.snapshot_id')
            FROM collaboration c,json_each(c.data,'$.instructions') i,json_each(i.value,'$.object_references') o
            WHERE c.kind='workspace_work'
            UNION
            SELECT json_extract(c.data,'$.project_id'),b.value
            FROM collaboration c,json_each(c.data,'$.instructions') i,json_each(i.value,'$.baseline_assets') b
            WHERE c.kind='workspace_work'
        )
        SELECT sources.project_id,json_extract(blob.data,'$.sha256'),json_extract(blob.data,'$.storage')
        FROM sources JOIN collaboration blob ON blob.id=sources.blob_id AND blob.kind='workspace_object_blob'
        ORDER BY sources.project_id IS NULL, sources.project_id""")
        for project_id, fingerprint, storage in snapshots:
            if storage == 'project':
                continue  # A managed project already counts its own originals.
            if project_id is None or project_id in rows:
                try:
                    root = retained_root(self.s) if storage == 'retained' else self.data
                    path = root / blob_path(fingerprint)
                except ValueError:
                    continue
                count(project_id, path, file_size(path, root))
        return sum(size or 0 for size in unique.values()), all(size is not None for size in unique.values())

    def usage(self, db):
        projects = self.owned_projects(db)
        asset_bytes, complete = self.measure_assets(db, projects)
        for row in projects:
            size = row['folder_bytes']
            row['bytes'] = size + row['asset_bytes'] if size is not None and row['asset_bytes'] is not None else None
        folders = sum(row['folder_bytes'] or 0 for row in projects)
        complete = complete and all(row['folder_bytes'] is not None for row in projects)
        return folders + asset_bytes, complete, sorted(projects, key=lambda row: -(row['bytes'] or 0))

    def status(self, db, records_bytes, *, backups=True):
        cached = self.report
        if cached is not None and monotonic() - self.reported_at < 10:
            if not backups or 'backups_bytes' in cached:
                return cached
            return self._with_backups(cached)
        config = policy(db)
        used, complete, projects = self.usage(db)
        volumes = {}
        for directory in (self.managed, self.data):
            label = directory.anchor
            if label in volumes:
                continue
            available = free_space(directory)
            state = ('unknown' if available is None else 'blocked' if available < config['volume_reserve_gib'] * GIB
                     else 'warning' if available < config['volume_warning_gib'] * GIB else 'available')
            volumes[label] = {'path': str(directory), 'label': label, 'free_bytes': available, 'state': state}
        resources, trash = db.execute("""SELECT
            coalesce(sum(CASE WHEN r.trashed_at IS NULL THEN f.bytes ELSE 0 END),0),
            coalesce(sum(CASE WHEN r.trashed_at IS NOT NULL THEN f.bytes ELSE 0 END),0)
            FROM resource_space_files f JOIN resource_space_items r ON r.id=f.item_id""").fetchone()
        state = ('blocked' if used >= config['limit_gib'] * GIB else 'unknown' if not complete else
                 'warning' if used >= config['warning_gib'] * GIB else 'available')
        self.report = {'configuration': {key: config[key] for key in DEFAULTS}, 'used_bytes': used, 'state': state,
                       'projects': projects, 'volumes': list(volumes.values()), 'records_bytes': records_bytes,
                       'resources_bytes': resources, 'trash_bytes': trash}
        self.reported_at = monotonic()
        return self._with_backups(self.report) if backups else self.report

    def _with_backups(self, report):
        # Only storage management shows backups. The sidebar must not walk
        # thousands of backup files on every poll, or cache a partial total.
        full = dict(report, backups_bytes=dir_size(self.data / 'backups', self.data))
        if self.report is report:
            self.report = full
        return full

    def owned_root(self, db, project_id):
        row = db.execute("SELECT root FROM projects WHERE id=?", (project_id,)).fetchone()
        if (not row or not object_key(project_id) or Path(row[0]) != self.managed / project_id
                or self.s.work_records.project_meta(db, project_id).get('workspace_kind') not in ('temporary', 'pure')):
            raise ValueError('请选择应用管理的临时工作区。')
        root = Path(row[0])
        workspace.plain(root, self.managed)
        return root

    def files(self, db, project_id):
        root = self.owned_root(db, project_id)
        def entries():
            pending = [root]
            while pending:
                for physical in workspace.io_path(pending.pop()).iterdir():
                    metadata = physical.lstat()
                    if stat.S_ISLNK(metadata.st_mode) or getattr(metadata, 'st_file_attributes', 0) & 0x400:
                        continue
                    if stat.S_ISREG(metadata.st_mode) and metadata.st_nlink != 1:
                        continue
                    item = workspace.plain(root / physical.relative_to(workspace.io_path(root)), root)
                    if stat.S_ISDIR(metadata.st_mode):
                        if not item.name.lower().startswith(workspace.TURN_INPUT_PREFIX):
                            pending.append(item)
                    elif stat.S_ISREG(metadata.st_mode) and metadata.st_nlink == 1:
                        relative = item.relative_to(root).as_posix()
                        try:
                            yield workspace.relative(relative), metadata
                        except ValueError:
                            continue
        largest = dict(nlargest(30, entries(), key=lambda row: (row[1].st_size, row[0])))
        refs = self.references(db, project_id, largest)
        idle = True
        try:
            self.s.workspace_chats.locations.guard_idle(db, project_id)
        except ValueError:
            idle = False
        return {'files': [{'file': name, 'bytes': info.st_size, 'selection': file_selection(info),
                           'references': sorted(refs[name]), 'can_move': idle and not refs[name],
                           'reclaimable_bytes': info.st_size if idle and not refs[name] else 0}
                          for name, info in largest.items()],
                'moves': self.moves(db, project_id), 'no_dispatch': True}

    def references(self, db, project_id, names):
        refs = {name: set() for name in names}
        indexed = {normcase(name): name for name in names}
        def register(path, title):
            if isinstance(path, str) and (name := indexed.get(normcase(path))) is not None:
                refs[name].add(title)

        root_title = db.execute('SELECT name FROM projects WHERE id=?', (project_id,)).fetchone()[0]
        for title, raw in db.execute('SELECT title,spec FROM tasks WHERE project_id=?', (project_id,)):
            spec = json.loads(raw)
            for name in set(spec.get('materials') or ()) | set(spec.get('deliverable_files') or ()):
                register(name, title)
        for name, title in db.execute("""SELECT w.file,r.title FROM resource_space_workspaces w
            JOIN resource_space_items r ON r.id=w.item_id WHERE w.project_id=?""", (project_id,)):
            register(name, title)
        for name, title in db.execute("""SELECT json_extract(o.value,'$.file'),json_extract(c.data,'$.title')
            FROM collaboration c,json_each(c.data,'$.messages') m,json_each(m.value,'$.object_references') o
            WHERE c.kind='discussion_room' AND json_extract(c.data,'$.project_id')=?""", (project_id,)):
            register(name, title or root_title)
        for kind, raw in db.execute("""SELECT kind,data FROM collaboration WHERE
            kind IN ('workspace_work','workspace_collaboration','file_selection')
            AND json_extract(data,'$.project_id')=?""", (project_id,)):
            item = json.loads(raw)
            name = item.get('title') or root_title
            paths = ([item['output']] if item.get('output') else []) + list(item.get('files') or [])
            if kind == 'workspace_work':
                for instruction in item.get('instructions', []):
                    paths.extend(item['file'] for item in instruction.get('object_references', []))
                    paths.extend((instruction.get('baselines') or {}).keys())
            if kind == 'file_selection':
                paths.extend(entry.get('file') for entry in item.get('selected', []))
            for path in paths:
                register(path, name)
        return refs

    def moves(self, db, project_id=None):
        return [row for row in self.s.collaboration.all(db, MOVE) if project_id is None or row['project_id'] == project_id]

    def move_unused(self, db, payload):
        from .workspace_locations import copy_verified, file_version
        from .workspace_objects import file_identity

        if set(payload) != {'project_id', 'file', 'directory', 'selection', 'confirm'} or payload['confirm'] is not True:
            raise ValueError('请选择未被引用的文件、接收目录并确认移出。')
        project_id = payload['project_id']
        root = self.owned_root(db, project_id)
        name = workspace.relative(payload['file'])
        self.s.workspace_chats.locations.guard_idle(db, project_id)
        if self.references(db, project_id, [name])[name]:
            raise ValueError('文件仍被记录引用，已保留在工作区。')
        source = workspace.plain(root / name, root)
        if payload['selection'] != file_selection(workspace.io_path(source).lstat()):
            raise ValueError('文件版本已变化，请重新查看清单。')
        initial = file_identity(source)
        version = file_version(source)
        destination = self.s.workspace_chats.locations.formal_path(payload['directory'])
        if not workspace.io_path(destination).is_dir():
            raise ValueError('请选择已存在的接收目录。')
        target = workspace.plain(destination / source.name, destination, missing=True)
        if workspace.io_path(target).exists():
            raise ValueError('接收目录已有同名文件，请选择其他目录。')
        verify_volume(destination, policy(db)['volume_reserve_gib'] * GIB, version['bytes'])
        copy_verified(source, target, version)
        if file_identity(source) != initial or file_version(source) != version or file_version(target) != version:
            raise ValueError('复制期间文件变化，已保留原文件，请核对目标副本。')
        row = {'id': 'workspace-space-move:' + self.s.command_identity, 'project_id': project_id, 'file': name,
               'target': str(target), 'source_identity': initial, 'version': version, 'state': 'COPIED'}
        self.s.collaboration.put(db, MOVE, row)
        return {'project_id': project_id, 'target': str(target), 'no_dispatch': True}

    def reconcile_moves(self, project_id):
        from .workspace_locations import file_version
        from .workspace_objects import file_identity

        with self.s.store.write() as db:
            for row in self.moves(db, project_id):
                if row['state'] == 'MOVED':
                    continue
                try:
                    root = self.owned_root(db, row['project_id'])
                    name = row['file']
                    source = workspace.plain(root / name, root, missing=True)
                    target = Path(row['target'])
                    workspace.plain(target, Path(target.anchor))
                    if file_version(target) != row['version']:
                        raise ValueError('接收目录内的副本已变化，原文件保留。')
                    if workspace.io_path(source).exists():
                        self.s.workspace_chats.locations.guard_idle(db, row['project_id'])
                        if (self.references(db, row['project_id'], [name])[name] or
                                file_identity(source) != tuple(row['source_identity']) or file_version(source) != row['version']):
                            raise ValueError('原文件或引用已变化，保留原位置。')
                        workspace.io_path(source).unlink()
                    row.update(state='MOVED', problem=None)
                    self.report = None
                except (OSError, ValueError) as exc:
                    row.update(state='COPIED', problem=str(exc))
                self.s.collaboration.put(db, MOVE, row)

    def reclaim(self, db, payload):
        if payload:
            raise ValueError('请选择「本地空间」提供的安全清理操作。')
        self.report = None
        # Existing exact exit receipts distinguish staging copies from user files.
        rows = db.execute("""SELECT a.*,t.project_id AS owner_project FROM attempts a JOIN tasks t ON t.id=a.task_id
             LEFT JOIN projects p ON p.id=t.project_id
             LEFT JOIN collaboration m ON m.kind='work_project' AND m.id='work-project:'||t.project_id
             WHERE (t.project_id='' OR (p.id IS NOT NULL AND json_extract(m.data,'$.workspace_kind') IN ('temporary','pure')))
               AND EXISTS (SELECT 1 FROM events e WHERE e.task_id=a.task_id AND e.attempt_id=a.id
                           AND e.kind='workspace_object_input_prepared')""").fetchall()
        from .workspace_transfers import cleanup_uploads
        reclaimed = cleanup_uploads(self.s)
        for attempt in rows:
            project_root = Path(attempt['workspace'])
            if attempt['state'] in ACTIVE | UNKNOWN:
                continue
            if object_key(attempt['task_id']) and project_root == self.data / 'tasks' / attempt['task_id'] / 'chat-work':
                owner = self.data
            elif (project_root.parent == self.managed and object_key(project_root.name)
                  and project_root.name == attempt['owner_project']):
                owner = self.managed
            else:
                continue
            prior = dir_size(project_root, owner)
            if cleanup_exited_native_inputs(db, attempt, project_root):
                after = dir_size(project_root, owner)
                if prior is not None and after is not None:
                    reclaimed += max(0, prior - after)
        return {'reclaimed_bytes': reclaimed, 'no_dispatch': True}

    def guard(self, db, project_id, project_root, *, workspace_growth=0, record_growth=0, asset_growth=0):
        config = policy(db)
        temporary = self.s.workspace_chats.locations.kind(db, project_id) in ('temporary', 'pure')
        limit = config['limit_gib'] * GIB
        reserve = config['volume_reserve_gib'] * GIB
        used, complete = self.usage(db)[:2] if temporary else (0, True)
        growth = workspace_growth + record_growth + asset_growth
        targets = [(Path(project_root), workspace_growth), (self.data, record_growth)]
        if asset_growth:
            targets.append((retained_root(self.s), asset_growth))
        allocations = {}
        for path, size in targets:
            old, total = allocations.get(path.anchor, (path, 0))
            allocations[path.anchor] = old, total + size
        quota_pressure = temporary and (used >= limit or used + growth > limit or not complete)
        disk_pressure = any(free < reserve + amount for path, amount in allocations.values()
                            if (free := free_space(path)) is not None)
        if quota_pressure or disk_pressure:
            self.reclaim(db, {})
            used, complete = self.usage(db)[:2] if temporary else (0, True)
        if temporary and (not complete or used >= limit or used + growth > limit):
            raise ValueError('临时工作区额度已满或有占用待核对。请在「本地空间」核对占用、清理或转入正式工作区。')
        for path, amount in allocations.values():
            verify_volume(path, reserve, amount)
