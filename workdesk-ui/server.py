"""Loopback-only Workdesk UI. Opening/reopening never starts a model worker."""
from __future__ import annotations

import argparse
import base64
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import threading
import time
from urllib.parse import parse_qs, urlsplit
from urllib.request import urlopen
import webbrowser
BASE=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(BASE/'src'))
from researchos.workdesk.client import Client as BackendClient
from researchos.workdesk.paths import default_user_root
from researchos.workdesk.instance import configure_environment,load_profile
PROFILE=configure_environment(BASE)
from researchos.workdesk import desktop_preferences, workspace as work_files
from researchos.workdesk.setup_qwen import GUIDE as QWEN_SIGN_IN_GUIDE

from model import BASE, Workspace, READ_ERRORS
from desktop_window import launch_sized

HERE = Path(__file__).resolve().parent
STATIC = HERE / 'static'
DIST = HERE / 'dist'
APP_ID = 'workdesk-ui-02'
RUNTIME = default_user_root() / 'runtime' / 'ui'
SETUP_POST = {'api/v1/connection-setup/'+operation for operation in
              ('key', 'account-start', 'account-poll', 'account-cancel')}
ASSETS = {'appearance.js': ('appearance.js', 'text/javascript; charset=utf-8'),
'appearance.css': ('appearance.css', 'text/css; charset=utf-8'),
'settings-preferences.js': ('settings-preferences.js', 'text/javascript; charset=utf-8'),
'management.js': ('management.js', 'text/javascript; charset=utf-8'),
'work-items-page.js': ('work-items-page.js', 'text/javascript; charset=utf-8'),
'cooperation-toolbar.js': ('cooperation-toolbar.js', 'text/javascript; charset=utf-8'),
'projects-page.js': ('projects-page.js', 'text/javascript; charset=utf-8'),
'planning-page.js': ('planning-page.js', 'text/javascript; charset=utf-8'),
'libraries-page.js': ('libraries-page.js', 'text/javascript; charset=utf-8'),
'support-common.js': ('support-common.js', 'text/javascript; charset=utf-8'),
'files-page.js': ('files-page.js', 'text/javascript; charset=utf-8'),
'records-page.js': ('records-page.js', 'text/javascript; charset=utf-8'),
'results-page.js': ('results-page.js', 'text/javascript; charset=utf-8'),
'': ('index.html', 'text/html; charset=utf-8'),
          'app.js': ('app.js', 'text/javascript; charset=utf-8'),
          'control.js': ('control.js', 'text/javascript; charset=utf-8'),
          'collaboration.js': ('collaboration.js', 'text/javascript; charset=utf-8'),
          'operations.js': ('operations.js', 'text/javascript; charset=utf-8'),
          'extensions.js': ('extensions.js', 'text/javascript; charset=utf-8'),
          'ui-modules.js': ('ui-modules.js', 'text/javascript; charset=utf-8'),
          'settings.js': ('settings.js', 'text/javascript; charset=utf-8'),
          'settings.css': ('settings.css', 'text/css; charset=utf-8'),
          'workbench.js': ('workbench.js', 'text/javascript; charset=utf-8'),
          'cooperation-intent.js': ('cooperation-intent.js', 'text/javascript; charset=utf-8'),
          'workbench-features.js': ('workbench-features.js', 'text/javascript; charset=utf-8'),
          'independent-work.js': ('independent-work.js', 'text/javascript; charset=utf-8'),
          'chat.js': ('chat.js', 'text/javascript; charset=utf-8'),
          'chat-api.js': ('chat-api.js', 'text/javascript; charset=utf-8'),
          'chat-records.js': ('chat-records.js', 'text/javascript; charset=utf-8'),
          'work-records.js': ('work-records.js', 'text/javascript; charset=utf-8'),
          'ui-dialogs.js': ('ui-dialogs.js', 'text/javascript; charset=utf-8'),
          'workbench.css': ('workbench.css', 'text/css; charset=utf-8'),
          'style.css': ('style.css', 'text/css; charset=utf-8'),
          'icon.svg': ('icon.svg', 'image/svg+xml')}


def build_id(backend_revision=None):
    digest = sha256(str(BASE).encode())
    digest.update((backend_revision or BackendClient(BASE).expected_implementation).encode())
    for path in sorted([HERE / 'server.py', HERE / 'model.py', HERE / 'desktop_window.py', HERE / 'desktop_host.py', HERE / 'pick_directory.py', *STATIC.glob('*'), *DIST.rglob('*'), *(HERE/'desktop').glob('*')]):
        if path.is_file():
            digest.update(str(path.relative_to(HERE)).encode()); digest.update(path.read_bytes())
    return digest.hexdigest()[:16]


class Server(ThreadingHTTPServer):
    daemon_threads = True
    # Cold launches request the shared scripts, styles and application chunks
    # at once. Let the local listener queue that burst even on a busy CPU.
    request_queue_size = 64
    def __init__(self, address=('127.0.0.1', 0), workspace=None):
        super().__init__(address, Handler)
        try:
            self.workspace = workspace or Workspace()
            self.backend = BackendClient(BASE)
            self.revision = build_id(self.backend.expected_implementation)
        except Exception:
            self.server_close()
            raise
        self.token = secrets.token_urlsafe(24)
        self.instance = secrets.token_hex(16)
        self.origin = f'http://127.0.0.1:{self.server_port}'
        self.prefix = f'/s/{self.token}/'
        self.workspace_lock = threading.Lock()
        self.preference_root = default_user_root()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args): pass  # No source bodies or local access token in logs.

    def chat_api_models(self):
        try:
            models=self.server.backend.request('chat-api-models')
            if isinstance(models,dict) and all(isinstance(models.get(provider),list) for provider in desktop_preferences.API_MODELS):
                return models
        except READ_ERRORS:
            pass
        return desktop_preferences.API_MODELS

    def reply(self, status, body, mime='application/json; charset=utf-8',allow_embed=False):
        if not isinstance(body, bytes): body = json.dumps(body, ensure_ascii=False).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', mime)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Referrer-Policy', 'no-referrer')
        ancestor="'self'" if allow_embed else "'none'"
        self.send_header('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self'; frame-src 'self' https://chatgpt.com https://chat.deepseek.com https://chat.qwen.ai; frame-ancestors "+ancestor+"; base-uri 'none'; form-action 'none'")
        try:
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            # Navigating away cancels pending reads. A second HTTP error
            # response cannot be delivered over the closed connection.
            self.close_connection = True

    def valid_host(self):
        return self.headers.get('Host') == f'127.0.0.1:{self.server.server_port}'

    def authorize(self):
        if not self.valid_host(): self.reply(403, {'error': '不支持的访问地址。'}); return False
        origin = self.headers.get('Origin')
        if origin and origin != self.server.origin:
            self.reply(403, {'error': '只接受本地工作台请求。'}); return False
        if not urlsplit(self.path).path.startswith(self.server.prefix):
            self.reply(404, {'error': '入口不存在，请重新打开 Workdesk。'}); return False
        return True

    def do_GET(self):
        if urlsplit(self.path).path == '/health' and self.valid_host():
            profile=load_profile(BASE) if isinstance(self.server.backend,BackendClient) else None
            self.reply(200, {'app': APP_ID, 'revision': self.server.revision, 'instance': self.server.instance,
                'instance_id':profile['instance_id'] if profile else None,
                'channel':'development' if profile else 'daily','program_root':str(BASE),
                'user_root':str(default_user_root()),
                'data_root':profile['data_root'] if profile else
                    (str(self.server.backend.locations.data) if isinstance(self.server.backend,BackendClient) else None)}); return
        if not self.authorize(): return
        parsed = urlsplit(self.path)
        route = parsed.path[len(self.server.prefix):]
        try:
            if route == '':
                if not (DIST / 'index.html').is_file():
                    self.reply(503, {'error': 'React 界面尚未构建，请在 workdesk-ui 执行 pnpm install 和 pnpm build。'}); return
                html=(DIST / 'index.html').read_bytes()
                if PROFILE and isinstance(self.server.backend,BackendClient):
                    default_project=PROFILE.get('default_project_id','')
                    import uuid
                    if default_project:uuid.UUID(default_project)
                    marker=(' data-workdesk-channel="development" data-workdesk-default-project="'+default_project+'"').encode()
                    html=html.replace(b'<html',b'<html'+marker,1)
                self.reply(200, html, 'text/html; charset=utf-8'); return
            if route.startswith('assets/'):
                asset = (DIST / route).resolve()
                if not asset.is_relative_to((DIST / 'assets').resolve()) or asset.suffix not in {'.js', '.css'} or not asset.is_file():
                    self.reply(404, {'error': '界面资源不存在。'}); return
                self.reply(200, asset.read_bytes(), ('text/javascript' if asset.suffix == '.js' else 'text/css') + '; charset=utf-8'); return
            if route in ASSETS:
                filename, mime = ASSETS[route]
                self.reply(200, (STATIC / filename).read_bytes(), mime); return
            args = parse_qs(parsed.query)
            if route == 'api/personal-skills':
                from researchos.workdesk import user_skills
                locations = getattr(self.server.backend, 'locations', None)
                if locations is None:
                    raise ValueError('此服务没有本机个人技能目录。')
                if not args:
                    value = user_skills.desktop_catalog(locations)
                else:
                    value = user_skills.desktop_detail(locations, args.get('name', [''])[0], args.get('backup', [''])[0])
                self.reply(200, value); return
            if route == 'api/preferences':
                self.reply(200, {**desktop_preferences.snapshot(self.server.preference_root), 'chatApiModels': self.chat_api_models()}); return
            if route == 'api/resource-space-pdf':
                value = self.server.backend.request('resource-space/file?' + parsed.query).get('file', {})
                if value.get('preview') != 'pdf' or args.get('sha256', [''])[0] != value.get('sha256'):
                    self.reply(409, {'error': '文件版本已变化，请重新预览。'}); return
                self.reply(200, base64.b64decode(value['data'], validate=True), mime='application/pdf', allow_embed=True); return
            pdf_routes = {'api/file-preview': 'file-inspect?', 'api/result-file-preview': 'result-preview?',
                          'api/fixed-artifact-file-preview': 'fixed-artifact-preview?'}
            if route in pdf_routes:
                value=self.server.backend.request(pdf_routes[route]+parsed.query)
                if value.get('kind')!='pdf' or args.get('sha256',[''])[0]!=value.get('sha256'):
                    self.reply(409,{'error':'PDF类型或文件版本已变化，请重新预览。'});return
                self.reply(200,base64.b64decode(value['data']),mime='application/pdf',allow_embed=True);return
            if route == 'api/output-image':
                from urllib.parse import urlencode
                source = args.get('source', [''])[0]
                if source == 'unit':
                    endpoint, fields = 'fixed-artifact-preview', ('item', 'run', 'version', 'file')
                elif source == 'result':
                    endpoint, fields = 'result-preview', ('id', 'snapshot_hash', 'file')
                elif source == 'native':
                    endpoint, fields = 'generated-image', ('scope', 'owner', 'entry', 'sha256')
                else:
                    raise ValueError('图片成果来源无效。')
                value = self.server.backend.request(endpoint + '?' + urlencode({k: args.get(k, [''])[0] for k in fields}))
                mime = value.get('mime')
                if (value.get('kind') != 'image' or mime not in ('image/png', 'image/jpeg', 'image/gif', 'image/webp')
                        or args.get('sha256', [''])[0] != value.get('sha256')):
                    raise ValueError('图片类型或成果版本无法核对。')
                self.reply(200, base64.b64decode(value['data'], validate=True), mime=mime); return
            if route.startswith('api/v1/'):
                self.reply(200,self.server.backend.request(route[len('api/v1/'):]+('?' + parsed.query if parsed.query else '')))
                return
            with self.server.workspace_lock:
                if route == 'api/workspace': value = self.server.workspace.catalog()
                elif route == 'api/attempt': value = self.server.workspace.detail(args.get('id', [''])[0])
                elif route == 'api/history': value = self.server.workspace.history_detail(args.get('id', [''])[0])
                else: self.reply(404, {'error': '页面不存在。'}); return
            self.reply(200, value)
        except READ_ERRORS as exc: self.reply(409, {'error': str(exc), 'state': '未知'})

    def do_POST(self):
        if not self.authorize(): return
        if self.headers.get('Origin') != self.server.origin:
            self.reply(403, {'error': '操作必须来自本地工作台。'}); return
        new_route=urlsplit(self.path).path[len(self.server.prefix):]
        if new_route not in SETUP_POST | {'api/personal-skills','api/stop','api/v1/command','api/v1/profile-check','api/v1/resource-quota-check',
                'api/v1/settings-qwen-quota','api/v1/settings-qwen-quota-login','api/v1/settings-qwen-quota-cancel','api/v1/coordinator-text-rework-recovery',
                'api/v1/fixed-public-skills','api/v1/fixed-capability-preview','api/open-chat','api/pick-backup','api/pick-mcp-program','api/pick-directory','api/pick-partner-bundle',
                'api/preferences','api/preferences/recover','api/workspace-file-action','api/open-project-file','api/open-project-directory','api/dev-exit','api/program-update','api/docx-layout-preview'}:
            self.reply(404, {'error': '此界面没有任务派发入口。'}); return
        try:
            length = int(self.headers.get('Content-Length', '0'))
            maximum=16*1024*1024 if (new_route.startswith('api/v1/') and new_route not in SETUP_POST) or new_route=='api/docx-layout-preview' else 4096
            if length<=0 or maximum is not None and length>maximum or self.headers.get_content_type() != 'application/json':
                self.reply(400, {'error': '请求格式不支持。'}); return
            data = json.loads(self.rfile.read(length))
            if not isinstance(data, dict): raise ValueError('请求格式不支持。')
            if new_route == 'api/personal-skills':
                if not getattr(self.server.backend, 'locations', None):
                    raise ValueError('此服务没有本机个人技能目录。')
                from researchos.workdesk import user_skills
                with self.server.workspace_lock:
                    result = user_skills.desktop_change(data)
                self.reply(200, result); return
            if new_route=='api/docx-layout-preview':
                from researchos.workdesk.professional_tools.office_render import docx_preview_pdf
                if set(data)!={'data'} or not isinstance(data['data'], str):
                    raise ValueError('Word 预览需要文档内容。')
                rendered=docx_preview_pdf(base64.b64decode(data['data'], validate=True))
                if rendered is None:
                    self.reply(200, {'format':'text','reason':'未安装 LibreOffice，显示正文预览。'})
                else:
                    self.reply(200, rendered, mime='application/pdf')
                return
            if new_route=='api/program-update':
                if data or not PROFILE or PROFILE['channel'] != 'release':
                    raise ValueError('源码实例沿开发与日用集成流程更新。安装版可在此选择发行包。')
                script = Path(PROFILE['program_root']) / 'tools/Update-Workdesk.ps1'
                if not script.is_file():
                    raise ValueError('当前安装缺少更新工具，请从发行渠道取得完整安装包。')
                shell = Path(os.environ['SystemRoot']) / 'System32/WindowsPowerShell/v1.0/powershell.exe'
                subprocess.Popen([str(shell), '-NoProfile', '-STA', '-ExecutionPolicy', 'RemoteSigned',
                                  '-File', str(script)], cwd=Path.home(), stdin=subprocess.DEVNULL,
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                 creationflags=subprocess.CREATE_NO_WINDOW,
                                 env={k:v for k,v in os.environ.items() if not k.upper().startswith(('WORKDESK_', 'PYTHON'))})
                self.reply(200, {'opened': True})
                return
            if new_route=='api/dev-exit':
                if not PROFILE or data!={'instance_id':PROFILE['instance_id']}:
                    raise ValueError('仅允许关闭本次已核对的开发实例。')
                if self.server.backend.discover() is not None:
                    raise ValueError('开发控制服务尚未安全退出；界面保持可用。')
                self.reply(200,{'stopping':True,'instance_id':PROFILE['instance_id']})
                threading.Thread(target=self.server.shutdown,daemon=True).start()
                return
            if new_route=='api/v1/connection-setup/account-start':
                result=self.server.backend.request('connection-setup/account-start',data)
                if result.get('state')=='OPENED':
                    if result.get('guide') is not None:
                        if data.get('provider')!='qwen' or result['guide']!=QWEN_SIGN_IN_GUIDE:
                            raise ValueError('官方登录指南地址未通过核对。')
                        open_window(QWEN_SIGN_IN_GUIDE)
                    self.reply(200,{'state':'OPENED','message':result.get('message','')});return
                try:
                    target=urlsplit(result['url'])
                    if (target.scheme,target.netloc,target.path)!=('https','auth.openai.com','/oauth/authorize') or not target.query or target.fragment:
                        raise ValueError('官方登录地址未通过核对。')
                    open_window(result['url'])
                except (ValueError,OSError):
                    self.server.backend.request('connection-setup/account-cancel',{'id':result['id']})
                    raise ValueError('无法打开官方登录页面，请重试。') from None
                self.reply(200,{'id':result['id']});return
            if new_route=='api/preferences/recover':
                self.reply(200,{**desktop_preferences.recover(self.server.preference_root,data), 'chatApiModels': self.chat_api_models()});return
            if new_route=='api/preferences':
                if set(data)!={'key','value'} or not isinstance(data['key'],str):
                    raise ValueError('偏好设置格式无效。')
                models=self.chat_api_models()
                value=data['value']
                if data['key']=='chatDefaults' and isinstance(value,dict) and value.get('route')=='api' and value.get('model') not in models.get(value.get('apiProvider','deepseek'),()):
                    raise ValueError('请选择当前 Chat 凭据可用的型号。')
                self.reply(200,{**desktop_preferences.save(self.server.preference_root,data['key'],value), 'chatApiModels': models});return
            if new_route=='api/workspace-file-action':
                # A native application picker can remain open without holding the core's command lock.
                self.reply(200, self.server.backend.request('workspace-file-action', data));return
            if new_route=='api/open-project-file':
                self.open_project_file(data)
                self.reply(200,{'opened':True});return
            if new_route=='api/open-project-directory':
                self.open_project_directory(data)
                self.reply(200,{'opened':True});return
            if new_route=='api/open-chat':
                targets={'codex':'https://chatgpt.com/','deepseek':'https://chat.deepseek.com/','qwen':'https://chat.qwen.ai/'}
                if set(data)-{'provider','url'} or data.get('provider') not in targets:raise ValueError('聊天入口不支持。')
                target=data.get('url') or targets[data['provider']]
                parsed=urlsplit(target);expected=urlsplit(targets[data['provider']])
                if parsed.scheme!='https' or parsed.netloc!=expected.netloc:raise ValueError('仅打开所选工作端的官方 HTTPS 页面。')
                open_window(target);self.reply(200,{'opened':True});return
            if new_route in {'api/pick-directory', 'api/pick-partner-bundle', 'api/pick-backup', 'api/pick-mcp-program'}:
                if data:raise ValueError('文件选择器不接受外部参数。')
                bundle = new_route == 'api/pick-partner-bundle'
                path = self.pick_path(bundle, program=new_route=='api/pick-mcp-program')
                result = {'path': path}
                if path and new_route=='api/pick-backup':
                    result.update(self.inspect_backup(path))
                self.reply(200, result);return
            if new_route.startswith('api/v1/'):
                self.reply(200,self.server.backend.request(new_route[len('api/v1/'):],data));return
            with self.server.workspace_lock: result = self.server.workspace.stop(data)
            self.reply(200, result)
        except (*READ_ERRORS, json.JSONDecodeError) as exc: self.reply(409, {'error': str(exc), 'state': '未知'})

    @staticmethod
    def inspect_backup(path):
        from researchos.workdesk.store import digest
        root = Path(path)
        if not root.is_absolute() or str(root).startswith('\\\\'):
            raise ValueError('请选择本机备份目录。')
        try:
            manifest = work_files.io_path(work_files.plain(root/'manifest.json', Path(root.anchor)))
        except ValueError:
            raise ValueError('请选择包含原始 manifest.json 的本机备份目录。') from None
        if not manifest.is_file() or manifest.stat().st_size > 32*1024*1024:
            raise ValueError('请选择包含 manifest.json 的备份目录。')
        data = json.loads(manifest.read_text(encoding='utf-8'))
        if not isinstance(data, dict) or data.get('schema') != 1:
            raise ValueError('快照格式不支持。')
        fingerprint = data.pop('manifest_hash', None)
        if not isinstance(data.get('id'), str) or digest(data) != fingerprint:
            raise ValueError('快照清单已变化，请换用完整副本。')
        return {'backup_id': data['id'], 'manifest_hash': fingerprint}

    def pick_path(self, bundle, *, program=False):
        command = [sys.executable, str(HERE/'pick_directory.py')]
        if bundle:
            command.append('--partner-bundle')
        if program:
            command.append('--mcp-program')
        label = '伙伴补充包' if bundle else '本地程序' if program else '文件夹'
        try:
            result = subprocess.run(command, capture_output=True, text=True, encoding='utf-8', timeout=180,
                                    creationflags=subprocess.CREATE_NO_WINDOW if os.name=='nt' else 0)
        except subprocess.TimeoutExpired:
            raise ValueError('选择已超时，请重新选择' + label + '。') from None
        if result.returncode:
            raise ValueError('未能打开选择窗口，请重试选择' + label + '。')
        path = json.loads(result.stdout).get('path')
        if bundle and path and (not Path(path).is_absolute() or Path(path).suffix.lower() not in {'.wdpa', '.wdpartner'}):
            raise ValueError('请选择 .wdpa 或 .wdpartner 伙伴补充包。')
        return path

    def open_project_directory(self, data):
        if (set(data)-{'project','directory'} or not isinstance(data.get('project'),str) or not data['project'].strip()
                or not isinstance(data.get('directory','primary'),str)):
            raise ValueError('请选择已登记的项目。')
        if os.name!='nt':raise ValueError('当前系统没有 Windows 资源管理器。')
        projects=self.server.backend.request('workspace-chats?scope=projects')['projects']
        project=next((p for p in projects if p['id']==data['project'] and not p.get('removed')),None)
        if not project:raise ValueError('项目登记已变化，请刷新后重试。')
        directory=next((d for d in project['directories'] if d['id']==data.get('directory','primary')),None)
        if not directory:raise ValueError('目录登记已变化，请刷新后重试。')
        root=Path(directory['path'])
        if not root.is_absolute() or not root.is_dir():
            raise ValueError('项目目录不存在或不可访问。')
        work_files.plain(root,Path(root.anchor))
        os.startfile(str(root),'explore')

    def open_project_file(self, data):
        from urllib.parse import urlencode
        fields={'project','file','sha256'}
        if (os.name!='nt' or set(data)-fields-{'mode'} or not fields<=set(data)
                or not all(isinstance(v,str) for v in data.values()) or data.get('mode','explorer')!='explorer'):
            raise ValueError('此文件无法通过本机应用打开。')
        query=urlencode({'project':data['project'],'file':data['file']})
        inspected=self.server.backend.request('file-inspect?'+query)
        projects=self.server.backend.request('workspace?view=workbench')['projects']
        project=next((p for p in projects if p['id']==data['project'] and not p.get('removed')),None)
        if not project or inspected['sha256']!=data['sha256']:
            raise ValueError('文件或项目已经变化，请重新预览。')
        root=Path(project['root'])
        name=work_files.relative(data['file'])
        path=work_files.plain(root/name,root)
        if work_files.read_blob(root,name)['sha256']!=data['sha256']:
            raise ValueError('文件版本已经变化，请重新预览。')
        mode=data.get('mode') or desktop_preferences.read(self.server.preference_root)['opener']
        if mode=='explorer' or path.suffix.lower() not in {'.md','.txt','.pdf','.png','.jpg','.jpeg','.gif','.webp','.csv'}:
            explorer=Path(os.environ.get('WINDIR',r'C:\Windows'))/'explorer.exe'
            subprocess.Popen([str(explorer),'/select,',str(path)],stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        else:
            os.startfile(str(path),'open')


def open_window(url, *, workdesk=False):
    if workdesk:
        from desktop_host import launch
        if launch(url,BASE,default_user_root(),**({'title':'Workdesk · 开发'} if PROFILE else {})):return
        if PROFILE:raise OSError('开发桌面组件缺失；请先构建开发宿主，未改用日用浏览器资料。')
    if not workdesk:
        # Official Chat login flows use the user's regular browser window,
        # rather than an app-mode window with hidden navigation controls.
        if webbrowser.open(url,new=2):return
        raise OSError('默认浏览器未能打开。请使用页面上的官网链接手动打开。')
    # Separate entry and title: never discovers or activates the old Tk workbench.
    candidates = [Path(os.environ.get('ProgramFiles(x86)', 'C:/Program Files (x86)')) / 'Microsoft/Edge/Application/msedge.exe',
                  Path(os.environ.get('ProgramFiles', 'C:/Program Files')) / 'Microsoft/Edge/Application/msedge.exe']
    for executable in candidates:
        if executable.is_file():
            command = [str(executable), '--app=' + url, '--new-window', '--window-size=1440,900']
            def spawn(args):
                return subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            if workdesk and os.name == 'nt':
                launch_sized(executable, command, spawn, RUNTIME / 'window-launch.json')
            else:
                spawn(command)
            return
    webbrowser.open(url, new=1)


def existing(state, revision):
    try:
        value = json.loads(state.read_text(encoding='utf-8'))
        port = value['port']
        if type(port) is not int or not 1024 <= port <= 65535: return None
        with urlopen(f'http://127.0.0.1:{port}/health', timeout=.8) as response:
            health = json.load(response)
        if (health.get('app') == APP_ID and health.get('revision') == revision
                and health.get('instance') == value['instance']
                and isinstance(value['token'], str) and len(value['token']) == 32):
            return f"http://127.0.0.1:{port}/s/{value['token']}/"
    except (OSError, ValueError, KeyError, TypeError): pass
    return None


def main():
    # The original double-click entry remains valid after the explicit Go cutover.
    from researchos.workdesk.core_runtime import selection
    connector = BackendClient(BASE)
    if selection(connector.locations) is not None:
        connector.ensure()
        if '--open' in sys.argv:
            state = json.loads((default_user_root() / 'runtime/ui/instance-core.json').read_text(encoding='utf-8'))
            open_window('http://127.0.0.1:' + str(state['port']) + '/s/' + state['token'] + '/', workdesk=True)
        return
    parser = argparse.ArgumentParser()
    parser.add_argument('--open', action='store_true')
    parser.add_argument('--port', type=int, default=None)
    args = parser.parse_args()
    if PROFILE and args.port is not None and args.port!=PROFILE['ui_port']:
        raise ValueError('开发端口与实例配置不符。')
    RUNTIME.mkdir(parents=True, exist_ok=True)
    revision = build_id()
    identity=PROFILE['instance_id'] if PROFILE else revision
    state = RUNTIME / f'instance-{identity}.json'
    # OS lock prevents double-click races; releases automatically on process exit.
    lock = open(RUNTIME / f'instance-{identity}.lock', 'a+b')
    lock.seek(0); lock.write(b'0'); lock.flush(); lock.seek(0)
    try:
        if os.name == 'nt':
            import msvcrt
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        for _ in range(20):
            url = existing(state, revision)
            if url:
                if args.open: open_window(url, workdesk=True)
                return
            time.sleep(.15)
        raise RuntimeError('新版界面服务正在启动或需要重开；未转到旧版。')
    server = Server(('127.0.0.1', PROFILE['ui_port'] if PROFILE else (args.port or 0)))
    value = {'app': APP_ID, 'revision': revision, 'port': server.server_port,
             'token': server.token, 'instance': server.instance, 'pid': os.getpid()}
    if PROFILE:
        from researchos.workdesk.paths import process_identity
        value.update(instance_id=PROFILE['instance_id'],channel='development',program_root=str(BASE),
                     user_root=PROFILE['user_root'],data_root=PROFILE['data_root'],
                     creation=process_identity(os.getpid())['creation'])
    temp = state.with_suffix('.tmp'); temp.write_text(json.dumps(value), encoding='utf-8'); temp.replace(state)
    url = server.origin + server.prefix
    try:
        if args.open: open_window(url, workdesk=True)
        server.serve_forever(poll_interval=.5)
    finally:
        server.server_close(); lock.close()
        try: state.unlink()
        except OSError: pass


if __name__ == '__main__':
    try: main()
    except Exception:
        import traceback
        RUNTIME.mkdir(parents=True, exist_ok=True)
        (RUNTIME / 'startup-error.txt').write_text(traceback.format_exc(), encoding='utf-8')
        if os.name == 'nt':
            import ctypes
            ctypes.windll.user32.MessageBoxW(None, '新版工作台未能启动。诊断已保存在本地 Workdesk 运行目录。', 'Workdesk · 启动失败', 16)
        raise
