"""Read original workspace records and preserve their locators in native turns."""
import json

from .discussion_references import workspace_message_href
from .discussion_rooms import KIND, excerpt, text_hash, topic_terms


def originals(db, room):
    location = room['location']
    rows = db.execute("""SELECT data FROM collaboration WHERE kind=? AND id<>?
        AND json_extract(data,'$.project_id')=? AND json_extract(data,'$.location.chat_id') IS NOT NULL
        ORDER BY updated DESC""", (KIND, room['id'], room['project_id']))
    for source in (room, *(json.loads(raw) for raw, in rows)):
        place = source['location']
        for message in reversed(source['messages']):
            yield place, message, workspace_message_href(place, message['id'])
    rows = db.execute("""SELECT data FROM collaboration WHERE kind='workspace_work'
        AND json_extract(data,'$.project_id')=? ORDER BY updated DESC""", (room['project_id'],))
    from urllib.parse import quote
    for raw, in rows:
        work = json.loads(raw)
        for instruction in reversed(work['instructions']):
            place = instruction['origin']
            href = '#workspace/' + '/'.join(quote(part, safe='') for part in
                                            (place['chat_id'], place['channel'], 'work', 'task', work['id']))
            message = {**instruction, 'revision': 1, 'role': 'user', 'member': {'provider': work['partner_id']}}
            yield {**place, 'side': 'work'}, message, href


def locate(place, message, href):
    return {'location': place, 'message_id': message['id'], 'revision': message['revision'],
            'text_sha256': text_hash(message['text']), 'href': href, 'at': message['at'],
            'author': (message.get('member') or {}).get('provider'), 'role': message['role']}


def context_for(db, room, provider, topic, excluded):
    terms = topic_terms(topic)
    chapter = (room.get('chapters') or [None])[-1]
    found = []
    for place, message, href in originals(db, room):
        if message['id'] in excluded or message['role'] not in ('user', 'assistant'):
            continue
        if message.get('source', {}).get('in_reply_to') in excluded and place == room['location']:
            continue
        same_chat = place['chat_id'] == room['location']['chat_id']
        author = (message.get('member') or {}).get('provider')
        own = author == provider or (author is None and place['channel'] == provider)
        layer = (0 if same_chat else 2) + (0 if own else 1)
        sample = message['text'].lower()
        score = sum(term in sample for term in terms)
        prior_chapter = chapter and same_chat and message['at'] <= chapter['at']
        if score or prior_chapter:
            found.append((layer, -score, -message['at'], place, message, href))
    result = []
    for layer, _, _, place, message, href in sorted(found, key=lambda item:item[:3])[:12]:
        body, cut = excerpt(message['text'],terms,950)
        result.append({**locate(place,message,href), 'text':body, 'layer':layer + 1,
                       **({'excerpt':cut} if cut else {})})
    return result


def search(db, room, query):
    query = query.strip().casefold()
    found = []
    for place, message, href in originals(db, room):
        if message['role'] not in ('user', 'assistant') or (query and query not in message['text'].casefold()):
            continue
        found.append({**locate(place,message,href), 'text':message['text']})
    return sorted(found,key=lambda value:value['at'],reverse=True)[:40]
