"""Project registration and relocation metadata, never moving a user's folder."""
from collections import Counter, defaultdict
from pathlib import Path
import time

from . import workspace
from .store import digest,uid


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

    def catalog(self):
        from .record_catalog import project_record_counts
        with self.s.store.read() as db:
            projects = self.s.work_records.projects(db)
            records = project_record_counts(db)
            names = self.identity_names(db)
            drafts = Counter(row[0] for row in db.execute(
                "SELECT json_extract(data,'$.value.project') FROM collaboration WHERE kind='ui_draft'"))
            goals = Counter(row[0] for row in db.execute("""SELECT json_extract(data,'$.project_id')
                FROM collaboration WHERE kind='goal_job' AND json_extract(data,'$.state')!='CANCELLED'"""))
            items = dict(db.execute('SELECT project_id,COUNT(*) FROM work_items WHERE ' +
                self.s.work_records.visible('item','work_items.id') + ' GROUP BY project_id'))
            chats = dict(db.execute("""SELECT s.project_id,COUNT(*) FROM record_scopes s
                JOIN collaboration c ON c.kind='ui_chat' AND c.id=s.record_id
                WHERE s.kind='chat' GROUP BY s.project_id"""))
            for p in projects:
                identity = p['id']
                p['exists'] = Path(p['root']).is_dir()
                if p['exists']:
                    try:
                        listing = self.s.ui_features.files(identity, db=db)
                        names[identity].update(f['file'] for f in listing['files'] if not f['directory'])
                        p['file_listing_status'] = 'AVAILABLE'
                    except (ValueError,OSError) as exc:
                        p['file_listing_status'] = 'UNAVAILABLE'
                        p['file_listing_error'] = str(exc)
                p.update(identity_files=sorted(names[identity]), goals=goals[identity], records=records[identity],
                         drafts=drafts[identity], work_items=items.get(identity,0), project_conversations=chats.get(identity,0))
            return {'projects':projects,'relocations':self.c.all(db,'project_location'),'no_dispatch':True,'project_files_moved':False}

    def prepare(self,db,p):
        self.s.persistence.idle(db);project=next((x for x in self.s.work_records.projects(db) if x['id']==p.get('project_id')),None)
        if not project or project['revision']!=p.get('revision'):raise ValueError('项目版本已变化。')
        new=Path(p.get('new_root',''))
        if not new.is_absolute() or not new.is_dir():raise ValueError('请选择已经存在的新项目文件夹。')
        workspace.plain(new,new)
        if db.execute('SELECT 1 FROM projects WHERE root=? AND id!=?',(str(new),project['id'])).fetchone():raise ValueError('文件夹已属于其它项目。')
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
        if not row['old_available'] and {n:v for n,v in self.known(db,row['project_id']).items() if n in row['manifest']}!=row['manifest']:raise ValueError('已保存的文件版本已变化。')
        for root in ([row['old_root'],row['new_root']] if row['old_available'] else [row['new_root']]):
            if workspace.current_manifest(root,row['manifest'])!=row['manifest']:raise ValueError('核对期间项目文件已变化。')
        db.execute('UPDATE projects SET root=? WHERE id=?',(row['new_root'],row['project_id']))
        db.execute('UPDATE tasks SET grant=NULL WHERE project_id=?',(row['project_id'],))
        row.update(state='COMMITTED',committed=time.time());self.c.put(db,'project_location',row)
        self.s.store.event(None,None,'project_location_changed',row,db)
        return {'project_id':row['project_id'],'project_files_moved':False,'historical_attempt_paths_unchanged':True,'no_dispatch':True}
