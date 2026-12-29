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


PAIR_SCOPES = ('pair', 'pair_forbidden')


def action_scope(record):
    """Separate archive visibility from permission to act on the current structured request.

    Version 3 is set only by begin_review. Older records never gain a new right.
    An absent memory receipt can never release history or authorize publication.
    """
    policy = record.get('memory_privacy') or {}
    floor = record.get('privacy_floor') or {}
    if not isinstance(policy,dict) or not isinstance(floor,dict):
        return 'restricted'
    if record.get('memory_policy_version') != 3:
        return 'restricted' if floor or policy or record.get('privacy_review') not in (None,'resolved') else None
    if record.get('privacy_review') not in ('pending','resolved'):
        return 'restricted'
    if any('partner_id' in r or r.get('pair_only') for r in (policy, floor)):
        blocked = floor.get('forbidden') or policy.get('forbidden') and not policy.get('pending')
        return 'pair_forbidden' if blocked else 'pair'
    if record.get('privacy_review') == 'pending' or policy.get('forbidden') or floor.get('forbidden'):
        return 'forbidden'
    return None


def work_scope(work):
    scopes = {action_scope(row) for row in work['instructions']}
    # A later withdrawal can narrow the work without editing its original instructions.
    aggregate = work.get('memory_privacy') or {}
    if not isinstance(aggregate, dict) or 'restricted' in scopes:
        return 'restricted'
    if work.get('privacy_review') == 'resolved' and aggregate and not any(scopes):
        return 'restricted'
    pair = any(v in PAIR_SCOPES for v in scopes) or 'partner_id' in aggregate or aggregate.get('pair_only')
    forbidden = ('forbidden' in scopes or 'pair_forbidden' in scopes
                 or aggregate.get('forbidden') and not aggregate.get('pending'))
    if pair:
        return 'pair_forbidden' if forbidden else 'pair'
    return 'forbidden' if forbidden else None


def turn_notice(marker):
    if not marker:
        return ''
    pair = marker.get('partner_id') or marker.get('pair_only')
    return ('\n本轮仅双方可读，不可转交。若需记忆，条目使用 private=true。' if pair else '') + (
        '\n本轮不写入记忆。' if marker.get('forbidden') else '')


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
    if marker.get('pair_only'):
        prior['pair_only'] = True
    if 'partner_id' in marker:
        prior['partner_id'] = marker['partner_id']


def inherit_reply(message, request, question):
    # Queued turns may predate the marker on the reservation.
    inherit(message, request.get('memory_privacy'))
    inherit(message, rules(question))
    if question.get('memory_policy_version') == 3:
        message['memory_policy_version'] = 3
        message['privacy_review'] = question['privacy_review']
    elif question.get('privacy_review') == 'resolved':
        message['privacy_review'] = 'resolved'


def protect_question(message, request):
    """A recall question can itself repeat a secret. Respect explicit public spans."""
    if not message.get('memory_privacy', {}).get('spans'):
        marker = request.get('memory_privacy') or {}
        if marker.get('partner_id') and not (message.get('privacy_floor') or {}).get('partner_id'):
            message['private_recall'] = True
        inherit(message, marker)
    return (message.get('privacy_review') != 'pending' and message.get('memory_privacy')
            and not message['memory_privacy'].get('spans'))


def restrict_previous(room, current, *, confirmed=False):
    """Only a validated previous_privacy receipt can narrow the adjacent turn."""
    marker = current.get('memory_privacy')
    if not confirmed or not marker:
        return
    side = current.get('location', {}).get('side', 'chat')
    since = (room.get('chapters') or [{}])[-1].get('at', 0)
    earlier = room['messages']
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


def note_visible(record, field):
    # New handoff notes are explicitly entered or submitted through a scoped action.
    # Never widen exposure of unmarked historical copies.
    return record.get('explicit_note') is True or not identify(record[field])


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


def related_private_ids(messages, markers, reader, text):
    """Rank already-authorized history by the ordinary chat index. No command vocabulary."""
    if not reader or not markers:
        return set()
    from .discussion_rooms import topic_terms, term_position
    terms = topic_terms(text)
    matches = []
    for i, message in enumerate(messages[-400:]):
        # Index original user entries only. A reply or a prior recall must
        # not turn its incidental words into new private subjects.
        if message.get('role') not in ('user', 'human') or message.get('private_recall'):
            continue
        marker = markers.get(message['id'])
        if not marker or marker.get('partner_id') != reader:
            continue
        view = project(message, marker, reader)
        if not view:
            continue
        body = view.get('text', view.get('content', ''))
        if body.strip() == text.strip():
            continue  # the full input is already available, no copy to retrieve
        sample = (body[:12000] + body[-12000:]).lower()
        score = sum(term_position(sample, term) >= 0 for term in terms)
        if score:
            matches.append((score, i, message['id']))
    return {key for _, _, key in sorted(matches, reverse=True)[:6]}


def api_history(row, content, partner, request):
    """Only the named partner can recall private history in a direct chat."""
    markers = room_markers(row, partner)
    related = related_private_ids(row['messages'], markers, partner, content)
    for message in row['messages']:
        if message.get('state') != 'COMPLETED' or not message.get('content'):
            continue
        marker = markers.get(message['id'])
        reader = partner if message['id'] in related else None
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
    if not markers:
        return room, {}
    related = (set() if direct and direct.get('forbidden') else
               related_private_ids(room['messages'], markers, reader, current['text']))
    messages, private = [], {}
    for msg in room['messages']:
        marker = markers.get(msg['id'])
        if not marker or msg['id'] == current['id']:
            messages.append(msg)
            continue
        recall = reader if msg['id'] in related else None
        visible = project(msg, marker, recall)
        if visible:
            messages.append(visible)
            if recall and marker.get('partner_id') == recall:
                private[msg['id']] = {'partner_id': recall}
    return {**room, 'messages': messages}, private
