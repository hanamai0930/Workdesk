"""Project registration and relocation metadata, never moving a user's folder."""
from collections import Counter, defaultdict
from pathlib import Path
import time

from . import workspace
from .store import ACTIVE, UNKNOWN, digest,uid


def same_directory(first, second):
    """Compare existing filesystem aliases and keep missing registrations reserved."""
    first, second = Path(first), Path(second)
    if str(first) == str(second):
        return True
    try:
        return first.samefile(second)
    except OSError:
        return first == second


def registered_directory(db, root):
    # A SQL text comparison misses Windows case changes and short filenames.
    # A legacy duplicate cannot safely choose an owner for files or tasks.
    matches = [row for row in db.execute('SELECT id,root FROM projects')
               if same_directory(root, row['root'])]
    if len(matches) > 1:
        raise ValueError('该目录已有多个项目登记，请先核对项目位置。')
    return matches[0] if matches else None


class Projects:
    def __init__(self,service):self.s=service;self.c=service.collaboration
    def handlers(self):return {'project.location-prepare':self.prepare,'project.location-commit':self.commit}
    def known(self,db,identity):
        files={}
        for row in db.execute('SELECT spec FROM tasks WHERE project_id=? ORDER BY created',(identity,)):
            import json
            files.update(json.loads(row[0]).get('materials',{}))
        for row in sorted(self.c.all(db,'file_selection'),key=lambda r:r['created']):
            if row['project_id']==identity:files.update({f['file']:{k:f[k] for k in ('sha256','bytes')} for f in row['selected']})
        for row in sorted(self.c.all(db,'work_result'),key=lambda r:r['created']):
            task=self.s.store.task(row['task_id'],db)
            if task['project_id']==identity:files.update(row['snapshot']['manifest'])
        return files
    @staticmethod
    def identity_names(db):
        # Listing only needs names. Relocation still verifies complete file versions via known().
        names = defaultdict(set)
        rows = db.execute("""SELECT t.project_id, f.key FROM tasks t, json_each(t.spec,'$.materials') f
            UNION
            SELECT json_extract(s.data,'$.project_id'),json_extract(f.value,'$.file')
            FROM collaboration s, json_each(s.data,'$.selected') f WHERE s.kind='file_selection'
            UNION
            SELECT t.project_id,f.key FROM collaboration r
            JOIN tasks t ON t.id=json_extract(r.data,'$.task_id'), json_each(r.data,'$.snapshot.manifest') f
            WHERE r.kind='work_result'""")
        for project, name in rows:
            if isinstance(name, str):
                names[project].add(name)
        return names

    def usage(self, db):
        """One snapshot for the project manager, sidebar preview and atomic removal."""
        from .record_catalog import project_record_counts
        usage = defaultdict(Counter)
        for identity, count in project_record_counts(db).items():
            usage[identity]['records'] = count
        for identity, count in db.execute('SELECT project_id,COUNT(*) FROM work_items WHERE ' +
                self.s.work_records.visible('item','work_items.id') + ' GROUP BY project_id'):
            usage[identity]['work_items'] = count
        for identity, kind in db.execute("""
                SELECT s.project_id,'project_conversations' FROM record_scopes s
                JOIN collaboration c ON c.kind='ui_chat' AND c.id=s.record_id WHERE s.kind='chat'
                UNION ALL SELECT data->>'$.value.project','drafts' FROM collaboration WHERE kind='ui_draft'
                UNION ALL SELECT data->>'$.project_id','drafts' FROM collaboration WHERE kind='task_plan'
                UNION ALL SELECT data->>'$.project_id','goals' FROM collaboration
                    WHERE kind IN ('goal_job','partner_plan') AND data->>'$.state'!='CANCELLED'
                UNION ALL SELECT data->>'$.workspace_parent_id','children' FROM collaboration
                    WHERE kind='work_project' AND NOT coalesce(data->>'$.removed',0)
                UNION ALL SELECT data->>'$.project_id','workspace_records' FROM collaboration
                    WHERE kind IN ('workspace_work','workspace_collaboration','workspace_decision')
                UNION ALL SELECT data->>'$.project_id','file_selections' FROM collaboration
                WHERE kind='file_selection' AND json_array_length(data,'$.selected')>0
            UNION ALL SELECT project_id,'resources' FROM resource_space_workspaces
                UNION ALL SELECT data->>'$.project_id','migration' FROM collaboration
                    WHERE kind='workspace_location_migration' AND data->>'$.problem' IS NOT NULL"""):
            if identity:
                usage[identity][kind] += 1
        # Chats can appear under one project while executing in a different directory.
        # Their own archive flag does not detach them from either registration.
        for project, owner in db.execute("""SELECT data->>'$.project_id',data->>'$.workspace_owner_id'
                                           FROM collaboration WHERE kind='workspace_chat'"""):
            for identity in {project, owner} - {None}:
                usage[identity]['project_conversations'] += 1
        return usage

    def empty_execution_children(self, db, parent, usage):
        # Opening an additional directory creates a hidden execution identity.
        # Only its empty, unshared parent link can be released. Keep the ID,
        # all records and the physical directory for later use.
        rows = db.execute("""SELECT p.id,p.root FROM projects p JOIN collaboration m
            ON m.kind='work_project' AND m.id='work-project:'||p.id
            WHERE m.data->>'$.workspace_parent_id'=? AND m.data->>'$.directory_execution_only'=1
              AND m.data->>'$.workspace_kind'='formal'
              AND NOT coalesce(m.data->>'$.removed',0)
              AND NOT coalesce(m.data->>'$.archived',0)
              AND NOT coalesce(m.data->>'$.pinned',0)
              AND m.data->>'$.scene' IS NULL
              AND NOT coalesce(json_array_length(m.data,'$.additional_directories'),0)
              AND NOT EXISTS (SELECT 1 FROM tasks WHERE project_id=p.id)
              AND NOT EXISTS (SELECT 1 FROM work_items WHERE project_id=p.id)
              AND NOT EXISTS (SELECT 1 FROM record_scopes WHERE project_id=p.id)
              AND NOT EXISTS (SELECT 1 FROM collaboration c WHERE c.kind!='work_project'
                              AND c.data->>'$.project_id'=p.id)""", (parent,)).fetchall()
        if not rows:
            return set()
        shared = [path for path, in db.execute("""SELECT d.value->>'$.path' FROM collaboration m,
            json_each(m.data,'$.additional_directories') d WHERE m.kind='work_project'
            AND NOT coalesce(m.data->>'$.removed',0) AND m.data->>'$.project_id'!=?""", (parent,))]
        return {identity for identity, root in rows if not any(usage[identity].values())
                and not any(same_directory(root, path) for path in shared)}

    def removal_reason(self, db, project, usage, *, detach=None):
        identity = project['id']
        links = usage[identity]
        meta = self.s.work_records.project_meta(db, identity)
        # A child can already be grouped under an archived ancestor.
        advice = '，无法删除。' if project['archived'] or meta.get('workspace_parent_id') else '，请归档。'
        if links['children']:
            empty = self.empty_execution_children(db, identity, usage)
            if len(empty) != links['children']:
                return '项目仍有子项目' + advice
            if detach is not None:
                detach.update(empty)
        if links['project_conversations']:
            return '项目仍有聊天' + advice
        if links['work_items']:
            return f"项目有 {links['work_items']} 个工作任务，含历史任务。请到「工作与记录 → 项目与任务」查看。"
        if links['records'] or links['drafts'] or links['goals']:
            return '项目仍有记录或草稿，或被目标使用' + advice
        if links['file_selections']:
            return '项目仍有已保存的文件选择' + advice
        if links['workspace_records'] or links['resources']:
            return '项目仍有关联任务、约定或资料' + advice
        if links['migration']:
            return '项目仍有待核对的迁移文件' + advice
        if meta.get('workspace_kind') in ('temporary', 'pure'):
            # A managed folder has no independent user-selected location to return to.
            try:
                if any(Path(project['root']).iterdir()):
                    return '临时工作区仍有文件' + advice
            except OSError:
                return '无法核对临时工作区文件' + advice
        states = ACTIVE | UNKNOWN
        for task in db.execute('SELECT id,state FROM tasks WHERE project_id=?',(identity,)):
            if task['state'] in states:
                return '工作区仍有运行或未知任务，不能清理。'
            for attempt in db.execute('SELECT id,state FROM attempts WHERE task_id=?',(task['id'],)):
                worker = self.s.workers.get(attempt['id'])
                if attempt['state'] in states or worker and worker['thread'].is_alive():
                    return '工作区仍有在途执行，不能清理。'
        return ''

    def removal_preview(self, db, identity):
        project = next((p for p in self.s.work_records.projects(db) if p['id'] == identity), None)
        if not project:
            raise ValueError('项目已变化，请刷新。')
        return {'revision': project['revision'], 'reason': self.removal_reason(db, project, self.usage(db)),
                'no_dispatch': True}

    def _identity_files(self, db, project, names):
        if project['exists']:
            try:
                listing = self.s.ui_features.files(project['id'], db=db)
                names.update(f['file'] for f in listing['files'] if not f['directory'])
                project['file_listing_status'] = 'AVAILABLE'
            except (ValueError, OSError) as exc:
                project['file_listing_status'] = 'UNAVAILABLE'
                project['file_listing_error'] = str(exc)
        project['identity_files'] = sorted(names)

    def catalog(self, *, view=None, identity=None):
        with self.s.store.read() as db:
            projects = self.s.work_records.projects(db)
            # Picking a project or browsing its tasks does not require a file
            # listing. Only relocation needs evidence from the selected folder.
            if view == 'choices':
                return {'projects': projects, 'no_dispatch': True}
            if view == 'relocation':
                project = next((p for p in projects if p['id'] == identity), None)
                if not project:
                    raise ValueError('项目已变化，请刷新。')
                project['exists'] = Path(project['root']).is_dir()
                self._identity_files(db, project, self.identity_names(db)[identity])
                return {'project': project, 'no_dispatch': True}
            usage = self.usage(db)
            names = self.identity_names(db) if view != 'directory' else None
            for p in projects:
                identity = p['id']
                p['exists'] = Path(p['root']).is_dir()
                if names is not None:
                    self._identity_files(db, p, names[identity])
                p.update(removal_reason=self.removal_reason(db, p, usage),
                         **{key:usage[identity][key] for key in
                            ('goals','records','drafts','work_items','project_conversations')})
            if view == 'directory':
                return {'projects': projects, 'no_dispatch': True}
            return {'projects':projects,'relocations':self.c.all(db,'project_location'),'no_dispatch':True,'project_files_moved':False}

    def prepare(self,db,p):
        self.s.persistence.idle(db);project=next((x for x in self.s.work_records.projects(db) if x['id']==p.get('project_id')),None)
        if not project or project['revision']!=p.get('revision'):raise ValueError('项目版本已变化。')
        new=Path(p.get('new_root',''))
        if not new.is_absolute() or not new.is_dir():raise ValueError('请选择已经存在的新项目文件夹。')
        workspace.plain(new,new)
        owner = registered_directory(db, new)
        if owner and owner['id'] != project['id']:raise ValueError('文件夹已属于其它项目。')
        names=set(p.get('files',[]))
        if not names:raise ValueError('请选择至少一个用于核对项目身份的文件。')
        for name in names:workspace.relative(name)
        old_available=Path(project['root']).is_dir()
        before=workspace.current_manifest(project['root'],names) if old_available else {n:v for n,v in self.known(db,project['id']).items() if n in names}
        after=workspace.current_manifest(new,names)
        if not before or len(before)!=len(names) or before!=after:raise ValueError('两个文件夹的所选文件不一致或缺失。')
        row={'id':uid(),'project_id':project['id'],'revision':project['revision'],'old_root':project['root'],'new_root':str(new),
             'manifest':before,'old_available':old_available,'created':time.time(),'state':'PREPARED','scope':'EXPLICIT_SELECTED_FILES_ONLY'}
        row['preview_hash']=digest(row);self.c.put(db,'project_location',row);return {'preview':row,'no_dispatch':True}
    def commit(self,db,p):
        self.s.persistence.idle(db);row=self.c.get(db,'project_location',p.get('id'))
        if row['state']!='PREPARED' or row['preview_hash']!=p.get('preview_hash') or p.get('confirm') is not True:raise ValueError('请确认当前目录核对预览。')
        project=next((x for x in self.s.work_records.projects(db) if x['id']==row['project_id']),None)
        if not project or project['revision']!=row['revision']:raise ValueError('项目版本已改变。')
        new = Path(row['new_root'])
        workspace.plain(new, new)
        owner = registered_directory(db, new)
        if owner and owner['id'] != project['id']:raise ValueError('文件夹已属于其它项目。')
        if not row['old_available'] and {n:v for n,v in self.known(db,row['project_id']).items() if n in row['manifest']}!=row['manifest']:raise ValueError('已保存的文件版本已变化。')
        for root in ([row['old_root'],row['new_root']] if row['old_available'] else [row['new_root']]):
            if workspace.current_manifest(root,row['manifest'])!=row['manifest']:raise ValueError('核对期间项目文件已变化。')
        db.execute('UPDATE projects SET root=? WHERE id=?',(row['new_root'],row['project_id']))
        db.execute('UPDATE tasks SET grant=NULL WHERE project_id=?',(row['project_id'],))
        row.update(state='COMMITTED',committed=time.time());self.c.put(db,'project_location',row)
        self.s.store.event(None,None,'project_location_changed',row,db)
        return {'project_id':row['project_id'],'project_files_moved':False,'historical_attempt_paths_unchanged':True,'no_dispatch':True}
