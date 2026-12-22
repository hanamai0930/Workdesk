"""Project original messages for a recipient before matching or making a copy.

The room keeps the original text. All offsets are Unicode code points like
discussion_references.selected_text. The saved marker is owned by Workdesk,
never by the caller or by the model. Older rows are checked at read time.
"""

import re


_SENTENCE = re.compile(r'[^。！？!?；;\r\n]+')
_DENY = re.compile(r"禁记|(?:不要|不准|禁止|(?<!分)别|不许|不得|不能)(?:给我)?(?:记(?!得)|保存|写入记忆|存入记忆|加入记忆|形成记忆)"
                   r"|(?:不必|不需要|无需)记住"
                   r"|不进记忆|(?:do not|don't) remember", re.I)
_PRIVATE = re.compile(r'只(?:希望|想|让|给|能让)?你(?:一个人)?(?:记|知道|看)|仅(?:限)?你(?:我)?(?:可读|知道|记|看)'
                      r'|仅两人可读|不共享|不公开|不要分享|别告诉|保密|私密|仅你我|只限你我|只在我们之间|keep (?:it|this) private', re.I)
_DIRECTIVE = re.compile(r'(?:[\s，,、：:。\-—“”「」请我只让就也你的这那此上一段条句个住吧了哦啊下不要再]|希望|刚才|前面|话|件事|内容|事情|来|私聊|消息)*')
_RECALL = re.compile(r'刚才|之前|上次|那件|那段|上面|接着|继续|复盘|回忆|记得|记住|私下|只有你|仅你我|保密|私密')
_TERMS = ('记', '保存', '公开', '分享', '共享', '保密', '私密', '知道', '你我', '可读', '看', '两人', '告诉', '我们之间')
_PREVIOUS = re.compile(r'刚才|上一[段条句]|前面|[这那](?:段|条|句|件事)')
_ENGLISH = re.compile(r'remember|private', re.I)
_NOTICE = re.compile(r'(?:此处|这里|本次|这次|本段|这段|我们|之间|当前|私聊|聊天|对话|记录|交流|内容|消息|请|的|\s)+'
                     r'(?:不公开|不共享|保密)[。！\s]*')


def identify(text, channel=None):
    """A directive applies to its sentence. A trailing directive covers its subject too."""
    if not isinstance(text, str) or not text:
        return None
    if not any(term in text for term in _TERMS) and not (('r' in text or 'R' in text) and _ENGLISH.search(text)):
        return None
    private = _PRIVATE.search(text)
    forbidden = _DENY.search(text)
    if not (forbidden or private):
        return None
    marker = {**({'forbidden': True} if forbidden else {}),
              **({'partner_id': channel if channel and channel != 'group' else ''} if private else {})}
    if len(text) > 65536:
        # The direct API can accept book-sized input. Do not manufacture
        # potentially millions of offsets when a directive is embedded in it.
        return marker
    sentences = [item for item in _SENTENCE.finditer(text) if item[0].strip()]
    modes = {}
    for i, item in enumerate(sentences):
        part = item[0]
        mode = 'forbidden' if _DENY.search(part) else 'private' if _PRIVATE.search(part) else ''
        if not mode:
            continue
        if modes.get(i) != 'forbidden':
            modes[i] = mode
        remainder = _DENY.sub('', _PRIVATE.sub('', part))
        if _DIRECTIVE.fullmatch(remainder):
            target = i + 1 if i == 0 or part.rstrip().endswith(('：', ':')) else i - 1
            if 0 <= target < len(sentences) and modes.get(target) != 'forbidden':
                modes[target] = mode
    spans = [{'start': sentences[i].start(), 'end': sentences[i].end(), 'mode': mode}
             for i, mode in sorted(modes.items())]
    if not spans:
        return None
    return {**marker, 'spans': spans}


def rules(message, channel=None):
    if 'memory_privacy' in message:
        marker = message['memory_privacy']
        return marker if isinstance(marker, dict) and marker else {'forbidden': True}
    if message.get('role', 'user') not in ('user', 'human'):
        return None
    return identify(message.get('text', message.get('content')), channel)


def bind_user(message, channel, *, recipients=()):
    marker = identify(message['text'], channel)
    if marker:
        if 'partner_id' in marker and (not marker['partner_id'] or any(p != channel for p in recipients)):
            raise ValueError('这段内容仅限两人阅读，请在指定伙伴的私聊中发送。')
        message['memory_privacy'] = marker
    return marker


def inherit(target, marker):
    """A generated answer may paraphrase anything it read. Never reuse input offsets."""
    if not marker:
        return
    prior = target.setdefault('memory_privacy', {})
    if marker.get('forbidden'):
        prior['forbidden'] = True
    if 'partner_id' in marker:
        prior['partner_id'] = marker['partner_id']


def inherit_reply(message, request, question):
    # Queued turns may predate the marker on the reservation.
    inherit(message, request.get('memory_privacy'))
    inherit(message, rules(question))


def protect_question(message, request):
    """A recall question can itself repeat a secret. Respect explicit public spans."""
    if not message.get('memory_privacy', {}).get('spans'):
        inherit(message, request.get('memory_privacy'))
    return message.get('memory_privacy') and not message['memory_privacy'].get('spans')


def restrict_previous(room, current):
    """Apply a standalone instruction such as 上一条不准记 to the adjacent turn.

    Keep original IDs, text, timestamps and hashes intact. A directive with
    its own subject or payload is scoped to that message instead.
    """
    marker = current.get('memory_privacy')
    text = current.get('text', current.get('content', ''))
    if (not marker or len(text) > 100 or not _PREVIOUS.search(text)
            or not _DIRECTIVE.fullmatch(_DENY.sub('', _PRIVATE.sub('', text)).rstrip('！!'))):
        return
    side = current.get('location', {}).get('side', 'chat')
    since = (room.get('chapters') or [{}])[-1].get('at', 0)
    prior = next((m for m in reversed(room['messages']) if m['role'] in ('user','human')
                  and m.get('location', {}).get('side', 'chat') == side), None)
    if not prior or since and prior.get('at', 0) <= since:
        return
    for message in room['messages']:
        if (message is not prior and (message.get('source') or {}).get('in_reply_to') != prior['id']
                and not (prior.get('turn_id') and message.get('turn_id') == prior['turn_id'])):
            continue
        old = rules(message, (room.get('location') or {}).get('channel'))
        message.pop('memory_privacy', None)
        message.pop('public_forward', None)
        inherit(message, old)
        inherit(message, marker)
    return prior


def project(message, marker, reader=None):
    """Return a view or None. Metadata on a partial record may itself contain private copies."""
    if not marker:
        return message
    own = bool(reader and reader == marker.get('partner_id'))
    spans = marker.get('spans')
    if spans is None:
        return message if own and not marker.get('forbidden') else None
    if not isinstance(spans, list) or not spans:
        return None
    text = message.get('text', message.get('content', ''))
    visible = []
    pos = 0
    for span in spans:
        if not isinstance(span, dict) or span.get('mode') not in ('private', 'forbidden'):
            return None
        start, end = span.get('start'), span.get('end')
        if type(start) is not int or type(end) is not int or not pos <= start < end <= len(text):
            return None
        visible.append(text[pos:start])
        if own and span.get('mode') == 'private':
            visible.append(text[start:end])
        pos = end
    visible.append(text[pos:])
    if own and not marker.get('forbidden') and all(span['mode'] == 'private' for span in spans):
        return message
    body = ' … '.join(piece for part in visible if (piece := part.strip(' \r\n\t。！？!?；;')))
    if not body:
        return None
    partial = {key: message[key] for key in ('id', 'revision', 'role', 'location', 'at', 'created', 'mentions')
               if key in message}
    return {**partial, 'text': body}


def public_text(text, fallback=''):
    record = project({'text': text}, identify(text))
    return record['text'] if record else fallback


def protected_work(work):
    return work.get('memory_privacy') or any(rules(i) for i in work.get('instructions', ()))


def room_markers(room, channel=None):
    """Resolve replies from older rooms without writing back or expanding their readership."""
    channel = channel or (room.get('location') or {}).get('channel')
    markers = {}
    prior = None
    for message in room.get('messages', ()):
        marker = rules(message, channel)
        if message.get('role', 'user') in ('user', 'human'):
            prior = marker
        elif not marker:
            question = (message.get('source') or {}).get('in_reply_to')
            basis = markers.get(question) if question else prior
            if basis:
                marker = {k: v for k, v in basis.items() if k != 'spans'} or {'forbidden': True}
        if marker:
            markers[message.get('id')] = marker
    return markers


def shared_messages(room):
    markers = room_markers(room)
    for message in room['messages']:
        row = project(message, markers.get(message.get('id')))
        if row:
            yield row


def api_history(row, content, partner, request):
    """Only the named partner can recall private history in a direct chat."""
    markers = room_markers(row, partner)
    reader = partner if markers and _RECALL.search(content) else None
    for message in row['messages']:
        if message.get('state') != 'COMPLETED' or not message.get('content'):
            continue
        marker = markers.get(message['id'])
        visible = project(message, marker, reader)
        if not visible:
            continue
        if reader and marker and marker.get('partner_id') == reader:
            inherit(request, {'partner_id': reader})
        # Drop attachment and API-search copies when only a fragment is public.
        yield message if visible is message else {**visible, 'content': visible['text']}


def private_reader(room, request, current):
    provider = request['member']['provider']
    channel = (room.get('location') or {}).get('channel')
    if (channel == provider and channel != 'group' and len(current.get('mentions', ())) <= 1
            and request.get('mode') not in ('relay', 'discussion', 'delegate')
            and (not request.get('stage') or request.get('stage') == 'work' and request.get('sender') == provider)
            and not current.get('forward_origin')):
        return provider


def history_view(room, current, request):
    """Filter before scoring recency. Only the live turn gets the full forbidden input."""
    reader = private_reader(room, request, current)
    markers = room_markers(room)
    direct = markers.get(current['id'])
    if direct and 'partner_id' in direct and not (reader and direct['partner_id'] == reader):
        raise ValueError('仅两人可读的消息不能转给其他伙伴。')
    inherit(request, direct)
    # An abstract visibility notice has no payload. A separate phrase may be
    # offered for manual publication only if the turn saw no private material.
    if (direct and len(markers) == 1 and _NOTICE.fullmatch(current['text'])
            and not any(current.get(key) for key in ('quotes', 'references', 'object_references', 'choice_reply'))):
        request['notice_only'] = True
    if not markers:
        return room, {}
    recall = reader if _RECALL.search(current['text']) else None
    messages, private = [], {}
    for msg in room['messages']:
        marker = markers.get(msg['id'])
        if not marker or msg['id'] == current['id']:
            messages.append(msg)
            continue
        visible = project(msg, marker, recall)
        if visible:
            messages.append(visible)
            if recall and marker.get('partner_id') == recall:
                private[msg['id']] = {'partner_id': recall}
    return {**room, 'messages': messages}, private
