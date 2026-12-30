"""Same-partner, text-only replies inside workspace rooms.

The workspace owns the transcript and reply order. The direct API worker owns
one metered request, its pinned credential, cancellation and usage receipt.
"""
import time

from . import chat_api_credentials
from .chat_api import API_MODELS, CONTEXT_WINDOWS
from .chat_context import count
from .official_model_catalog import chat_model_ids, chat_target
from .partners.providers import provider_for
from .store import ACTIVE, canonical, digest, uid
from .workspace_quota_guard import quota_issue


ISSUERS = {provider_for(p)['partner_id']: p for p in API_MODELS}
PREFIX = 'chat-api:'
KIMI_REASON = 'Kimi Code 留给执行'


def connection_revision(issuer, binding, key, model):
    # A legacy reference can keep its revision when the selected file changes
    # in place. Freeze the same credential stamp used by the model directory.
    if binding.get('source') == 'legacy':
        return digest([issuer, chat_target(issuer, binding, key)['stamp'], model])
    return digest([issuer, binding, model])


def _read_option(service, db, partner):
    issuer = ISSUERS.get(partner)
    if not issuer:
        return None
    try:
        key, binding = chat_api_credentials.resolve(service, issuer, db)
    except (ValueError, OSError):
        return None
    models = chat_model_ids(db, issuer, binding, API_MODELS[issuer], key)
    if not models:
        return None
    return {'provider': partner, 'connection_id': PREFIX + issuer,
            'connection_revision': connection_revision(issuer, binding, key, models[0]), 'model': models[0],
            'tier': 'standard', 'effort': 'default'}, binding


def option(service, db, partner):
    result = _read_option(service, db, partner)
    return result[0] if result else None


def unavailable(catalog, partner):
    preferred = catalog.get('preferred_routes', {}).get(partner)
    rows = [c for c in catalog['connections'] if c['provider'] == partner
            and (not preferred or c.get('route') == preferred)]
    if any(c['available'] and c.get('turn_models') != [] for c in rows):
        return None
    return next((c['reason'] for c in rows if c.get('reason')), '当前没有可接话的工作端')


def catalog(service, db, connections):
    from .api_credit import binding_id, key_catalog, provider_name
    keys = {row['id']: row['name'] for row in key_catalog(db)}
    result = {}
    for partner, issuer in ISSUERS.items():
        resolved = _read_option(service, db, partner)
        if not resolved:
            continue
        member, binding = resolved
        # Labels may change without invalidating a prepared member or its revision.
        name = keys.get(binding_id(issuer, binding), '本地 API')
        result[partner] = {'member': member, 'key_label': provider_name(issuer) + ' · ' + name, 'unavailable': unavailable(connections, partner),
                           'preferred': KIMI_REASON if partner == 'kimi' else None}
    return result


def direct(member, reason):
    return {**member, 'reference': member, 'name': provider_for(ISSUERS[member['provider']])['name'],
            'api_reason': reason}


def resolve_members(service, db, values, side, *, bindings=None):
    if side != 'chat':
        if any(isinstance(v, dict) and str(v.get('connection_id','')).startswith(PREFIX) for v in values):
            raise ValueError('API 补位仅用于 Chat，不能作为 Work 连接。')
        return service.discussion_rooms.members(db, values, bindings=bindings)
    if len(values) > 8:
        raise ValueError('请选择最多 8 位接话伙伴。')
    resolved = []
    connections = None
    for value in values:
        if not isinstance(value,dict):
            raise ValueError('请选择接话伙伴。')
        if not str(value.get('connection_id', '')).startswith(PREFIX):
            try:
                resolved.extend(service.discussion_rooms.members(db, [value], bindings=bindings))
            except ValueError:
                if value.get('tier') == 'fast':
                    raise  # A text-only fallback cannot honor an explicit native tier.
                # The login may expire between rendering and sending. Only an
                # actually unavailable connection of this exact partner qualifies.
                connections = connections or service.resources.public_catalog(db)
                match = next((c for c in connections['connections']
                              if c['id'] == value.get('connection_id') and c['provider'] == value.get('provider')
                              and not c['available'] and c.get('enabled') and c.get('reason')), None)
                target = option(service, db, match['provider']) if match else None
                if not target:
                    raise
                resolved.append(direct(target, match['reason']))
            continue
        # API-only recipients have no native connection. Never trust a client
        # to invent their issuer, model, eligibility, or the reason shown.
        partner = value.get('provider')
        member = option(service, db, partner) if isinstance(partner, str) else None
        if not member or member != value:
            raise ValueError('聊天 API 连接已变化，请刷新后核对。')
        connections = connections or service.resources.public_catalog(db)
        reason = unavailable(connections, partner) or (KIMI_REASON if partner == 'kimi' else None)
        if not reason:
            raise ValueError('工作端现已可用，请刷新后使用当前连接。')
        resolved.append(direct(member, reason))
    return resolved


def route(service, db, member, *, execution=False):
    if member.get('api_reason'):
        return member
    partner = member['provider']
    reason = quota_issue(service, db, member['connection_id'], member['connection_revision'])
    if not reason and partner == 'kimi' and not execution:
        reason = KIMI_REASON
    if reason:
        target = option(service, db, partner)
        if target:
            if member.get('tier') == 'fast':
                raise ValueError('本轮快速模式仅适用于原生工作端。请关闭快速模式后再使用聊天 API。')
            return direct(target, reason)
    return member


def has_native_files(message):
    from .workspace_objects import NATIVE_LOCATORS
    refs = message.get('object_references')
    return isinstance(refs, list) and any(isinstance(ref, dict) and isinstance(ref.get('kind'), str)
                                          and ref['kind'] in NATIVE_LOCATORS for ref in refs)


def require_text_only(message):
    if 'local_files' in message or has_native_files(message):
        raise ValueError('纯文字 API 无法读取本机附件或项目文件，请选择支持文件读取的工作端或移除附件。')


def after_no_send(service, db, room, request, attempt, result):
    """Fall back only after a conclusive, local non-send. Never retry an ambiguous receipt."""
    if (request['member'].get('tier') == 'fast' or request.get('instance') != service.instance or attempt['state'] != 'FAILED_NO_SEND'
            or attempt.get('stop_requested') or result.get('stop_requested') or result.get('answer')
            or result.get('remote_model_state') != 'NOT_SENT' or result.get('known_tools_exited') is not True):
        return None
    question = next(m for m in room['messages'] if m['id'] == request['message_ids'][0])
    if question['location']['side'] != 'chat' or question.get('confirmed_first'):
        return None
    if (has_native_files(question) or
            question.get('object_references') and service.workspace_chats.locations.kind(db, room['project_id']) == 'pure'):
        # A text-only retry cannot deliver the attached bytes.
        return None
    member = option(service, db, request['member']['provider'])
    if not member:
        return None
    pending = {k: request[k] for k in ('id','kind','message_ids','at','mode','order','instance','round','rounds')}
    pending['member'] = direct(member,'工作端启动失败，已确认消息未发送')
    return reserve(service,db,room,pending)


def reserve(service, db, room, request):
    question = next(m for m in room['messages'] if m['id'] == request['message_ids'][0])
    require_text_only(question)
    member = request['member']
    partner = member['provider']
    issuer = ISSUERS[partner]
    key, binding = chat_api_credentials.resolve(service, issuer, db)
    model = member['model']
    if (member['connection_revision'] != connection_revision(issuer, binding, key, model)
            or model not in chat_model_ids(db, issuer, binding, API_MODELS[issuer], key)):
        raise ValueError('排队期间 API 凭据或型号已变化，本条未发送。')
    prompt = service.discussion_rooms.prompt(db, room, request)
    from .plan_protocol import prepare as prepare_plan
    from .workspace_control import prepare_turn, management_enabled
    control = prepare_turn(question, request) if management_enabled(db) else ''
    if not question.get('confirmed_first'):
        prompt += prepare_plan(db, room, question, request)
    prompt += control
    if question.get('privacy_review') == 'pending' and partner == question.get('privacy_partner'):
        from .memory_privacy import review_notice
        prompt += review_notice()
    messages = [{'role': 'system', 'content': '你是工作区对话中的 ' + member['name'] +
                 '。本轮只能通过文字交流。可以讨论、质疑、提出方案或直接给出文字成果。'
                 '无法操作本地工作端或文件，涉及执行时说清还没有执行。'},
                {'role': 'user', 'content': prompt}]
    tokens = count(messages)
    if tokens >= CONTEXT_WINDOWS[issuer] - 128 or len(canonical(messages).encode()) > 47 * 1024 * 1024:
        raise ValueError('本次讨论资料超过 API 上下文限制，未发送。')
    turn = {'id': request['id'], 'chat_id': room['id'], 'workspace_reply': True,
            'memory_message_id': request['message_ids'][0], 'memory_restricted': bool(request.get('memory_privacy')),
            'provider': issuer, 'config': {'model':model, 'thinking':None},
            'state':'RESERVED', 'created':time.time(), 'instance':service.instance,
            'text':'', 'reasoning':'', 'messages':messages, 'stop_requested':False,
            'input_estimate':tokens, 'usage':None, 'error':None, 'sources':[],
            'credential_revision':service.locations.credential_revision, 'chat_api_key_binding':binding}
    if request.get('knowledge_selection'):
        turn['knowledge_selection'] = request['knowledge_selection']
    from .api_credit import binding_id, reserve as reserve_credit
    turn['api_key_id'] = binding_id(issuer, binding)
    reserve_credit(db, issuer, binding, turn['id'], 'chat', model=model, input_tokens=tokens)
    service.collaboration.put(db, 'ui_chat_turn', turn)
    return {**request, 'api_turn_id': turn['id'], 'status':'running'}


def settle(replies, db, room, request):
    turn = replies.s.collaboration.get(db, 'ui_chat_turn', request['api_turn_id'])
    if turn['state'] in ACTIVE:
        return {'no_dispatch':True}
    entry = replies.observation(room, request)
    question = next(m for m in room['messages'] if m['id'] == entry['message_id'])
    completed = turn['state'] == 'COMPLETED' and not turn['stop_requested'] and bool(turn['text'].strip())
    entry.update(status='completed' if completed else 'stopped' if turn['stop_requested'] else 'failed',
                 ended_at=turn['ended'], problem=turn['error'] or (None if completed else '未收到完整回复，未自动重发。'))
    if turn['text'].strip():
        from .memory_runtime import knowledge_source
        source = {'api_turn_id':turn['id'], 'in_reply_to':question['id'],
                  'context_sources':request.get('context_sources', []),
                  **knowledge_source(turn, request),
                  'memory_references':request.get('memory_references', []),
                  'decision_refs':request.get('decision_refs', [])}
        if request['mode'] == 'discussion':
            source['discussion_round'] = request['round']
        message = {'id':uid(), 'revision':1, 'role':'assistant', 'text':turn['text'],
                   'member':request['member'], 'at':turn['ended'], 'location':question['location'],
                   'command_id':replies.s.command_identity, 'source':source}
        from .memory_privacy import inherit_reply
        inherit_reply(message, request, question)
        from .workspace_control import receive as receive_control
        eligible = completed and turn.get('instance') == replies.s.instance
        controlled = receive_control(replies.s, db, room, question, request, message, eligible=eligible)
        if eligible and not controlled:
            from .plan_protocol import receive
            receive(replies.s,db,request,message)
        elif not eligible:
            from .turn_receipts import visible_text
            message['text'] = visible_text(message['text'])
        room['messages'].append(message)
        room['messages'].sort(key=lambda m:m['at'])
        entry['reply_id'] = message['id']
    # Keep the usage receipt, never a second hidden transcript.
    for field in ('text','reasoning','messages','chat_api_key_binding'):
        turn.pop(field,None)
    replies.s.collaboration.put(db, 'ui_chat_turn', turn)
    room['reply_active'].remove(request)
    return replies.advance(db,room)
