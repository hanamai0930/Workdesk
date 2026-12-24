"""Build an approved patch and switch one registered Workdesk instance while offline."""
from __future__ import annotations

from hashlib import sha256
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import uuid

BASE = Path(__file__).resolve().parents[3]
sys.path[:0] = [str(BASE / 'src'), str(BASE / 'tools')]
from researchos.workdesk import core_runtime
from researchos.workdesk.instance import configure_environment
from researchos.workdesk.paths import Locations, clean_env
from researchos.workdesk.workspace import io_path
from researchos.workdesk.maintenance_source import maintenance_source_hash, source_kind
from researchos.workdesk.maintenance_recovery import (
    change, checked, digest, encoded, exclusive, file_bytes, file_steps, install_files, read, write,
)
import dev_instance as dev


def execute(args, place, *, stdin=None, env=None, timeout=900):
    try:
        result = subprocess.run([str(a) for a in args], cwd=place, input=stdin,
                                capture_output=True, timeout=timeout, check=False, env=clean_env() if env is None else env,
                                creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0)
    except FileNotFoundError as error:
        raise ValueError('缺少本次构建所需工具：' + str(args[0])) from error
    if result.returncode:
        reason = (result.stderr or result.stdout).decode('utf-8', 'replace').strip()
        raise ValueError(Path(args[0]).name + ' 执行失败：' + reason[-800:])
    return result.stdout


def git(place, *args, stdin=None):
    return execute(['git','-c','core.longpaths=true','-c','core.hooksPath=NUL','-c','core.quotepath=false',
                    '-C',place,*args], place, stdin=stdin)


def development_baseline(profile, revision):
    program = Path(profile['program_root'])
    user = Path(profile['user_root'])
    pointer = user/'config/maintenance-source.json'
    if pointer.is_file():
        saved = read(pointer)
        if saved['implementation_revision'] == revision:
            root = Path(saved['root']).resolve(strict=True)
            if not root.is_relative_to((user/'runtime/maintenance-updates').resolve()):
                raise ValueError('当前维护源码位置无效')
            if git(root, 'rev-parse','HEAD^{commit}').decode().strip() != saved['commit']:
                raise ValueError('当前维护源码提交与已安装版本不一致')
            return root, saved['commit']
    return program, git(program, 'rev-parse','HEAD^{commit}').decode().strip()


def frozen_source(folder, row, profile, revision):
    source = folder / 'source'
    candidate = checked(Path(profile['user_root']), 'maintenance-candidates/' + row['id'] + '/candidate')
    if candidate != Path(row['candidate']) or not io_path(candidate).is_dir():
        raise ValueError('维护候选位置与请求不一致')
    git(folder, 'clone','--local','--no-checkout','--',row['candidate'],source)
    git(source, 'checkout', '--detach', row['base'])
    if profile['channel'] == 'release':
        marker = read(Path(profile['program_root']) / 'release.json')
        if maintenance_source_hash(source) not in (marker.get('maintenance_source_sha256'), marker.get('maintenance_public_sha256')):
            raise ValueError('当前安装版本与审阅补丁的源码基线不一致')
    raw = row['patch'].encode('utf-8')
    if digest(raw) != row['digest']:
        raise ValueError('已审阅补丁摘要改变')
    git(source, 'apply','--index','--whitespace=error','-',stdin=raw)
    names = git(source, 'diff','--cached','--name-only','-z','--no-renames',row['base']).decode().strip('\0').split('\0')
    if profile['channel'] == 'development':
        current, base = development_baseline(profile, revision)
        if base != row['base'] or row.get('implementation',revision) != revision:
            # A compiled component must include all of its current sources.
            # Direct file replacements separately verify each live preimage in make_plan.
            kinds = {source_kind(name) for name in names}
            inputs = [path for kind,path in (('go','core'),('ui','workdesk-ui')) if kind in kinds]
            if inputs and git(current,'status','--porcelain','--untracked-files=normal','--',*inputs).strip():
                raise ValueError('待构建组件有未提交的源码修改，请核对后再验证旧补丁')
        if base != row['base']:
            git(source,'fetch','--no-tags','--',current,base)
            git(source,'merge-base','--is-ancestor',row['base'],base)
            conflicts = git(source,'--literal-pathspecs','diff','--name-only','--no-renames','-z',
                            row['base'],base,'--',*names)
            if conflicts:
                raise ValueError('补丁涉及的文件已在现用版本改变，请重新审阅：'+
                                 '、'.join(conflicts.decode().rstrip('\x00').split('\x00')))
            # This is the private build tree. The partner's edit and review copies stay intact.
            git(source,'checkout','--force','--detach',base)
            git(source,'apply','--index','--whitespace=error','-',stdin=raw)
    git(source, '-c','user.name=Workdesk','-c','user.email=local@workdesk.invalid','-c','commit.gpgsign=false',
        'commit','--no-verify','-qm','Local repair '+row['id'])
    return source, names, git(source,'rev-parse','HEAD').decode().strip()


def build_ui(source):
    env = clean_env()
    bundled = Path.home() / '.cache/codex-runtimes/codex-primary-runtime/dependencies/node'
    node = shutil.which('node')
    if not node:
        # A desktop launch does not inherit a developer terminal's PATH. The package
        # manager and its tsc/vite children need the same Node executable.
        node = shutil.which('node', path=str(bundled/'bin'))
        if node:
            env['PATH'] = str(Path(node).parent) + os.pathsep + env.get('PATH', '')
    pnpm = shutil.which('pnpm.exe') or shutil.which('pnpm.cmd') or shutil.which('pnpm')
    entry = bundled / 'node_modules/pnpm/bin/pnpm.cjs'
    if pnpm:
        runner = [pnpm]
    elif node and entry.is_file():
        runner = [node, str(entry)]
    else:
        raise ValueError('此界面修复需要 Node.js 和 pnpm，请安装后重试构建')
    ui = source / 'workdesk-ui'
    try:
        execute([*runner, 'install', '--frozen-lockfile'], ui, env=env)
        if os.name == 'nt':
            # Node may not start esbuild under a long ticket/operation path.
            # Use the same locked binary, scoped to this build only.
            binaries = list(io_path(ui / 'node_modules/.pnpm').glob(
                '@esbuild+win32-*@*/node_modules/@esbuild/win32-*/esbuild.exe'))
            if len(binaries) == 1 and len(str(binaries[0])) >= 260:
                env = {**env, 'ESBUILD_BINARY_PATH': str(binaries[0])}
        execute([*runner, 'run', 'build'], ui, env=env)
    finally:
        # Only this fresh, disposable checkout's dependency tree belongs to the build.
        dependencies = checked(source, 'workdesk-ui/node_modules')
        if io_path(dependencies).is_dir():
            shutil.rmtree(io_path(dependencies))
    if not io_path(ui / 'dist/index.html').is_file():
        raise ValueError('界面候选缺少构建后的入口')


def build_core(profile, source, folder):
    toolchain = Path(profile['development_root']) / 'toolchains/go-toolchain.json'
    go = read(toolchain)['executable'] if toolchain.exists() else shutil.which('go')
    if not go:
        raise ValueError('此核心修复需要 Go 工具链，请安装后重试构建')
    env = {**clean_env(), 'GOTOOLCHAIN':'local'}
    if toolchain.exists():
        cache = Path(profile['development_root']) / 'cache'
        env.update(GOMODCACHE=str(cache/'go-mod'), GOCACHE=str(cache/'go-build'))
    output = folder / 'workdesk-core.exe'
    execute([go,'build','-trimpath','-buildvcs=false','-o',output,'./cmd/workdesk-core'], source/'core',env=env)
    return output


def same_source_base(root, source, name, base):
    # Git stores LF while installed sources can have CRLF.
    expected = git(source, 'ls-tree', base, '--', name)
    raw = file_bytes(checked(root, name))
    old = git(source,'show',base+':'+name) if expected else None
    norm = lambda data: None if data is None else data.replace(b'\r\n', b'\n')
    if norm(raw) != norm(old):
        raise ValueError('当前程序与维护基线不一致，请从现用版本重新诊断：' + name)


def make_plan(folder, profile, row, previous, expected_revision):
    if previous['implementation_revision'] != expected_revision or (
            profile['channel'] != 'development' and row.get('implementation', expected_revision) != expected_revision):
        raise ValueError('程序版本已更新，请在现用版本重新建立维护请求')
    program = Path(profile['program_root'])
    source, names, commit = frozen_source(folder, row, profile, expected_revision)
    kinds = {name:source_kind(name) for name in names}
    source_files = previous['source_files'].copy()
    binary = Path(previous['executable'])
    plan = {'roots':{'program':str(program),'user':profile['user_root']},'files':{},'instance':profile['instance_id'],
            'data':profile['data_root'],'base_revision':expected_revision,'digest':row['digest']}
    def program_file(name, raw, in_snapshot=True):
        change(folder, plan, 'program/'+name, raw)
        if in_snapshot:
            if raw is None:
                source_files.pop(name,None)
            else:
                source_files[name] = digest(raw)
    for name, kind in kinds.items():
        raw = file_bytes(checked(source, name))
        if raw is not None and name.endswith('.py'):
            compile(raw, name, 'exec', dont_inherit=True)
        if raw is not None and name.endswith('.json'):
            json.loads(raw)
        if kind == 'auxiliary':
            continue
        if kind == 'runtime' or profile['channel']=='development':
            same_source_base(program, source, name, row['base'])
            program_file(name, raw, in_snapshot=kind!='ui')
    if 'ui' in kinds.values():
        build_ui(source)
        dist = io_path(checked(source,'workdesk-ui/dist'))
        generated = {p.relative_to(io_path(source)).as_posix() for p in dist.rglob('*') if p.is_file()}
        old = {n for n in source_files if n.startswith('workdesk-ui/dist/')}
        for name in sorted(generated|old):
            program_file(name, file_bytes(checked(source, name)))
    if 'go' in kinds.values():
        binary = build_core(profile, source, folder)
    if git(source, 'status', '--porcelain', '--untracked-files=normal').strip():
        raise ValueError('构建期间源码发生变化，请重新审阅补丁')
    # Local updates keep the current on-disk protocol and storage version.
    contract = read(source/'contracts/core-v2.json')
    if contract.get('storage_schema')!=previous['storage_schema']:
        raise ValueError('涉及资料迁移，请使用带迁移说明的完整发行包')
    binary_raw = io_path(binary).read_bytes()
    binary_hash = digest(binary_raw)
    all_files = {**source_files,'core/workdesk-core.exe':binary_hash}
    revision = sha256(json.dumps(all_files, sort_keys=True).encode()).hexdigest()
    if revision == expected_revision:
        raise ValueError('补丁未产生可安装的程序变化')
    plan['revision'] = revision
    release = profile['channel']=='release'
    subdir = 'runtime/workdesk-core/' + ('' if release else revision+'/')
    binary_name, manifest_name = subdir+'workdesk-core.exe', subdir+'manifest.json'
    manifest_path = checked(program, manifest_name)
    manifest = {**previous, 'source_files':source_files, 'binary_sha256':binary_hash,
                'implementation_revision':revision,
                'executable':'workdesk-core.exe' if release else str(checked(program,binary_name))}
    program_file(binary_name, binary_raw, False)
    program_file(manifest_name, encoded(manifest), False)
    if release:
        marker = read(program/'release.json')
        program_file('release.json', encoded({**marker, 'source_revision':revision,
                     'maintenance_source_sha256':maintenance_source_hash(source), 'maintenance_public_sha256':''}), False)
    selection = {'schema':1,'engine':'go','manifest':str(manifest_path)}
    if not release:
        selection['instance_id'] = profile['instance_id']
    change(folder, plan, 'user/config/core.json', encoded(selection))
    change(folder, plan, 'user/config/maintenance-source.json', encoded(
        {'implementation_revision':revision,'root':str(source),'commit':commit}))
    plan['binary'], plan['manifest'] = binary_name, manifest_name
    write(folder/'plan.json', encoded(plan))
    # A known, external recovery copy stays callable even if the repaired program won't start.
    write(folder/'restore.py', Path(__file__).with_name('maintenance_recovery.py').read_bytes())
    return plan


def assert_origin(profile, plan, before):
    if (plan['instance']!=profile['instance_id'] or plan['data']!=profile['data_root']
            or plan['roots']!={'program':profile['program_root'],'user':profile['user_root']}):
        raise ValueError('候选程序或资料库归属已改变')
    owner = dev.required_backend(profile)
    if owner['identity']['implementation_revision'] != before or not dev.checked_ui(profile):
        raise ValueError('运行程序与候选的来源版本不同，无法切换')
    return owner


def stopped(profile):
    if dev.checked_backend(profile) or dev.checked_ui(profile):
        raise ValueError('原实例仍在运行')
    with exclusive(Path(profile['data_root']) / 'backend.lock'):
        pass


def start(profile, show=False):
    # Use a fresh interpreter for the selected implementation on both startup and rollback.
    script = 'release_instance.py' if profile['channel']=='release' else 'dev_instance.py'
    execute([profile['python_executable'],'-I','-B','-X','utf8',Path(profile['program_root'])/'tools'/script,
             'start', *([] if show else ['--no-open'])], Path(profile['program_root']),env=os.environ.copy(),timeout=120)


def recovery_shortcut(profile, folder):
    # This launcher also works when the newly selected Workdesk cannot show its UI.
    python = profile['python_executable'].replace('%', '%%')
    script = str(folder/'restore.py').replace('%', '%%')
    body = f'@echo off\r\nsetlocal DisableDelayedExpansion\r\nchcp 65001 >nul\r\n"{python}" -I -B -X utf8 "{script}"\r\npause\r\n'
    shortcut = checked(Path(profile['user_root']), 'runtime/maintenance-updates/恢复程序.cmd')
    write(shortcut, body.encode('utf-8'))


def switch(folder, plan, profile, forward, operation_id):
    old = plan['base_revision'] if forward else plan['revision']
    new = plan['revision'] if forward else plan['base_revision']
    owner = assert_origin(profile, plan, old)
    file_steps(folder, plan, forward)
    backup = dev.command(profile, owner, 'backup.create', {'reconcile_cancelled': True})
    if backup.get('state')!='READY' or not backup.get('backup_id'):
        raise ValueError('资料备份未完成，请稍后再试')
    dev.stop(profile)
    journal = {'forward':forward,'state':'CHANGING','plan_sha256':digest(file_bytes(folder/'plan.json')),
               'backup_id':backup['backup_id'],'operation_id':operation_id}
    changing = False
    try:
        stopped(profile)
        with exclusive(Path(profile['data_root'])/'backend.lock'):
            steps = file_steps(folder, plan, forward)
            recovery_shortcut(profile, folder)
            write(folder/'switch.json',encoded(journal))
            changing = True
            install_files(steps)
            if forward:
                program = Path(profile['program_root'])
                manifest = read(checked(program, plan['manifest']))
                frozen = core_runtime.freeze(program,Path(profile['data_root']),checked(program,plan['binary']),
                                             source_files=manifest['source_files'])
                if frozen['implementation_revision']!=new:
                    raise ValueError('安装后的程序摘要与构建记录不同')
        start(profile)
        assert_origin(profile,plan,new)
    except Exception as cause:
        current = dev.checked_backend(profile)
        if current and current['identity']['implementation_revision'] not in (old, new):
            raise ValueError('运行程序已被其他操作更新，请保留此版本并核对') from cause
        if current or dev.checked_ui(profile):
            dev.stop(profile)
        stopped(profile)
        if changing:
            with exclusive(Path(profile['data_root'])/'backend.lock'):
                install_files(file_steps(folder, plan, not forward,partial=True))
        start(profile)
        assert_origin(profile,plan,old)
        write(folder/'switch.json',encoded({**journal,'state':'RESTORED'}))
        return ('ROLLED_BACK' if forward else 'INSTALLED', '切换未通过，已恢复原程序：'+str(cause))
    write(folder/'switch.json',encoded({**journal,'state':'VERIFIED'}))
    return ('INSTALLED' if forward else 'ROLLED_BACK', '已核对程序版本和原资料库')


def main(job):
    profile = configure_environment(BASE)
    if not profile or any(profile.get(k)!=job['profile'].get(k) for k in ('instance_id','program_root','data_root','user_root')):
        raise ValueError('维护助手与当前实例身份不一致')
    row,status = job['request'],job['status']
    for key in (row['id'],status['operation_id'],status['build_id']):
        if str(uuid.UUID(key))!=key:
            raise ValueError('维护操作编号无效')
    area=checked(Path(profile['user_root']), 'runtime/maintenance-updates/'+row['id'])
    folder=checked(area,status['build_id'])
    result=checked(area,status['operation_id']+'/result.json')
    def report(state,msg):
        write(result,encoded({'operation_id':status['operation_id'],'state':state,'message':msg,
                              'plan_sha256':status.get('plan_sha256', '')}))
    action=job['action']
    with exclusive(result.parent/'worker.lock'):
        report(status['state'],'正在处理已确认的维护操作')
        run_action(action, profile, row, status, job['implementation'], folder, report)


def run_action(action, profile, row, status, implementation, folder, report):
    try:
        with exclusive(Path(profile['user_root'])/'runtime/maintenance-update.lock'):
            if action=='build':
                io_path(folder).mkdir(parents=True,exist_ok=True)
                loc=Locations.resolve(BASE)
                previous=core_runtime.selection(loc)
                core_runtime.expected_implementation(loc)
                make_plan(folder,profile,row,previous,implementation)
                status['plan_sha256'] = digest(file_bytes(folder/'plan.json'))
                report('READY','候选已构建，请核对安装条件。')
            else:
                if action not in ('install','rollback'):
                    raise ValueError('更新操作无效')
                raw_plan = io_path(folder/'plan.json').read_bytes()
                plan=json.loads(raw_plan)
                if digest(raw_plan)!=status.get('plan_sha256') or plan['digest']!=row['digest']:
                    raise ValueError('候选与已确认的补丁不同')
                report(status['state'],'正在核对程序并备份资料，完成后将自动重启。资料较多时可能需要几分钟。')
                state,msg=switch(folder,plan,profile,action=='install',status['operation_id'])
                report(state,msg)
                try:
                    start(profile,True)
                except Exception:
                    report(state,msg+'。请从原入口打开窗口。')
    except Exception as exc:
        fallback={'install':'READY','rollback':'INSTALLED'}.get(action,'FAILED')
        if io_path(folder/'switch.json').exists() and read(folder/'switch.json').get('state')=='CHANGING':
            fallback='FAILED'
            report(fallback,'程序切换中断。请使用本候选的离线恢复工具：'+str(folder/'restore.py')+'。'+str(exc))
        else:
            report(fallback,str(exc)[:1000])


if __name__=='__main__':
    main(json.loads(sys.stdin.buffer.read()))
