"""Opt-in API credit shared by all projects, chats and workers using one billing source.

Every balance edit names the *new* remaining balance. An in-flight turn holds
the key exclusively. Estimate input to constrain each outgoing request, then
charge only confirmed usage and release the unspent balance. Official logins
and unlimited keys do not pass through the limiter.
"""
from decimal import Decimal, localcontext
import hashlib
import json
import uuid
import re
import time

from .partner_usage import catalog, count, has_partner_tables, normalized
from .store import canonical, digest

EXHAUSTED = '该 API 来源的预存额度已用尽，已暂停后续请求。请到设置的「API 额度」调整余额。'
UNKNOWN = '该 API 来源的用量或费用未能确认，已暂停后续请求。请核对厂商账单后到「API 额度」校准余额。'
BUSY = '该 API 来源的余额正由另一项工作预留，请等本次用量结算后再试。'
UNMETERED = '此工作端不能逐次核对 API 用量。当前来源已启用额度限制，请选择支持用量回执的工作连接。'
INSUFFICIENT = '该 API 来源的剩余额度不足以支付本次预计用量，未发出请求。请缩短输入或调整 API 额度。'
_UNIT = Decimal(1_000_000)
_PRICES = ('hit', 'miss', 'output')


def _amount(value, places):
    if type(value) is not str or not re.fullmatch(
            r'[0-9]{1,15}' + (r'(?:\.[0-9]{1,' + str(places) + r'})?' if places else ''), value):
        raise ValueError('请输入非负数，Token 需为整数，单价最多保留 6 位小数。')
    return _display(Decimal(value))


def _display(number):
    text = format(number, 'f')
    return text.rstrip('0').rstrip('.') if '.' in text else text


def _prices(rows, mode):
    if not isinstance(rows, list) or len(rows) > 64:
        raise ValueError('模型单价列表无效。')
    rates = {}
    for row in rows:
        if not isinstance(row, dict) or set(row) != {'model', *_PRICES}:
            raise ValueError('请填写完整的缓存命中、未命中和输出单价。')
        model = row['model']
        if (not isinstance(model, str) or model != model.strip() or len(model) > 200
                or not all(ch.isprintable() for ch in model) or model in rates):
            raise ValueError('请检查模型名称是否有效且不重复。')
        rates[model] = {k: _amount(row[k], 6) for k in _PRICES}
        if not any(Decimal(v) for v in rates[model].values()):
            raise ValueError('请至少填写一项大于零的单价。')
    if mode == 'amount' and '' not in rates:
        raise ValueError('金额模式需要填写默认单价。')
    return [{'model':model, **rates[model]} for model in sorted(rates, key=bool)]


def _rates(policy, model):
    rates = {rate['model']: rate for rate in policy['prices']}
    price = rates.get(model, rates[''])
    return tuple(Decimal(price[key]) for key in _PRICES)


def output_limit(policy, model, input_tokens, candidates=1):
    """Maximum per candidate, using the more expensive input rate before cache is known."""
    if type(candidates) is not int or candidates <= 0:
        raise ValueError('无法确认请求的回复数量，未发出请求。')
    with localcontext() as ctx:
        ctx.prec = 60
        balance = Decimal(policy['remaining'])
        if policy['mode'] == 'tokens':
            limit = (balance - input_tokens) // candidates
        else:
            hit, miss, output = _rates(policy, model)
            available = balance * _UNIT - input_tokens * max(hit, miss)
            if not output and available >= 0:
                return None  # Input-only pricing leaves the original output settings intact.
            limit = available // (output * candidates) if output else 0
        if limit < 1:
            raise ValueError((policy['label'] + ' · ' if policy.get('label') else '') + INSUFFICIENT)
        return int(limit)


def limit_request(policy, body, model, protocol='chat_completions', *, input_tokens=None):
    """Constrain the outbound copy only, retaining native tools, reasoning and tighter limits."""
    if not isinstance(body, dict):
        raise ValueError(UNMETERED)
    if input_tokens is None:
        # Native formats can include tool schemas, tool results, instructions
        # and attachments outside messages. Use a conservative local byte
        # estimate. Provider-side state and media tokens remain estimates.
        material = ('messages','input','instructions','system','contents','systemInstruction','system_instruction',
                    'tools','tool_choice','toolConfig','tool_config','response_format','text','prompt')
        input_tokens = 3 + sum(len(canonical(body[k]).encode()) for k in material if body.get(k))
    target = body
    candidates = body.get('n', 1)
    if protocol == 'generate_content':
        key = 'generation_config' if 'generation_config' in body else 'generationConfig'
        target = body.get(key) or {}
        if not isinstance(target, dict):
            raise ValueError(UNMETERED)
        candidates = target.get('candidateCount', target.get('candidate_count', 1))
        fields = ('maxOutputTokens','max_output_tokens')
    elif protocol == 'responses':
        fields = ('max_output_tokens',)
    elif protocol == 'messages':
        fields = ('max_tokens',)
    elif protocol == 'chat_completions':
        fields = ('max_tokens','max_completion_tokens')
        if policy['provider'] in ('openai','xai','kimi'):
            fields = fields[::-1]
        if body.get('stream') and policy['provider'] != 'glm':
            options = body.get('stream_options') or {}
            if not isinstance(options, dict):
                raise ValueError(UNMETERED)
            body['stream_options'] = {**options, 'include_usage':True}
    else:
        raise ValueError(UNMETERED)
    limit = output_limit(policy, model, input_tokens, candidates)
    if limit is None:
        return
    supplied = [name for name in fields if target.get(name) is not None]
    if any(type(target[k]) is not int or target[k] <= 0 for k in supplied):
        raise ValueError('工作端的输出上限无效，未发出请求。')
    if supplied:
        limit = min(limit, *(target[k] for k in supplied))
    else:
        # Do not send a huge balance as a model parameter when the entire
        # documented window fits. Keep the SDK's default in that case.
        from .model_catalog import reference
        from .partners.providers import provider_for
        provider = policy['provider']
        maximum = reference(provider, model)['max_output_tokens'] or provider_for(provider)['models'][0]['context_tokens']
        if limit >= maximum:
            return
    thinking = body.get('thinking')
    if (protocol == 'messages' and isinstance(thinking, dict)
            and type(thinking.get('budget_tokens')) is int and thinking['budget_tokens'] >= limit):
        raise ValueError(INSUFFICIENT)
    for name in supplied or fields[:1]:
        target[name] = limit
    if protocol == 'generate_content':
        body[key] = target


_CHAT_COUNTS = ('prompt_tokens','completion_tokens','total_tokens','prompt_cache_hit_tokens','prompt_cache_miss_tokens')


def chat_receipt(chunk, finished):
    """Only a final usage snapshot is billable. Discard intermediate stream counters."""
    usage = chunk.get('usage')
    if not isinstance(usage, dict) or not (finished or any(
            choice.get('finish_reason') is not None for choice in chunk.get('choices', []))):
        return None
    result = {k:usage[k] for k in _CHAT_COUNTS if k in usage}
    if any(count(v) is None for v in result.values()):
        return None
    details = usage.get('prompt_tokens_details')
    if isinstance(details, dict) and 'cached_tokens' in details:
        cached = count(details['cached_tokens'])
        if cached is None:
            return None
        result['prompt_tokens_details'] = {'cached_tokens':cached}
    return result or None


def remaining_after(policy, usage, model, protocol='chat_completions'):
    """One complete upstream receipt; None means the amount cannot be proved."""
    if not isinstance(usage, dict):
        return None
    fields = (*_CHAT_COUNTS, 'input_tokens','output_tokens','promptTokenCount','candidatesTokenCount',
              'totalTokenCount','thoughtsTokenCount','cachedContentTokenCount','cache_read_input_tokens',
              'cache_creation_input_tokens')
    if any(count(usage[k]) is None for k in fields if k in usage):
        return None
    numbers = normalized(usage, policy['provider'], protocol)
    if set(usage) == {'total_tokens'}:
        numbers['tokens'] = usage['total_tokens']
    if (not numbers['usage_consistent'] or numbers['tokens'] is None
            or any((numbers[k] or 0) > numbers['tokens'] for k in ('input','output','cache_hit','cache_miss'))):
        return None
    with localcontext() as ctx:
        ctx.prec = 60
        balance = Decimal(policy['remaining'])
        if policy['mode'] == 'tokens':
            spent = Decimal(numbers['tokens'])
        else:
            hit, miss, output = _rates(policy, model)
            if numbers['input'] is None or numbers['output'] is None:
                return None
            if numbers['cache_hit'] is None or numbers['cache_miss'] is None:
                if hit != miss and numbers['input']:
                    return None
                incoming = numbers['input'] * miss
            else:
                incoming = numbers['cache_hit'] * hit + numbers['cache_miss'] * miss
            spent = (incoming + numbers['output'] * output) / _UNIT
        return _display(max(Decimal(0), balance - spent))


def _stored(db):
    return [json.loads(row[0]) for row in db.execute("SELECT data FROM collaboration WHERE kind='api_credit'")]


def _write(db, value):
    value['revision'] += 1
    db.execute("""INSERT INTO collaboration(kind,id,data,updated) VALUES('api_credit',?,?,?)
        ON CONFLICT(id) DO UPDATE SET data=excluded.data,updated=excluded.updated
        WHERE collaboration.kind='api_credit'""", (value['id'], canonical(value), time.time()))


_PROVIDERS = {'openai': 'OpenAI', 'deepseek': 'DeepSeek', 'anthropic': 'Anthropic',
              'qwen': '阿里云百炼', 'kimi': 'Moonshot', 'gemini': 'Google', 'glm': '智谱', 'xai': 'xAI'}


def provider_name(provider):
    return _PROVIDERS.get(provider, provider)


def _legacy_version(provider):
    # Same stable reference as the Go key registry, independent of the secret bytes.
    return str(uuid.UUID(bytes=hashlib.sha256((provider + ':legacy').encode()).digest()[:16], version=4))


def key_id(provider, version):
    return 'key-' + hashlib.sha256((provider + ':' + version).encode()).hexdigest()[:32]


def binding_id(provider, binding):
    version = binding.get('version')
    if binding.get('source') == 'legacy':
        version = _legacy_version(provider)
    return key_id(provider, version) if version else None


def _references(db):
    """Read references only. A Work account can point at another key tomorrow."""
    entries, work, chat = {}, {}, {}
    if has_partner_tables(db):
        for kind, raw in db.execute("""SELECT kind,data FROM core_partner_objects
                WHERE kind IN ('api-key','account','chat-api-key') ORDER BY id"""):
            row = json.loads(raw)
            if kind == 'api-key':
                entries[row['id']] = row
            elif kind == 'chat-api-key':
                chat[row['id']] = row
            elif (row.get('kind') in ('api', 'deepseek_api') and row.get('state') != 'DISCONNECTED'
                  and row.get('secret_version') and row.get('key_ready', True)):
                work[row['id']] = row
    groups = {}
    for account, row in work.items():
        provider = row.get('api_provider') or 'deepseek'
        groups.setdefault((provider, row['secret_version']), {})[account] = row.get('partner_id')
    for provider, row in chat.items():
        if row.get('mode') == 'chat' and row.get('secret_version') and row.get('account_id'):
            groups.setdefault((provider, row['secret_version']), {}).setdefault(row['account_id'], None)
    # Mirror the initial registry allocation for read-only snapshots opened before
    # the manager. Saved ordinals, including deleted entries, are never recycled.
    for (provider, version), owners in sorted(groups.items()):
        identity = key_id(provider, version)
        if identity in entries or provider not in _PROVIDERS:
            continue
        same = [e for e in entries.values() if e['provider'] == provider]
        ordinal = max((int(e.get('ordinal', 0)) for e in same), default=0) + 1
        names = {e['name'].casefold() for e in same if not e.get('deleted')}
        while (name := f'{provider_name(provider)}-API-{ordinal:03d}').casefold() in names:
            ordinal += 1
        entries[identity] = dict(id=identity, provider=provider, name=name, ordinal=ordinal,
                                 account_id=min(owners), secret_version=version)
    return list(entries.values()), groups, chat


def key_catalog(db):
    """Internal only. Never return vault references in public responses."""
    return _references(db)[0]


def _sources(db, legacy_providers=None):
    entries, groups, chat = _references(db)
    partners = {row['id']: row['name'] for row in catalog()[0]}
    stored = _stored(db)
    # Legacy profile references are still used by the old SDK and gateway.
    for provider in ('deepseek', 'qwen'):
        same = [e for e in entries if e['provider'] == provider]
        if not any(e.get('legacy') for e in same):
            version = _legacy_version(provider)
            n = max((int(e.get('ordinal', 0)) for e in same), default=0) + 1
            names = {e['name'].casefold() for e in same if not e.get('deleted')}
            while (name := f'{provider_name(provider)}-API-{n:03d}').casefold() in names:
                n += 1
            entries.append(dict(provider=provider, id=key_id(provider, version), legacy=True,
                                secret_version=version, name=name, ordinal=n))
    for entry in entries:
        provider, version = entry['provider'], entry['secret_version']
        if provider not in _PROVIDERS or entry.get('deleted'):
            continue
        refs = groups.get((provider, version), {})
        legacy = bool(entry.get('legacy'))
        accounts = sorted(a for a, partner in refs.items() if partner)
        owners = sorted(set(refs) | ({'legacy'} if legacy else set()))
        selected = chat.get(provider, {})
        used_by = sorted({partners.get(p, p) for p in refs.values() if p})
        work_versions = {v for (p, v), accounts_for_version in groups.items()
                         if p == provider and any(accounts_for_version.values())}
        implicit_legacy = provider in (legacy_providers or ())
        if ((selected.get('mode') == 'chat' and selected.get('secret_version') == version)
                or (selected.get('mode') == 'work' and selected.get('account_id') in refs)
                or (not selected and (legacy if implicit_legacy else work_versions == {version}))):
            used_by.append('Chat')
        prior = next((p for p in stored if p['provider'] == provider and (
            p.get('binding') == version or legacy and p.get('binding') == 'legacy'
            or not p.get('binding') and set(p.get('owners', [])).intersection(owners))), None)
        # Preserve the existing ledger row, even if every partner has been rebound.
        identity = prior['id'] if prior else 'api-credit:' + digest([provider, entry['id']])
        yield {'provider':provider, 'owners':owners, 'id':identity, 'binding':version,
               'key_id':entry['id'], 'name':entry['name'], 'account_ids':accounts, 'partners':used_by,
               'legacy':legacy, 'ordinal':entry.get('ordinal', 0),
               'label':provider_name(provider) + ' · ' + entry['name']}


def _describe(value):
    fields = ('id','provider','label','key_id','name','account_ids','partners','legacy','ordinal',
              'revision','mode','remaining','prices')
    return {**{k:value[k] for k in fields if k in value},
            'busy': bool(value.get('hold')), 'uncertain': bool(value.get('uncertain'))}


def overview(db, legacy=None):
    saved = {p['id']: p for p in _stored(db)}
    result = []
    for source in _sources(db, legacy):
        prior = saved.pop(source['id'], None)
        if (legacy is not None and source['legacy'] and source['owners'] == ['legacy']
                and source['provider'] not in legacy and (not prior or prior['mode'] == 'off')):
            continue
        default = {'revision':0, 'mode':'off', 'remaining':'0', 'prices':[]}
        result.append(_describe({**default, **(prior or {}), **source}))
    deleted = {(e['provider'], version) for e in key_catalog(db) if e.get('deleted')
               for version in ([e['secret_version'], 'legacy'] if e.get('legacy') else [e['secret_version']])}
    for old in saved.values():
        if old['mode'] != 'off' and (old['provider'], old.get('binding')) not in deleted:
            result.append(_describe({**old, 'label':'历史 API（未关联）', 'name':'历史 API（未关联）',
                                     'account_ids':[], 'partners':[]}))
    return sorted(result, key=lambda x: (x['provider'], x.get('ordinal', 0)))


def _active(db, source):
    # An existing unlimited request cannot be retroactively placed under a new cap.
    owners = canonical(source['owners'])
    if has_partner_tables(db) and db.execute("""SELECT 1 FROM core_partner_objects
        WHERE kind='run' AND data->>'$.mode'='run' AND data->>'$.connection_snapshot.route'='api'
        AND (data->>'$.secret_version'=? OR (data->>'$.secret_version' IS NULL
             AND data->>'$.account_id' IN (SELECT value FROM json_each(?))))
        AND data->>'$.state' NOT IN ('COMPLETED','FAILED','FAILED_NO_SEND','CANCELLED','STOPPED_RUNTIME')
        AND coalesce(data->>'$.local_exit_confirmed',0)!=1 LIMIT 1""",(source['binding'],owners)).fetchone():
        return True
    if db.execute("""SELECT 1 FROM collaboration WHERE kind='memory_idle_usage'
            AND data->>'$.api_key_id'=? AND data->>'$.state'='SEND_UNKNOWN'
            AND data->>'$.outcome' IS NULL LIMIT 1""", (source['key_id'],)).fetchone():
        return True
    return db.execute("""SELECT 1 FROM collaboration WHERE kind='ui_chat_turn'
        AND data->>'$.state' IN ('RESERVED','SEND_INTENT','RUNNING','STOP_REQUESTED')
        AND coalesce(data->>'$.provider','deepseek')=?
        AND (data->>'$.api_key_id'=? OR data->>'$.chat_api_key_binding.version'=? OR (
          data->>'$.chat_api_key_binding.version' IS NULL AND
          coalesce(data->>'$.chat_api_key_binding.account_id','legacy') IN (SELECT value FROM json_each(?))))
        LIMIT 1""",(source['provider'],source['key_id'],source['binding'],owners)).fetchone() is not None


def save(db, payload):
    if set(payload) != {'id','revision','mode','remaining','prices','confirm'} or payload['confirm'] is not True:
        raise ValueError('请确认本次要保存的 API 来源和可用余额。')
    mode = payload['mode']
    if mode not in ('off','tokens','amount'):
        raise ValueError('请选择金额或 Token 额度。')
    rows = _stored(db)
    prior = next((p for p in rows if p['id'] == payload['id']), {})
    source = next((s for s in _sources(db) if s['id'] == payload['id']), None)
    if not source:
        if mode != 'off' or not prior:
            raise ValueError('API 来源已变化，请刷新。')
        source = {k:prior[k] for k in ('id','provider','label','owners')}
    if type(payload['revision']) is not int or payload['revision'] != prior.get('revision',0):
        raise ValueError('余额或设置已变化，请刷新后核对。')
    if prior.get('hold') or (mode != 'off' and _active(db, source)):
        raise ValueError(BUSY)
    if mode != 'off' and any(p['id'] != source['id'] and p['provider'] == source['provider']
                             and p['mode'] != 'off' and p.get('binding') == source['binding'] for p in rows):
        raise ValueError('这些工作连接已共用其他额度，请先核对原来源。')
    value = {**source, 'revision':payload['revision'], 'mode':mode,
             'remaining':_amount(payload['remaining'], 0 if mode == 'tokens' else 12),
             'prices':_prices(payload['prices'], mode)}
    _write(db, value)
    return {'api_credit': _describe(value)}


def current(db, provider, binding):
    owner = binding.get('account_id') or 'legacy'
    policies = [p for p in _stored(db) if p['mode'] != 'off' and p['provider'] == provider]
    version = binding.get('version')
    # A versioned reference wins over any past use of the same account.
    if not version and owner != 'legacy' and has_partner_tables(db):
        row = db.execute("""SELECT data->>'$.secret_version' FROM core_partner_objects
            WHERE (kind='account' AND id=?) OR (kind='chat-api-key' AND data->>'$.account_id'=?)
            ORDER BY kind LIMIT 1""", (owner, owner)).fetchone()
        if row:
            version = row[0]
    if not version and owner == 'legacy':
        version = _legacy_version(provider)
    if version and has_partner_tables(db) and db.execute("""SELECT 1 FROM core_partner_objects
            WHERE kind='api-key' AND id=? AND data->>'$.deleted'=1""", (key_id(provider,version),)).fetchone():
        raise ValueError('该 API 密钥已停用，请在伙伴连接中重新选择。')
    matches = [p for p in policies if (
        p.get('binding') == version and version
        or version == _legacy_version(provider) and p.get('binding') == 'legacy'
        or (not p.get('binding') or not version) and owner in p['owners'])]
    if len(matches) > 1:
        raise ValueError('此 API 来源的额度设置重复，请到设置核对。')
    if not matches:
        return None
    policy = matches[0]
    if version:
        identity = key_id(provider, version)
        entry = next((k for k in key_catalog(db) if k['id'] == identity), None)
        if entry:
            policy.update(key_id=identity, label=provider_name(provider) + ' · ' + entry['name'])
    return policy


def reserve(db, provider, binding, request, channel, *, unmetered=False, model=None, input_tokens=None, body=None):
    policy = current(db, provider, binding)
    if not policy:
        return
    prefix = policy['label'] + ' · '
    if policy.get('uncertain'):
        raise ValueError(prefix + UNKNOWN)
    if policy['remaining'] == '0':
        raise ValueError(prefix + EXHAUSTED)
    if policy.get('hold'):
        raise ValueError(prefix + BUSY)
    if unmetered:
        raise ValueError(prefix + UNMETERED)
    if body is not None:
        limit_request(policy, body, body['model'], input_tokens=input_tokens)
    elif input_tokens is not None:
        output_limit(policy, model, input_tokens)
    policy.update(hold=request, channel=channel)
    _write(db, policy)


def settle(db, request, usage, model, *, sent=True):
    """Once per reservation; ignore stale outcomes after an explicit correction."""
    policy = next((p for p in _stored(db) if request and p.get('channel') != 'native'
                   and request in (p.get('hold'), p.get('uncertain_request'))), None)
    if not policy:
        return
    remaining = remaining_after(policy, usage, model) if sent else policy['remaining']
    late = policy.get('uncertain_request') == request
    if late and (not sent or remaining is None):
        return
    policy.pop('hold', None)
    policy.pop('channel', None)
    if remaining is None:
        policy.update(uncertain=True, uncertain_request=request)
    else:
        policy.pop('uncertain_request', None)
        policy.pop('uncertain', None)
        policy['remaining'] = remaining
    _write(db, policy)
    message = UNKNOWN if remaining is None else EXHAUSTED if remaining == '0' else None
    identity = 'notice:api-credit:' + request
    if late:
        # Keep the original timestamp and read state, but do not leave an
        # active "paused" warning after this exact receipt was reconciled.
        title = policy['label'] + ' · ' + (message or '已收到完整用量回执，余额已更新。')
        db.execute("""UPDATE collaboration SET data=json_set(data,'$.title',?),updated=?
            WHERE kind='inbox_notice_v1' AND id=? AND data->>'$.source_kind'='api_credit'""",
                   (title,time.time(),identity))
    elif message:
        now = time.time()
        href = '#settings/usage/budget'
        if policy.get('key_id'):
            href += '/' + policy['provider'] + '/' + policy['key_id']
        notice = {'id':identity, 'category':'reminder', 'source_kind':'api_credit', 'at':now,
                  'title':policy['label'] + ' · ' + message, 'href':href}
        db.execute("INSERT OR IGNORE INTO collaboration(kind,id,data,updated) VALUES('inbox_notice_v1',?,?,?)",
                   (identity,canonical(notice),now))
    return message


def recover(db):
    # Invoked once on service startup after chat recovery, with no live direct transports.
    # Native holders belong to the Go process owner and are released only there.
    db.execute("""UPDATE collaboration SET data=json_set(data,'$.outcome','failed')
        WHERE kind='memory_idle_usage' AND data->>'$.state'='SEND_UNKNOWN' AND data->>'$.outcome' IS NULL""")
    for policy in _stored(db):
        if policy.get('hold') and policy.get('channel') != 'native':
            settle(db, policy['hold'], None, None)


def retain_balances(active, restored):
    """Restoring user content must not replenish an already spent API balance."""
    current = {p['id']:p for p in _stored(active)}
    for row in _stored(restored):
        if row['id'] not in current and row['mode'] != 'off':
            # A snapshot-only account has no current billing evidence.
            row['uncertain'] = True
            current[row['id']] = row
    for row in current.values():
        if row.pop('hold', None):
            row['uncertain'] = True
        row.pop('channel', None)
        row.pop('uncertain_request', None)
        _write(restored, row)
