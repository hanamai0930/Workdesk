"""Project original messages for a recipient before matching or making a copy.

The room keeps the original text. All offsets are Unicode code points like
discussion_references.selected_text. The saved marker is owned by Workdesk,
never by the caller or by the model. Older rows are checked at read time.
"""

import re

from .privacy_trigger import begin_review, resolve_review, review_notice


_SENTENCE = re.compile(r'[^。！？!?；;\r\n]+')
# These three patterns also guard old records in the Go reader. The parity
# test checks the actual expressions, so adding an alias cannot update one side only.
_NEUTRAL = re.compile(r"保密(?:协议|条款|合同|制度|法律|法案|义务|条例|政策|声明|守则|规定)|分别记|分别保存|识别记|区别记|特别记")
_DENY = re.compile(r"禁记|(?:不要|不准|禁止|别|不许|不得|不能|不必|不需要|无需|不用|请勿|切勿)(?:再|给我)?(?:把|将)?(?:这|那|上|本|此)?(?:一)?(?:段|条|句|件事|次|部分|个)?(?:话|内容|消息|对话|事情|信息)?(?:记|保存|存下|留存|(?:写|存|录|放|加|纳|收)(?:入|到|进)|形成|作为|用于)(?:到|进|为|入)?(?:长期|你的|个人|共享)?(?:记忆)?|(?:不|别|勿|不要)(?:进|入|留|做|作)(?:长期)?记忆|(?:不|没必要)记住|不记录|不留痕|(?:do not|don['’]t|never) (?:remember|memorize|save|store|record)", re.I)
_PRIVATE = re.compile(r"只(?:希望|想|让|给|能让|能|允许)?你(?:一个人)?(?:可读|记|知道|能看|看)|(?:只有|只让|只限|只给|只在|仅限|仅)(?:你(?:和|与|跟|、)?我|我(?:和|与|跟|、)?你|我们(?:两人|俩|两个|两个人)?|两人|双方)(?:之间|可读|知道|可见|能看|可看|看|知晓|共享|保留|记住)?|仅(?:限)?你(?:可读|知道|记|看|可见)|你知我知|不(?:对外|向外|向其他人|向其他伙伴)?(?:共享|公开|分享|外传|外泄)|(?:不要|不准|禁止|别|不许|不得|不能|请勿|切勿)(?:再|去)?(?:把|将)?(?:这|那|上|本|此)?(?:一)?(?:段|条|句|件事|次|部分|个)?(?:话|内容|消息|对话|事情|信息|记录)?(?:对外|向外|跟别人|跟其他伙伴|向别人|向其他伙伴|给别人|让别人|让其他伙伴)?(?:分享|共享|透露|外传|外泄|转发|转告|公开|告诉|传给|发给|知道|看到|说出去)|保密|私密|keep (?:it|this) (?:private|between us)|(?:do not|don['’]t|never) (?:share|disclose|tell)|between (?:you and me|us)", re.I)
_DIRECTIVE = re.compile(r'(?:[\s，,、：:。!?！？；;\-—“”「」请我只让就也你的这那此上一下段条句个住吧了哦啊]|希望|刚才|之前|前面|后面|下面|全部|所有|话|件事|内容|事情|来|私聊|消息|关于|信息|记录|这一点|前文|上文|后文|以下|以上|接下来|不要|别再|不再)*')
# A request to keep something private does not itself ask to recall older secrets.
_RECALL = re.compile(r'刚才|之前|上次|那件|那段|上面|接着|继续|回忆|记得')
_PREVIOUS = re.compile(r'刚才|之前|上一[段条句]|前面|上文|[这那](?:段|条|句|件事)')
_NOTICE = re.compile(r'(?:此处|这里|本次|这次|本段|这段|我们|之间|当前|私聊|聊天|对话|记录|交流|内容|消息|请|的|\s)+'
                     r'(?:不公开|不共享|保密)[。！\s]*')
_PUBLIC = re.compile(r'^\s*(?:公开部分|可公开|可以共享|共享部分|以下公开)\s*[:：]')
_HEADING = re.compile(r'下面|以下|接下来|后面|后文|整段|全文')


def _notice_only(text):
    rest = _DENY.sub('', _PRIVATE.sub('', text))
    return _DIRECTIVE.fullmatch(re.sub(r'其他(?:的)?(?:伙伴|人|模型)|别人|任何人|大家|第三方|外人', '', rest))


def identify(text, channel=None):
    """Keep mixed sentences separate, but cover the full subject of a block directive."""
    if not isinstance(text, str) or not text:
        return None
    checked = _NEUTRAL.sub('·', text)
    private, forbidden = _PRIVATE.search(checked), _DENY.search(checked)
    if not (forbidden or private):
        return None
    marker = {**({'forbidden': True} if forbidden else {}),
              **({'partner_id': channel if channel and channel != 'group' else ''} if private else {})}
    if len(text) > 65536:
        return marker
    # Slice the original, never the normalized input. Offsets are Unicode code points.
    sentences = [item for item in _SENTENCE.finditer(text) if item[0].strip()]
    modes = {}
    block = None
    for i, item in enumerate(sentences):
        part = _NEUTRAL.sub('·', item[0])
        if _PUBLIC.match(part):
            block = None
        mode = 'forbidden' if _DENY.search(part) else 'private' if _PRIVATE.search(part) else None
        if mode:
            bare = _notice_only(part)
            next_line = i + 1 < len(sentences) and re.search(r'[\r\n]', text[item.end():sentences[i+1].start()])
            if (_HEADING.search(part) or bare and (not i or next_line or part.rstrip().endswith(('：', ':')))
                    or next_line and ('：' in part or ':' in part)):
                block = mode
            elif bare:
                # A standalone qualification at the end may refer to several lines.
                # Only an explicit public boundary can narrow that ambiguous subject.
                for j in range(i - 1, -1, -1):
                    if _PUBLIC.match(sentences[j][0]) or j in modes:
                        break
                    modes[j] = mode
        if block or mode:
            modes[i] = 'forbidden' if 'forbidden' in (block, mode) else 'private'
    if not modes:
        return marker
    spans = [{'start': sentences[i].start(), 'end': sentences[i].end(), 'mode': mode}
             for i, mode in sorted(modes.items())]
    return {**marker, 'spans': spans, 'version': 2}


def rules(message, channel=None):
    if 'privacy_review' in message and message['privacy_review'] != 'resolved':
        return {'forbidden': True, 'pending': True}
    floor = message.get('privacy_floor')
    if floor:
        policy = message.get('memory_privacy')
        if (not isinstance(policy, dict) or not isinstance(floor, dict) or 'spans' in policy
                or not policy.get('forbidden') and (floor.get('forbidden')
                    or not floor.get('partner_id') or floor['partner_id'] != policy.get('partner_id'))):
            return {'forbidden': True}
    if 'memory_privacy' in message:
        marker = message['memory_privacy']
        if not isinstance(marker, dict) or not marker or marker.get('pending'):
            return {'forbidden': True}
        if 'spans' in marker and marker.get('version') != 2:
            # Older spans could exclude only the heading of a multi-line secret.
            # Keep the stricter rule without editing history or restoring a removed right.
            latest = identify(message.get('text', message.get('content')), channel)
            if latest and latest.get('spans') != marker['spans']:
                return {'forbidden': True}
        return marker
    if message.get('privacy_review') == 'resolved' or message.get('role', 'user') not in ('user', 'human'):
        return None
    return identify(message.get('text', message.get('content')), channel)


def bind_user(message, channel, *, recipients=(), scope='auto'):
    """Only the server binds the reader. Explicit controls can only tighten the text policy."""
    if scope not in ('auto', 'pair', 'forbidden'):
        raise ValueError('请选择本条消息的记忆范围。')
    marker = identify(message['text'], channel)
    if scope != 'auto':
        marker = {k: v for k, v in (marker or {}).items() if k in ('forbidden', 'partner_id')}
        if scope == 'pair':
            marker['partner_id'] = channel if channel != 'group' else ''
        else:
            marker['forbidden'] = True
    if marker:
        if 'partner_id' in marker and (not marker['partner_id'] or any(p != channel for p in recipients)):
            raise ValueError('这段内容仅限两人阅读，请在指定伙伴的私聊中发送。')
        message['memory_privacy'] = marker
    return marker


def turn_notice(marker):
    """Describe the server-enforced scope without modifying the original message."""
    if not marker:
        return ''
    if marker.get('spans'):
        return '\n本轮含受限内容。仅按原文指定范围整理，保密片段不得公开或交接，禁记片段及其推断均跳过。'
    if marker.get('forbidden'):
        return '\n本轮禁记。不要从本条、回答或推断整理任何记忆，不要转交这些内容。'
    return '\n本轮仅你和用户可读，不得转交或写入共享记忆。如需保留，仅按两人范围填写 private=true。'


def inherit(target, marker):
    """A generated answer may paraphrase anything it read. Never reuse input offsets."""
    if not marker:
        return
    prior = target.setdefault('privacy_floor' if target.get('privacy_review') == 'pending' else 'memory_privacy', {})
    # An inherited restriction covers the complete derived record.
    prior.pop('spans', None)
    prior.pop('version', None)
    if marker.get('forbidden'):
        prior['forbidden'] = True
    if 'partner_id' in marker:
        prior['partner_id'] = marker['partner_id']


def inherit_reply(message, request, question):
    # Queued turns may predate the marker on the reservation.
    inherit(message, request.get('memory_privacy'))
    inherit(message, rules(question))
    if question.get('privacy_review') == 'resolved':
        message['privacy_review'] = 'resolved'


def protect_question(message, request):
    """A recall question can itself repeat a secret. Respect explicit public spans."""
    if not message.get('memory_privacy', {}).get('spans'):
        inherit(message, request.get('memory_privacy'))
    return (message.get('privacy_review') != 'pending' and message.get('memory_privacy')
            and not message['memory_privacy'].get('spans'))


def restrict_previous(room, current, *, confirmed=False):
    """Apply a standalone instruction such as 上一条不准记 to the adjacent turn.

    Keep original IDs, text, timestamps and hashes intact. A directive with
    its own subject or payload is scoped to that message instead.
    """
    marker = current.get('memory_privacy')
    text = current.get('text', current.get('content', ''))
    if not confirmed and (not marker or len(text) > 100 or not _notice_only(text)
            or not (_PREVIOUS.search(text) or re.search(r'不要告诉|别告诉|不要记录|不要记住|请保密', text))):
        return
    side = current.get('location', {}).get('side', 'chat')
    since = (room.get('chapters') or [{}])[-1].get('at', 0)
    earlier = room['messages']
    if confirmed:
        earlier = earlier[:next(i for i,m in enumerate(earlier) if m['id']==current['id'])]
    prior = next((m for m in reversed(earlier) if m['role'] in ('user','human')
                  and m.get('location', {}).get('side', 'chat') == side), None)
    if not prior or since and prior.get('at', 0) <= since:
        return
    for message in room['messages']:
        if (message is not prior and (message.get('source') or {}).get('in_reply_to') != prior['id']
                and not (prior.get('turn_id') and message.get('turn_id') == prior['turn_id'])):
            continue
        old = rules(message, (room.get('location') or {}).get('channel'))
        if message.get('privacy_review') == 'pending':
            inherit(message, marker)
            continue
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
    partial = {key: message[key] for key in ('id', 'revision', 'role', 'location', 'at', 'created', 'mentions', 'branch_source_ids')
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
    if current.get('privacy_review') == 'pending':
        direct = current.get('privacy_floor')
    if direct and 'partner_id' in direct and not (reader and direct['partner_id'] == reader):
        raise ValueError('仅两人可读的消息不能转给其他伙伴。')
    inherit(request, direct)
    # An abstract visibility notice has no payload. A separate phrase may be
    # offered for manual publication only if the turn saw no private material.
    if (direct and direct.get('spans') and len(markers) == 1 and _NOTICE.fullmatch(current['text'])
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
