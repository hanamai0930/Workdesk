"""Resolve inline partner outputs from the local receipt, never a model-supplied path."""
import base64
import hashlib
import json
from collections import OrderedDict
from threading import Lock

from .output_images import result_images
from .workspace import MAX_BINARY


def _image(data):
    if not isinstance(data, str) or not data or len(data) > 4 * ((MAX_BINARY + 2) // 3):
        return None
    try:
        raw = base64.b64decode(data, validate=True)
    except ValueError:
        return None
    if len(raw) > MAX_BINARY:
        return None
    if raw.startswith(b'\x89PNG\r\n\x1a\n') and raw[12:16] == b'IHDR':
        mime = 'image/png'
    elif raw.startswith(b'\xff\xd8\xff'):
        mime = 'image/jpeg'
    elif raw.startswith((b'GIF87a', b'GIF89a')):
        mime = 'image/gif'
    elif raw.startswith(b'RIFF') and raw[8:12] == b'WEBP':
        mime = 'image/webp'
    else:
        return None
    return mime, hashlib.sha256(raw).hexdigest()


def _payload(event, run):
    if (event.get('type') != 'event' or event.get('kind') != 'native_event' or event.get('run_id') != run['id']
            or event.get('partner_id') != run['partner_id'] or event.get('session_id') != run['session_id']):
        return None
    native = event.get('native') or {}
    params = native.get('params') or {}
    if run['partner_id'] == 'codex':
        item = params.get('item') or {}
        if (native.get('method') == 'item/completed' and params.get('threadId') == run['session_id']
                and run.get('native_turn_id') and params.get('turnId') == run['native_turn_id']
                and item.get('type') == 'imageGeneration' and item.get('status') == 'completed'
                and not item.get('failure')):
            return item.get('result')
    elif native.get('method') == 'session/update' and params.get('sessionId') == run['session_id']:
        # Only public ACP assistant messages. Input, thoughts and tool results are private.
        update = params.get('update') or {}
        content = update.get('content') or {}
        if update.get('sessionUpdate') == 'agent_message_chunk' and content.get('type') == 'image':
            return content.get('data')
    return None


def generated(db, run):
    """Read only this run. Return immutable locators, without carrying the bytes into chat JSON."""
    if not run.get('session_id') or not db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='core_partner_events'").fetchone():
        return
    marker = '"imageGeneration"' if run['partner_id'] == 'codex' else '"agent_message_chunk"'
    seen = set()
    for seq, raw in db.execute("""SELECT seq,data FROM core_partner_events
            WHERE run_id=? AND instr(data,?) AND length(CAST(data AS BLOB))<=? ORDER BY seq""",
            (run['id'], marker, 2 * MAX_BINARY)):
        try:
            image = _image(_payload(json.loads(raw), run))
        except (ValueError, AttributeError, TypeError, RecursionError):
            continue
        if image and image[1] not in seen:
            mime, sha = image
            seen.add(sha)
            yield seq, mime, sha
            if len(seen) == 12:
                break


def _bound_run(db, task, attempt):
    row = db.execute("""SELECT p.data FROM attempts a JOIN core_partner_objects p
            ON p.kind='run' AND p.id=a.result->>'$.partner_run_id'
            WHERE a.id=? AND a.task_id=? AND a.state='COMPLETED' AND NOT a.stop_requested
            AND a.result->>'$.state'='COMPLETED' AND a.result->>'$.owner'=a.owner
            AND a.result->>'$.task_id'=a.task_id AND a.result->>'$.attempt_id'=a.id
            AND a.result->>'$.session_id'=a.session_id AND a.result->>'$.partner_id'=p.data->>'$.partner_id'
            AND p.data->>'$.id'=p.id AND p.data->>'$.parent_attempt_id'=a.id
            AND p.data->>'$.parent_task_id'=a.task_id AND p.data->>'$.session_id'=a.session_id
            AND p.data->>'$.state'='COMPLETED' AND p.data->>'$.local_exit_confirmed'=1
            AND NOT coalesce(p.data->>'$.stop_requested',0)""", (attempt, task)).fetchone()
    return json.loads(row[0]) if row else None


def _archived(db, task, attempt):
    # event_attempt_kind avoids scanning the entire result library on each room refresh.
    for raw, in db.execute("""SELECT payload FROM events WHERE attempt_id=? AND kind='work_result_captured'
            AND task_id=? ORDER BY seq""", (attempt, task)):
        record = json.loads(raw)
        if record.get('files'):
            yield from result_images(record['result_id'], record['snapshot_hash'], record['files'])


class ImageOutputs:
    def __init__(self, service):
        self.s = service
        self._lock = Lock()
        self._completed = OrderedDict()

    def _lookup(self, db, task, attempt):
        # A service owns one data root. Cache only metadata of settled attempts, never image bytes.
        key = (task, attempt)
        with self._lock:
            if key in self._completed:
                self._completed.move_to_end(key)
                return self._completed[key]
        if not db.execute("SELECT 1 FROM sqlite_master WHERE name='core_partner_objects'").fetchone():
            return None
        run = _bound_run(db, task, attempt)
        if not run:
            return None
        value = (run['id'], run['session_id'], tuple(generated(db, run)))
        with self._lock:
            self._completed[key] = value
            if len(self._completed) > 2048:
                self._completed.popitem(last=False)
        return value

    def _items(self, db, task, attempt, scope, owner, entry, source=None):
        found = self._lookup(db, task, attempt)
        if not found:
            return
        run, session, images = found
        if source and (source.get('run_id') != run or source.get('session_id') != session):
            return
        for seq, mime, sha in images:
            ext = mime.split('/')[1]
            yield {'source': 'native', 'scope': scope, 'owner': owner, 'entry': entry,
                   'file': f'生成图片-{sha[:10]}.{ext}', 'sha256': sha}, seq

    def room(self, db, room, messages, *, archived=True):
        for message in messages:
            source = message.get('source') or {}
            task, attempt = source.get('task_id'), source.get('attempt_id')
            if message.get('role') != 'assistant' or message.get('kind') or not task or not attempt:
                continue
            items = list(message.get('output_images') or [])
            # Handoff has its own versioned file list and picture viewer. Don't
            # duplicate those thumbnails or turn intermediate files into deliveries.
            handoff = message.get('handoff') or {}
            linked = handoff.get('version') and handoff.get('directory') and (message.get('location') or {}).get('chat_id')
            if archived and not linked:
                items.extend(_archived(db, task, attempt))
            if source.get('run_id'):
                native = [i for i, _ in self._items(db, task, attempt, 'room', room['id'], message['id'], source)]
                if linked and native:
                    from .workspace_delegation import FILES
                    saved = db.execute('SELECT data FROM collaboration WHERE kind=? AND id=?',
                                       (FILES, FILES + ':' + message['id'])).fetchone()
                    baseline = json.loads(saved[0])['baseline'] if saved else {}
                    if baseline.get('version') == handoff['version']:
                        known = {f['sha256'] for f in baseline['manifest'].values()}
                        native = [i for i in native if i['sha256'] not in known]
                items = native + items
            if items:
                unique = {}
                for item in items:
                    unique.setdefault(item['sha256'], item)
                message['output_images'] = list(unique.values())[:12]

    def work(self, db, work, attempt, manifest=None):
        known = {f['sha256'] for f in (manifest or {}).values()}
        return [i for i, _ in self._items(db, work['task_id'], attempt, 'work', work['id'], attempt)
                if i['sha256'] not in known]

    def preview(self, scope, owner, entry, sha):
        error = '图片与原始回复不匹配或已不可用。'
        with self.s.store.read() as db:
            source = None
            if scope == 'room':
                room = self.s.collaboration.get(db, 'discussion_room', owner)
                msg = next((m for m in room['messages'] if m['id'] == entry and m['role'] == 'assistant'
                            and not m.get('kind')), None)
                source = (msg or {}).get('source') or {}
                if not source.get('run_id'):
                    raise ValueError(error)
                task, attempt = source.get('task_id'), source.get('attempt_id')
            elif scope == 'work':
                work = self.s.collaboration.get(db, 'workspace_work', owner)
                if not any(i['attempt_id'] == entry for i in work['instructions']):
                    raise ValueError(error)
                task, attempt = work['task_id'], entry
            else:
                raise ValueError(error)
            self.s.work_records.guard(db, 'task', task)
            seq = next((n for i, n in self._items(db, task, attempt, scope, owner, entry, source)
                        if i['sha256'] == sha), None)
            run = _bound_run(db, task, attempt) if seq is not None else None
            if not run or source and (run['id'] != source['run_id'] or run['session_id'] != source['session_id']):
                raise ValueError(error)
            row = db.execute("SELECT data FROM core_partner_events WHERE seq=? AND run_id=?", (seq, run['id'])).fetchone()
            data = _payload(json.loads(row[0]), run) if row else None
            image = _image(data)
            if not image or image[1] != sha:
                raise ValueError(error)
            return {'kind': 'image', 'mime': image[0], 'sha256': sha, 'data': data, 'no_dispatch': True}
