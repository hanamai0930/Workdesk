"""User-selected local MCP connections, separate from native provider capabilities.

Saving, enabling and reading never launch a process. Each explicit check/call is
one durable, finite operation; restart and transport failures never replay it.
"""
import json
import os
from pathlib import Path
import queue
import re
import subprocess
import sys
import threading
import time

from . import extension_access as access
from . import user_skills
from .partners.native_features import catalog as native_catalog
from .paths import clean_env
from .store import digest, uid


BUILTINS = {
    'builtin-github': ('GITHUB_READ','GitHub 连接','搜索公开仓库、读取文件与修订，私有仓库沿用伙伴自己的授权。'),
    'builtin-management': ('WORKSPACE_CONTROL','Workdesk 应用与管理','查询项目、聊天与资料，提交操作后在原对话核对。'),
}


def builtin_setting(db, identity):
    if identity not in BUILTINS:
        raise ValueError('未知的内置扩展。')
    row = db.execute("SELECT data FROM collaboration WHERE kind='extension_builtin' AND id=?", (identity,)).fetchone()
    return json.loads(row[0]) if row else {'id':identity,'enabled':True,'revision':'1','updated':0}


def builtin_entry(db, identity):
    kind,name,description = BUILTINS[identity]
    return {**builtin_setting(db,identity),'kind':kind,'name':name,'description':description,
            'source':'Workdesk','config':{'transport':'builtin'}}


def toggle_builtin(service, db, payload):
    if set(payload)!={'id','enabled','revision'} or not isinstance(payload['id'],str) or type(payload['enabled']) is not bool:
        raise ValueError('请核对要更改的内置扩展。')
    row = builtin_setting(db,payload['id'])
    if row['revision']!=payload['revision']:
        raise ValueError('配置已变化，请刷新后再操作。')
    row.update(enabled=payload['enabled'],revision=str(int(row['revision'])+1),updated=time.time())
    service.collaboration.put(db,'extension_builtin',row)
    return {'extension':builtin_entry(db,row['id']),'no_dispatch':True}


def github_history(db):
    """Return evidence for the details page only. Never copy a native repository's
    name, file, query, arguments or contents into this cross-project view."""
    from .usage_calls import _CALL_EVENTS
    schema = {r[0] for r in db.execute("""SELECT name FROM sqlite_master WHERE name IN
              ('core_partner_events','core_partner_objects','core_partner_events_call_facts')""")}
    if not {'core_partner_events','core_partner_objects'} <= schema:
        return []
    items = {}
    def record(identity, method, at, **evidence):
        key = (*identity,method)
        if key not in items or at > items[key]['at']:
            connection, revision, release = identity
            items[key] = dict(connection_id=connection, revision=str(revision), release=release,
                              method=method, at=at, **evidence)

    for at,raw,*identity in db.execute("""SELECT e.at,e.data,r.data->>'$.connection_id',
            r.data->>'$.connection_revision',r.data->>'$.release_id'
            FROM core_partner_objects r JOIN core_partner_events e ON e.run_id=r.id
            WHERE r.kind='run' AND r.data->>'$.github_mcp'=1 AND e.data->>'$.kind'='workspace_github_read'
              AND e.data->>'$.action'='file' ORDER BY e.at DESC LIMIT 80"""):
        event = json.loads(raw)
        record(identity,'public',at,**{k:event[k] for k in ('repository','path','sha','truncated','error') if k in event})

    # Use the existing tool-call index; avoid scanning transcripts on upgrades.
    if 'core_partner_events_call_facts' in schema:
        for at,sha,*identity in db.execute(f"""WITH native AS (
            SELECT run_id,at,data->>'$.native.params.item.result.structuredContent.sha' AS sha
            FROM core_partner_events INDEXED BY core_partner_events_call_facts
            WHERE {_CALL_EVENTS}
              AND coalesce(json_extract(data,'$.native.method'),NULL)='item/completed'
              AND coalesce(json_extract(data,'$.native.params.item.type'),NULL)='mcpToolCall'
              AND data->>'$.native.params.item.tool'='github.fetch_file'
              AND data->>'$.native.params.item.server'='codex_apps'
              AND data->>'$.native.params.item.status'='completed'
              AND data->>'$.native.params.item.error' IS NULL
              AND json_type(data,'$.native.params.item.result.structuredContent.content')='text'
            ORDER BY at DESC LIMIT 80)
            SELECT native.at,native.sha,r.data->>'$.connection_id',r.data->>'$.connection_revision',
                   r.data->>'$.release_id' FROM native JOIN core_partner_objects r ON r.id=native.run_id
            WHERE r.kind='run' AND r.data->>'$.partner_id'='codex'"""):
            if isinstance(sha,str) and re.fullmatch('[0-9a-f]{40}|[0-9a-f]{64}',sha):
                record(identity,'native',at)
    return list(items.values())


class Extensions:
    def __init__(self, service):
        self.s=service;self.c=service.collaboration;self.workers={}
        with service.store.write() as db:
            for run in self.c.all(db,'extension_run'):
                if run['state'] in {'QUEUED','RUNNING','STOP_REQUESTED'}:
                    run.update(state='UNKNOWN',error='服务重启；原调用未自动重发。',ended=time.time())
                    self.c.put(db,'extension_run',run)

    def handlers(self):
        return {'extension.save':self.save,'extension.enable':self.enable,
                'extension.restore':self.restore,'extension.authorize':self.authorize,'extension.run':self.prepare,'extension.stop':self.stop,'extension.remove':self.remove}

    @staticmethod
    def _display_sources(db, records):
        # Attach saved names only. A task prompt is not a conversation title.
        from .usage_report import USAGE_CHAT_JOINS, USAGE_CHAT_TITLE
        ids = list({r['task_id'] for r in records if r.get('task_id')})
        names = {}
        for start in range(0, len(ids), 250):
            batch = ids[start:start+250]
            rows = db.execute(f"""
                SELECT t.id, p.name, {USAGE_CHAT_TITLE}
                FROM tasks t
                LEFT JOIN work_items i ON i.id=json_extract(t.spec,'$.cooperative.item_id')
                LEFT JOIN collaboration room ON room.kind='discussion_room'
                    AND room.id=json_extract(t.spec,'$.cooperative.room_id')
                {USAGE_CHAT_JOINS}
                WHERE t.id IN ({','.join('?' for _ in batch)})""", batch)
            for identity, project, chat in rows:
                names[identity] = {'project_name': project, 'chat_title': chat}
        return names

    def catalog(self, run_id=None, task_id=None, *, history=False, include_user_skills=False, include_github=False):
        with self.s.store.read() as db:
            if run_id:
                return {'run':self.c.get(db,'extension_run',run_id)}
            if task_id:
                rows=db.execute("SELECT data FROM collaboration WHERE kind='extension_run' AND json_extract(data,'$.task_id')=? ORDER BY updated DESC,rowid DESC",(task_id,))
                runs = [json.loads(row[0]) for row in rows]
                result = {'task_id':task_id,'runs':runs}
                if history:
                    result['display_sources'] = self._display_sources(db, runs)
                return result
            entries=self.c.all(db,'extension')
            runs=[json.loads(r[0]) for r in db.execute("SELECT data FROM collaboration WHERE kind='extension_run' ORDER BY updated DESC,rowid DESC LIMIT 40")]
            checked={e['id']:r['tools'] for e in entries if (r:=self.checked(db,e))}

            versions=[]
            for kind,owner in [('extension_version','extension_id'),('capability_version','capability_id')]:
                versions.extend({'owner':r[owner],'revision':r['revision'],'updated':r['updated']} for r in self.c.all(db,kind))
            contexts=access.contexts(db)
            capabilities=self.s.capabilities.catalog(db);scenes=self.s.scenes.catalog(db)
            sources = self._display_sources(db, runs + scenes['loads']) if history else {}
            from .workspace_collaboration import extension_entry
            github=builtin_entry(db,'builtin-github')
            if include_github:
                github['reads']=github_history(db)
            builtin=[github,extension_entry(self.s, db),builtin_entry(db,'builtin-management')]
        return {**({'user_skills':user_skills.scan()} if include_user_skills else {}),
                **({'display_sources':sources} if history else {}),'extensions':entries,'builtin_extensions':builtin,'checked_tools':checked,'versions':versions,'contexts':contexts,'runs':runs,'capabilities':capabilities,'scenes':scenes,'no_dispatch':True,
                'execution_path':'EXPLICIT_LOCAL_MCP_OPERATION',
                'task_auto_mount':'EXPLICIT_SCENE_SELECTION','credentials':'NOT_READ_OR_FORWARDED',
                'partner_releases':[{'release_id':key,**value} for key,value in native_catalog().items()],
                'native':[{'provider':p,'source':'官方工作端','management':'依已登记发行版的路由、传输和任务授权加载。'}
                          for p in sorted({r['partner_id'] for r in native_catalog().values()})]}

    @staticmethod
    def checked(db,entry):
        row=db.execute("""SELECT data FROM collaboration WHERE kind='extension_run'
            AND json_extract(data,'$.extension.id')=? AND json_extract(data,'$.extension.revision')=?
            AND json_extract(data,'$.extension.activation') IS ? AND json_extract(data,'$.state')='SUCCEEDED'
            AND json_extract(data,'$.operation')='check' ORDER BY updated DESC,rowid DESC LIMIT 1""",
            (entry['id'],entry['revision'],entry.get('activation'))).fetchone()
        return json.loads(row[0]) if row else None

    def version(self,db,entry):
        key='extension-version:'+entry['revision']
        if not db.execute("SELECT 1 FROM collaboration WHERE id=?", (key,)).fetchone():
            self.c.put(db,'extension_version',dict(entry,id=key,extension_id=entry['id']))

    def restore(self,db,p):
        current=self.c.get(db,'extension',p.get('id'))
        previous=self.c.get(db,'extension_version','extension-version:'+str(p.get('target_revision')))
        if current['id']!=previous['extension_id'] or current['revision']==previous['revision']:
            raise ValueError('请选择此服务的另一个历史版本。')
        # Restore the exact recorded files, never silently adopt changed dependencies.
        access.check_dependencies(self.s,db,previous)
        return self.save(db,{**previous,'id':current['id'],'revision':p.get('revision')})

    def save(self,db,p):
        from .capabilities import mcp_config
        config=mcp_config(p.get('config'))
        name=p.get('name');source=p.get('source')
        if not isinstance(name,str) or not re.fullmatch(r'[A-Za-z][A-Za-z0-9_-]{0,63}',name):
            raise ValueError('名称须以英文字母开头，只含字母、数字、下划线或连字符，最多64字符。')
        if not isinstance(source,str) or not source.strip() or len(source)>1000:raise ValueError('请填写扩展来源。')
        entries=self.c.all(db,'extension');identity=p.get('id') or 'extension:'+uid()
        if p.get('id'):
            old=self.c.get(db,'extension',identity)
            if p.get('revision')!=old['revision']:raise ValueError('MCP 配置版本已改变，请刷新。')
            self.version(db,old)
        if any(e['name']==name and e['id']!=identity for e in entries):raise ValueError('扩展名称已存在。')
        entry={'id':identity,'name':name,'source':source.strip(),'kind':'USER_MCP',
               'config':config,'revision':uid(),'dependencies':access.dependencies(config),
               'permissions':{'tool_calls_per_operation':1,'forwards_credentials':False,'requires_task_confirmation':True},
               'enabled':False,'updated':time.time()}
        bundle=p.get('bundle') or (old.get('bundle') if p.get('id') else None)
        if bundle:
            if not isinstance(bundle,dict) or set(bundle)!={'id','revision','server'}:
                raise ValueError('插件来源须指定标识、修订和服务名。')
            entry['bundle']=bundle
            access.check_dependencies(self.s,db,entry)
        self.version(db,entry)
        self.c.put(db,'extension',entry)
        return {'extension':entry,'no_dispatch':True,'configuration_change_disables':True}

    def remove(self,db,p):
        e=self.c.get(db,'extension',p.get('id'))
        if p.get('revision')!=e['revision']:raise ValueError('MCP 配置版本已改变，请刷新。')
        if any(r['extension']['id']==e['id'] and r['state'] in {'QUEUED','RUNNING','STOP_REQUESTED'} for r in self.c.all(db,'extension_run')):raise ValueError('此服务还有操作在途。')
        db.execute("DELETE FROM collaboration WHERE kind='extension' AND id=?",(e['id'],))
        return {'removed':e['id'],'history_preserved':True,'no_dispatch':True}

    def enable(self,db,p):
        e=self.c.get(db,'extension',p.get('id'))
        if type(p.get('enabled')) is not bool:raise ValueError('启停状态须为布尔值。')
        if p.get('revision')!=e['revision']:raise ValueError('扩展配置已改变，请刷新。')
        if p['enabled']!=e['enabled']:e['activation']=uid()
        e.update(enabled=p['enabled'],updated=time.time());self.c.put(db,'extension',e)
        return {'extension':e,'no_dispatch':True,'in_flight':'Existing operations retain their frozen configuration.'}

    def selection(self,db,p):
        e=self.c.get(db,'extension',p.get('id'))
        if not e['enabled']:raise ValueError('扩展已停用。')
        if p.get('revision')!=e['revision']:raise ValueError('扩展配置已改变，请刷新后重新确认。')
        operation=p.get('operation','check');tool=p.get('tool');arguments=p.get('arguments',{});definition=None
        if operation not in {'check','call'}:raise ValueError('未知扩展操作。')
        if operation=='call':
            if not isinstance(arguments,dict) or len(json.dumps(arguments).encode())>65536:raise ValueError('工具参数须为最多64KiB的JSON对象。')
            prior=self.checked(db,e)
            definition=next((t for t in (prior or {}).get('tools',[]) if t['name']==tool),None)
            if not definition:raise ValueError('请先检查当前版本，并选择已列出的准确工具名。')
        files=access.check_dependencies(self.s,db,e)
        if operation=='call' and prior.get('dependencies')!=files:
            raise ValueError('程序或脚本与已检查版本不符，请重新检查。')
        return e,operation,tool,arguments,files,definition

    def authorize(self,db,p):
        e,operation,tool,arguments,_,definition=self.selection(db,p)
        if operation!='call':raise ValueError('只可授权准确的工具调用。')
        row=access.authorize(self.s,db,e,{**p,'tool':tool,'arguments':arguments,'tool_definition_hash':digest(definition)})
        return {'authorization_id':row['id'],'authorization':row,'no_dispatch':True}

    def prepare(self,db,p):
        e,operation,tool,arguments,files,definition=self.selection(db,p)
        if db.execute("SELECT 1 FROM collaboration WHERE kind='extension_run' AND json_extract(data,'$.state') IN ('QUEUED','RUNNING','STOP_REQUESTED') LIMIT 1").fetchone():
            raise ValueError('仍有扩展操作在途，先停止或等待回收。')
        run={'id':'extension-run:'+uid(),'extension':e,'operation':operation,'tool':tool if operation=='call' else None,
             'arguments':arguments if operation=='call' else {},'state':'QUEUED','created':time.time(),
             'limits':{'seconds':15,'tool_calls':1 if operation=='call' else 0,'output_bytes':1048576,'model_requests':0},
             'material_recipient':e['name'],'no_automatic_retry':True}
        run.update(command_id=self.s.command_identity,dependencies=files,tool_definition=definition,
                   implementation_revision=self.s.implementation,process_instance=self.s.instance)
        if 'authorization_id' in p or any(k in p for k in access.SCOPE):
            if operation!='call':raise ValueError('任务授权仅适用于调用。')
            access.consume(self.s,db,e,p,run)
        self.c.put(db,'extension_run',run)
        return {'run_id':run['id'],'launch_extension':run['id'],'state':'QUEUED'}

    def stop(self,db,p):
        run=self.c.get(db,'extension_run',p.get('run_id'));worker=self.workers.get(run['id'])
        if run['state'] not in {'QUEUED','RUNNING','STOP_REQUESTED'}:return {'run_id':run['id'],'state':run['state']}
        if worker:worker['stop'].set()
        run.update(state='STOP_REQUESTED');self.c.put(db,'extension_run',run)
        return {'run_id':run['id'],'state':'STOP_REQUESTED','remote_side_effects':'UNKNOWN'}

    def active(self):return any(w['thread'].is_alive() for w in self.workers.values())

    def launch(self,identity):
        stop=threading.Event();thread=threading.Thread(target=self.run,args=(identity,stop),daemon=True)
        self.workers[identity]={'stop':stop,'thread':thread}
        try:thread.start()
        except RuntimeError:
            with self.s.store.write() as db:
                run=self.c.get(db,'extension_run',identity);run.update(state='FAILED_NO_START',ended=time.time())
                self.c.put(db,'extension_run',run)

    def close(self):
        for w in self.workers.values():w['stop'].set()
        for w in self.workers.values():w['thread'].join(timeout=3)

    def run(self,identity,stop):
        process=None;job=None;run=None;sent=False;tools=[];result=None;reader_thread=None
        try:
            with self.s.store.write() as db:
                run=self.c.get(db,'extension_run',identity)
                if run['state']=='STOP_REQUESTED' or stop.is_set():
                    stop.set()
                    raise InterruptedError('扩展操作已请求停止。')
                entry=self.c.get(db,'extension',run['extension']['id'])
                if not entry['enabled'] or entry['revision']!=run['extension']['revision'] or entry.get('activation')!=run['extension'].get('activation'):
                    raise ValueError('扩展准入已变化。')
                if access.check_dependencies(self.s,db,entry)!=run['dependencies']:
                    raise ValueError('MCP 依赖已变化。')
                if run.get('task_id'):access.check_scope(db,run)
                run.update(state='RUNNING',started=time.time())
                self.c.put(db,'extension_run',run)
            config=run['extension']['config'];deadline=time.monotonic()+15;messages=queue.Queue(maxsize=256)
            env=clean_env()
            # Proxy settings are not implicitly granted to third-party extensions.
            for key in list(env):
                if key.upper().endswith('_PROXY'):env.pop(key)
            if config.get('transport')=='http':
                argv=[sys.executable,'-I','-B','-X','utf8',str(Path(__file__).with_name('workers')/'mcp_http_proxy.py'),config['url']]
                cwd=self.s.locations.data
            else:argv=[config['command'],*config['args']];cwd=config['cwd']
            process=subprocess.Popen(argv,cwd=cwd,env=env,
                stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,
                creationflags=subprocess.CREATE_NO_WINDOW if os.name=='nt' else 0)
            from .adapters import owned
            job=owned(self.s.locations,process)
            def reader():
                total=0
                try:
                    while True:
                        line=process.stdout.readline(1048577)
                        if not line:break
                        total+=len(line)
                        if total>1048576:raise ValueError('扩展输出超过1MiB上限。')
                        messages.put_nowait(json.loads(line))
                except (ValueError,queue.Full):
                    try:messages.put_nowait({'_failure':'MCP输出不是有效JSON行，或超过限制。'})
                    except queue.Full:pass
                finally:
                    try:messages.put_nowait({'_closed':True})
                    except queue.Full:pass
            reader_thread=threading.Thread(target=reader,daemon=True);reader_thread.start()
            def send(value):
                if stop.is_set():raise InterruptedError('扩展操作已请求停止。')
                if time.monotonic()>=deadline:raise TimeoutError('扩展操作超过15秒。')
                failure=[]
                def write():
                    try:
                        process.stdin.write((json.dumps(value,ensure_ascii=False)+'\n').encode('utf-8'));process.stdin.flush()
                    except Exception as exc:failure.append(exc)
                writer=threading.Thread(target=write,daemon=True);writer.start()
                while writer.is_alive():
                    if stop.is_set():raise InterruptedError('扩展操作已请求停止。')
                    if time.monotonic()>=deadline:raise TimeoutError('扩展操作超过15秒。')
                    writer.join(timeout=.1)
                if failure:raise failure[0]
            def request(number,method,params):
                nonlocal sent
                if method=='tools/call':sent=True  # Partial writes are conservatively unknown too.
                send({'jsonrpc':'2.0','id':number,'method':method,'params':params})
                while True:
                    if stop.is_set():raise InterruptedError('扩展操作已请求停止。')
                    if time.monotonic()>=deadline:raise TimeoutError('扩展操作超过15秒。')
                    try:message=messages.get(timeout=.1)
                    except queue.Empty:continue
                    if not isinstance(message,dict):raise ValueError('MCP响应格式无效。')
                    if message.get('_failure') or message.get('_closed'):raise ValueError(message.get('_failure','扩展进程已退出。'))
                    if 'method' in message and 'id' in message:
                        send({'jsonrpc':'2.0','id':message['id'],'error':{'code':-32601,'message':'Workdesk does not grant server-initiated requests.'}})
                    if message.get('id')==number and 'method' not in message:
                        if 'error' in message:raise ValueError('MCP返回错误：'+json.dumps(message['error'],ensure_ascii=False)[:2000])
                        return message.get('result')
            initialized=request(1,'initialize',{'protocolVersion':'2024-11-05','capabilities':{},'clientInfo':{'name':'workdesk','version':'1'}})
            if not isinstance(initialized,dict) or not isinstance(initialized.get('protocolVersion'),str):raise ValueError('MCP初始化未返回协议版本。')
            send({'jsonrpc':'2.0','method':'notifications/initialized'})
            listing=request(2,'tools/list',{})
            if not isinstance(listing,dict) or not isinstance(listing.get('tools'),list):raise ValueError('工具列表无效。')
            tools=listing['tools'];cursors=set()
            while listing.get('nextCursor'):
                cursor=listing['nextCursor']
                if cursor in cursors or len(cursors)>=30:raise ValueError('工具目录分页循环或超过30页。')
                cursors.add(cursor);listing=request(10+len(cursors),'tools/list',{'cursor':cursor})
                if not isinstance(listing,dict) or not isinstance(listing.get('tools'),list):raise ValueError('工具目录分页无效。')
                tools+=listing['tools']
            if any(not isinstance(t,dict) or not isinstance(t.get('name'),str) for t in tools):raise ValueError('工具名无效。')
            if len({t['name'] for t in tools})!=len(tools):raise ValueError('MCP 返回重复的工具名。')
            if run['operation']=='call':
                if run.get('task_id'):
                    with self.s.store.read() as db:access.check_scope(db,run)
                    if time.time()>=run['authorization_expires_at']:raise ValueError('本次扩展授权已到期。')
                current=next((t for t in tools if t['name']==run['tool']),None)
                if current!=run['tool_definition']:raise ValueError('当前服务工具目录已变化，请重新检查并确认调用。')
                result=request(3,'tools/call',{'name':run['tool'],'arguments':run['arguments']})
                if not isinstance(result,dict):raise ValueError('工具返回格式无效。')
            state='TOOL_ERROR' if isinstance(result,dict) and result.get('isError') else 'SUCCEEDED';error=None
        except Exception as exc:
            state='UNKNOWN' if sent else 'STOPPED' if stop.is_set() else 'FAILED';error=str(exc)[:2000]
        finally:
            cleanup='NO_PROCESS_STARTED'
            try:
                if job:
                    closed=job.close();cleanup='OWNED_PROCESS_SCOPE_CLOSED' if closed.get('active_processes')==0 else 'UNKNOWN'
                elif process:
                    process.kill();cleanup='DIRECT_PROCESS_TERMINATED'
                if process:process.wait(timeout=2)
            except Exception:cleanup='UNKNOWN'
            if reader_thread:reader_thread.join(timeout=.2)
            if process:
                for stream in (process.stdin,process.stdout):
                    try:stream.close()
                    except OSError:pass
            if run:
                with self.s.store.write() as db:
                    run.update(state=state,error=error,tools=tools,result=result,ended=time.time(),
                               process_cleanup=cleanup,tool_request_sent=sent,remote_side_effects='UNKNOWN' if sent else 'NO_TOOL_CALL_SENT')
                    if cleanup=='UNKNOWN':run['state']='UNKNOWN'
                    self.c.put(db,'extension_run',run)
                    if run.get('task_id'):
                        self.s.store.event(run['task_id'],run['attempt_id'],'extension.finished',
                            {k:run[k] for k in ('id','authorization_id','command_id','state','process_cleanup','tool_request_sent')},db)
