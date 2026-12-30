"""Partner-declared delivery receipts and access to existing historical files."""
import json
from pathlib import Path
import time
import tempfile
import os
import base64
import re
from urllib.parse import unquote

from . import code_evidence, workspace
from .store import digest, uid


def _deepseek_turn_events(db, attempt, event_type):
    result = attempt.get('result') or {}
    run_id = result.get('partner_run_id')
    if not run_id or result.get('partner_id') != 'deepseek' or attempt['state'] != 'COMPLETED':
        return
    # Older stores and local standalone endpoints can have no Go event ledger.
    if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='core_partner_events'").fetchone():
        return
    query = """
        SELECT json_extract(e.data,'$.native.params.event.data')
        FROM core_partner_events e JOIN core_partner_objects r ON r.kind='run' AND r.id=e.run_id
        WHERE e.run_id=? AND json_extract(r.data,'$.parent_attempt_id')=?
          AND json_extract(r.data,'$.parent_task_id')=?
          AND json_extract(e.data,'$.native.params.sessionId')=?
          AND json_extract(e.data,'$.native.params.event.type')=?
          AND (?!='assistant/message' OR json_extract(e.data,'$.native.params.event.data.message.role')='assistant')
          AND json_extract(e.data,'$.native.params.event.data.turn')=(
              SELECT json_extract(end.data,'$.native.params.event.data.turn')
              FROM core_partner_events end WHERE end.run_id=e.run_id
              AND json_extract(end.data,'$.native.params.sessionId')=?
              AND json_extract(end.data,'$.native.params.event.type')='turn/end'
              ORDER BY end.seq DESC LIMIT 1)
        ORDER BY e.seq DESC"""
    if event_type == 'assistant/message':
        query += ' LIMIT 1'
    for row in db.execute(query, (run_id, attempt['id'], attempt['task_id'],
                          attempt.get('session_id'), event_type, event_type, attempt.get('session_id'))):
        if row[0]:
            yield json.loads(row[0])


def delivered_answer(db, attempt):
    answer = (attempt.get('result') or {}).get('answer') or ''
    if answer:
        return answer
    event = next(_deepseek_turn_events(db, attempt, 'assistant/message'), {})
    message = event.get('message', {})
    from .memory_runtime import split_review
    text = '\n'.join(b['text'] for b in message.get('content', []) if isinstance(b, dict)
                     and b.get('type') == 'text' and isinstance(b.get('text'), str))
    return split_review(text)[0]


def declared_name(root, path):
    if not isinstance(path, str) or not path or len(path) > 1024 or path.startswith(('\\\\', '//')):
        raise ValueError('非本地成果路径。')
    target = Path(path)
    if target.drive and not target.is_absolute() or '://' in path:
        raise ValueError('非本地成果路径。')
    name = workspace.relative((target.relative_to(root) if target.is_absolute() else target).as_posix())
    if any(part.startswith('.') or part in workspace.SKIP_DIRS for part in name.casefold().split('/')):
        raise ValueError('私有成果路径。')
    return name


def answer_names(root, answer):
    for path in _answer_file_links(answer):
        try:
            yield declared_name(root, path)
        except ValueError:
            continue


def delivery_paths(db, attempt):
    """Native and partner declarations must agree. Prose links are only references."""
    presented = [f.get('path') for event in _deepseek_turn_events(db, attempt, 'deliverables/presented')
                 for f in event.get('files', []) if isinstance(f, dict)]
    reported = ((attempt.get('result') or {}).get('delivery_report') or {}).get('files')
    if presented and reported is not None:
        root = Path(attempt['workspace'])
        try:
            if {declared_name(root, p) for p in presented} != {declared_name(root, p) for p in reported}:
                return [], True
        except ValueError:
            return [], True
    return presented or reported, False


def delivery_issue(db, attempt, required, *, conflict):
    root = Path(attempt['workspace'])
    declared = [f.get('path') for event in _deepseek_turn_events(db, attempt, 'deliverables/presented')
                for f in event.get('files', []) if isinstance(f, dict)]
    reported = ((attempt.get('result') or {}).get('delivery_report') or {}).get('files')

    def labels(files):
        names = []
        for path in files[:6]:
            try:
                names.append(declared_name(root, path)[:120])
            except ValueError:
                names.append('不可访问的文件')
        return ('、'.join(names) or '无文件') + ('等' if len(files) > 6 else '')

    details = []
    if required:
        details.append('指定文件为' + labels(required))
    if declared:
        details.append('工作端列出' + labels(declared))
    if reported is not None:
        details.append('伙伴列出' + labels(reported))
    reason = '本轮交付清单不一致' if conflict else '清单中的部分文件未能在工作区核实'
    return '。'.join([reason, *details, '请查看伙伴原回复。'])


def delivered_files(db, task, attempt, answer=None):
    paths, conflict = delivery_paths(db, attempt)
    return ([], True) if conflict else eligible_files(task, attempt, paths or [])


def eligible_files(task, attempt, paths, *, reference=False):
    root = Path(attempt['workspace'])
    ended = (attempt.get('result') or {}).get('ended_at') or 0
    names = []
    matched = set()
    for path in paths:
        try:
            name = declared_name(root, path)
            parts = [part.casefold() for part in Path(name).parts]
            material = task['spec'].get('materials', {}).get(name)
            # A changed selected script may itself be the explicitly delivered file.
            if 'workdesk-inputs' in parts:
                continue
            if material and reference:
                if Path(name).suffix.lower() not in code_evidence.CODE_SUFFIXES:
                    continue
                if workspace.describe_file(root, name)['sha256'] == material['sha256']:
                    continue
            file = workspace.io_path(workspace.plain(root / name, root))
            if file.is_file() and (not reference or attempt['started'] <= file.stat().st_mtime <= ended):
                matched.add(path)
                if name not in names:
                    names.append(name)
        except (ValueError, OSError):
            continue
    return names, any(not isinstance(path, str) or path not in matched for path in paths)


def _answer_file_links(answer):
    # Only used to offer local references. Links alone never declare deliverables.
    fenced = None
    pattern = r'(?<!!)\[([^\]\n]{1,240})\]\((?:<([^<>\n]{1,1024})>|([^()\n]{1,1024}))\)'
    for line in answer.splitlines():
        stripped = line.lstrip()
        if stripped.startswith(('```', '~~~')):
            marker = stripped[:3]
            if fenced is None or marker == fenced:
                fenced = None if fenced else marker
            continue
        if fenced:
            continue
        for match in re.finditer(pattern, line):
            path = unquote(match[2] or match[3])
            # Native desktop replies wrap their absolute Windows paths in a sandbox: link.
            # Preserve the local path for the attempt-root and file guards above.
            local_link = path.startswith('sandbox:/') and not path.startswith('sandbox://')
            if local_link:
                path = path[len('sandbox:'):]
                if re.match(r'^/[a-zA-Z]:/', path):
                    path = path[1:]
            if Path(path).suffix:
                yield path


def preview_file(folder, name, expected, *, office=False):
    value = workspace.read_blob(folder, name)
    raw = value.pop('raw')
    if any(value[k] != expected[k] for k in ('sha256', 'bytes')):
        raise ValueError('交付后文件已变化，请在项目文件中查看当前内容。')
    value.update(file=name, kind='binary', data=base64.b64encode(raw).decode(), no_dispatch=True)
    if office and Path(name).suffix.casefold() in {'.docx', '.xlsx', '.csv'}:
        from .workspace_objects import present_blob
        try:
            value.update(present_blob({'file': name, 'raw': raw}, objects=True, include_data=False))
        except Exception:
            # Unsupported documents still allow byte-verified download.
            pass
    elif raw.startswith(b'%PDF-'):
        value.update(kind='pdf', mime='application/pdf')
    else:
        mime = ('image/png' if raw.startswith(b'\x89PNG\r\n\x1a\n') else
                'image/jpeg' if raw.startswith(b'\xff\xd8') else
                'image/gif' if raw.startswith((b'GIF87a', b'GIF89a')) else
                'image/webp' if raw.startswith(b'RIFF') and raw[8:12] == b'WEBP' else None)
        if mime:
            value.update(kind='image', mime=mime, image='data:' + mime + ';base64,' + value['data'])
        elif b'\0' not in raw and len(raw) <= workspace.MAX_FILE:
            try:
                value.update(kind='text', content=raw.decode('utf8'))
            except UnicodeError:
                pass
    return value


class Results:
    def __init__(self, service):
        from .generated_images import ImageOutputs
        self.s = service
        self.c = service.collaboration
        self.images = ImageOutputs(service)
    def handlers(self):
        # Historical results remain readable. There is no approval/decision protocol.
        return {}

    def catalog(self,task_id=None):
        with self.s.store.read() as db:
            rows=self.c.all(db,'work_result')
            if task_id:rows=[r for r in rows if r['task_id']==task_id]
            tasks = [dict(r) for r in db.execute("""
                SELECT t.id, t.state, t.project_id, json_extract(t.spec,'$.runtime_mode') AS runtime_mode,
                    coalesce(nullif(d.data->>'$.title',''),
                        CASE WHEN w.data->>'$.automatic_title'=1
                         THEN coalesce(nullif(w.data->>'$.partner_title',''),'工作任务')
                         ELSE nullif(w.data->>'$.title','') END,
                        CASE WHEN t.title NOT LIKE 'WORKDESK_%'
                                  AND substr(t.spec->>'$.goal',1,length(t.title))!=t.title THEN nullif(t.title,'') END,
                        (SELECT nullif(a.result->>'$.delivery_report.title','') FROM attempts a WHERE a.task_id=t.id
                            ORDER BY a.started DESC LIMIT 1),
                        p.name, '伙伴工作') AS title
                FROM tasks t LEFT JOIN collaboration d ON d.kind='display' AND d.id='display:task:'||t.id
                LEFT JOIN collaboration w ON w.kind='workspace_work' AND w.id='workspace-work:'||t.id
                LEFT JOIN projects p ON p.id=t.project_id
                WHERE coalesce(json_extract(t.spec,'$.interaction'),'')!='chat'
                    AND coalesce(json_extract(d.data,'$.deleted'),0)=0 ORDER BY t.created DESC""")]
            titles = {t['id']: t['title'] for t in tasks}
            for row in rows:
                # Historical snapshots used the raw task prompt as a title.
                if not row['snapshot'].get('storage'):
                    row['title'] = titles.get(row['task_id'], '伙伴工作')
            response = {'results':rows,'tasks':tasks,'no_dispatch':True}
            if task_id and task_id in titles:
                issue = db.execute("""SELECT json_extract(payload, '$.reason')
                    FROM events WHERE kind='work_result_capture_pending' AND task_id=?
                    AND attempt_id=(SELECT id FROM attempts WHERE task_id=? ORDER BY started DESC,id DESC LIMIT 1)
                    ORDER BY seq DESC LIMIT 1""", (task_id, task_id)).fetchone()
                if issue:
                    response['delivery_issue'] = issue[0]
            return response

    def capture_delivered(self,db,task,attempt):
        names=task['spec'].get('deliverable_files',[])
        try:
            names, planned_round = self.s.workspace_work.capture_names(db,task,attempt,names)
            if not planned_round:
                required = names
                missing = False
                paths, conflict = delivery_paths(db, attempt)
                if names and paths is not None and not conflict:
                    # User-specified outputs remain required, including existing files.
                    try:
                        conflict = set(names) != {declared_name(Path(attempt['workspace']), p) for p in paths}
                    except ValueError:
                        conflict = True
                if not names and not conflict:
                    names, missing = eligible_files(task, attempt, paths or [])
                if conflict or missing:
                    reason = delivery_issue(db, attempt, required, conflict=conflict)
                    self.s.store.event(task['id'], attempt['id'], 'work_result_capture_pending',
                                       {'files': names, 'reason': reason}, db)
                    # A partial declaration must not appear as a complete
                    # result in the file catalog or a future handoff.
                    return
                if not names and not delivered_answer(db, attempt).strip():
                    return
            captured=self.capture(db,{'task_id':task['id'],'attempt_id':attempt['id'],'owner':attempt['owner'],'files':names},finishing=True)
            self.s.workspace_work.capture(db,task,attempt,captured['result'],file_order=names)
        except (ValueError,OSError) as exc:
            self.s.store.event(task['id'],attempt['id'],'work_result_capture_pending',{'files':names,'reason':str(exc)},db)

    def capture(self,db,p,*,finishing=False):
        task,attempt=self.s._latest(db,p);self.s.work_records.guard(db,'task',task['id'])
        if task['spec'].get('runtime_mode')!='official':raise ValueError('有限任务继续使用原候选、检查和整合流程。')
        if not attempt or attempt['state']!='COMPLETED' or not self.s.operations.exit_proved(attempt):raise ValueError('请等待回合正常完成并确认本地退出，再保存成果。')
        if not finishing and self.s.workers.get(attempt['id']) and self.s.workers[attempt['id']]['thread'].is_alive():raise ValueError('工作端仍在收尾。')
        if self.s.store.usage(task=task['id'],db=db)['unknown_requests']:raise ValueError('仍有未知请求，先核对。')
        names=p.get('files',[])
        if not isinstance(names,list) or any(not isinstance(n,str) for n in names):raise ValueError('请选择成果文件清单。')
        root=Path(attempt['workspace']);files,_=workspace.select_files(root,names,self.s.locations.data,directories=not finishing)
        manifest=workspace.current_manifest(root,files)
        if finishing and set(manifest)!=set(names):raise ValueError('未取得全部交付文件。')
        answer=delivered_answer(db,attempt)
        if not manifest and not answer:raise ValueError('没有可保存的回复或成果文件。')
        identity='result:'+digest({'task':task['id'],'attempt':attempt['id'],'manifest':manifest,'answer':answer,'spec':task['spec_hash']})
        existing=db.execute("SELECT data FROM collaboration WHERE kind='work_result' AND id=?",(identity,)).fetchone()
        if existing:return {'result':json.loads(existing[0]),'existing':True,'no_dispatch':True}
        project = db.execute('SELECT root FROM projects WHERE id=?', (task['project_id'],)).fetchone()
        # Regular Work is already in the project. Preserve only references and
        # content hashes there. Detached workspaces still need a handoff copy.
        direct = bool(project and Path(project[0]) == root)
        size = sum(f['bytes'] for f in manifest.values())
        retained = not direct and (size > workspace.MAX_ATTACHMENT_TOTAL or
                                   any(f['bytes'] > workspace.MAX_BINARY for f in manifest.values()))
        folder = root
        if not direct:
            from .workspace_objects import retained_root
            storage = retained_root(self.s) if retained else self.s.locations.data
            folder=workspace.plain(storage/'results'/identity.split(':')[1]/'files', storage, missing=True)
            folder.parent.mkdir(parents=True,exist_ok=True)
            if folder.exists():
                if workspace.current_manifest(folder,manifest)!=manifest:raise ValueError('已保存成果文件发生变化，请先检查。')
            else:
                if retained:
                    self.s.workspace_chats.locations.space.guard(db, task['project_id'], root, asset_growth=size)
                with tempfile.TemporaryDirectory(dir=folder.parent,prefix='capture-') as temporary:
                    staging=Path(temporary)/'files'
                    workspace.copy_manifest(root,staging,manifest)
                    os.replace(staging,folder)
        snapshot={'task_id':task['id'],'attempt_id':attempt['id'],'spec_hash':task['spec_hash'],'manifest':manifest,'answer':answer,
                  'baseline_manifest':{name:value for name,value in task['spec'].get('materials',{}).items() if name in manifest},
                  'configuration':{k:task['spec'].get(k) for k in ('provider','model','effort','tier','work_scene','access')},
                  'native_checks':(attempt['result'] or {}).get('validation'),'storage':'project' if direct else 'retained' if retained else 'handoff'}
        if any(Path(n).suffix.lower() in code_evidence.CODE_SUFFIXES for n in manifest):
            snapshot['code_inputs'] = {n: version for n, version in task['spec'].get('materials', {}).items()
                                       if Path(n).suffix.lower() in code_evidence.CODE_SUFFIXES}
        from .memory_privacy import protected_work
        work, instruction = self.s.workspace_work.linked(db, task, attempt)
        if instruction and not instruction.get('deliver'):
            snapshot['round_only'] = True
        private = bool(work and protected_work(work))
        report = {} if private else (attempt.get('result') or {}).get('delivery_report') or {}
        if report:
            snapshot['outcome'] = [report[k] for k in ('summary','limitations') if report.get(k)]
        title = work['title'] if work and not work.get('automatic_title') else report.get('title')
        if private and work.get('automatic_title'):
            title = '工作任务'
        row={'id':identity,'revision':uid(),'title':title or (Path(names[0]).name if names else '伙伴工作'),'task_id':task['id'],'attempt_id':attempt['id'],
             'snapshot':snapshot,'snapshot_hash':digest(snapshot),'folder':str(folder),'created':time.time(),
             'integration':'ALREADY_EXECUTED_IN_PROJECT; NO_ADDITIONAL_WRITE'}
        self.c.put(db,'work_result',row)
        self.s.store.event(task['id'],attempt['id'],'work_result_captured',{'result_id':identity,'snapshot_hash':row['snapshot_hash'],'files':manifest},db)
        return {'result':row,'no_dispatch':True,'project_files_written':False}

    def file_root(self, db, row):
        if digest(row['snapshot']) != row['snapshot_hash']:
            raise ValueError('交付记录已变化，请刷新。')
        if row['snapshot'].get('storage') != 'project':
            if not re.fullmatch(r'result:[0-9a-f]{64}', row['id']):
                raise ValueError('交付记录标识无效。')
            from .workspace_objects import retained_root
            storage = retained_root(self.s) if row['snapshot'].get('storage') == 'retained' else self.s.locations.data
            return workspace.plain(storage / 'results' / row['id'].split(':')[1] / 'files', storage)
        attempt = self.s.store.attempt(row['attempt_id'], db)
        if attempt['task_id'] != row['task_id']:
            raise ValueError('交付记录与运行任务不符。')
        project = db.execute('SELECT p.root FROM projects p JOIN tasks t ON p.id=t.project_id WHERE t.id=?',
                             (row['task_id'],)).fetchone()
        root = Path(attempt['workspace'])
        if project and Path(project[0]) == root:
            return root
        move = self.s.workspace_chats.locations.result_move(db, row['task_id'], root)
        if move:
            return Path(move['target'])
        raise ValueError('交付目录已变化，请在项目文件中查看。')

    @staticmethod
    def location(row, name):
        if row['snapshot'].get('storage') != 'project':
            return name
        return workspace.relative((row.get('locations') or {}).get(name, name))

    def preview(self, identity, name, snapshot_hash, baseline_file=None):
        with self.s.store.read() as db:
            row = self.c.get(db, 'work_result', identity)
            snapshot = row['snapshot']
            if row['snapshot_hash'] != snapshot_hash or digest(snapshot) != snapshot_hash:
                raise ValueError('成果快照版本不一致。')
            expected = snapshot['manifest'].get(name)
            if not expected:
                raise ValueError('文件不属于该成果快照。')
            actual = self.location(row, name)
            value = preview_file(self.file_root(db, row), actual, expected, office=True)
            if actual != name:
                value.update(file=name, location=actual)
            materials = snapshot.get('baseline_manifest', {})
            if Path(name).suffix.lower() in code_evidence.CODE_SUFFIXES:
                task = self.s.store.task(row['task_id'], db)
                if 'code_inputs' in snapshot:
                    materials = snapshot['code_inputs']
                elif task['spec_hash'] == snapshot['spec_hash']:
                    materials = {n: v for n, v in task['spec'].get('materials', {}).items()
                                 if Path(n).suffix.lower() in code_evidence.CODE_SUFFIXES}
                attempt = self.s.store.attempt(row['attempt_id'], db)
                if attempt['task_id'] != row['task_id']:
                    raise ValueError('成果与运行任务不符。')
                value['code_runs'] = code_evidence.native_runs(
                    _deepseek_turn_events(db, attempt, 'tool/call'),
                    _deepseek_turn_events(db, attempt, 'tool/result'), name, expected['sha256'])
                value['code_runs'].extend(code_evidence.terminal_runs(db, row, name, expected['sha256'], self.s.locations.data))
        code_evidence.compare_input(value, materials, self.s.locations.data/'tasks'/row['task_id']/'input', baseline_file)
        return value

    def checked(self,db,p):
        row=self.c.get(db,'work_result',p.get('id'))
        if p.get('revision')!=row['revision'] or p.get('snapshot_hash')!=row['snapshot_hash']:raise ValueError('成果版本已变化，请刷新后确认。')
        return row

    def inspect(self, db, row):
        """Check the exact current source for explicit follow-up references only."""
        snap = row['snapshot']
        task = self.s.store.task(row['task_id'], db)
        self.s.work_records.guard(db, 'task', task['id'])
        latest = db.execute('SELECT * FROM attempts WHERE task_id=? ORDER BY started DESC LIMIT 1',
                            (task['id'],)).fetchone()
        latest = self.s.store.attempt_row(latest) if latest else None
        problems = []
        if digest(snap) != row['snapshot_hash']:
            problems.append('交付记录已变化')
        if not latest or latest['id'] != row['attempt_id'] or latest['state'] != 'COMPLETED':
            problems.append('任务已进入其他回合或回合未正常完成')
        if task['spec_hash'] != snap['spec_hash']:
            problems.append('任务配置已变化')
        try:
            files = {self.location(row, name): entry for name, entry in snap['manifest'].items()}
            if workspace.current_manifest(self.file_root(db, row), files) != files:
                problems.append('交付后文件已变化')
            if latest and snap.get('storage') != 'project':
                move = self.s.workspace_chats.locations.result_move(db, task['id'], latest['workspace'])
                if workspace.current_manifest(move['target'] if move else latest['workspace'], files) != files:
                    problems.append('项目文件已变化')
        except (ValueError, OSError) as exc:
            problems.append(str(exc))
        return {'state': 'STALE' if problems else 'CURRENT', 'problems': problems}
