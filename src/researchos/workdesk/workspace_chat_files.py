"""Files explicitly linked by a completed native reply in its own chat-work folder."""
from pathlib import Path
import re
from urllib.parse import unquote
from uuid import UUID

from . import workspace
from .store import digest


# Only consider Markdown destinations. Never walk the work tree, expose scratch
# directories, or interpret a path supplied by the file request as a new grant.
_TARGET = re.compile(r'\]\(\s*(?:<([^<>\r\n]{1,1024})>|((?:[^\s()<>]|\([^()\s]{1,240}\)){1,1024}))'
                     r'(?:[ \t]+"[^"\r\n]*")?\s*\)')


def _names(text, root):
    seen = set()
    for match in _TARGET.finditer(text):
        try:
            path = unquote(match[1] or match[2], errors='strict').replace('\\', '/')
            if re.match(r'^file:///[a-z]:/', path, re.I):
                path = path[8:]
            if re.match(r'^/?[a-z]:/', path, re.I):
                path = Path(path.removeprefix('/')).relative_to(root).as_posix()
            name = workspace.relative(path.removeprefix('./'))
        except ValueError:
            continue
        if (name in seen or any(ord(c) < 32 or c in '<>"|?*' for c in name)
                or any(p.startswith('.') or p.lower() in workspace.SKIP_DIRS or Path(p).is_reserved()
                       for p in name.split('/'))):
            continue
        seen.add(name)
        yield name
        if len(seen) >= 32:
            return


def _root(service, room, message, task, attempt):
    source = message['source']
    scope = (attempt.get('baseline') or {}).get('room_boundary') or {}
    result = attempt.get('result') or {}
    spec = task['spec']
    group = spec.get('cooperative') or {}
    folder = service.locations.data / 'tasks' / str(UUID(task['id'])) / 'chat-work'
    location = message.get('location') or {}
    if (room.get('project_id') or task.get('project_id') or message.get('role') != 'assistant'
            or any(location.get(k) != room['location'][k] for k in ('chat_id', 'channel'))
            or spec.get('execution') != 'partner_native' or group.get('room_id') != room['id']
            or group.get('room_operation') != 'message' or source.get('in_reply_to') not in group.get('source_message_ids', ())
            or scope.get('kind') != 'standalone' or group.get('standalone_access') not in ('workspace','auto','full')
            or scope.get('permission') != group['standalone_access'] or spec.get('access') != scope['permission']
            or scope.get('workspace') != str(folder) or attempt['workspace'] != str(folder)
            or attempt['state'] != 'COMPLETED' or attempt.get('stop_requested') or result.get('stop_requested')
            or not source.get('run_id') or result.get('partner_run_id') != source['run_id']
            or source.get('task_id') != task['id'] or source.get('attempt_id') != attempt['id']
            or result.get('owner') != attempt['owner'] or attempt['task_id'] != task['id']
            or result.get('task_id') != task['id'] or result.get('attempt_id') != attempt['id']
            or not any(r.get('reply_id') == message['id'] and r.get('attempt_id') == attempt['id']
                       and r['message_id'] == source['in_reply_to'] and r.get('status') == 'completed'
                       for r in room.get('replies', ()))):
        raise ValueError('文件与原聊天回复不一致。')
    return workspace.plain(folder, service.locations.data)


def _manifest(folder, message, *, historical=False, service=None):
    records = {}
    for name in _names(message['text'], folder):
        try:
            if historical:
                # No digest was recorded by older builds. Don't present a later
                # replacement as an original delivery.
                path = workspace.plain(folder / name, folder)
                if workspace.io_path(path).stat().st_mtime > message['at']:
                    continue
            if service and not historical:
                from .workspace_fingerprints import observe
                records[name] = observe(service, folder, name)
                continue
            blob = workspace.describe_file(folder, name)
        except (OSError, ValueError):
            continue
        records[name] = {'sha256': blob['sha256'], 'bytes': blob['bytes']}
    return records


def capture(service, room, message, task, attempt):
    if ((attempt.get('baseline') or {}).get('room_boundary') or {}).get('kind') != 'standalone':
        return
    if '](' not in message['text']:
        return
    # An empty recorded set must stay empty even if files appear after completion.
    message['chat_manifest'] = {}
    try:
        folder = _root(service, room, message, task, attempt)
        message['chat_manifest'] = _manifest(folder, message, service=service)
    except (OSError, ValueError):
        pass  # A missing folder must not discard the native reply or retry it.


def _version(message):
    source = message['source']
    return digest([message['id'], source['task_id'], source['attempt_id'], source['run_id'],
                   message['text'], message.get('chat_manifest')])


def decorate(service, db, room, message):
    """Only send an opaque locator. Resolve pre-upgrade links lazily on visibility."""
    source = message.get('source') or {}
    if (not room.get('project_id') and message.get('role') == 'assistant' and not message.get('kind')
            and all(source.get(k) for k in ('task_id', 'attempt_id', 'run_id'))):
        saved = message.get('chat_manifest')
        historical = False
        if saved is None and '](' in message['text']:
            folder = service.locations.data / 'tasks' / source['task_id'] / 'chat-work'
            if next(_names(message['text'], folder), None):
                historical = db.execute("""SELECT 1 FROM attempts WHERE id=? AND task_id=? AND state='COMPLETED'
                    AND baseline->>'$.room_boundary.kind'='standalone'""",
                    (source['attempt_id'], source['task_id'])).fetchone() is not None
        if saved or historical:
            message['chat_files_version'] = _version(message)
    message.pop('chat_manifest', None)


def resolve(service, db, room, message, version):
    source = message.get('source') or {}
    if (not all(source.get(k) for k in ('task_id', 'attempt_id', 'run_id')) or message.get('kind')
            or version != _version(message)):
        raise ValueError('聊天文件版本已变化，请重新打开原回复。')
    service.work_records.guard(db, 'task', source['task_id'])
    task = service.store.task(source['task_id'], db)
    attempt = service.store.attempt(source['attempt_id'], db)
    folder = _root(service, room, message, task, attempt)
    manifest = message.get('chat_manifest')
    if manifest is None:
        manifest = _manifest(folder, message, historical=True)
    return folder, manifest
