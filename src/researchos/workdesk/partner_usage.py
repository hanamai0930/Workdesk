"""Read-only accounting from the same v2 partner runs and native receipts."""
from __future__ import annotations

import json
from pathlib import Path
from decimal import Decimal
from functools import partial

from .deepseek_pricing import estimate

TOKEN_KEYS = ('input', 'cache_hit', 'cache_miss', 'output', 'tokens')
DEEPSEEK_HARNESS = 'deepseek_harness'


def catalog():
    value = json.loads(Path(__file__).with_name('partners').joinpath('api_providers.json').read_text(encoding='utf-8'))
    for partner in value['partners']:
        if partner['id']=='codex':
            partner['name']='ChatGPT'
    for provider in value['api_providers']:
        if provider.get('partner_id')=='codex':
            provider['partner_name']='ChatGPT'
    return value['partners'], value['api_providers']


def display_account_label(partner, label):
    if partner=='codex' and label in ('Codex','Codex 账号'):
        return label.replace('Codex','ChatGPT',1)
    return label


def has_partner_tables(db):
    return db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='core_partner_objects'").fetchone() is not None


def objects(db, kind):
    if not has_partner_tables(db):
        return []
    return [json.loads(row[0]) for row in db.execute('SELECT data FROM core_partner_objects WHERE kind=?', (kind,))]


def _usage_runs(db, attempt_ids=None, run_id=None, *, titles=True):
    # Never transfer full work instructions, files or output over the database
    # bridge for accounting. Keep the original receipt and credential bindings.
    schema = {row[0] for row in db.execute("""SELECT name FROM sqlite_master WHERE tbl_name='core_partner_objects'
        AND name IN ('core_partner_objects','core_partner_runs_meter')""")}
    if 'core_partner_objects' not in schema or (attempt_ids is not None and not attempt_ids):
        return []
    # The owner indexes the following billing projection only. A budget check
    # scoped to specific attempts still uses the smaller per-attempt index.
    indexed = 'core_partner_runs_meter' in schema and attempt_ids is None and run_id is None
    source = 'core_partner_objects INDEXED BY core_partner_runs_meter' if indexed else 'core_partner_objects'
    prompt = 'NULL'
    if titles:
        prompt = "substr(json_extract(data,'$.prompt'),1,160)"
        if run_id is None:
            prompt = f"CASE WHEN coalesce(json_extract(data,'$.parent_task_id'),'')='' THEN {prompt} END"
    fields=('id','mode','account_id','partner_id','connection_id','parent_task_id','parent_attempt_id',
            'project_id','state','created','updated','secret_version','api_provider','resolved_model','local_exit_confirmed')
    pairs=','.join(f"'{key}',json_extract(data,'$.{key}')" for key in fields)
    sql=f"""SELECT coalesce(json_object({pairs},
        'connection_snapshot',json_object('route',json_extract(data,'$.connection_snapshot.route'),
          'model',json_extract(data,'$.connection_snapshot.model'),
          'api_provider',json_extract(data,'$.connection_snapshot.api_provider'),
          'driver_provider',json_extract(data,'$.connection_snapshot.driver_provider')),
        'result',json_object('model',json_extract(data,'$.result.model'),'usage',data->'$.result.usage')),NULL),
        {prompt} FROM {source} WHERE kind='run' AND json_valid(data) AND json_extract(data,'$.mode')='run'"""
    params=[]
    if attempt_ids is not None:
        sql+=" AND json_extract(data,'$.parent_attempt_id') IN (SELECT value FROM json_each(?))"
        params.append(json.dumps(list(attempt_ids)))
    if run_id is not None:
        sql+=" AND id=?"
        params.append(run_id)
    return [dict(json.loads(raw), prompt=title) for raw, title in db.execute(sql,params)]


def count(value):
    return value if type(value) is int and 0 <= value <= 2**53 - 1 else None


def _get(value, *path):
    for key in path:
        if not isinstance(value, dict):
            return None
        value = value.get(key)
    return value


def normalized(value, partner, protocol=None):
    """Keep reported zero and unknown distinct; never add cumulative snapshots."""
    value = value if isinstance(value, dict) else {}
    if isinstance(value.get('total'), dict):
        value = value['total']
    incoming = hit = miss = outgoing = total = None
    derive = False
    if 'prompt_tokens' in value or 'completion_tokens' in value:
        incoming, outgoing, total = (count(value.get(key)) for key in ('prompt_tokens', 'completion_tokens', 'total_tokens'))
        hit = count(value.get('prompt_cache_hit_tokens'))
        if hit is None:
            hit = count(_get(value, 'prompt_tokens_details', 'cached_tokens'))
        miss = count(value.get('prompt_cache_miss_tokens'))
        # DeepSeek sometimes omits prompt_tokens but reports both partitions.
        if incoming is None and hit is not None and miss is not None:
            incoming = hit + miss
        derive = True
    elif 'promptTokenCount' in value or 'candidatesTokenCount' in value:
        incoming, outgoing, total = (count(value.get(key)) for key in ('promptTokenCount', 'candidatesTokenCount', 'totalTokenCount'))
        hit = count(value.get('cachedContentTokenCount'))
        thoughts = count(value.get('thoughtsTokenCount'))
        if outgoing is not None and thoughts is not None:
            outgoing += thoughts
        # A missing thought count is not a reported zero.
        derive = thoughts is not None
    elif 'input_tokens' in value or 'output_tokens' in value:
        incoming, outgoing, total = (count(value.get(key)) for key in ('input_tokens', 'output_tokens', 'total_tokens'))
        additive_cache = protocol == 'messages' or (protocol is None and partner == 'claude')
        if additive_cache:
            hit, written = count(value.get('cache_read_input_tokens')), count(value.get('cache_creation_input_tokens'))
            if incoming is not None and hit is not None and written is not None:
                miss, incoming = incoming + written, incoming + hit + written
            else:
                incoming = None
            derive = True
        else:
            hit = count(value.get('cache_read_input_tokens'))
            if hit is None:
                hit = count(_get(value, 'input_tokens_details', 'cached_tokens'))
            derive = protocol == 'responses' or partner == 'codex'
    else:
        incoming, outgoing, total = (count(value.get(key)) for key in ('inputTokens', 'outputTokens', 'totalTokens'))
        if partner == 'deepseek' and protocol != 'chat_completions':
            hit, written = count(value.get('cacheReadTokens')), count(value.get('cacheWriteTokens'))
            if written is None and total is not None and incoming is not None and hit is not None and outgoing is not None and total >= incoming + hit + outgoing:
                written = total - incoming - hit - outgoing
            if incoming is not None and hit is not None and written is not None:
                miss, incoming = incoming + written, incoming + hit + written
            else:
                incoming = None
        else:
            hit = count(value.get('cachedInputTokens'))
            if hit is None:
                hit = count(value.get('cacheReadTokens'))
            if hit is None:
                hit = count(value.get('cachedReadTokens'))
        derive = partner == 'codex'
    if incoming is not None and hit is not None and miss is None and hit <= incoming:
        miss = incoming - hit
    if incoming is not None and miss is not None and hit is None and miss <= incoming:
        hit = incoming - miss
    if incoming is not None and ((hit is not None and hit > incoming) or (miss is not None and miss > incoming)
            or (hit is not None and miss is not None and hit + miss != incoming)):
        hit = miss = None
    basis = 'REPORTED' if total is not None else None
    consistent = True
    if incoming is not None and outgoing is not None:
        if total is not None and total != incoming + outgoing:
            consistent = False
            incoming = hit = miss = total = None
            basis = None
        elif total is None and derive:
            total, basis = incoming + outgoing, 'INPUT_PLUS_OUTPUT'
    return {**dict(zip(TOKEN_KEYS, (incoming, hit, miss, outgoing, total))), 'total_basis': basis,
            'usage_consistent': consistent}


def _provider(run):
    connection = run.get('connection_snapshot') or {}
    if connection.get('route') != 'api':
        return None
    return connection.get('api_provider') or connection.get('driver_provider') or run.get('api_provider') or 'deepseek'


def _record(run, account, value, at, source, identity, *, protocol=None, model=None, intents=0, received=False, scope=None, time_basis=None, quota_only=False):
    partner, api = run.get('partner_id'), _provider(run)
    connection = run.get('connection_snapshot') or {}
    model = model or run.get('resolved_model') or connection.get('model') or (run.get('result') or {}).get('model') or '未知型号'
    numbers = normalized(value, partner, protocol)
    route = connection.get('route') or 'account'
    complete = numbers['tokens'] is not None and scope != 'UNIDENTIFIED_NATIVE_MESSAGE'
    if quota_only:
        # Same receipt selection and normalization. The account totals do
        # not use prices, display strings or task / model breakdowns.
        return dict(provider=api or partner, partner_id=partner, api_provider=api, route=route,
                    account_id=run.get('account_id'), run_id=run['id'], request_intents=intents,
                    input=numbers['input'], output=numbers['output'], usage_complete=complete)
    harness = partner == 'deepseek' and route == 'account'
    key = None
    if route == 'api':
        from .usage_sources import receipt_key
        # The native projection retains the version fixed when the run began.
        # Do not reuse _provider's compatibility default to identify a key.
        issuer = connection.get('api_provider') or connection.get('driver_provider') or run.get('api_provider')
        key = receipt_key(issuer, None, run.get('secret_version'))
    pricing_provider = api if route == 'api' else 'deepseek' if harness and scope == 'NATIVE_MESSAGE' else None
    price = estimate(pricing_provider, model, numbers, at, time_basis or 'response_observed')
    return {'id': identity, 'provider': api or partner, 'partner_id': partner, 'api_provider': api,
            'account_id': run.get('account_id'), 'account_label': display_account_label(partner,account.get('label')), 'route': route,
            'billing_channel': DEEPSEEK_HARNESS if harness else None, 'api_key_id': key,
            'run_id': run['id'], 'task_id': run.get('parent_task_id') or run['id'], 'attempt_id': run.get('parent_attempt_id') or run['id'],
            'parent_task_id':run.get('parent_task_id'),'parent_attempt_id':run.get('parent_attempt_id'), 'model': model, 'source': source,
            'at': at, 'status': run.get('state'), **numbers, 'estimate': price,
            'request_intents': intents, 'has_request_receipt': received, 'usage_scope': scope,
            'usage_complete': complete,
            'usage_note': '仅最后原生用量观测；缺少消息身份，不能证明全程计费总量' if scope == 'UNIDENTIFIED_NATIVE_MESSAGE' else None}


def _usage_events(db, run_ids, end, summaries=()):
    if not run_ids:
        return {}
    schema = {row[0] for row in db.execute("""SELECT name FROM sqlite_master WHERE tbl_name='core_partner_events'
        AND name IN ('core_partner_events','core_partner_events_meters')""")}
    if 'core_partner_events' not in schema:
        return {}
    index = 'INDEXED BY core_partner_events_meters' if 'core_partner_events_meters' in schema else ''
    # Match core_partner_events_meters in the Go owner. coalesce(x,NULL)
    # allows SQLite to take JSON scalars directly from an expression index.
    # Older offline stores produce the same fields from their original events.
    params = [json.dumps(run_ids)]
    before = '' if end is None else ' AND e.at<?'
    if end is not None:
        params.append(end)
    # A known final cumulative value already supersedes earlier snapshots.
    # Preserve every result timestamp, message, intent and request receipt.
    params.append(json.dumps(list(summaries)))
    groups = {}
    for row in db.execute(f"""
        WITH meters AS (
            SELECT e.run_id,e.seq,e.at,
                coalesce(json_extract(data,'$.kind'),NULL) AS kind,
                coalesce(json_extract(data,'$.type'),NULL) AS event_type,
                CASE WHEN json_extract(data,'$.kind') IN ('model_request_intent','model_usage') THEN json_object(
                    'request_id',json_extract(data,'$.request_id'), 'binding',json_extract(data,'$.binding'),
                    'api_provider', CASE WHEN json_type(data,'$.api_provider') IS NOT NULL THEN json_extract(data,'$.api_provider')
                        ELSE json_extract(data,'$.provider') END,
                    'provider_reported',coalesce(json_type(data,'$.api_provider'),json_type(data,'$.provider')) IS NOT NULL,
                    'usage',json_extract(data,'$.usage'), 'usage_incomplete',json_type(data,'$.usage_complete')='false',
                    'protocol',json_extract(data,'$.protocol'), 'actual_model',coalesce(json_extract(data,'$.actual_model'),json_extract(data,'$.model')))
                END AS receipt,
                coalesce(CASE WHEN json_extract(data,'$.native.params.update.sessionUpdate') IS NULL
                    OR json_extract(data,'$.native.params.update.sessionUpdate')='turn_completed'
                    THEN nullif(nullif(data -> '$.native.params.update.usage','null'),'{{}}') END,
                    nullif(nullif(data -> '$.native._meta.usage','null'),'{{}}'),
                    nullif(data -> '$.native.params.tokenUsage','null')) AS cumulative,
                CASE WHEN json_extract(data,'$.native.params.event.type')='assistant/message'
                    THEN nullif(data -> '$.native.params.event.data.usage','null')
                    WHEN json_extract(data,'$.native.params.update.sessionUpdate')='agent_message_chunk'
                    THEN nullif(data -> '$.native.params.update._meta.usage','null') END AS message_usage,
                coalesce(json_extract(data,'$.native.params.event.type'),NULL) AS message_type,
                CASE WHEN json_extract(data,'$.native.params.event.type')='assistant/message'
                    THEN json_extract(data,'$.native.params.event.data.message.id')
                    ELSE coalesce(json_extract(data,'$.native.params.update.messageId'),json_extract(data,'$.native.params.update._meta.message_id')) END AS message_id,
                coalesce(json_extract(data,'$.native.params.event.data.message.source.model'),NULL) AS model
            FROM json_each(?) selected JOIN core_partner_events e {index} ON e.run_id=selected.value
            WHERE json_valid(e.data) AND (json_extract(e.data,'$.kind') IN ('model_request_intent','model_usage')
                OR json_extract(e.data,'$.type')='result' OR json_type(e.data,'$.native.params.update.usage') IS NOT NULL
                OR json_type(e.data,'$.native._meta.usage') IS NOT NULL OR json_type(e.data,'$.native.params.tokenUsage') IS NOT NULL
                OR json_type(e.data,'$.native.params.event.data.usage') IS NOT NULL
                OR json_type(e.data,'$.native.params.update._meta.usage') IS NOT NULL){before}
        )
        SELECT * FROM meters
        WHERE kind IN ('model_request_intent','model_usage') OR event_type='result'
            OR (cumulative IS NOT NULL AND run_id NOT IN (SELECT value FROM json_each(?)))
            OR message_usage IS NOT NULL
        ORDER BY seq
    """, params):
        groups.setdefault(row[0], []).append(tuple(row)[1:])
    return groups


def run_records(db, start=0, end=None, *, partner_id='all', api_provider='all', account_id='all', route='all',
                run_id=None, parent_attempt_ids=None, parent_task_ids=None, project_id=None, parent=None, _runs=None, _quota_only=False):
    if not has_partner_tables(db):
        return
    def inside(at):
        return start <= at and (end is None or at < end)

    accounts = {row['id']: row for row in objects(db, 'account')}
    runs = []
    for run in (_usage_runs(db,parent_attempt_ids,run_id,titles=False) if _runs is None else _runs):
        if run.get('mode') != 'run' or (run_id is not None and run['id'] != run_id):
            continue
        if project_id is not None and run.get('project_id') != project_id:
            continue
        if parent is not None and bool(run.get('parent_task_id')) != parent:
            continue
        if parent_attempt_ids is not None and run.get('parent_attempt_id') not in parent_attempt_ids:
            continue
        if parent_task_ids is not None and run.get('parent_task_id') not in parent_task_ids:
            continue
        connection = run.get('connection_snapshot') or {}
        if any(selected != 'all' and selected != actual for selected, actual in ((partner_id, run.get('partner_id')),
                (api_provider, _provider(run)), (account_id, run.get('account_id')), (route, connection.get('route') or 'account'))):
            continue
        runs.append(run)
    record = partial(_record, quota_only=True) if _quota_only else _record
    summaries = {}
    for run in runs:
        value = (run.get('result') or {}).get('usage')
        if isinstance(value,dict) and any(v is not None for k,v in normalized(value,run.get('partner_id')).items() if k in TOKEN_KEYS):
            summaries[run['id']] = value
    events_by_run = _usage_events(db, [run['id'] for run in runs], end, summaries)
    for run in runs:
        events = events_by_run.get(run['id'], ())
        account = accounts.get(run.get('account_id'), {})
        intents, receipts = {}, {}
        for seq, at, kind, _, receipt, *_ in events:
            if receipt is None:
                continue
            event = json.loads(receipt)
            identity = event.get('request_id')
            binding = event.get('binding') or {}
            if any(key in binding and binding[key] != expected for key,expected in
                   (('run_id',run['id']),('account_id',run.get('account_id')),('connection_id',run.get('connection_id')),('secret_version',run.get('secret_version')),('api_provider',_provider(run)))):
                continue
            if kind == 'model_request_intent':
                intents.setdefault(identity or 'unidentified-intent:' + str(seq), (at, event))
            elif kind == 'model_usage' and identity:
                if event['provider_reported'] and event['api_provider'] != _provider(run):
                    continue
                receipts[identity] = (at, event)
        if receipts:
            # The presence of request receipts chooses the entire accounting
            # layer, including unanswered intents. Native totals cannot be added.
            for identity in dict.fromkeys((*intents, *receipts)):
                observed, receipt = receipts.get(identity, (None, {}))
                at = intents.get(identity, (observed, {}))[0]
                if at is None or not inside(at):
                    continue
                value = None if receipt.get('usage_incomplete') else receipt.get('usage')
                yield record(run, account, value, at, 'partner_gateway', run['id'] + ':' + identity,
                              protocol=receipt.get('protocol'), model=receipt.get('actual_model'),
                              time_basis='request_sent' if identity in intents else 'response_observed',
                              intents=int(identity in intents), received=identity in receipts, scope='REQUEST_RECEIPT')
            continue
        result_at = next((event[1] for event in reversed(events) if event[3] == 'result'), None)
        value, observed, scope = summaries.get(run['id']), result_at or run.get('updated') or run.get('created') or 0, 'NATIVE_CUMULATIVE'
        if value is None:
            # Cumulative snapshots replace older snapshots, including a
            # reported zero. Stop at the same last object previously retained.
            for _, at, _, _, _, cumulative, *_ in reversed(events):
                if cumulative is not None:
                    candidate = json.loads(cumulative)
                    if isinstance(candidate, dict):
                        value, observed = candidate, at
                        break
        if isinstance(value, dict):
            if inside(observed):
                yield record(run, account, value, observed, 'partner_native', run['id'] + ':native-summary', intents=len(intents), scope=scope)
                continue
            if observed < start:
                continue
        messages = {}
        for _, at, _, _, _, _, message_usage, message_type, identity, model in events:
            if message_usage is None:
                continue
            usage = json.loads(message_usage)
            if not isinstance(usage, dict):
                continue
            if run.get('partner_id') == 'deepseek' and message_type == 'assistant/message':
                if identity:
                    messages[identity] = (at, usage, 'NATIVE_MESSAGE', model)
            if run.get('partner_id') == 'qwen' and message_type != 'assistant/message':
                messages[identity or 'unidentified-last'] = (at, usage, 'NATIVE_MESSAGE' if identity else 'UNIDENTIFIED_NATIVE_MESSAGE', None)
        selected = [(identity, item) for identity, item in messages.items() if inside(item[0])]
        if selected:
            for index, (identity, (at, value, scope, model)) in enumerate(selected):
                yield record(run, account, value, at, 'partner_native', run['id'] + ':native:' + identity,
                              intents=len(intents) if index == 0 else 0, scope=scope, model=model)
            continue
        if intents:
            for identity, (at, event) in intents.items():
                if inside(at):
                    yield record(run, account, None, at, 'partner_request_unknown', run['id'] + ':' + identity, intents=1, scope='REQUEST_INTENT_ONLY')
        else:
            at = run.get('created') or observed
            if inside(at):
                yield record(run, account, None, at, 'partner_native_unknown', run['id'] + ':unknown', scope='NO_USAGE_RECEIPT')


def model_rows(records, *, by_model=False):
    from .usage_report import add, empty, summary
    groups = {}
    metadata = {}
    keys = ('provider', 'partner_id', 'api_provider', 'account_id', 'route', 'model', 'billing_channel')
    if not by_model:
        keys += ('api_key_id', 'api_key_name', 'api_key_deleted')
    for row in records:
        # A model summary combines receipts across the selected API keys.
        # Account / run attribution remains exact in the underlying calls.
        identity = tuple(None if by_model and row.get('api_provider') and key=='account_id'
                         else row.get(key) for key in keys)
        if identity not in groups:
            groups[identity] = empty()
            metadata[identity] = {'account_id':row.get('account_id'), 'account_label': row.get('account_label'), 'run_ids': {}}
        elif metadata[identity]['account_id'] != row.get('account_id'):
            metadata[identity].update(account_id=None, account_label=None)
        add(groups[identity], row)
        if row.get('run_id'):
            metadata[identity]['run_ids'][row['run_id']] = None
    for info in metadata.values():
        info['run_ids'] = list(info['run_ids'])
    return [{**dict(zip(keys, identity)), **metadata[identity],
            'run_id': metadata[identity]['run_ids'][0] if len(metadata[identity]['run_ids']) == 1 else None,
             **summary(value)} for identity, value in groups.items()]


def work_report(db, identity=None, records=None, *, _runs=None, sources=None):
    runs = {row['id']: row for row in (_usage_runs(db,run_id=identity) if _runs is None else _runs)}
    projects = {row['id']: row['name'] for row in db.execute('SELECT id,name FROM projects')}
    bounded = records is not None
    records = run_records(db, run_id=identity, parent=False if identity is None else None, _runs=runs.values()) if records is None else records
    by_run = {}
    for row in records:
        if sources and not sources.include(row):
            continue
        by_run.setdefault(row.get('run_id'), []).append(row)
    groups = []
    for run in runs.values():
        if identity is not None and run['id'] != identity:
            continue
        if identity is None and run.get('parent_task_id'):
            continue
        rows = by_run.get(run['id'], [])
        if (bounded or sources and sources.filtered and identity is None) and not rows:
            continue
        models = model_rows(rows)
        dimensions = {key: (rows[0].get(key) if rows else None) for key in ('partner_id', 'api_provider', 'account_id', 'account_label', 'route', 'run_id')}
        groups.append({'id': run['id'], 'kind': 'partner_run', 'title': str(run.get('prompt') or '伙伴工作')[:160],
                'project_id': run.get('project_id'), 'project': projects.get(run.get('project_id')), 'mode': 'independent',
                       'started': run.get('created'), 'chat_title': None,
                       'state': run.get('state'), 'updated': run.get('updated') or run.get('created') or 0,
                       **dimensions, 'models': models, 'steps': [{'id': run['id'], 'task_id': run['id'], **dimensions,
                       'title': '官方伙伴运行', 'started': run.get('created'), 'ended': run.get('updated') if run.get('local_exit_confirmed') else None,
                       'state': run.get('state'), 'reserved': None, 'models': models,
                       'calls': [{**row, 'granularity': row.get('usage_scope') or 'NATIVE_CUMULATIVE'} for row in rows]}]
                       if identity is not None and (rows or not sources or not sources.filtered) else []})
    return sorted(groups, key=lambda row: (-row['updated'], row['id']))


def account_overview(db, records):
    """Quota ownership cannot be borrowed from a legacy default connection."""
    partners, providers = catalog()
    accounts = objects(db, 'account')
    by_account = {}
    for record in records:
        if record.get('run_id') is not None:
            key = (record.get('account_id'), record.get('partner_id'), record.get('route'), record.get('api_provider'))
            by_account.setdefault(key, []).append(record)
    rows = []
    for partner in partners:
        for route in ('account', 'api'):
            selected = [account for account in accounts if account.get('partner_id') == partner['id'] and
                        ((route == 'account' and account.get('kind') == 'official_login') or
                         (route == 'api' and account.get('kind') in ('api', 'deepseek_api')))]
            if not selected:
                own = next((provider['id'] for provider in providers if provider.get('partner_id') == partner['id']), None)
                selected = [{'id': None, 'api_provider': own if route == 'api' else None, 'state': 'NOT_CONFIGURED'}]
            for account in selected:
                api = account.get('api_provider') or ('deepseek' if account.get('kind') == 'deepseek_api' else None)
                observed = by_account.get((account.get('id'), partner['id'], route, api), ())
                totals = {'input_tokens': None, 'output_tokens': None}
                for row in observed:
                    for key, source in (('input_tokens','input'), ('output_tokens','output')):
                        if row[source] is not None:
                            totals[key] = (totals[key] or 0) + row[source]
                rows.append({'provider': api or partner['id'], 'partner_id': partner['id'], 'api_provider': api,
                    'account_id': account.get('id'), 'account_label': account.get('label'), 'route': route,
                    'label': partner['name'], 'state': account.get('state'), 'kind': 'official_account' if route == 'account' else 'api',
                    'remaining': None, 'unit': None, 'buckets': [], 'balances': [], 'balance_available': None,
                    'official_at': None, 'manual_at': None, 'refresh_status': None, 'refresh': None, 'usage': totals,
                    'request_intents': sum(row.get('request_intents', 0) for row in observed),
                    'unknown_usage_records': sum(not row['usage_complete'] for row in observed)})
    return rows


def parent_budget_usage(db, attempt_ids,task_by_attempt=None):
    """Additive budget view; no mirrored request or usage rows are written."""
    runs={run['id']:run for run in _usage_runs(db,attempt_ids,titles=False) if run.get('mode')=='run' and run.get('parent_attempt_id') in attempt_ids
          and (task_by_attempt is None or run.get('parent_task_id')==task_by_attempt[run['parent_attempt_id']])}
    rows=list(run_records(db,parent_attempt_ids=attempt_ids,_runs=runs.values()))
    rows=[row for row in rows if not (runs[row['run_id']].get('state') in {'FAILED_NO_SEND','CANCELLED'}
          and row.get('request_intents',0)==0 and not row.get('has_request_receipt') and row['tokens'] is None)]
    values=lambda key:[row[key] for row in rows if row[key] is not None]
    estimates=[Decimal(row['estimate']['amount']) for row in rows if row.get('estimate')]
    unknown_charge=sum(not row.get('estimate') or not row.get('usage_complete') for row in rows)
    pending=sum(run.get('state') not in {'COMPLETED','FAILED','FAILED_NO_SEND','CANCELLED','STOPPED_RUNTIME'} for run in runs.values())
    return {'model_requests':sum(max(row.get('request_intents',0),int(row.get('has_request_receipt') is True)) for row in rows),
            'request_intents':sum(row.get('request_intents',0) for row in rows),
            'api_known_input_tokens':sum(values('input')),'api_known_output_tokens':sum(values('output')),
            'api_requests_without_token_receipt':sum(row['tokens'] is None for row in rows),
            'unknown_usage_records':sum(not row.get('usage_complete') for row in rows),
            'unknown_requests':pending,'unknown_charge_records':unknown_charge,
            'known_estimated_cny':float(sum(estimates,Decimal(0))),
            'partner_run_ids':list(runs),'accounting_source':'CORE_PARTNER_RECEIPTS; INTENTS_ARE_NOT_BILLED_CALLS'}
