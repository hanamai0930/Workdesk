"""Local search over visible workspaces. Keep the source text and file contents local."""
from heapq import nlargest
import json
import re

from . import memory_privacy
from .discussion_references import workspace_message_href
from .result_records import delivered_answer
from .workspace_context import AnswerReference, work_sources


# The room writer stamps updated after adding messages. Also account for a
# restored room whose latest message is newer than the storage timestamp.
_LATEST = "max(updated,coalesce(data->>'$.messages[#-1].at',0))"
_ROOM = "kind='discussion_room' AND data->>'$.location.chat_id' IS NOT NULL"
_ESCAPED = r"instr(data,'\u')"
_PAGE = 24
_MISSING = object()


def ensure_index(db):
    """Ordinary SQLite indexes, containing only timestamps, IDs and escape offsets."""
    db.execute(f"""CREATE INDEX IF NOT EXISTS search_room_latest ON collaboration(
        {_LATEST} DESC, id DESC, {_ESCAPED}) WHERE {_ROOM}""")
    db.execute("""CREATE INDEX IF NOT EXISTS search_units_item ON collaboration(json_extract(data,'$.item_id'))
        WHERE kind='work_unit_run'""")


def _candidate(query):
    # SQLite LIKE folds ASCII while Python IGNORECASE also handles Unicode.
    # Only narrow on an unescaped run where a miss is conclusive. Keep old
    # JSON escapes and the four extra ASCII case equivalents for exact review.
    runs = ['']
    for ch in query:
        if ch in '"\\/' or ord(ch) < 32 or (not ch.isascii() and ch.lower() != ch.upper()):
            runs.append('')
        else:
            runs[-1] += ch
    fragment = max(runs, key=len)
    if not fragment:
        return '1', []
    literal = '%' + fragment.replace('!', '!!').replace('%', '!%').replace('_', '!_') + '%'
    terms = [_ESCAPED]
    for char, variants in (('i', 'İı'), ('s', 'ſ'), ('k', 'K')):
        if char in fragment.lower():
            terms.extend(f"instr(data,'{variant}')" for variant in variants)
    # Discard hits in IDs, drafts and other metadata before sending whole
    # rooms over the owner bridge. Only the final Python match is displayed.
    terms.append("""(data LIKE ? ESCAPE '!' AND EXISTS (
        SELECT 1 FROM json_each(data,'$.messages') m
        WHERE json_extract(m.value,'$.text') LIKE ? ESCAPE '!'))""")
    return ' OR '.join(terms), [literal, literal]


def _rooms(db, query):
    candidate, args = _candidate(query)
    index = db.execute("SELECT 1 FROM sqlite_master WHERE type='index' AND name='search_room_latest'").fetchone()
    hint = 'INDEXED BY search_room_latest' if index else ''
    cursor = ()
    while True:
        seek = f'AND ({_LATEST},id)<(?,?)' if cursor else ''
        rows = db.execute(f"""SELECT {_LATEST},id,data FROM collaboration {hint}
            WHERE {_ROOM} {seek} AND ({candidate})
            ORDER BY {_LATEST} DESC,id DESC LIMIT {_PAGE}""", (*cursor, *args)).fetchall()
        if not rows:
            return
        cursor = tuple(rows[-1])[:2]
        yield cursor[0], [json.loads(row[2]) for row in rows]
        if len(rows) < _PAGE:
            return


def _visible(db, projects, chats, sources):
    # Recheck the actual message location, including cross-channel instructions.
    ids = {place['chat_id'] for _, place, _, _ in sources} - chats.keys()
    if ids:
        chats.update(dict.fromkeys(ids, _MISSING))
        for chat, project in db.execute("""SELECT c.id,json_extract(c.data,'$.project_id') FROM json_each(?) wanted
                CROSS JOIN collaboration c ON c.id=wanted.value WHERE c.kind='workspace_chat'""",
                (json.dumps(list(ids)),)):
            if project is None or project in projects:
                chats[chat] = project
    for project, place, record, href in sources:
        if chats[place['chat_id']] == project:
            yield place, record, href


def _work_records(db, projects, chats):
    sources = list(work_sources(db, projects, include_index=True))
    visible = list(_visible(db, projects, chats, sources))
    refs = {record for _, record, _ in visible if isinstance(record, AnswerReference)}
    answers = {}
    if refs:
        # Return only final answers, never the full protocol log. Older DeepSeek
        # tasks still pass through the bound native event recovery path.
        for attempt, task, started, session, provider, text, ended, partner, run in db.execute("""
                SELECT a.id,a.task_id,a.started,a.session_id,json_extract(t.spec,'$.provider'),
                    json_extract(a.result,'$.answer'),json_extract(a.result,'$.ended_at'),
                    json_extract(a.result,'$.partner_id'),json_extract(a.result,'$.partner_run_id')
                FROM attempts a JOIN tasks t ON t.id=a.task_id
                WHERE a.id IN (SELECT value FROM json_each(?)) AND a.state='COMPLETED'""",
                (json.dumps([r.attempt_id for r in refs]),)):
            ref = AnswerReference(task, attempt)
            if ref not in refs:
                continue
            if not text:
                text = delivered_answer(db, {'id':attempt, 'task_id':task, 'session_id':session,
                    'state':'COMPLETED', 'result':{'partner_run_id':run, 'partner_id':partner}})
            if isinstance(text, str) and text.strip():
                answers[ref] = {'role':'assistant', 'text':text, 'at':ended or started, 'member':{'provider':provider}}
    for place, record, href in visible:
        if isinstance(record, AnswerReference):
            record = answers.get(record)
        if record:
            yield place, record, href


def _hit(place, record, href, pattern):
    kind = record['role']
    if kind not in ('user','assistant','file','task'):
        return None
    text = record['text']
    match = pattern.search(text)
    if not match:
        return None
    if href is None:
        href = workspace_message_href(place, record['id'])
    if kind in ('user','assistant'):
        if '/message/' in href:
            kind = 'message'
        else:
            kind = 'answer' if kind == 'assistant' else 'instruction'
    # A linked filename in an older reply is a locator, not a saved version.
    if kind == 'answer' and '/activity/' in href:
        link = next((m for m in re.finditer(r'\[([^\]\n]{1,240}\.[^\]\n]{1,12})\]\(', text)
                     if pattern.search(m[1])), None)
        if link:
            kind = 'attachment'
            text = link[1]
            match = pattern.search(text)
    start, end = match.span()
    return {'href':href, 'kind':kind, 'chat_id':place['chat_id'], 'channel':place['channel'],
           'side':place.get('side','chat'), 'at':record['at'],
           'author':(record.get('member') or {}).get('provider'), 'version':record.get('version'),
           'before':('…' if start > 35 else '') + text[max(0, start-35):start],
           'match':match.group(), 'after':text[end:end+65] + ('…' if end+65 < len(text) else '')}


def _rank(hit):
    return hit['kind']=='file',hit['kind']=='attachment',hit['at'],hit['href']


def search(service, query):
    if not isinstance(query,str) or not query.strip() or len(query)>200:
        raise ValueError('请输入 1 至 200 字的搜索内容。')
    pattern = re.compile(re.escape(query.strip()), re.IGNORECASE)
    latest = {}

    def collect(records):
        for place, record, href in records:
            hit = _hit(place, record, href, pattern)
            if hit:
                # Collaboration stages can share one record link.
                key = hit['href']
                if key not in latest or hit['at'] > latest[key]['at']:
                    latest[key] = hit

    with service.store.read() as db:
        projects = {p['id'] for p in service.work_records.projects(db)}
        chats = {}
        collect(_work_records(db, projects, chats))
        for bound, rooms in _rooms(db, query.strip()):
            sources = [(room['project_id'], message.get('location', room['location']), message, None)
                       for room in rooms for message in reversed(list(memory_privacy.shared_messages(room)))]
            collect(_visible(db, projects, chats, sources))
            if len(latest) > 40:
                last = nlargest(40, latest.values(), key=_rank)[-1]
                # A tied timestamp can still win via its href.
                if last['kind'] in ('file', 'attachment') or last['at'] > bound:
                    break
    return {'hits':nlargest(40, latest.values(), key=_rank), 'more':len(latest)>40, 'no_dispatch':True}
