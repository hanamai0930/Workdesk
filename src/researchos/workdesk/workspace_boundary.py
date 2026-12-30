"""Separate room preparation from file delivery. A working directory is not a sandbox."""
from collections import deque
import os
from pathlib import Path
import stat

from . import workspace
from .store import canonical, digest


def direct_execution(current, request):
    """Only the original, explicitly authorized owner can work in the initial turn."""
    flow = current.get('flow') or {}
    member = request.get('member') or {}
    owner = member.get('provider')
    person = flow.get('people', {}).get(owner) or {}
    return (request.get('mode') == 'action' and not request.get('stage') and not flow.get('pure')
            and current.get('location', {}).get('side', 'chat') in ('chat', 'work')
            and request.get('access') == person.get('access') == 'full'
            and person.get('scope') == 'execute' and person.get('member') == member
            and flow.get('lead') == owner and current.get('mentions') == [member])


def standalone_access(current, request):
    """Only original, addressed native turns can run in their own chat directory."""
    member = request.get('member', {})
    access = current.get('partner_access', {}).get(member.get('provider'))
    if (access in ('workspace', 'auto', 'full') and request.get('access') == access
            and request.get('kind') == 'message' and request.get('mode') in ('parallel','action')
            and member in current.get('mentions', ()) and not member.get('api_reason')
            and not any(request.get(k) for k in ('stage','stack','copy','correction'))
            and not any(current.get(k) for k in ('scheduled_by','task_plan','forward_origin','choice_reply'))):
        return access


def reading(service, db, room, request, current):
    """Use the scheduled role, never guess from the user's wording."""
    if request.get('copy'):
        return None
    if service.workspace_chats.locations.kind(db, room['project_id']) == 'pure':
        return None if standalone_access(current, request) else 'chat'
    if direct_execution(current, request):
        return None
    if request.get('mode') in ('action', 'discussion') or current.get('location', {}).get('side') == 'work':
        return 'plan'
    return None


def guidance(db, project_id, kind, *, attachments=False):
    if kind == 'chat':
        if attachments:
            return '\n本轮只可读取本轮附件对应的 workspace_input 文件，不要读取其他本机文件、修改文件或派工。'
        return '\n本轮只在聊天中交流，不读取或改动本机文件。'
    root, = db.execute('SELECT root FROM projects WHERE id=?', (project_id,)).fetchone()
    return ('\n当前是讨论与安排阶段，工作目录仅供本轮暂存。不要创建或修改文件、运行计算、构建或测试。'
            '需要查阅资料时，只按授权读取本轮引用和当前项目的普通资料。项目根目录为 ' + canonical(root) +
            '。文件工具请使用绝对路径。不得查找其他私聊、凭据或控制数据。'
            '若材料不可读，说明缺少的资料。文件任务交由后续执行步骤在指定工作副本中完成。')


def _snapshot(root):
    """Bounded metadata check. Do not read contents or traverse other turns' output trees."""
    pending = deque([root])
    entries = {}
    top = {}
    remaining = 512
    while pending:
        folder = pending.popleft()
        try:
            workspace.plain(folder, root)
            with os.scandir(workspace.io_path(folder)) as rows:
                for item in rows:
                    # An ordinary handoff creates this folder. Never attribute it
                    # or its private subfolders to changes in the project itself.
                    if folder == root and item.name == '协作成果':
                        continue
                    if not remaining:
                        return {'stamp': digest(entries), 'top': top, 'partial': True}
                    remaining -= 1
                    if item.name.startswith('.') or item.name.lower() in workspace.SKIP_DIRS | workspace.PRIVATE:
                        continue
                    path = folder / item.name
                    try:
                        name = workspace.relative(path.relative_to(root).as_posix())
                    except ValueError:
                        continue
                    # Windows DirEntry metadata can omit inode and link count.
                    # lstat supplies both without following the final link.
                    meta = workspace.io_path(path).lstat()
                    if stat.S_ISLNK(meta.st_mode) or getattr(meta, 'st_file_attributes', 0) & 0x400:
                        continue
                    if stat.S_ISDIR(meta.st_mode):
                        pending.append(path)
                    elif stat.S_ISREG(meta.st_mode) and meta.st_nlink == 1:
                        entries[name] = [meta.st_dev, meta.st_ino, meta.st_size, meta.st_mtime_ns]
                        if folder == root and len(top) < 48:
                            top[name] = digest(entries[name])
        except (OSError, ValueError):
            return {'unavailable': True}
    return {'stamp': digest(entries), 'top': top, 'partial': False}


def prepare(service, task, root):
    """Use a fresh per-task cwd, preserving the grant on the following action."""
    spec = task['spec']
    group = spec['cooperative']
    standalone = group.get('standalone_access')
    kind = 'standalone' if standalone else group.get('room_reading')
    project = root if task['project_id'] else None
    scope = {'kind': kind or 'copy'}
    if kind:
        if (kind not in ('plan','chat','standalone') or group.get('room_delegation') or group.get('discussion') != 'room'
                or kind == 'standalone' and (group.get('room_reading') or group.get('room_operation') != 'message'
                    or spec['execution'] != 'partner_native' or standalone not in ('workspace','auto','full')
                    or spec['access'] != standalone)):
            raise ValueError('讨论阶段与文件交接范围不符。')
        folder = service.locations.data / 'tasks' / task['id'] / 'chat-work'
        # Projectless turns already created this directory with their input snapshot.
        if project is not None:
            workspace.plain(folder, service.locations.data, missing=True)
            folder.mkdir(exist_ok=False)
        root = workspace.plain(folder, service.locations.data)
        scope['permission'] = standalone or ('coordination_readonly' if spec['execution'] == 'partner_native'
                               and spec['provider'] == 'codex' else 'workspace')
    if project is not None and kind not in ('chat','standalone'):
        scope.update(project=str(project), before=_snapshot(project))
    scope['workspace'] = str(root)
    return root, scope


def observe(service, db, task, attempt, entry):
    """Only after confirmed exit. Never blame a process or delete a concurrent edit."""
    scope = (attempt.get('baseline') or {}).get('room_boundary')
    if not scope:
        return
    warnings = []
    if scope.get('kind') not in ('copy','standalone'):
        # This area is excluded from handoffs. Keep any unexpected files for inspection.
        try:
            temporary = service.locations.data / 'tasks' / task['id'] / 'chat-work'
            workspace.plain(temporary, service.locations.data)
            if (str(temporary) != attempt['workspace'] or scope['workspace'] != attempt['workspace']):
                raise ValueError('工作目录不符')
            with os.scandir(temporary) as rows:
                if any(not item.name.startswith(workspace.TURN_INPUT_PREFIX) for item in rows):
                    warnings.append('讨论临时目录中留有文件，已保留在本轮，未并入交付。')
        except (OSError, ValueError):
            warnings.append('无法核对本轮讨论临时目录。')
    if scope.get('project'):
        row = db.execute('SELECT root FROM projects WHERE id=?', (task['project_id'],)).fetchone()
        before = scope['before']
        after = _snapshot(Path(row[0])) if row and row[0] == scope['project'] else {}
        if not before.get('stamp') or not after.get('stamp'):
            warnings.append('本轮未能核对项目目录的变化。')
        elif before['stamp'] != after['stamp']:
            old, new = before.get('top', {}), after.get('top', {})
            candidates = old.keys() & new.keys()
            if len(old) < 48 and not before.get('partial'):
                candidates.update(new)
            if len(new) < 48 and not after.get('partial'):
                candidates.update(old)
            changed = sorted(name for name in candidates if old.get(name) != new.get(name))
            names = '（' + '、'.join(canonical(n[:80]) for n in changed[:3]) + '）' if changed else ''
            warnings.append('本轮期间项目目录中有工作副本以外的文件变化' + names +
                            '，可能来自其他操作，请核对原件。')
    if warnings:
        entry['boundary_warning'] = ''.join(warnings)
        service.store.event(task['id'], attempt['id'], 'workspace_boundary_warning',
                            {'kind': scope['kind'], 'workspace': scope['workspace'],
                             'warning': entry['boundary_warning']}, db)
