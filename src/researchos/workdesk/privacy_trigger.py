"""A privacy decision belongs to the answering partner and the reserved user turn.

The optional memory suggestions share the transport, not the decision. Nothing
from the partner supplies a reader identity, a source id, or a permission grant.
"""
import json
import re
from hashlib import sha256


def _line_marker(identity):
    return 'WDREVIEW/' + sha256(identity.encode()).hexdigest()[:16]


def review_notice(line_id=None):
    example = '{"privacy":"shared","items":[]}'
    footer = (_line_marker(line_id)+' '+example if line_id else
              '<workdesk-memory>'+example+'</workdesk-memory>')
    return (
        '\nWORKDESK_PRIVACY_V1 本轮记忆回执（仅用于留存与可见范围，独占最后一行） '+footer+'。'
        '按用户本人意愿和上下文填写 privacy，区分资料、举例和用户要求。shared 为默认共享，'
        'forbidden 不写记忆，pair 仅双方可读，pair_forbidden 兼有两项限制。'
        '不同句子可用同序数组（按句号、问号、叹号、分号和换行分句，忽略空段）。'
        '仅明确涉及上一条时加 previous_privacy。items 放记忆建议，没有则为空数组。'
        '操作只使用各自的回执，记忆回执不授权操作。')


def begin_review(message, channel, partner, *, scope='auto'):
    if scope not in ('auto', 'pair', 'forbidden', 'pair_forbidden') or not partner:
        raise ValueError('请核对接话伙伴和本条消息的记忆范围。')
    if scope in ('pair', 'pair_forbidden') and (channel != partner or channel == 'group'):
        raise ValueError('仅两人可读的内容请在指定伙伴的私聊中发送。')
    if scope != 'auto':
        message['privacy_floor'] = _scope(scope, channel, partner)
    message.update(privacy_review='pending', privacy_partner=partner, memory_policy_version=3,
                   memory_privacy={'pending': True, 'forbidden': True})
    return message['memory_privacy']


def _unique(entries):
    result = {}
    for key, value in entries:
        if key in result:
            raise ValueError('重复的回执字段')
        result[key] = value
    return result


def _invalid_number(value):
    raise ValueError('非标准数值')


def decision(review):
    if not isinstance(review, str) or not review or len(review) > 48000:
        return None
    try:
        obj = json.loads(review, object_pairs_hook=_unique, parse_constant=_invalid_number)
    except (ValueError, RecursionError):
        return None
    if (not isinstance(obj, dict) or not isinstance(obj.get('items'), list) or len(obj['items']) > 6 or
            not all(isinstance(item, dict) for item in obj['items']) or
            not isinstance(obj.get('closing', False), bool) or
            set(obj) - {'privacy','previous_privacy','items','closing'} or
            'previous_privacy' in obj and obj['previous_privacy'] not in ('pair','forbidden','pair_forbidden')):
        return None
    return obj


def _scope(scope, channel, partner):
    if scope == 'shared':
        return {}
    if scope in ('pair','pair_forbidden'):
        if channel == partner and channel != 'group':
            return {'partner_id': partner, **({'forbidden':True} if scope=='pair_forbidden' else {})}
        return {'forbidden': True, 'pair_only': True}
    # No private pair can be created retroactively in a group.
    return {'forbidden': True}


def _parts(message, scopes, channel, partner):
    # Use source offsets, never text/positions supplied by a model. A malformed
    # partition stays pending. A single authorized reader is derived locally.
    text = message.get('text', message.get('content', ''))
    pieces = [m for m in re.finditer(r'[^。！？!?；;\r\n]+', text) if m[0].strip()]
    if not scopes or len(pieces) != len(scopes):
        return None
    marker, spans = {}, []
    for m, scope in zip(pieces, scopes):
        if scope not in ('shared','pair','forbidden','pair_forbidden'):
            return None
        rule = _scope(scope, channel, partner)
        if rule:
            marker.update(rule)
            spans.append(dict(start=m.start(),end=m.end(),mode='forbidden' if rule.get('forbidden') else 'private'))
    if spans:
        marker.update(version=2,spans=spans)
    return marker


def resolve_review(message, channel, partner, review):
    if (message.get('privacy_review') != 'pending' or not partner or
            message.get('privacy_partner') != partner or
            (message.get('memory_privacy') or {}).get('pending') is not True):
        return False
    obj = decision(review)
    if not obj:
        return False
    scope = obj.get('privacy')
    if isinstance(scope, list):
        marker = _parts(message, scope, channel, partner)
        if marker is None:
            return False
    elif scope in ('shared','pair','forbidden','pair_forbidden'):
        marker = _scope(scope, channel, partner)
    else:
        return False
    # The user's explicit choice and restrictions inherited from context are
    # immutable floors. A partner may only narrow them.
    floor = dict(message.get('privacy_floor') or {})
    if obj.get('previous_privacy'):
        floor.update(_scope(obj['previous_privacy'], channel, partner))
    if floor:
        marker = {k: v for k, v in marker.items() if k in ('forbidden','partner_id','pair_only')}
        marker.update(floor)
    if marker.get('partner_id') and not (marker['partner_id'] == partner == channel):
        return False
    message['privacy_review'] = 'resolved'
    message.pop('memory_privacy')
    if marker:
        message['memory_privacy'] = marker
    return True


def _resolve_room(service, db, room_id, message_id, partner, review, *, api=None, attempt=None, task=None):
    """In the result transaction, match the actual reservation before changing anything."""
    from .memory_privacy import restrict_previous, inherit
    try:
        room = service.discussion_rooms.row(db, room_id)
    except ValueError:
        return False
    # Older discussion rooms have a single native reservation in pending.
    workspace = room.get('location')
    active = room.get('reply_active', ()) if workspace else [room['pending']] if room.get('pending') else []
    active = [r for r in active
              if r.get('message_ids') == [message_id] and r.get('instance') == service.instance
              and r['member']['provider'] == partner and not r.get('stage')
              and (r.get('api_turn_id') == api if api else
                   r.get('attempt_id') == attempt and r.get('task_id') == task)]
    if len(active) != 1:
        return False
    question = next((m for m in room['messages'] if m['id'] == message_id and m['role']=='user'), None)
    if not question or not resolve_review(question,workspace['channel'] if workspace else 'group',partner,review):
        return False
    if decision(review).get('previous_privacy'):
        prior = restrict_previous(room, question, confirmed=True)
        if prior and workspace:
            service.workspace_chats.protect_title(db, room, prior)
            if prior.get('work_id'):
                work = service.collaboration.get(db, 'workspace_work', prior['work_id'])
                inherit(work, prior['memory_privacy'])
                service.collaboration.put(db, 'workspace_work', work)
    if workspace:
        service.workspace_chats.resolve_title(db, room, question)
    service.collaboration.put(db, 'discussion_room', room)
    return True


def complete_native(service, db, task, attempt_id, review):
    meta = task['spec'].get('cooperative') or {}
    ids = meta.get('source_message_ids') or []
    if not meta.get('room_id') or len(ids) != 1 or meta.get('room_delegation'):
        return
    saved = service.store.attempt(attempt_id, db)
    result = saved.get('result') or {}
    if (saved['state'] != 'COMPLETED' or saved.get('stop_requested') or result.get('stop_requested')
            or result.get('memory_review_hash') != sha256(review.encode()).hexdigest()
            or result.get('owner') != saved['owner'] or result.get('task_id') != task['id']
            or result.get('attempt_id') != attempt_id):
        return
    _resolve_room(service, db, meta['room_id'], ids[0], task['spec']['provider'], review,
                  attempt=attempt_id, task=task['id'])


def _native_footer(text, spec, attempt_id):
    """Kimi can omit XML end tags. Accept only a complete, turn-specific last line."""
    from .memory_runtime import OPEN, CLOSE, split_review
    if not isinstance(text, str) or 'WDREVIEW/' not in text:
        return split_review(text)
    lines = text.rstrip().splitlines()
    indexes = [i for i,line in enumerate(lines) if 'WDREVIEW/' in line]
    head = '\n'.join(lines[:indexes[0]])
    meta = spec.get('cooperative') or {}
    ids = meta.get('source_message_ids') or []
    identity = (ids[0] if len(ids)==1 else None) if meta else attempt_id
    if (spec.get('provider')=='kimi' and identity and indexes == [len(lines)-1]
            and OPEN not in text and CLOSE not in text and text.count('WDREVIEW/')==1
            and lines[-1].startswith(_line_marker(identity)+' ')):
        raw = lines[-1].split(' ',1)[1]
        if decision(raw):
            return split_review(head+'\n'+OPEN+raw+CLOSE)
    return split_review(head)[0], ''


def separate_receipt(result, spec=None):
    """Normalize a final or exactly recovered result; leave the provider ledger intact."""
    answer, review = _native_footer(result.get('answer'), spec or {}, result.get('attempt_id'))
    if isinstance(answer, str):
        result['answer'] = answer
        if answer.strip() and review:
            result['memory_review_hash'] = sha256(review.encode()).hexdigest()
            return review
    return ''


def complete_api(service, db, turn, review):
    from .memory_privacy import inherit, project, restrict_previous
    if (turn.get('instance') != service.instance or turn.get('stop_requested') or turn['state'] != 'COMPLETED'
            or not review or turn.get('memory_review_hash') != sha256(review.encode()).hexdigest()):
        return
    if turn.get('workspace_reply'):
        from .workspace_chat_api import ISSUERS
        partner = next((p for p, issuer in ISSUERS.items() if issuer == turn['provider']), None)
        _resolve_room(service, db, turn['chat_id'], turn['memory_message_id'], partner, review, api=turn['id'])
        return
    row = service.collaboration.get(db, 'ui_chat', turn['chat_id'])
    if row.get('pending') != turn['id'] or row['provider'] != turn['provider']:
        return
    partner = turn['memory_scope']['provider']
    messages = [m for m in row['messages'] if m.get('turn_id') == turn['id']]
    if len(messages) != 2 or [m['role'] for m in messages] != ['human','assistant']:
        return
    question, reply = messages
    if not resolve_review(question, partner, partner, review):
        return
    reply.pop('memory_privacy', None)
    reply['privacy_review'] = 'resolved'
    inherit(reply, question.get('memory_privacy'))
    turn['memory_restricted'] = bool(reply.get('memory_privacy'))
    if decision(review).get('previous_privacy'):
        prior = restrict_previous(row, question, confirmed=True)
        if prior:
            from .privacy_copies import restrict_api_copies
            restrict_api_copies(service, db, row, prior)
    if row['title']=='新聊天' and row.get('title_source_message') == question['id']:
        visible = project(question, question.get('memory_privacy'))
        if visible:
            row['title'] = (visible.get('text') or question['content'])[:60]
        else:
            row.pop('title_source_message', None)
    service.collaboration.put(db, 'ui_chat', row)
