"""Local search over visible workspaces. Keep the source text and file contents local."""
from heapq import nlargest
import re

from .workspace_context import originals


def _matches(db, projects, chats, pattern):
    # Use the same visibility, original-answer recovery and links as manual readback.
    for project_id in projects:
        room = {'id':'', 'project_id':project_id, 'messages':[]}
        for place, record, href in originals(db, room, include_index=True):
            if place['chat_id'] not in chats or chats[place['chat_id']] != project_id or record['role'] not in ('user','assistant','file','task'):
                continue
            text = record['text']
            match = pattern.search(text)
            if not match:
                continue
            kind = record['role']
            if kind in ('user','assistant'):
                if '/message/' in href:
                    kind = 'message'
                else:
                    kind = 'answer' if kind == 'assistant' else 'instruction'
            start, end = match.span()
            # A linked filename in an older reply is a locator, not a saved version.
            if kind == 'answer' and '/activity/' in href:
                link = next((m for m in re.finditer(r'\[([^\]\n]{1,240}\.[^\]\n]{1,12})\]\(', text)
                             if pattern.search(m[1])), None)
                if link:
                    kind = 'attachment'
                    text = link[1]
                    match = pattern.search(text)
                    start, end = match.span()
            yield {'href':href, 'kind':kind, 'chat_id':place['chat_id'], 'channel':place['channel'],
                   'side':place.get('side','chat'), 'at':record['at'],
                   'author':(record.get('member') or {}).get('provider'), 'version':record.get('version'),
                   'before':('…' if start > 35 else '') + text[max(0, start-35):start],
                   'match':match.group(), 'after':text[end:end+65] + ('…' if end+65 < len(text) else '')}


def search(service, query):
    if not isinstance(query,str) or not query.strip() or len(query)>200:
        raise ValueError('请输入 1 至 200 字的搜索内容。')
    pattern = re.compile(re.escape(query.strip()), re.IGNORECASE)
    with service.store.read() as db:
        visible = {p['id'] for p in service.work_records.projects(db)}
        chats = {c['id']:c['project_id'] for c in service.collaboration.all(db,'workspace_chat')
                 if c['project_id'] is None or c['project_id'] in visible}
        hits = _matches(db, set(chats.values()), chats, pattern)
        # Collaboration stages can share one record link. Keep just its most recent match.
        latest = {}
        for hit in hits:
            key = hit['href']
            if key not in latest or hit['at'] > latest[key]['at']:
                latest[key] = hit
        rows = nlargest(40,latest.values(),key=lambda hit:(hit['kind']=='file',hit['kind']=='attachment',hit['at'],hit['href']))
    return {'hits':rows, 'more':len(latest)>40, 'no_dispatch':True}
