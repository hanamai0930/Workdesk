"""Resolve inline partner outputs from the local receipt, never a model-supplied path."""
import base64
import hashlib
import json
import re
from collections import OrderedDict
from datetime import datetime
from threading import Lock

from . import memory_privacy, workspace
from .output_images import result_images


_DRAW = re.compile(
    r'(?P<verb>画|重绘|绘制|创作|生成|制作|设计|创造|做|来)(?P<count>[一两二三四五六七八九十几\d]+[张幅版套])?'
    r'(?:同样?风格的?)?')
_VISUAL = re.compile(r'海报|立绘|封面|壁纸|头像|插图|插画|肖像|照片|图片|图像|效果图|漫画|图标|绘画|艺术照|风景画|样图|图\b')
_SCENE = re.compile(r'[一两二三四五六七八九十几\d]+[只位朵条匹名个]')


def _picture_request(text):
    if re.search(r'生图|\b(?:draw|paint|(?:generate|make|create).{0,24}(?:image|poster|illustration))\b', text, re.I):
        return True
    for match in _DRAW.finditer(text):
        subject = text[match.end():match.end()+38].strip()
        if re.search(r'(折线|条形|柱状|饼|散点|流程|统计)图|电子表格|数据表', subject):
            continue
        if match['count'] and match['count'][-1] in '张幅':
            return True
        if match['verb'] in ('画', '重绘', '绘制') and (match['count'] or _SCENE.match(subject)):
            return True
        if match['verb'] != '画' and _VISUAL.search(subject):
            return True
    return False


def image_title_prompt(text):
    if not _picture_request(text):
        return ''
    return ('\n若本轮实际生成了图片，除非用户另有要求，请在最终回复中按成图顺序为每张图单列一行《标题》。'
            '沿用用户指定的文件名，未指定时以画面主体、动作或场景起简短具体的中文名，避免编号、路径和隐私信息。')


_REQUESTED = re.compile(
    r'(?:文件名(?:称)?(?:设为|为|用|是|叫|(?=[ \t:：《“「‘"\x60]))|(?:命名|取名|另存|保存)(?:为|成)|标题(?:用|为|是))'
    r'[ \t:：]*(?:[《“「‘"\x60]([^》”」’"\x60\n]{1,120})[》”」’"\x60]|([^，,。；;！!\s]{1,120}))')
_CAPTION = re.compile(r'(?m)^[\t #*_\-\d.、]*(?:图\d+[：: ]*)?《([^《》\n]{1,120})》[\t *_。]*$')
_INLINE = re.compile(r'(?:标题|题名|命名为|题为|画好了|完成了)[：: \t*]*《([^《》\n]{1,120})》')
_SUBJECT = re.compile(r'[\w· -]{2,32}(?=[，。！？；、,.;!\n]|$)')


def _subject(request):
    """Best effort for an older image-only turn. Avoid turning arbitrary instructions into filenames."""
    for draw in reversed(list(_DRAW.finditer(request))):
        match = _SUBJECT.match(request, draw.end())
        if match and (draw['count'] or _VISUAL.search(match[0]) or _SCENE.match(match[0])):
            return _stem(match[0])
    scene = re.sub(r'^(?:[@＠][^\s，,：:]+[\s，,：:]+)?', '', request.strip())
    match = _SUBJECT.match(scene)
    if match and _SCENE.match(match[0]):
        return _stem(match[0])
    return ''


def _stem(value):
    """A label is never a pathname or an extension supplied to the desktop shell."""
    value = re.sub(r'\.(?:png|jpe?g|webp|gif)$', '', value.strip(), flags=re.I).strip(' .')
    if (not value or re.search(r'[\x00-\x1f\x7f<>:"/\\|?*\u202a-\u202e\u2066-\u2069\ud800-\udfff]', value)
            or re.fullmatch(r'(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\..*)?', value, re.I)
            or re.fullmatch(r'(?:生成图片|image|img|output)?[-_ ]*[\da-f-]{8,}', value, re.I)):
        return ''
    value = value[:80].rstrip(' .')
    try:
        workspace.relative(value + '.png')
    except ValueError:
        return ''
    return value


def _filenames(images, request, answer, archived, stamp):
    # Only the current visible exchange, and a matching delivered file by content.
    # No model paths, internal event prompts, past turns or hidden reasoning.
    explicit = [a or b for a, b in _REQUESTED.findall(request)]
    titles = _CAPTION.findall(answer) or _INLINE.findall(answer)
    titles = ['' if title.strip() in ('标题', '图片标题', '作品标题', '未命名') else title for title in titles]
    fallback = _subject(request) or datetime.fromtimestamp(stamp).strftime('%Y年%m月%d日 %H时%M分的画作')
    used = set()
    for index, (_, mime, sha) in enumerate(images):
        choices = (explicit[index] if index < len(explicit) else '',
                   archived.get(sha, '').rsplit('/', 1)[-1],
                   titles[index] if index < len(titles) else titles[0] if len(titles) == 1 else '',
                   fallback)
        name, ext = fallback, mime.split('/')[1]
        for candidate in choices:
            stem = _stem(candidate)
            if stem:
                name = stem
                if mime == 'image/jpeg' and candidate.lower().endswith('.jpg'):
                    ext = 'jpg'
                break
        unique, n = name, 1
        while unique.casefold() in used:
            n += 1
            unique = f'{name}（{n}）'
        used.add(unique.casefold())
        yield unique + '.' + ext


def _image(data):
    if not isinstance(data, str) or not data or len(data) > 4 * ((workspace.MAX_BINARY + 2) // 3):
        return None
    try:
        raw = base64.b64decode(data, validate=True)
    except ValueError:
        return None
    if len(raw) > workspace.MAX_BINARY:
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
            (run['id'], marker, 2 * workspace.MAX_BINARY)):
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

    def _items(self, db, task, attempt, scope, owner, entry, archived=None):
        found = self._lookup(db, task, attempt)
        if not found:
            return
        run, session, images = found
        source = entry['source'] if scope == 'room' else None
        if source and (source.get('run_id') != run or source.get('session_id') != session):
            return
        if not images:
            return
        if scope == 'room':
            identity = entry['id']
            request = next((m for m in owner['messages'] if m['id'] == source.get('in_reply_to')
                            and m['role'] == 'user'), {})
            answer = entry.get('text', '')
            stamp = entry['at']
            private = memory_privacy.rules(entry) or memory_privacy.rules(request)
            if archived is None:
                archived = _archived(db, task, attempt)
            delivered = {i['sha256']: i['file'] for i in archived}
        else:
            identity = entry
            request = next((i for i in owner.get('instructions', ()) if i['attempt_id'] == attempt), None)
            if not request:
                return
            answer = db.execute("SELECT result->>'$.answer' FROM attempts WHERE id=? AND task_id=?",
                                (attempt, task)).fetchone()[0] or ''
            stamp = request['at']
            private = memory_privacy.protected_work(owner)
            version = owner.get('versions', {}).get(attempt) or {}
            delivered = {v['sha256']: f for f, v in version.get('manifest', {}).items()}
        names = _filenames(images, '' if private else request.get('text', ''),
                           '' if private else answer, {} if private else delivered, stamp)
        for (seq, _, sha), name in zip(images, names):
            yield {'source': 'native', 'scope': scope, 'owner': owner['id'], 'entry': identity,
                   'file': name, 'sha256': sha}, seq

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
            saved_images = list(_archived(db, task, attempt)) if archived and not linked else None
            if saved_images:
                items.extend(saved_images)
            if source.get('run_id'):
                native = [i for i, _ in self._items(db, task, attempt, 'room', room, message, saved_images)]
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
        return [i for i, _ in self._items(db, work['task_id'], attempt, 'work', work, attempt)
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
            row, item = (room, msg) if scope == 'room' else (work, entry)
            name, seq = next(((i['file'], n) for i, n in self._items(db, task, attempt, scope, row, item)
                              if i['sha256'] == sha), (None, None))
            run = _bound_run(db, task, attempt) if seq is not None else None
            if not run or source and (run['id'] != source['run_id'] or run['session_id'] != source['session_id']):
                raise ValueError(error)
            row = db.execute("SELECT data FROM core_partner_events WHERE seq=? AND run_id=?", (seq, run['id'])).fetchone()
            data = _payload(json.loads(row[0]), run) if row else None
            image = _image(data)
            if not image or image[1] != sha:
                raise ValueError(error)
            return {'kind': 'image', 'file': name, 'mime': image[0], 'sha256': sha, 'data': data, 'no_dispatch': True}
