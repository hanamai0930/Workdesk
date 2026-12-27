"""Opt-in API credit shared by all projects, chats and workers using one billing source.

Every balance edit names the *new* remaining balance. An unbounded provider
turn reserves one whole source, never an estimated maximum. We do not debit
official logins, infer missing receipts, or promise a vendor-side spending cap.
"""
from decimal import Decimal, localcontext
import json
import re
import time

from .partner_usage import catalog, has_partner_tables, normalized
from .store import canonical, digest

EXHAUSTED = '该 API 来源的预存额度已用尽，已暂停后续请求。请到设置的「API 额度」调整余额。'
UNKNOWN = '该 API 来源的用量或费用未能确认，已暂停后续请求。请核对厂商账单后到「API 额度」校准余额。'
BUSY = '该 API 来源的余额正由另一项工作预留，请等本次用量结算后再试。'
UNMETERED = '此工作端不能逐次核对 API 用量。当前来源已启用额度限制，请选择支持用量回执的工作连接。'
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


def remaining_after(policy, usage, model, protocol='chat_completions'):
    """One complete upstream receipt; None means the amount cannot be proved."""
    numbers = normalized(usage, policy['provider'], protocol)
    if (isinstance(usage, dict) and set(usage) == {'total_tokens'} and type(usage['total_tokens']) is int
            and 0 <= usage['total_tokens'] <= 2**53 - 1):
        numbers['tokens'] = usage['total_tokens']
    if not numbers['usage_consistent']:
        return None
    with localcontext() as ctx:
        ctx.prec = 60
        balance = Decimal(policy['remaining'])
        if policy['mode'] == 'tokens':
            if numbers['tokens'] is None:
                return None
            spent = Decimal(numbers['tokens'])
        else:
            rates = {rate['model']: rate for rate in policy['prices']}
            price = rates.get(model, rates[''])
            hit, miss, output = (Decimal(price[key]) for key in _PRICES)
            if numbers['input'] is None or numbers['output'] is None or numbers['tokens'] is None:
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


def _sources(db):
    """Only non-secret local references. Batch-saved Work accounts share one credential version."""
    _, providers = catalog()
    names = {p['id']: p.get('name') or p['id'] for p in providers}
    by_key = {}
    if has_partner_tables(db):
        for kind, raw in db.execute("""SELECT kind,data FROM core_partner_objects
                WHERE kind IN ('account','chat-api-key') ORDER BY id"""):
            row = json.loads(raw)
            if kind == 'chat-api-key':
                if row.get('mode') != 'chat':
                    continue  # Work reuse follows exactly the selected Work account.
                provider, account, label = row['id'], row.get('account_id'), 'Chat 专用'
            else:
                if row.get('kind') not in ('api','deepseek_api') or row.get('state') == 'DISCONNECTED':
                    continue
                provider, account = row.get('api_provider') or 'deepseek', row['id']
                label = row.get('label') or row.get('partner_id') or '工作连接'
            if account and provider in names:
                group = by_key.setdefault((provider, row.get('secret_version') or account), {})
                group[account] = label
    for provider in ('deepseek','qwen'):
        by_key[(provider, 'legacy')] = {'legacy': '本地 API 配置'}
    configured = {(p['provider'],p['binding']):p['id'] for p in _stored(db)
                  if p.get('binding') and p['mode'] != 'off'}
    for (provider, version), group in by_key.items():
        owners = sorted(group)
        # A Chat-only key can later become the selected Work key. Its former
        # Chat row may no longer exist, but the non-secret version stays fixed.
        identity = configured.get((provider,version), 'api-credit:' + digest([provider,owners[0]]))
        yield {'provider':provider, 'owners':owners, 'id':identity, 'binding':version,
               'label': names[provider] + ' · ' + '、'.join(dict.fromkeys(group.values()))}


def _describe(value):
    return {**{k:value[k] for k in ('id','provider','label','revision','mode','remaining','prices')},
            'busy': bool(value.get('hold')), 'uncertain': bool(value.get('uncertain'))}


def overview(db, legacy=None):
    saved = {p['id']: p for p in _stored(db)}
    result = []
    for source in _sources(db):
        prior = saved.pop(source['id'], None)
        if (legacy is not None and source['owners']==['legacy'] and source['provider'] not in legacy
                and (not prior or prior['mode']=='off')):
            continue
        if prior:
            result.append(_describe({**prior, 'label':source['label']}))
        else:
            result.append(_describe({**source, 'revision':0, 'mode':'off', 'remaining':'0', 'prices':[]}))
    for old in saved.values():
        if old['mode'] != 'off':
            result.append(_describe({**old, 'label':old['label']+'（原凭据）'}))
    return result


def _active(db, source):
    # An existing unlimited request cannot be retroactively placed under a new cap.
    owners = canonical(source['owners'])
    if has_partner_tables(db) and db.execute("""SELECT 1 FROM core_partner_objects
        WHERE kind='run' AND data->>'$.mode'='run' AND data->>'$.connection_snapshot.route'='api'
        AND data->>'$.account_id' IN (SELECT value FROM json_each(?))
        AND data->>'$.state' NOT IN ('COMPLETED','FAILED','FAILED_NO_SEND','CANCELLED','STOPPED_RUNTIME')
        AND coalesce(data->>'$.local_exit_confirmed',0)!=1 LIMIT 1""",(owners,)).fetchone():
        return True
    return db.execute("""SELECT 1 FROM collaboration WHERE kind='ui_chat_turn'
        AND data->>'$.state' IN ('RESERVED','SEND_INTENT','RUNNING','STOP_REQUESTED')
        AND coalesce(data->>'$.provider','deepseek')=?
        AND coalesce(data->>'$.chat_api_key_binding.account_id','legacy') IN (SELECT value FROM json_each(?))
        LIMIT 1""",(source['provider'],owners)).fetchone() is not None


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
                             and p['mode'] != 'off' and set(p['owners']).intersection(source['owners']) for p in rows):
        raise ValueError('这些工作连接已共用其他额度，请先核对原来源。')
    value = {**source, 'revision':payload['revision'], 'mode':mode,
             'remaining':_amount(payload['remaining'], 0 if mode == 'tokens' else 12),
             'prices':_prices(payload['prices'], mode)}
    _write(db, value)
    return {'api_credit': _describe(value)}


def current(db, provider, binding):
    owner = binding.get('account_id') or 'legacy'
    policies = [p for p in _stored(db) if p['mode'] != 'off' and p['provider'] == provider]
    if not policies:
        return None
    owners = {owner}
    if binding.get('version') and has_partner_tables(db):
        owners.update(row[0] for row in db.execute("""SELECT CASE WHEN kind='account' THEN id
            ELSE data->>'$.account_id' END FROM core_partner_objects
            WHERE kind IN ('account','chat-api-key') AND data->>'$.secret_version'=?""",(binding['version'],)))
    matches = [p for p in policies if owners.intersection(p['owners'])
               or (binding.get('version') and binding['version']==p.get('binding'))]
    if len(matches) > 1:
        raise ValueError('此 API 来源的额度设置重复，请到设置核对。')
    return matches[0] if matches else None


def reserve(db, provider, binding, request, channel, *, unmetered=False):
    policy = current(db, provider, binding)
    if not policy:
        return
    if policy.get('uncertain'):
        raise ValueError(UNKNOWN)
    if policy['remaining'] == '0':
        raise ValueError(EXHAUSTED)
    if policy.get('hold'):
        raise ValueError(BUSY)
    if unmetered:
        raise ValueError(UNMETERED)
    policy.update(hold=request, channel=channel)
    _write(db, policy)


def settle(db, request, usage, model, *, sent=True):
    """Once per reservation; ignore stale outcomes after an explicit correction."""
    policy = next((p for p in _stored(db) if request and p.get('channel') != 'native'
                   and request in (p.get('hold'), p.get('uncertain_request'))), None)
    if not policy:
        return
    remaining = remaining_after(policy, usage, model) if sent else policy['remaining']
    if policy.get('uncertain_request') == request and remaining is None:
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
    if message:
        identity = 'notice:api-credit:' + request
        now = time.time()
        notice = {'id':identity, 'category':'reminder', 'source_kind':'api_credit', 'at':now,
                  'title':policy['label'] + ' · ' + message, 'href':'#settings/usage/budget'}
        db.execute("INSERT OR IGNORE INTO collaboration(kind,id,data,updated) VALUES('inbox_notice_v1',?,?,?)",
                   (identity,canonical(notice),now))
    return message


def recover(db):
    # Invoked once on service startup after chat recovery, with no live direct transports.
    # Native holders belong to the Go process owner and are released only there.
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
