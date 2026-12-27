"""Allowlisted state snapshots, same-machine restore and verified project relocation.

Program runtimes and credential homes remain references. Restoring never rolls
back consumption: missing newer usage becomes explicit additive budget debt.
"""
from hashlib import sha256
from contextlib import ExitStack,closing
import json
from pathlib import Path, PurePosixPath
import shutil
import sqlite3
import re
import stat
import uuid
from urllib.parse import quote
import time

from . import workspace
from .paths import atomic_json,atomic_bytes,data_owner_lock
from .store import ACTIVE,UNKNOWN,Store,canonical,digest,uid


MAX_TOTAL=2*1024*1024*1024
DATABASE_FILE_LIMIT=MAX_TOTAL
ORDINARY_FILE_LIMIT=64*1024*1024
SNAPSHOT_CHUNK=1024*1024
FILE_COUNT_LIMIT=20000
IMPLEMENTATION_FILE_LIMIT=50000
MANIFEST_LIMIT=64*1024*1024
BACKUP_SECONDS=480


def snapshot_file_limit(name):
    # Only the SQLite ledger at the package root shares the overall size limit.
    return DATABASE_FILE_LIMIT if name=='tasks.sqlite3' else ORDINARY_FILE_LIMIT


def check_file_count(names):
    """Frozen implementation trees do not consume the ordinary file allowance."""
    if len(names)<=min(FILE_COUNT_LIMIT,IMPLEMENTATION_FILE_LIMIT):return
    frozen=sum(1 for name in names if isinstance(name,str) and re.match(r'^implementations/[0-9a-f]{64}/',name))
    if len(names)-frozen>FILE_COUNT_LIMIT:
        raise ValueError('备份普通文件数超过 20000 个（含根资料库）。')
    if frozen>IMPLEMENTATION_FILE_LIMIT:
        raise ValueError('备份冻结实现的文件数超过 50000 个。')


def write_manifest(root,package):
    raw=canonical(package).encode('utf-8')
    if len(raw)>MANIFEST_LIMIT:raise ValueError('快照清单超过 64 MiB 上限。')
    atomic_bytes(Path(root)/'manifest.json',raw)


def snapshot_disk_bytes(name,size):
    # A copy with thousands of tiny files uses more disk than its logical
    # payload. Estimate a 4 KiB allocation unit plus the JSON file record.
    return ((size+4095)//4096)*4096+len(canonical(name).encode('utf-8'))+100


def check_space(directory, required):
    """Check the volume which will contain the new package without creating it."""
    directory=Path(directory)
    while not directory.exists() and directory.parent!=directory:
        directory=directory.parent
    try:
        free=shutil.disk_usage(directory).free
    except OSError as exc:
        raise ValueError('无法核对备份或恢复位置的可用空间。') from exc
    if free<required:
        mib=1024*1024
        raise ValueError(f'磁盘空间不足，至少需要 {(required+mib-1)//mib} MiB，当前可用 {free//mib} MiB。')
    return free


def discard_unpublished(root,names):
    # Only files written for this attempt, never a recursive tree deletion.
    root=workspace.io_path(root)
    for name in names:
        path=root/safe_name(name)
        if path.is_file():workspace.plain(path,root.parent).unlink()


def snapshot_file(source, *, limit, target=None, expected=None, secrets=(), progress=None,
                  mismatch='快照文件哈希或大小不符。'):
    """Hash, check and optionally copy one file. Publish only a verified complete copy."""
    source=workspace.io_path(source)
    fingerprint=sha256()
    total=0
    overlap=max((len(value) for value in secrets), default=1)-1
    tail=b''
    temp=None
    try:
        with ExitStack() as stack:
            stream=stack.enter_context(source.open('rb'))
            if target is not None:
                target=workspace.io_path(target)
                target.parent.mkdir(parents=True,exist_ok=True)
                temp=target.with_name('.'+uuid.uuid4().hex+'.tmp')
                output=stack.enter_context(temp.open('xb'))
            while chunk:=stream.read(SNAPSHOT_CHUNK):
                if progress:progress()
                total+=len(chunk)
                if total>limit:raise ValueError(mismatch)
                if secrets:
                    block=tail+chunk
                    if any(secret in block for secret in secrets):
                        raise ValueError('快照发现指定供应商凭据，已停止操作，未输出值。')
                    # A credential may straddle any pair of reads, even several short ones.
                    tail=block[-overlap:] if overlap>0 else b''
                fingerprint.update(chunk)
                if target is not None:output.write(chunk)
        record={'bytes':total,'sha256':fingerprint.hexdigest()}
        if expected is not None and any(record.get(k)!=v for k,v in expected.items()):
            raise ValueError(mismatch)
        if target is not None:
            temp.replace(target)
            temp=None
        return record
    finally:
        if temp is not None:temp.unlink(missing_ok=True)


def safe_name(name):
    if not isinstance(name,str) or not name or '\\' in name or ':' in name or '\0' in name:raise ValueError('快照路径不合法。')
    path=PurePosixPath(name)
    if path.is_absolute() or any(p in {'','..','.'} for p in name.split('/')):raise ValueError('快照路径越界。')
    return path.as_posix()


def core_tool_assets(db):
    """Relative file versions remain valid when a verified library is staged elsewhere."""
    if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='core_tool_jobs'").fetchone():
        return {}
    required={}
    for row in db.execute("SELECT id,data FROM core_tool_jobs WHERE state IN ('COMPLETED','FAILED','CANCELLED')"):
        value=json.loads(row[1]);identity=row[0]
        try:uuid.UUID(identity)
        except (ValueError,TypeError,AttributeError):raise ValueError('工具成果运行身份无效。') from None
        if value.get('id')!=identity:raise ValueError('工具成果记录身份不一致。')
        for artifact in [*(value.get('artifacts') or []), *(value.get('logs') or [])]:
            name=safe_name(artifact.get('relative_path'))
            if not name.startswith('results/'):raise ValueError('工具成果未保存在资料库成果目录。')
            size=artifact.get('bytes');fingerprint=artifact.get('sha256')
            if (type(size) is not int or not 0<=size<=ORDINARY_FILE_LIMIT or
                    not isinstance(fingerprint,str) or not re.fullmatch('[a-f0-9]{64}',fingerprint)):
                raise ValueError('工具成果版本不支持。')
            expected={'bytes':size,'sha256':fingerprint}
            if name in required and required[name]!=expected:raise ValueError('工具成果文件有冲突版本。')
            required[name]=expected
    return required


def location_fence(base,data,pointer=None):
    """Under the OS owner lock, reconcile a switch intent without replaying work."""
    data=Path(data);marker=data/'retired-target.json'
    if not marker.exists():return
    value=json.loads(workspace.plain(marker,data).read_text(encoding='utf-8'))
    pointer=Path(pointer or Path(base)/'build/workdesk-data-location.json')
    observed=sha256(pointer.read_bytes()).hexdigest() if pointer.exists() else None
    if observed==value['pointer_before_sha256'] and value['state']=='INTENT':
        # No configuration switch occurred; retain the aborted evidence and old data.
        uuid.UUID(value['restore_id']);suffix=''
        if value.get('activation_id'):
            uuid.UUID(value['activation_id']);suffix='-'+value['activation_id']
        destination=data/('aborted-switch-'+value['restore_id']+suffix+'.json')
        if destination.exists():raise ValueError('切换核对记录冲突，保留未知。')
        marker.replace(destination);return
    raise ValueError('此旧台账已转交或切换回执待核对；不重新启动旧执行所有者。')


class Persistence:
    def __init__(self,service):
        self.s=service;self.store=service.store;self.c=service.collaboration
        self.pointer=(service.locations.data/'synthetic-data-location.json') if service.engine else service.locations.data_pointer

    @property
    def restore_root(self):
        return self.s.locations.data.parent/'synthetic-restores' if self.s.engine else self.s.locations.restore_root

    def handlers(self):return {'backup.create':self.backup,'backup.restore':self.restore,
        'backup.activate':self.activate,'project.relocate.prepare':self.relocate_prepare,
        'project.relocate.commit':self.relocate_commit}

    @staticmethod
    def coordination_idle(db):
        if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='core_meta'").fetchone():
            return
        row = db.execute("""SELECT 1 FROM core_meta m, json_each(m.value,'$.nodes') n
            WHERE m.key LIKE 'coordination/1/%' AND
            json_extract(n.value,'$.state') IN ('DISPATCHING','RUNNING','UNKNOWN','STOP_REQUESTED','RECONCILE') LIMIT 1""").fetchone()
        if row:
            raise ValueError('项目成员仍在途或结果待核对，请先回到原项目核对，再备份或恢复。')

    @classmethod
    def pause_restored_coordination(cls,db):
        cls.coordination_idle(db)
        if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='core_meta'").fetchone():
            return
        for key, raw in db.execute("SELECT key,value FROM core_meta WHERE key LIKE 'coordination/1/%' AND json_extract(value,'$.state')='ACTIVE'").fetchall():
            plan=json.loads(raw)
            plan.update(state='PAUSED', revision=plan['revision']+1, updated=time.time())
            plan['decisions']=[*(plan.get('decisions') or []), {'kind':'restore.pause','reason':'已暂存恢复，核对项目、成员与预算后可继续。'}]
            revision_key='coordination_history/1/'+plan['project_id']+'/'+format(plan['revision'],'012d')
            db.execute('INSERT INTO core_meta VALUES(?,?)',(revision_key,canonical(plan)))
            db.execute('UPDATE core_meta SET value=? WHERE key=?',(canonical(plan),key))

    def idle(self,db,*,selecting_codex=False,allow_queue_cancellations=False):
        self.coordination_idle(db)
        # The pending login itself has to commit the selected home. Backup,
        # restore, relocation and unrelated credential changes still wait.
        if not selecting_codex and self.s.account_setup.active():raise ValueError('账号登录仍在等待，请先完成或取消后再备份或恢复。')
        resources=getattr(self.s,'resources',None)
        if resources and resources.active():raise ValueError('额度查询仍在途，请等待结束再切换凭据、备份或恢复。')
        controls=getattr(self.s,'native_controls',None)
        if controls and controls.active():raise ValueError('原生控制操作在途，先核对回执再切换账号或资料位置。')
        features=getattr(self.s,'ui_features',None)
        if features and features.chats.api.active():raise ValueError('API聊天仍在途，请先停止或等待结束，再切换凭据或保存位置。')
        if any(w['thread'].is_alive() for w in self.s.workers.values()):raise ValueError('仍有专属执行线程，先停止并核对，再快照/恢复/移动。')
        if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='core_partner_objects'").fetchone():
            terminal=('COMPLETED','FAILED','FAILED_NO_SEND','CANCELLED','STOPPED_RUNTIME')
            if db.execute("SELECT 1 FROM core_partner_objects WHERE kind IN ('run','operation') AND json_extract(data,'$.state') NOT IN ("+','.join('?' for _ in terminal)+') LIMIT 1',terminal).fetchone():
                raise ValueError('伙伴安装、登录或运行仍在途或结果未知；先核对原操作，再备份、恢复或切换资料。')
        if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='core_tool_jobs'").fetchone():
            blocked=('QUEUED','RUNNING','STOP_REQUESTED','ORPHANED_UNKNOWN','SEND_UNKNOWN','STOP_UNKNOWN','PAUSED')
            if db.execute('SELECT 1 FROM core_tool_jobs WHERE state IN ('+','.join('?' for _ in blocked)+') LIMIT 1',blocked).fetchone():
                raise ValueError('本地工具仍在途、暂停或状态待核对，先处理原运行再备份或恢复。')
        # An install can acknowledge a queue cancellation only when both core receipts
        # prove no process was admitted. All other callers retain the ordinary idle gate.
        pending=[]
        latest="started=(SELECT MAX(started) FROM attempts WHERE task_id=a.task_id)"
        rows=db.execute("SELECT id,task_id,state,owner,started FROM attempts a WHERE state IN ("+
                        ','.join('?' for _ in ACTIVE|UNKNOWN)+") AND "+latest,tuple(ACTIVE|UNKNOWN)).fetchall()
        for identity,task_id,state,owner,started in rows:
            if allow_queue_cancellations and state in UNKNOWN and self.s.operations.is_current(db,task_id):
                from .partner_task import queued_cancellation
                if queued_cancellation(db,self.store.task(task_id,db),self.store.attempt(identity,db)):
                    pending.append({'task_id':task_id,'attempt_id':identity,'owner':owner})
                    continue
            when=time.strftime('%m 月 %d 日 %H:%M',time.localtime(started))
            problem='运行结果待核对' if state in UNKNOWN else '工作还未结束'
            raise ValueError(f'{when} 的{problem}（任务 {task_id[:8]}）。请在「运行与恢复」核对原记录，再重新检查。')
        # Nonterminal native runs have already been checked above. Only unmatched request
        # receipts need the full accounting view. Do not fetch every prompt to test idleness.
        if db.execute("SELECT 1 FROM requests WHERE state='UNKNOWN' LIMIT 1").fetchone() and self.store.usage(db=db)['unknown_requests']:
            raise ValueError('有模型请求的回执待核对，请在运行与恢复中核对后重新检查。')
        resolved={item['attempt_id'] for item in pending}
        exits=db.execute("""SELECT id,task_id,json_extract(reconciliation,'$.known_local_scopes_exited'),
            json_extract(result,'$.known_tools_exited'),json_extract(result,'$.owned_job.active_processes')
            FROM attempts a WHERE """+latest)
        for identity,task_id,confirmed,tools,active in exits:
            if identity not in resolved and not (confirmed or tools and active==0):
                raise ValueError(f'任务 {task_id[:8]} 已结束，但本地进程退出状态待核对。请在运行与恢复中核对后重新检查。')
        return pending

    def secret_values(self):
        values={v.reveal_for_provider().encode() for v in self.s.profiles.credentials().values()}
        with self.store.read() as db:references=self.s.resources.references(db)
        for c in references:
            if c['provider']=='codex':continue
            try:credentials=self.s.resources.context(c).credentials()
            except (ValueError,OSError):continue
            values.update(v.reveal_for_provider().encode() for v in credentials.values())
        return list(values)

    def files(self,db,*,versions=None):
        names=set()
        # Project only file references. A managed cursor returns a whole result over the bridge.
        for identity,inputs,prior,outputs in db.execute(
                "SELECT id,json_extract(spec,'$.materials'),json_extract(spec,'$.integration_base'),"
                "json_extract(spec,'$.writable') FROM tasks"):
            base='tasks/'+identity+'/'
            materials=json.loads(inputs)
            for name in materials:names.add(base+'input/'+workspace.relative(name))
            for name in json.loads(prior or '{}'):names.add(base+'integration-base/'+workspace.relative(name))
            work=self.s.locations.data/base/'worktree'
            for name in set(materials)|set(json.loads(outputs)):
                if workspace.io_path(work/name).exists():names.add(base+'worktree/'+workspace.relative(name))
        for identity,task,manifest,images in db.execute(
                "SELECT id,task_id,json_extract(result,'$.manifest'),json_extract(result,'$.prepared_pdf_images') FROM attempts"):
            base='tasks/'+task+'/attempts/'+identity+'/'
            if (self.s.locations.data/base/'result.json').is_file():names.add(base+'result.json')
            for name in json.loads(manifest or '{}'):names.add(base+'files/'+workspace.relative(name))
            for image in json.loads(images or '[]'):names.add(base+'prepared-files/'+workspace.relative(image['file']))
        from .library_assets import required_assets
        names.update(required_assets(db,asset_root=self.s.locations.data))
        names.update(core_tool_assets(db))
        implementations=set()
        for (revision,) in db.execute("SELECT DISTINCT json_extract(payload,'$.implementation_revision') FROM events WHERE kind='execution_reserved'"):
            if revision:implementations.add(revision)
        implementations.add(self.s.implementation)
        if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='core_partner_objects'").fetchone():
            for (revision,) in db.execute("SELECT DISTINCT json_extract(data,'$.implementation_revision') FROM core_partner_objects WHERE kind='run'"):
                if revision:implementations.add(revision)
        if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='core_tool_jobs'").fetchone():
            unversioned=False
            for (revision,) in db.execute("SELECT DISTINCT json_extract(data,'$.implementation_revision') FROM core_tool_jobs"):
                if revision:implementations.add(revision)
                else:unversioned=True
            if unversioned:
                # Early internal development probes predate the version field.
                # Preserve their existing candidates instead of inventing provenance.
                for folder in (self.s.locations.data/'implementations').iterdir():
                    if folder.is_dir() and workspace.io_path(folder/'manifest.json').is_file():implementations.add(folder.name)
        for revision in implementations:
            if not isinstance(revision,str) or not re.fullmatch('[a-f0-9]{64}',revision):raise ValueError('实现引用不是合法冻结指纹。')
            base='implementations/'+revision+'/'
            path=workspace.io_path(workspace.plain(self.s.locations.data/base/'manifest.json',self.s.locations.data))
            if path.stat().st_size>ORDINARY_FILE_LIMIT:raise ValueError('实现清单超过 64 MiB 普通文件上限。')
            manifest=json.loads(path.read_text(encoding='utf-8'))
            names.add(base+'manifest.json')
            for name,expected in manifest.items():
                relative=base+safe_name(name)
                if versions is not None:versions[relative]={'sha256':expected}
                names.add(relative)
        for path in (self.s.locations.data/'integration-journals').glob('*.json'):
            workspace.plain(path,self.s.locations.data)
            if path.stat().st_size>ORDINARY_FILE_LIMIT:raise ValueError('整合日志超过 64 MiB 普通文件上限。')
            names.add(path.relative_to(self.s.locations.data).as_posix())
            journal=json.loads(path.read_text(encoding='utf-8'))
            for name,expected in self.displaced_files(journal).items():
                if versions is not None:versions[name]=expected
                names.add(name)
        return sorted(names)

    def _capacity(self,db,versions=None):
        # The owner's page count includes committed WAL pages and excludes obsolete WAL frames.
        try:
            pages=db.execute('PRAGMA page_count').fetchone()[0]
            size=db.execute('PRAGMA page_size').fetchone()[0]
            if type(pages) is not int or type(size) is not int or pages<=0 or size<=0:raise ValueError
        except (TypeError,IndexError,ValueError,sqlite3.Error) as exc:
            raise ValueError('无法核对资料库页数或页大小，未开始备份。') from exc
        total=database_bytes=pages*size
        if total>MAX_TOTAL:raise ValueError('资料库已超过 2 GiB 备份总量上限。')
        required=snapshot_disk_bytes('tasks.sqlite3',database_bytes)
        names=self.files(db,versions=versions)
        check_file_count(['tasks.sqlite3',*names])
        data=self.s.locations.data
        # Only cache directories for this metadata pass. Recheck the entire path
        # independently before reading each file during backup and verification.
        checked=set()
        for name in names:
            path=data/safe_name(name)
            if path.parent not in checked:
                workspace.plain(path.parent,data)
                checked.add(path.parent)
            try:info=workspace.io_path(path).lstat()
            except OSError as exc:raise ValueError('备份材料缺失或无法读取，未开始备份。') from exc
            if not stat.S_ISREG(info.st_mode) or info.st_nlink!=1 or getattr(info,'st_file_attributes',0)&0x400:
                raise ValueError('备份材料必须是普通文件，不支持链接或重解析点。')
            size=info.st_size
            if size>ORDINARY_FILE_LIMIT:raise ValueError(f'普通文件超过 64 MiB 备份上限，文件为 {name}。')
            total+=size
            required+=snapshot_disk_bytes(name,size)
            if total>MAX_TOTAL:raise ValueError('资料库和文件合计超过 2 GiB 备份总量上限。')
        free=check_space(data,required)
        return {'database_bytes':database_bytes,'total_bytes':total,'file_count':len(names)+1,
                'required_bytes':required,'free_bytes':free},names

    def check_capacity(self,db):
        """Estimate the next snapshot without creating a database copy or a backup record."""
        try:return self._capacity(db)[0]
        except OSError as exc:raise ValueError('无法核对备份材料的大小或可用磁盘空间。') from exc

    @staticmethod
    def displaced_files(journal):
        result={}
        for entry in journal.get('displaced_versions',[]):
            name=safe_name(entry['saved_relative'])
            if not name.startswith('integration-journals/'+journal['id']+'/'):raise ValueError('整合证据路径越界。')
            result[name]={'sha256':entry['observed_sha256'],'bytes':entry['bytes']}
        return result

    def backup(self,db,p):
        sync=p.get('reconcile_cancelled') is True
        pending=self.idle(db,allow_queue_cancellations=sync)
        identity=uid();root=self.s.locations.data/'backups'/identity
        deadline=time.monotonic()+BACKUP_SECONDS
        def progress(*unused):
            if time.monotonic()>=deadline:raise TimeoutError('本地备份等待/复制超过时限，保留失败记录，未切换数据。')
        versions={}
        _,names=self._capacity(db,versions)
        progress()
        workspace.plain(root,self.s.locations.data,missing=True);root.mkdir(parents=True)
        state=root/'state';state.mkdir();manifest={};total=0;secrets=self.secret_values()
        try:
            if self.store.managed:
                from .bridge import call
                call('db.backup',{'target':str(state/'tasks.sqlite3')})
            else:
                source=sqlite3.connect(self.store.path,timeout=.05);target=sqlite3.connect(state/'tasks.sqlite3')
                try:source.backup(target,pages=256,sleep=.01,progress=progress)
                finally:source.close();target.close()
            for name in ['tasks.sqlite3',*names]:
                progress()
                ledger=name=='tasks.sqlite3'
                source=state/name if ledger else workspace.plain(self.s.locations.data/name,self.s.locations.data)
                manifest[name]=snapshot_file(source,limit=min(snapshot_file_limit(name),MAX_TOTAL-total),
                    target=None if ledger else state/name,secrets=secrets,progress=progress,expected=versions.get(name),
                    mismatch='备份文件版本不一致，或超过 64 MiB 普通文件、2 GiB 总量上限。')
                total+=manifest[name]['bytes']
            with closing(sqlite3.connect(state/'tasks.sqlite3')) as connection:
                if connection.execute('PRAGMA integrity_check').fetchone()[0]!='ok':raise ValueError('快照数据库完整性检查失败。')
                self.cross_check(connection,manifest,asset_root=state)
            # Detect edits during the copy; this is a verified application
            # snapshot, not an OS-wide atomic filesystem snapshot.
            for name,item in manifest.items():
                if name=='tasks.sqlite3':continue
                progress();source=workspace.io_path(workspace.plain(self.s.locations.data/name,self.s.locations.data))
                snapshot_file(source,limit=item['bytes'],expected=item,progress=progress,
                              mismatch='备份期间本地文件发生改变；未发布快照。')
            progress()
            value={'id':identity,'schema':1,'created':time.time(),'store_id':db.execute("SELECT value FROM meta WHERE key='store_id'").fetchone()[0],
                   'files':manifest,'total_bytes':total,'credential_files_included':False,'provider_native_homes_included':False,
                   'dependencies':'existing Python/Node/SDK and same-machine credential references; no runtime installers or auth copied',
                   'snapshot_point':'committed ledger plus per-file hashes; declared input/output versions cross-checked; not an OS-wide atomic snapshot','usage':self.store.usage(db=db)}
            value['manifest_hash']=digest(value);write_manifest(root,value)
            if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='core_partner_objects'").fetchone():
                release_ids=set()
                for (release,) in db.execute("SELECT DISTINCT json_extract(data,'$.release_id') FROM core_partner_objects WHERE kind IN ('connection','run')"):
                    if release:release_ids.add(release)
                reference={'id':identity,'state':'PROTECTED','release_ids':sorted(release_ids),
                           'backup_root':str(root),'manifest_hash':value['manifest_hash'],'revision':1,'updated':time.time()}
                db.execute("INSERT INTO core_partner_objects VALUES(?,?,?,?,?)",('recovery',identity,1,canonical(reference),reference['updated']))
            # The snapshot retains the original observation. Reconcile only after a
            # verified copy exists and under the same transaction as the backup receipt.
            for item in pending:
                if self.s._reconcile(db,item).get('recovered_state')!='CANCELLED':
                    raise ValueError('原工作取消回执已变化，未切换程序。请重新核对状态。')
            self.c.put(db,'backup',{'id':identity,'root':str(root),'manifest_hash':value['manifest_hash'],'created':value['created'],'state':'READY'})
            return {'backup_id':identity,'root':str(root),'manifest_hash':value['manifest_hash'],'bytes':total,'state':'READY','no_dispatch':True}
        except Exception as exc:
            discard_unpublished(state,{'tasks.sqlite3',*manifest})
            atomic_json(root/'FAILED.json',{'state':'FAILED','error':type(exc).__name__+': '+str(exc),'no_activation':True});raise

    @classmethod
    def cross_check(cls,db,manifest,*,asset_root):
        for row in db.execute("SELECT data FROM collaboration WHERE kind='integration'"):
            for name,expected in cls.displaced_files(json.loads(row[0])).items():
                if manifest.get(name)!=expected:raise ValueError('快照缺少整合保留版本证据或版本不符。')
        from .library_assets import required_assets
        for name,expected in required_assets(db,asset_root=asset_root).items():
            if name not in manifest or any(manifest[name].get(k)!=v for k,v in expected.items()):raise ValueError('快照缺少成果或能力文件的准确版本。')
        for name,expected in core_tool_assets(db).items():
            if manifest.get(name)!=expected:raise ValueError('快照缺少Go工具成果或版本不一致。')
        required={}
        for row in db.execute('SELECT id,spec FROM tasks'):
            spec=json.loads(row[1]);prefix='tasks/'+row[0]+'/'
            for name,item in spec['materials'].items():required[prefix+'input/'+name]=item
            for name,item in spec.get('integration_base',{}).items():required[prefix+'integration-base/'+name]=item
        for identity,task,files,images in db.execute("SELECT id,task_id,json_extract(result,'$.manifest'),"
                                                    "json_extract(result,'$.prepared_pdf_images') FROM attempts WHERE result IS NOT NULL"):
            base='tasks/'+task+'/attempts/'+identity+'/'
            for name,item in json.loads(files or '{}').items():required[base+'files/'+name]=item
            for image in json.loads(images or '[]'):
                name=workspace.relative(image['file'])
                required[base+'prepared-files/'+name]={k:image[k] for k in ('bytes','sha256')}
        if any(manifest.get(name)!=item for name,item in required.items()):raise ValueError('备份文件与台账记录的准确材料/结果版本不一致，拒绝发布。')

    @staticmethod
    def _manifest(root,expected):
        root=Path(root).absolute();workspace.plain(root,root)
        path=workspace.io_path(workspace.plain(root/'manifest.json',root))
        size=path.stat().st_size
        if size>MANIFEST_LIMIT:raise ValueError('快照清单超过 64 MiB 上限。')
        with path.open('rb') as stream:
            raw=stream.read(size+1)
        if len(raw)!=size:raise ValueError('读取期间快照清单已变化。')
        value=json.loads(raw.decode('utf-8'))
        del raw
        identity=value.get('manifest_hash');body={k:v for k,v in value.items() if k!='manifest_hash'}
        if value.get('schema')!=1 or digest(body)!=identity or expected and expected!=identity:raise ValueError('快照格式/清单指纹不匹配。')
        files=value.get('files')
        if not isinstance(files,dict) or 'tasks.sqlite3' not in files:raise ValueError('快照文件清单不支持。')
        check_file_count(files)
        total=0
        for name,item in files.items():
            safe_name(name)
            if name!='tasks.sqlite3' and not name.startswith(('tasks/','implementations/','integration-journals/','capabilities/','results/')):raise ValueError('快照文件不在状态允许范围。')
            if any(p.lower() in {'.env','auth.json','credentials.json','backend.json','home'} for p in PurePosixPath(name).parts):raise ValueError('快照包含凭据或运行时home，拒绝导入。')
            if (not isinstance(item,dict) or type(item.get('bytes')) is not int or not 0<=item['bytes']<=snapshot_file_limit(name)
                    or not isinstance(item.get('sha256'),str) or not re.fullmatch('[a-f0-9]{64}',item['sha256'])):
                raise ValueError('快照文件大小或哈希不符。')
            total+=item['bytes']
            if total>MAX_TOTAL:raise ValueError('快照超过 2 GiB 总量上限。')
        if value.get('total_bytes',total)!=total:raise ValueError('快照总量与文件清单不符。')
        return value

    def _verify_files(self,root,package,*,target=None,copied=None):
        state=Path(root).absolute()/'state'
        workspace.plain(state,state.parent)
        files=package['files'];secrets=self.secret_values()
        for name in ['tasks.sqlite3',*(n for n in files if n!='tasks.sqlite3')]:
            item=files[name]
            path=workspace.io_path(workspace.plain(state/name,state))
            if not path.is_file() or path.stat().st_size!=item['bytes']:raise ValueError('快照文件大小不符。')
            snapshot_file(path,limit=item['bytes'],secrets=secrets,expected=item,
                          target=None if target is None else target/name)
            if copied is not None:copied.append(name)
        # When restoring, verify the bytes staged by this pass, never a reopened mutable source.
        checked=target if target is not None else state
        with closing(sqlite3.connect('file:'+quote(str(workspace.io_path(checked/'tasks.sqlite3')))+'?mode=ro',uri=True)) as source:
            if source.execute('PRAGMA integrity_check').fetchone()[0]!='ok':raise ValueError('快照数据库损坏。')
            versions={'1','2','3'} if self.store.managed else {'1'}
            if source.execute("SELECT value FROM meta WHERE key='schema'").fetchone()[0] not in versions:raise ValueError('不支持的快照数据库版本。')
            if source.execute("SELECT 1 FROM sqlite_master WHERE type IN ('trigger','view') OR upper(sql) LIKE 'CREATE VIRTUAL TABLE%' LIMIT 1").fetchone():raise ValueError('状态快照不能包含触发器、视图或虚拟表。')
            for table,columns in [('tasks',['id','project_id']),('attempts',['id','task_id']),('projects',['id'])]:
                for row in source.execute('SELECT '+','.join(columns)+' FROM '+table):
                    for identity in row:
                        try:uuid.UUID(identity)
                        except (ValueError,TypeError,AttributeError):raise ValueError('快照含非法任务/目录身份。') from None
            self.cross_check(source,files,asset_root=checked)
        for name in files:
            if name.startswith('integration-journals/') and name.endswith('.json'):
                journal=json.loads(workspace.io_path(checked/name).read_text(encoding='utf-8'))
                for evidence,expected in self.displaced_files(journal).items():
                    if files.get(evidence)!=expected:raise ValueError('快照整合日志缺少保留版本字节。')

    def validate_package(self,root,expected=None):
        package=self._manifest(root,expected)
        self._verify_files(root,package)
        return package

    def restore(self,db,p):
        self.idle(db)
        if p.get('backup_id'):
            backup=self.c.get(db,'backup',p['backup_id']);root=Path(backup['root']);expected=backup['manifest_hash']
        else:root=Path(p.get('source',''));expected=p.get('manifest_hash')
        if not expected:raise ValueError('恢复需要明确备份清单指纹。')
        package=self._manifest(root,expected)
        known=db.execute("SELECT data FROM collaboration WHERE kind='backup' AND json_extract(data,'$.manifest_hash')=?",(expected,)).fetchone()
        if not known or json.loads(known[0])['id']!=package['id']:raise ValueError('只能导入当前台账已登记且指纹匹配的本机备份副本。')
        store_id=db.execute("SELECT value FROM meta WHERE key='store_id'").fetchone()[0]
        if package['store_id']!=store_id:raise ValueError('当前只恢复同一台账身份的阶段快照，不能混入另一套预算历史。')
        restore_root=self.restore_root
        check_space(restore_root,sum(snapshot_disk_bytes(n,item['bytes']) for n,item in package['files'].items()))
        identity=uid();target=restore_root/identity;target.mkdir(parents=True,exist_ok=False)
        copied=[]
        try:self._verify_files(root,package,target=target,copied=copied)
        except Exception:
            discard_unpublished(target,copied)
            raise
        restored=Store(target,offline=True)
        with restored.write() as connection:
            self.c.put(connection,'backup',{'id':package['id'],'root':str(root),'manifest_hash':package['manifest_hash'],'created':package['created'],'state':'READY'})
            from .library_assets import rebind_catalog
            rebind_catalog(connection,target)
            self.pause_restored_coordination(connection)
            connection.execute("""UPDATE collaboration SET data=json_set(data,'$.state','PAUSED',
                '$.reason','从备份恢复，请核对范围后手动继续。','$.revision',json_extract(data,'$.revision')+1)
                WHERE kind='tool_schedule' AND json_extract(data,'$.state')='ACTIVE'""")
            for kind in ('goal_job','scheduled_job','ui_schedule','cooperative_job'):
                for saved in self.c.all(connection,kind):
                    if saved['state'] in {'RUNNING','ACTIVE'}:saved.update(state='PAUSED',reason='从备份恢复，核对后手动继续。',revision=uid());self.c.put(connection,kind,saved)
            for plan in self.c.all(connection,'partner_plan'):
                if plan.get('state')=='ACTIVE':
                    plan.update(state='PROPOSED',trigger='从备份恢复，定时授权已失效。',revision=uid())
                    self.c.put(connection,'partner_plan',plan)
            self.s.work_flows.pause_active(connection, '从备份恢复，核对责任后再明确启动', 'restore_paused')
            connection.execute('UPDATE tasks SET grant=NULL')
            connection.execute("UPDATE tasks SET state='PAUSED' WHERE state NOT IN ('CANCELLED','HANDED_OFF')")
            for row in connection.execute("SELECT id,data FROM collaboration WHERE kind IN ('plan','parallel')").fetchall():
                value=json.loads(row['data'])
                if 'queue_state' in value:value.update(queue_state='PAUSED',pause_reason='从快照恢复，须显式核对并确认范围。')
                else:value['state']='PAUSED'
                connection.execute('UPDATE collaboration SET data=? WHERE id=?',(canonical(value),row['id']))
            attempts=[r[0] for r in connection.execute('SELECT id FROM attempts')]
            restored.event(None,None,'state_restored_without_dispatch',{'restore_id':identity,'backup_id':package['id'],'grants_revoked':True},connection)
            connection.execute("UPDATE approvals SET state='CANCELLED' WHERE state='PENDING'")
            connection.execute("UPDATE native_requests SET state='CANCELLED' WHERE state IN ('PENDING','READY','REPLY_INTENT')")
            for row in connection.execute("SELECT id,data FROM collaboration WHERE kind IN ('restore','relocation')").fetchall():
                previous=json.loads(row['data']);previous['state']='HISTORICAL_RESTORED'
                connection.execute('UPDATE collaboration SET data=? WHERE id=?',(canonical(previous),row['id']))
            self.c.put(connection,'restored_history',{'id':'restored-history:'+identity,'attempt_ids':attempts,'qwen_native_history':'NOT_IN_BACKUP','credential_reference':'existing same-machine profile'})
        value={'id':identity,'backup_id':package['id'],'target':str(target),'state':'STAGED','files':package['files'],
               'db_sha256':snapshot_file(restored.path,limit=MAX_TOTAL)['sha256'],'created':time.time(),'source_store_id':store_id,
               'grants_revoked':True,'no_dispatch':True,'activation_requires_current_budget_reconciliation':True}
        self.c.put(db,'restore',value);return {'restore_id':identity,'target':str(target),'state':'STAGED','no_dispatch':True,'grants_revoked':True}

    def budgets(self,db):
        values={('global','all'):self.store.usage(db=db)}
        for row in db.execute('SELECT id,spec FROM tasks'):
            values[('task',row['id'])]=self.store.usage(task=row['id'],db=db)
            campaign=json.loads(row['spec']).get('campaign')
            if campaign:values[('campaign',campaign)]=self.store.usage(campaign=campaign,db=db)
        for row in db.execute('SELECT DISTINCT chain_id FROM chain_members'):values[('chain',row[0])]=self.store.usage(chain=row[0],db=db)
        return values

    def activate(self,db,p):
        self.idle(db);restore=self.c.get(db,'restore',p.get('restore_id'))
        if restore['state']!='STAGED':raise ValueError('恢复阶段已处理，不重复切换。')
        target=Path(restore['target']);workspace.plain(target,target)
        expected_root=self.restore_root
        if target.parent.resolve()!=expected_root.resolve() or target.name!=restore['id']:raise ValueError('恢复目标不属于本应用的独立暂存目录。')
        with data_owner_lock(target):return self.activate_locked(db,p,restore,target)

    def activate_locked(self,db,p,restore,target):
        from .instance import validate_locations
        if not self.s.engine:validate_locations(self.s.locations.base,target,self.s.locations.user)
        if self.s.locations.data==target:raise ValueError('恢复目标已是当前数据目录。')
        preimage=target/'activation-original.sqlite3';journal=target/'activation-recovery.json'
        ledger=workspace.plain(target/'tasks.sqlite3',target)
        expected={'sha256':restore['db_sha256']}
        def recover_preimage():
            snapshot_file(workspace.plain(preimage,target),limit=MAX_TOTAL,target=ledger,expected=expected,
                          mismatch='恢复激活前镜像不匹配，保留待核对。')
        # Recover any SQLite hot journal before checking the application image.
        with closing(sqlite3.connect((target/'tasks.sqlite3').as_uri()+'?mode=rw',uri=True)) as connection:connection.execute('SELECT 1 FROM sqlite_master LIMIT 1').fetchone()
        if journal.exists() and preimage.exists():
            state=json.loads(journal.read_text(encoding='utf-8'))
            if state.get('state')=='TARGET_PREPARED' and state.get('source')==str(self.s.locations.data) and state.get('restore_id')==restore['id']:
                recover_preimage()
        saved=preimage.exists()
        if saved:
            snapshot_file(workspace.plain(preimage,target),limit=MAX_TOTAL,expected=expected,
                          mismatch='激活前镜像冲突，不覆盖历史。')
        else:
            check_space(target,ledger.stat().st_size)
        snapshot_file(ledger,limit=MAX_TOTAL,expected=expected,target=None if saved else preimage,
                      mismatch='暂存数据库在准备后变化，拒绝切换。')
        for name,item in restore['files'].items():
            if name=='tasks.sqlite3':continue
            path=workspace.io_path(workspace.plain(target/safe_name(name),target))
            snapshot_file(path,limit=ORDINARY_FILE_LIMIT,expected=item,mismatch='暂存文件已变化，拒绝切换。')
        activation={'state':'TARGET_PREPARED','source':str(self.s.locations.data),'restore_id':restore['id'],
                    'activation_id':self.s.command_identity,'before_db_sha256':restore['db_sha256'],'no_dispatch':True}
        atomic_json(journal,activation)
        restored=Store(target,offline=True);debts={}
        result={'restore_id':restore['id'],'state':'ACTIVATED','new_data':str(target),'retire_service':True,
                'budget_not_reset':True,'grants_revoked':True,'no_model_dispatch':True}
        with restored.write() as connection:
            from .api_credit import retain_balances
            retain_balances(db, connection)
            if connection.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='core_meta'").fetchone() and db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='core_meta'").fetchone():
                # Retain the latest observed use and limits when the active ledger
                # has advanced since this snapshot. Source records stay in its library.
                for key,value in db.execute("SELECT key,value FROM core_meta WHERE key LIKE 'dispatch_budget/1/%' OR key LIKE 'project_budget/1/%'"):
                    connection.execute('INSERT OR REPLACE INTO core_meta VALUES(?,?)',(key,value))
            # Bind surviving task identities before computing chain debt. Raw
            # attempts already present in the snapshot must count exactly once.
            for chain in self.c.all(db,'chain'):
                if chain.get('state')=='CLOSED' or not connection.execute('SELECT 1 FROM collaboration WHERE id=?',(chain['id'],)).fetchone():self.c.put(connection,'chain',chain)
            retained_bindings=[]
            for binding in db.execute('SELECT task_id,chain_id FROM chain_members'):
                task_id,chain_id=binding
                if not connection.execute('SELECT 1 FROM tasks WHERE id=?',(task_id,)).fetchone():continue
                previous=connection.execute('SELECT chain_id FROM chain_members WHERE task_id=?',(task_id,)).fetchone()
                if previous and previous[0]!=chain_id:raise ValueError('恢复任务的预算链归属冲突，拒绝切换，不解除当前限制。')
                if not connection.execute("SELECT 1 FROM collaboration WHERE kind='chain' AND id=?",(chain_id,)).fetchone():raise ValueError('当前预算链记录缺失，拒绝恢复解除限制。')
                connection.execute('INSERT OR IGNORE INTO chain_members VALUES(?,?)',(task_id,chain_id))
                retained_bindings.append({'task_id':task_id,'chain_id':chain_id})
            for (scope,identity),usage in self.budgets(db).items():
                args={scope:identity} if scope in {'task','chain','campaign'} else {}
                old=restored.usage(db=connection,**args);existing=connection.execute('SELECT data FROM usage_offsets WHERE scope=? AND id=?',(scope,identity)).fetchone()
                offset=json.loads(existing[0]) if existing else {}
                for key,value in usage.items():
                    if type(value) in (int,float) and key in old and value>old[key]:offset[key]=offset.get(key,0)+value-old[key]
                if offset:
                    connection.execute('INSERT INTO usage_offsets VALUES(?,?,?) ON CONFLICT(scope,id) DO UPDATE SET data=excluded.data',(scope,identity,canonical(offset)))
                    debts[scope+':'+identity]=offset
            for fence in self.c.all(db,'ownership'):self.c.put(connection,'ownership',fence)
            for backup in self.c.all(db,'backup'):self.c.put(connection,'backup',backup)
            for row in db.execute("SELECT key,value FROM meta WHERE key LIKE 'campaign_closed:%'"):
                connection.execute('INSERT OR REPLACE INTO meta VALUES(?,?)',tuple(row))
            restored.event(None,None,'restore_budget_high_water',{'restore_id':restore['id'],'offsets':debts,
                'retained_chain_bindings':retained_bindings,'account_charge':'UNKNOWN'},connection)
            restore.update(state='ACTIVATED',activated_at=time.time(),budget_offsets=debts);self.c.put(connection,'restore',restore)
            # Lost activation replies are reconciled by the same command UUID on the new instance.
            connection.execute('INSERT INTO commands VALUES(?,?,?,?,?)',(self.s.command_identity,'backup.activate',digest(p),canonical(result),time.time()))
        marker=self.s.locations.data/'retired-target.json'
        before=sha256(self.pointer.read_bytes()).hexdigest() if self.pointer.exists() else None
        try:
            atomic_json(marker,{'state':'INTENT','restore_id':restore['id'],'activation_id':self.s.command_identity,'target':str(target),'pointer_before_sha256':before,'at':time.time()})
            atomic_json(self.pointer,{'schema':1,'active_data':str(target),'restore_id':restore['id'],'previous_data':str(self.s.locations.data),'at':time.time()})
        except Exception:
            observed=json.loads(self.pointer.read_text(encoding='utf-8')) if self.pointer.exists() else {}
            if observed.get('active_data')==str(target):
                self.s.retiring=True
                raise ValueError('数据切换已落盘但回执异常；核对新实例，不重放原激活。') from None
            location_fence(self.s.locations.base,self.s.locations.data,self.pointer)
            recover_preimage()
            activation['state']='ROLLED_BACK_NO_SWITCH';atomic_json(journal,activation)
            raise
        self.s.retiring=True
        activation['state']='ACTIVATED';atomic_json(journal,activation)
        self.c.put(db,'restore',restore)
        db.execute("INSERT OR REPLACE INTO meta VALUES('retired_to',?)",(str(target),))
        return result

    def guard_resume(self,db,task,mode):
        if mode!='native' or task['spec']['provider']!='qwen':return
        latest=db.execute('SELECT id FROM attempts WHERE task_id=? ORDER BY started DESC LIMIT 1',(task['id'],)).fetchone()
        if latest and any(latest[0] in h['attempt_ids'] for h in self.c.all(db,'restored_history')):
            raise ValueError('备份未复制含认证风险的Qwen原生home；请核对后明确使用新上下文接续，不伪称原生恢复。')

    def relocation_manifest(self,db,project,root):
        names=set()
        for row in db.execute('SELECT spec FROM tasks WHERE project_id=?',(project,)):
            spec=json.loads(row[0]);names.update(spec.get('integration_base',spec['materials']));names.update(spec['writable'])
        return workspace.current_manifest(root,names),sorted(names)

    def relocate_prepare(self,db,p):
        self.idle(db);project=db.execute('SELECT * FROM projects WHERE id=?',(p.get('project_id'),)).fetchone()
        if not project:raise ValueError('项目不存在。')
        root=Path(project['root']);workspace.plain(root,root)
        manifest,paths=self.relocation_manifest(db,project['id'],root)
        if not paths:raise ValueError('项目没有可用于核对稳定身份的准确材料。')
        value={'id':uid(),'project_id':project['id'],'old_root':str(root),'manifest':manifest,'paths':paths,
               'created':time.time(),'state':'PREPARED','verified_scope':'selected task material/output paths only; other user files not read/copied'}
        value['preview_hash']=digest(value);self.c.put(db,'relocation',value)
        return {'relocation':value,'no_files_moved':True,'no_dispatch':True}

    def relocate_commit(self,db,p):
        self.idle(db);value=self.c.get(db,'relocation',p.get('relocation_id'))
        if value['state']!='PREPARED' or value['preview_hash']!=p.get('preview_hash'):raise ValueError('项目移动预览已变化/处理。')
        project=db.execute('SELECT * FROM projects WHERE id=?',(value['project_id'],)).fetchone()
        if project['root']!=value['old_root']:raise ValueError('项目操作路径已由另一动作更新。')
        root=Path(p.get('new_root','')).absolute();workspace.plain(root,root)
        if not root.is_dir() or workspace.current_manifest(root,value['paths'])!=value['manifest']:raise ValueError('新目录的准确材料/缺失状态不符，不更新项目身份。')
        if db.execute('SELECT 1 FROM projects WHERE root=? AND id!=?',(str(root),project['id'])).fetchone():raise ValueError('目标目录已属于另一项目。')
        db.execute('UPDATE projects SET root=? WHERE id=?',(str(root),project['id']))
        # Location changes never silently reuse a grant approved against a former location.
        db.execute('UPDATE tasks SET grant=NULL WHERE project_id=?',(project['id'],))
        value.update(state='RELOCATED',new_root=str(root),ended_at=time.time());self.c.put(db,'relocation',value)
        self.store.event(None,None,'project_relocated',value,db)
        return {'project_id':project['id'],'root':str(root),'identity_preserved':True,'old_evidence_rewritten':False,'no_files_moved':True,'grants_revoked':True}

    def catalog(self):
        with self.store.read() as db:
            return {'backups':self.c.all(db,'backup'),'restores':self.c.all(db,'restore'),'relocations':self.c.all(db,'relocation'),
              'current_data':str(self.s.locations.data),'program_base':str(self.s.locations.base),'no_dispatch':True,
              'storage':self.s.local_storage.catalog(),
              'format':{'protocol':1,'store':1,'snapshot':1},'credentials':'same-machine references; not included in ordinary snapshots',
              'dependencies':{'python':str(self.s.locations.python),'node':str(self.s.locations.node),'sdk_runtime':str(self.s.locations.runtime),
                              'codex_auth_ref':'existing dedicated subscription profile; do not copy auth.json'}}
