"""Personal resources stored in the active Workdesk library and its backups."""

import base64
import binascii
import json
import re
import time
import unicodedata
from hashlib import sha256
from pathlib import PurePath
from urllib.parse import parse_qsl, unquote, urlencode, urlsplit
from uuid import UUID

from . import workspace
from .store import canonical, uid


MAX_FILE_BYTES = 8 * 1024 * 1024
MAX_FILE_BASE64 = 4 * ((MAX_FILE_BYTES + 2) // 3)
MAX_BODY = 262_144
MAX_NOTE = 4000
MAX_TITLE = 160
MIME_SYNTAX = re.compile(r'[a-zA-Z0-9][a-zA-Z0-9.+-]{0,63}/[a-zA-Z0-9][a-zA-Z0-9.+-]{0,63}')
PRESENTATIONS = {'.ppt', '.pptx', '.pptm', '.odp', '.key'}
SPREADSHEETS = {'.xls', '.xlsx', '.xlsm', '.ods', '.csv', '.tsv', '.numbers'}
COMMON_FIELDS = {'title', 'note', 'tags', 'collection_id'}
CONTENT_FIELDS = {'page': 'body', 'link': 'url', 'file': 'file'}
SUMMARY_FIELDS = '''r.id, r.collection_id, r.title, r.kind, r.category, r.note, r.tags,
    r.created, r.updated, r.trashed_at, r.revision, f.filename, f.mime, f.bytes, f.preview, f.sha256,
    w.project_id AS source_project_id, w.project_name AS source_project_name, w.file AS source_file'''
ITEM_JOINS = '''LEFT JOIN resource_space_files AS f ON f.item_id=r.id
    LEFT JOIN resource_space_workspaces AS w ON w.item_id=r.id'''


def valid_id(value):
    try:
        if not isinstance(value, str) or str(UUID(value)) != value:
            raise ValueError()
    except ValueError:
        raise ValueError('资料或收藏夹标识无效。') from None
    return value


def checked_text(value, label, limit, *, trim=True, required=False):
    if not isinstance(value, str) or len(value) > limit or '\x00' in value:
        raise ValueError(f'{label}须为不超过 {limit} 字的文字。')
    value.encode('utf-8')
    if trim:
        value = value.strip()
    if required and not value:
        raise ValueError(f'请输入{label}。')
    return value


def fold(value):
    return unicodedata.normalize('NFKC', value).casefold()


def label_legacy_collections(collections):
    """The catalog is always ordered by creation time and id, even during a search."""
    groups = {}
    for row in collections:
        groups.setdefault(fold(row['title']), []).append(row)
    used = set(groups)
    for rows in groups.values():
        if len(rows) == 1:
            continue
        number = 0
        for row in rows:
            while True:
                number += 1
                label = f"{row['title']} · 同名 {number}"
                if fold(label) not in used:
                    break
            used.add(fold(label))
            row['display_title'] = label


def read_sections(item, index):
    """Keep one canonical, searchable Markdown page. User Markdown is never parsed for boundaries."""
    body = item['body']
    if index['digest'] != sha256(body.encode()).hexdigest():
        # A client predating sections may have edited the Markdown. Always
        # show its full text instead of cutting it at obsolete offsets.
        return
    start = index['intro']
    item['intro'] = body[:start]
    sections = []
    for identity, title_size, body_size in index['sections']:
        start += len('\n\n## ' if start else '## ')
        title = body[start:start + title_size]
        start += title_size + 2
        sections.append({'id': identity, 'title': title, 'body': body[start:start + body_size]})
        start += body_size
    item['sections'] = sections


def edit_sections(db, item, changes):
    from .knowledge import put_object
    sections = list(item.get('sections', ()))
    if 'section' in changes:
        entry = changes['section']
        if (set(changes) != {'section'} or not isinstance(entry, dict)
                or set(entry) not in ({'title', 'body'}, {'id', 'title', 'body'})
                or not (item.get('collection_id') or sections)):
            raise ValueError('请在知识标题下单独新增或编辑内容。')
        title = checked_text(entry['title'], '内容标题', MAX_TITLE, required=True)
        text = checked_text(entry['body'], '知识内容', MAX_BODY, trim=False)
        if not text.strip():
            raise ValueError('请输入知识内容。')
        if '\n' in title or '\r' in title:
            raise ValueError('内容标题须为单行。')
        if 'id' in entry:
            index = next((i for i, old in enumerate(sections) if old['id'] == entry['id']), None)
            if index is None:
                raise ValueError('未找到该标题下的内容，请刷新后重试。')
            sections[index] = {'id': entry['id'], 'title': title, 'body': text}
        else:
            sections.append({'id': uid(), 'title': title, 'body': text})
    intro = checked_text(changes.get('intro', item.get('intro', item['body'])), '概述', MAX_BODY, trim=False)
    body = '\n\n'.join(([intro] if intro else []) + ['## ' + s['title'] + '\n\n' + s['body'] for s in sections])
    checked_text(body, '本标题下的全部内容', MAX_BODY, trim=False)
    put_object(db, 'knowledge_sections_v1', item['id'], {
        'intro': len(intro), 'digest': sha256(body.encode()).hexdigest(),
        'sections': [[s['id'], len(s['title']), len(s['body'])] for s in sections],
    })
    return body


def checked_tags(value):
    if not isinstance(value, list) or len(value) > 24:
        raise ValueError('每项资料最多保存 24 个标签。')
    result = {}
    for name in value:
        tag = checked_text(name, '标签', 64, required=True)
        result.setdefault(fold(tag), tag)
    return sorted(result.values(), key=fold)


def web_url(value):
    value = checked_text(value, '链接地址', 4000, required=True)
    parsed = urlsplit(value)
    if (parsed.scheme not in {'http', 'https'} or not parsed.hostname or parsed.username is not None
            or '\\' in value or any(ch.isspace() or ord(ch) < 32 or ord(ch) == 127 for ch in value)):
        raise ValueError('请输入完整的 HTTP 或 HTTPS 地址。')
    try:
        parsed.port
    except ValueError:
        raise ValueError('链接端口无效。') from None
    return value


def file_format(content):
    if content.startswith(b'\x89PNG\r\n\x1a\n') and content[12:16] == b'IHDR':
        return 'image/png', 'image', ''
    if content.startswith(b'\xff\xd8\xff'):
        return 'image/jpeg', 'image', ''
    if content.startswith((b'GIF87a', b'GIF89a')):
        return 'image/gif', 'image', ''
    if content.startswith(b'RIFF') and content[8:12] == b'WEBP':
        return 'image/webp', 'image', ''
    if content.startswith(b'%PDF-'):
        return 'application/pdf', 'pdf', ''
    try:
        if b'\x00' not in content:
            text = content.decode('utf-8-sig')
            if not any(ord(ch) < 32 and ch not in '\t\r\n\f' for ch in text[:MAX_BODY]):
                return 'text/plain', 'text', fold(text[:MAX_BODY])
    except UnicodeDecodeError:
        pass
    return 'application/octet-stream', None, ''


def file_fields(value):
    if not isinstance(value, dict) or set(value) != {'name', 'mime', 'data'}:
        raise ValueError('请提供文件名称、类型和内容。')
    name = checked_text(value['name'], '文件名', 255, trim=False, required=True)
    if not name.strip() or name.strip() in {'.', '..'} or any(ch in '/\\:' or ord(ch) < 32 for ch in name):
        raise ValueError('文件名须为单个名称。')
    mime = value['mime']
    if not isinstance(mime, str) or mime and not MIME_SYNTAX.fullmatch(mime):
        raise ValueError('文件类型格式无效。')
    encoded = value['data']
    if not isinstance(encoded, str) or len(encoded) > MAX_FILE_BASE64:
        raise ValueError('请选择 8 MiB 以内的文件。')
    try:
        content = base64.b64decode(encoded, validate=True)
    except (ValueError, binascii.Error):
        raise ValueError('文件内容编码无效。') from None
    if len(content) > MAX_FILE_BYTES:
        raise ValueError('请选择 8 MiB 以内的文件。')
    return file_record(name, content)


def file_record(name, content):
    trusted_mime, preview, search_text = file_format(content)
    suffix = PurePath(name).suffix.lower()
    if preview == 'image':
        category = 'image'
    elif suffix in PRESENTATIONS:
        category = 'presentation'
    elif suffix in SPREADSHEETS:
        category = 'spreadsheet'
    else:
        category = 'file'
    return category, {'filename': name, 'mime': trusted_mime, 'preview': preview, 'sha256': sha256(content).hexdigest(),
                      'bytes': len(content), 'content': content, 'search_text': search_text}


def item_dict(row, *, detail=False):
    item = dict(row)
    item['tags'] = json.loads(item['tags'])
    item['trashed'] = item['trashed_at'] is not None
    source = {key: item.pop('source_' + key) for key in ('project_id', 'project_name', 'file')}
    if source['project_id']:
        item['source_workspace'] = source
    if item['kind'] != 'file':
        for key in ('filename', 'mime', 'bytes', 'preview', 'sha256'):
            item.pop(key, None)
    if detail:
        if item['kind'] != 'page':
            del item['body']
        if item['kind'] != 'link':
            del item['url']
    return item


def item_index(row, filename=None):
    return fold('\n'.join(filter(None, (row['title'], row['note'], *row['tags'], row.get('body'), row.get('url'), filename))))


class ResourceSpace:
    def __init__(self, store):
        self.store = store

    def handlers(self, command_id, service):
        from .knowledge import save_scope, reindex, search
        from .references import import_bibtex, export_bibtex
        return {'knowledge.capture': lambda db,p: self.capture_knowledge(service,db,p),
                'knowledge.scope-save': lambda db,p: save_scope(db,p,command_id), 'knowledge.reindex': reindex, 'knowledge.search': search,
                'knowledge.bibtex-import': import_bibtex, 'knowledge.bibtex-export': export_bibtex,
                'resource-space.collection-create': self.collection_create, 'resource-space.create': self.create,
                'resource-space.import-workspace-file': lambda db,p: self.import_workspace_file(service, db, p),
                'resource-space.update': self.update, 'resource-space.trash': self.trash}

    def collection(self, db, identity):
        if identity is not None and not db.execute('SELECT 1 FROM resource_space_collections WHERE id=?',
                                                   (valid_id(identity),)).fetchone():
            raise ValueError('收藏夹不存在。')
        return identity

    def catalog(self, query='', collection_id=None, view='active'):
        if view not in ('active', 'trash'):
            raise ValueError('资料视图无效。')
        terms = dict.fromkeys(fold(checked_text(query, '搜索词', 300)).split())
        filters = ['r.trashed_at IS NULL' if view == 'active' else 'r.trashed_at IS NOT NULL']
        params = []
        with self.store.read() as db:
            if collection_id:
                self.collection(db, collection_id)
                filters.append('r.collection_id=?')
                params.append(collection_id)
            for term in terms:
                filters.append('(instr(r.search_text,?)>0 OR instr(f.search_text,?)>0 OR instr(w.search_text,?)>0)')
                params.extend((term, term, term))
            order = 'r.updated DESC,r.id' if view == 'active' else 'r.trashed_at DESC,r.id'
            rows = db.execute(f'SELECT {SUMMARY_FIELDS} FROM resource_space_items AS r {ITEM_JOINS} '
                              f'WHERE {" AND ".join(filters)} ORDER BY {order}', params)
            items = [item_dict(row) for row in rows]
            collections = [dict(row) for row in db.execute('SELECT * FROM resource_space_collections ORDER BY created,id')]
        label_legacy_collections(collections)
        return {'items': items, 'collections': collections}

    def read_item(self, db, identity):
        row = db.execute(f'SELECT {SUMMARY_FIELDS},r.body,r.url FROM resource_space_items AS r {ITEM_JOINS} WHERE r.id=?',
                         (valid_id(identity),)).fetchone()
        if not row:
            raise ValueError('资料不存在。')
        result = item_dict(row, detail=True)
        if result['kind'] == 'page':
            from .knowledge import get_object
            origin = get_object(db, 'knowledge_origin_v1', identity)
            if origin:
                result['knowledge_origin'] = origin
            index = get_object(db, 'knowledge_sections_v1', identity)
            if index:
                read_sections(result, index)
        return result

    def item(self, identity):
        with self.store.read() as db:
            return {'item': self.read_item(db, identity)}

    def file(self, identity):
        with self.store.read() as db:
            row = db.execute('SELECT filename,mime,preview,sha256,bytes,content FROM resource_space_files WHERE item_id=?',
                             (valid_id(identity),)).fetchone()
        if not row:
            raise ValueError('资料文件不存在。')
        content = row['content']
        if len(content) != row['bytes'] or sha256(content).hexdigest() != row['sha256']:
            raise ValueError('保存的资料文件未通过完整性检查。')
        return {'file': {'name': row['filename'], 'mime': row['mime'], 'preview': row['preview'], 'sha256': row['sha256'],
                         'bytes': row['bytes'], 'data': base64.b64encode(content).decode('ascii')}}

    def collection_create(self, db, payload):
        if set(payload) - {'title', 'description'}:
            raise ValueError('收藏夹字段无效。')
        title = checked_text(payload.get('title'), '方向名称', MAX_TITLE, required=True)
        key = fold(title)
        if any(fold(row[0]) == key for row in db.execute('SELECT title FROM resource_space_collections')):
            raise ValueError('已有同名知识方向。请直接选择已有方向，或换一个新名称。')
        now = time.time()
        row = {'id': uid(), 'title': title,
               'description': checked_text(payload.get('description', ''), '收藏夹说明', 1000),
               'revision': 1, 'created': now, 'updated': now}
        db.execute('INSERT INTO resource_space_collections(id,title,description,revision,created,updated) '
                   'VALUES (?,?,?,?,?,?)', tuple(row[k] for k in ('id','title','description','revision','created','updated')))
        return {'collection': row, 'no_dispatch': True}

    def fields(self, db, payload):
        changes = {}
        if 'title' in payload:
            changes['title'] = checked_text(payload['title'], '标题', MAX_TITLE, required=True)
        if 'note' in payload:
            changes['note'] = checked_text(payload['note'], '备注', MAX_NOTE)
        if 'tags' in payload:
            changes['tags'] = checked_tags(payload['tags'])
        if 'collection_id' in payload:
            changes['collection_id'] = self.collection(db, payload['collection_id'])
        if 'body' in payload:
            changes['body'] = checked_text(payload['body'], '页面正文', MAX_BODY, trim=False)
        if 'url' in payload:
            changes['url'] = web_url(payload['url'])
        return changes

    def create(self, db, payload):
        kind = payload.get('kind')
        if (not isinstance(kind, str) or kind not in CONTENT_FIELDS
                or set(payload) - (COMMON_FIELDS | {'kind', CONTENT_FIELDS[kind]})):
            raise ValueError('资料类型或字段无效。')
        file = file_fields(payload.get('file')) if kind == 'file' else None
        return self.save_item(db, kind, self.fields(db, payload), file)

    def capture_knowledge(self, service, db, payload):
        """Publish a user-edited note, never grant a project access as a side effect."""
        from .knowledge import put_object
        if set(payload) - {'title', 'body', 'category', 'collection_id', 'direction', 'source', 'title_only'}:
            raise ValueError('知识条目字段无效。')
        category = payload.get('category')
        if category not in ('专业知识', '长期共识'):
            raise ValueError('请选择知识条目的类型。')
        title = checked_text(payload.get('title'), '标题', MAX_TITLE, required=True)
        if 'title_only' in payload and (payload['title_only'] is not True or 'source' in payload or payload.get('body')):
            raise ValueError('收录已有资料时请保留正文。')
        body = checked_text(payload.get('body'), '正文', MAX_BODY, required='title_only' not in payload)
        origin = self.knowledge_origin(service, db, payload['source']) if 'source' in payload else None
        if payload.get('collection_id'):
            if payload.get('direction'):
                raise ValueError('请选择已有方向或新建一个方向。')
            collection = self.collection(db, payload['collection_id'])
        else:
            # "New direction" must never inherit project access from an existing
            # namesake. Only an explicitly selected collection_id may reuse one.
            collection = self.collection_create(db, {'title': payload.get('direction')})['collection']['id']
        same = db.execute('''SELECT id FROM resource_space_items WHERE kind='page' AND collection_id=?
            AND title=? AND body=? AND trashed_at IS NULL AND json_extract(tags,'$[0]')=? LIMIT 1''',
                          (collection, title, body, category)).fetchone()
        if same:
            item = self.read_item(db, same[0])
            previous = item.get('knowledge_origin')
            # Keep the first valid link. Only an explicit, newly checked source
            # can repair a missing link, never a plain edit or a caller's URL.
            if origin and origin != previous and not self.origin_current(service, db, previous):
                put_object(db, 'knowledge_origin_v1', item['id'], origin)
                db.execute('UPDATE resource_space_items SET updated=?,revision=revision+1 WHERE id=?',
                           (time.time(), item['id']))
                item = self.read_item(db, item['id'])
            return {'item': item, 'existing': True, 'no_dispatch': True}
        result = self.save_item(db, 'page', {'title':title, 'body':body, 'tags':[category],
                                             'collection_id':collection}, None)
        if origin:
            put_object(db, 'knowledge_origin_v1', result['item']['id'], origin)
            result['item']['knowledge_origin'] = origin
        return result

    @classmethod
    def origin_current(cls, service, db, origin):
        """Revalidate the original v1 locator without navigating to it or copying its text."""
        if not isinstance(origin, dict) or not isinstance(origin.get('href'), str):
            return False
        href = origin['href']
        try:
            if origin.get('kind') == 'message':
                match = re.fullmatch(r'#workspace/([^/]+)/([^/]+)/(?:chat|work)/message/([^/]+)', href)
                if not match:
                    return False
                chat, channel, message = map(unquote, match.groups())
                ref = {k:v for k,v in origin.items() if k != 'href'}
                ref.update(chat_id=chat, channel=channel, message_id=message)
            elif origin.get('kind') == 'memory' and href.startswith('#resources/memory?'):
                ref = dict(parse_qsl(href.partition('?')[2], strict_parsing=True, max_num_fields=3))
                ref.update(kind='memory', revision=int(ref['revision']))
            else:
                return False
            return cls.knowledge_origin(service, db, ref) == origin
        except (ValueError, KeyError):
            return False

    @staticmethod
    def knowledge_origin(service, db, ref):
        # Build links from a verified local record. Never trust a submitted href or store its text twice.
        if not isinstance(ref, dict) or type(ref.get('revision')) is not int or ref['revision'] < 1:
            raise ValueError('知识来源版本无效。')
        if ref.get('kind') == 'memory' and set(ref) == {'kind','project_id','id','revision'}:
            project = valid_id(ref['project_id'])
            identity = checked_text(ref['id'], '记忆编号', 160, required=True)
            row = db.execute("""SELECT data FROM collaboration WHERE kind='project_memory' AND id=?
                AND NOT EXISTS(SELECT 1 FROM collaboration WHERE kind='project_memory'
                    AND json_extract(data,'$.supersedes')=? AND json_extract(data,'$.state')='ACTIVE')""",
                             (identity, identity)).fetchone()
            info = json.loads(row[0]) if row else {}
            # Knowledge may be shared with other partners. Recheck the stored scope
            # in the same transaction, before creating a direction or reusing an entry.
            if (info.get('state') != 'ACTIVE' or info.get('project_id') != project
                    or info.get('private_partner')
                    or info.get('revision') != ref['revision'] or info.get('record_type') == 'conversation'
                    or len(info.get('body', '')) > 320 or len(info.get('condition', '')) > 200):
                raise ValueError('项目记忆已变更或失效，请重新选择。')
            return {'kind':'memory', 'href':'#resources/memory?' + urlencode(
                {'project_id':project, 'id':identity, 'revision':ref['revision']})}
        message_fields = {'kind', 'chat_id', 'channel', 'message_id', 'revision', 'text_sha256'}
        if ref.get('kind') == 'message' and set(ref) in (message_fields, message_fields | {'start', 'end'}):
            from . import memory_privacy
            from .discussion_rooms import text_hash
            from .discussion_references import workspace_message_href
            if not all(isinstance(ref[k], str) for k in message_fields - {'revision'}):
                raise ValueError('聊天来源无效。')
            room = service.workspace_chats.room(db, ref['chat_id'], ref['channel'])
            message = next((m for m in room['messages'] if m['id']==ref['message_id']), None)
            if (not message or message['role'] not in ('user','assistant') or message['revision']!=ref['revision']
                    or text_hash(message['text'])!=ref['text_sha256']):
                raise ValueError('聊天原文已变更，请重新选择。')
            origin = {'kind':'message', 'revision':ref['revision'], 'text_sha256':ref['text_sha256'],
                      'href':workspace_message_href(message.get('location') or room['location'], message['id'])}
            if 'start' in ref:
                # The editor may rewrite the note. Keep only offsets into the verified original.
                start, end = ref['start'], ref['end']
                if (type(start) is not int or type(end) is not int or not 0 <= start < end <= len(message['text'])
                        or not message['text'][start:end].strip()):
                    raise ValueError('聊天选段无效，请重新选择。')
                origin.update(start=start, end=end)
            # A subsequent turn can tighten permissions without changing the
            # original message's text, digest or revision. Check its reply chain too.
            marker = memory_privacy.room_markers(room).get(message['id'])
            if marker:
                if marker.get('pending'):
                    raise ValueError('伙伴还在确认这条消息的共享范围，请稍后从原会话重新选择。')
                if ('start' not in ref or not memory_privacy.project(message, marker)
                        or any(s['start'] < end and s['end'] > start for s in marker['spans'])):
                    raise ValueError('所选原文含受限内容，无法收录到知识库。请重新选择可共享的部分。')
            return origin
        raise ValueError('知识来源无效。')

    def import_workspace_file(self, service, db, payload):
        if set(payload) != {'project_id', 'file', 'sha256'} or not re.fullmatch(r'[a-f0-9]{64}', str(payload['sha256'])):
            raise ValueError('请选择准确的工作区文件版本。')
        project = service.file_inspector.project(db, payload['project_id'])
        name = workspace.relative(payload['file'])
        workspace.select_files(project['root'], [name], service.locations.data, directories=False)
        record = workspace.read_blob(project['root'], name, MAX_FILE_BYTES)
        if record['sha256'] != payload['sha256']:
            raise ValueError('工作区文件版本已变化，请重新打开文件。')
        filename = PurePath(name).name
        source = (project['id'], project['name'], name)
        return self.save_item(db, 'file', {'title': filename[:MAX_TITLE]}, file_record(filename, record['raw']), source)

    def save_item(self, db, kind, fields, file, source=None):
        now = time.time()
        row = {'id': uid(), 'kind': kind, 'category': kind, 'note': '', 'tags': [], 'collection_id': None,
               'body': '' if kind == 'page' else None, 'url': None, 'revision': 1, 'created': now, 'updated': now,
               **fields}
        if 'title' not in row:
            raise ValueError('请输入标题。')
        if kind == 'link' and row['url'] is None:
            raise ValueError('请输入链接地址。')
        if file:
            row['category'], file = file
        row['search_text'] = item_index(row, file['filename'] if file else None)
        row['tags'] = canonical(row['tags'])
        db.execute('''INSERT INTO resource_space_items(id,kind,category,title,note,tags,collection_id,body,url,
            search_text,revision,created,updated) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)''',
                   tuple(row[k] for k in ('id','kind','category','title','note','tags','collection_id','body','url',
                                          'search_text','revision','created','updated')))
        if file:
            db.execute('''INSERT INTO resource_space_files(item_id,filename,mime,preview,sha256,bytes,content,search_text)
                VALUES (?,?,?,?,?,?,?,?)''',
                       (row['id'], *(file[k] for k in ('filename','mime','preview','sha256','bytes','content','search_text'))))
        if source:
            db.execute('INSERT INTO resource_space_workspaces(item_id,project_id,project_name,file,search_text) VALUES (?,?,?,?,?)',
                       (row['id'], *source, fold(' '.join(source[1:]))))
        return {'item': self.read_item(db, row['id']), 'no_dispatch': True}

    def checked_item(self, db, payload):
        row = self.read_item(db, payload['id'])
        if type(payload['revision']) is not int or row['revision'] != payload['revision']:
            raise ValueError('资料已更改，请刷新后重试。')
        return row

    def update(self, db, payload):
        if set(payload) != {'id', 'revision', 'changes'} or not isinstance(payload['changes'], dict) or not payload['changes']:
            raise ValueError('资料更新字段无效。')
        row = self.checked_item(db, payload)
        if row['trashed']:
            raise ValueError('请从回收站恢复后再编辑。')
        allowed = COMMON_FIELDS | ({CONTENT_FIELDS[row['kind']]} if row['kind'] != 'file' else set())
        if row['kind'] == 'page':
            allowed.add('section')
            if row.get('sections'):
                allowed = (allowed - {'body'}) | {'intro'}
        if set(payload['changes']) - allowed:
            raise ValueError('该资料类型不支持这些更新。')
        changes = self.fields(db, payload['changes'])
        if 'section' in payload['changes'] or 'intro' in payload['changes']:
            changes['body'] = edit_sections(db, row, payload['changes'])
        changes['search_text'] = item_index({**row, **changes}, row.get('filename'))
        if 'tags' in changes:
            changes['tags'] = canonical(changes['tags'])
        fields = ','.join(f'{field}=?' for field in changes)
        db.execute(f'UPDATE resource_space_items SET {fields},updated=?,revision=revision+1 WHERE id=?',
                   (*changes.values(), time.time(), row['id']))
        return {'item': self.read_item(db, row['id']), 'no_dispatch': True}

    def trash(self, db, payload):
        if set(payload) != {'id', 'revision', 'trashed'} or type(payload['trashed']) is not bool:
            raise ValueError('资料回收或恢复字段无效。')
        row = self.checked_item(db, payload)
        if row['trashed'] != payload['trashed']:
            now = time.time()
            db.execute('UPDATE resource_space_items SET trashed_at=?,updated=?,revision=revision+1 WHERE id=?',
                       (now if payload['trashed'] else None, now, row['id']))
            row = self.read_item(db, row['id'])
        return {'item': row, 'no_dispatch': True}
