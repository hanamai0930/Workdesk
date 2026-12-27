"""Token and call reporting from persisted Workdesk receipts."""

from collections import defaultdict
from datetime import datetime, timedelta
from decimal import Decimal
import json

from .deepseek_pricing import LOCAL, RATE_BASIS, estimate
from .partner_usage import DEEPSEEK_HARNESS, _usage_runs, catalog as partner_catalog
from .partners.providers import provider_for
from .usage_sources import UsageSources, receipt_key

PROVIDERS = tuple(dict.fromkeys(row['id'] for group in partner_catalog() for row in group))
TOKEN_KEYS = ('input', 'cache_hit', 'cache_miss', 'output', 'tokens')
PAGE_SIZE = 40


def count(value):
    return value if type(value) is int and 0 <= value <= 2**53 - 1 else None


def usage(value):
    """OpenAI-compatible input tokens include the cached portion."""
    value = value if isinstance(value, dict) else {}
    incoming, output = count(value.get('prompt_tokens')), count(value.get('completion_tokens'))
    hit, miss = count(value.get('prompt_cache_hit_tokens')), count(value.get('prompt_cache_miss_tokens'))
    if hit is None:
        details = value.get('prompt_tokens_details')
        if isinstance(details, dict):
            hit = count(details.get('cached_tokens'))
    return split(incoming, output, hit, miss, count(value.get('total_tokens')))


def split(incoming, output, hit, miss=None, total=None):
    if incoming is not None:
        if hit is not None and miss is None and hit <= incoming:
            miss = incoming - hit
        if hit is None and miss is not None and miss <= incoming:
            hit = incoming - miss
        if ((hit is not None and hit > incoming) or (miss is not None and miss > incoming)
                or (hit is not None and miss is not None and hit + miss != incoming)):
            hit = miss = None
    if incoming is not None and output is not None:
        total = incoming + output
    return dict(zip(TOKEN_KEYS, (incoming, hit, miss, output, total)))


def qwen_usage(value):
    value = value if isinstance(value, dict) else {}
    return split(count(value.get('input_tokens')), count(value.get('output_tokens')),
                 count(value.get('cache_read_input_tokens')), total=count(value.get('total_tokens')))


def deepseek_usage(value):
    miss, hit, written, output, total = (count(value.get(key)) for key in
        ('inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens', 'totalTokens'))
    # The Harness' Messages usage reports uncached input separately. Some older
    # snapshots omit cache-write counts. Only infer that component from totals
    # when all other counts are reported, so absent data does not become zero.
    if miss is not None and hit is not None and output is not None:
        if written is None and total is not None and total >= hit + miss + output:
            written = total - hit - miss - output
        if written is not None:
            return split(hit + miss + written, output, hit, miss + written, total)
    return split(total - output if total is not None and output is not None and total >= output else None,
                 output, None, total=total)


def record(provider, model, source, at, status, numbers, *, time_basis=None, **metadata):
    harness = source == 'deepseek_native'
    via_api = source in ('api_chat','gateway','search')
    return {'provider':provider, 'model':model or '未知型号', 'source':source, 'at':at, 'status':status,
            **numbers, 'estimate':estimate(provider, model, numbers, at, time_basis) if harness or source in ('api_chat','gateway') else None,
            'billing_channel': DEEPSEEK_HARNESS if harness else None,
            'partner_id': provider, 'api_provider': provider if via_api else None,
            'account_id': None, 'account_label': None, 'route': 'api' if via_api else 'account', 'run_id': None,
            **metadata}


def chat_records(db, start, end):
    for row in db.execute("""
        WITH receipts AS (
            SELECT data AS value FROM collaboration WHERE kind IN ('ui_chat_turn','memory_idle_usage')
            UNION ALL
            SELECT item.value FROM collaboration, json_each(data,'$.usage') AS item WHERE kind='ui_chat_deleted'
        )
        SELECT json_extract(value,'$.provider') AS provider, json_extract(value,'$.id') AS id,
            json_extract(value,'$.api_key_id') AS api_key_id,
            json_extract(value,'$.chat_api_key_binding.version') AS binding_version,
            json_extract(value,'$.chat_api_key_binding.source') AS binding_source,
            CASE WHEN json_extract(value,'$.workspace_reply')=1 THEN json_extract(value,'$.chat_id') END AS room_id,
            CASE WHEN coalesce(json_extract(value,'$.workspace_reply'),0)=0 THEN json_extract(value,'$.chat_id') END AS legacy_chat_id,
            json_extract(value,'$.state') AS state, json_extract(value,'$.usage') AS usage,
            coalesce(json_extract(value,'$.config.model'),json_extract(value,'$.model')) AS model,
            json_extract(value,'$.created') AS created, json_extract(value,'$.model_requested_at') AS sent,
            json_extract(value,'$.provider_requested_at') AS official_at,
            json_extract(value,'$.search_requested_at') AS searched, json_extract(value,'$.search_state') AS search_state
        FROM receipts
        WHERE (coalesce(official_at,sent,created)>=? AND coalesce(official_at,sent,created)<?)
           OR (searched>=? AND searched<?)
    """, (start,end,start,end)):
        provider = row['provider'] or ('qwen' if (row['model'] or '').startswith('qwen') else 'deepseek')
        key = receipt_key(row['provider'], row['api_key_id'], row['binding_version'], row['binding_source'])
        source = {'api_key_id': key, 'room_id': row['room_id'], 'legacy_chat_id': row['legacy_chat_id'],
                  'provider_recorded': bool(row['provider'])}
        numbers = usage(json.loads(row['usage']) if row['usage'] else None)
        if row['sent'] is not None or row['official_at'] is not None or any(numbers[key] is not None for key in TOKEN_KEYS):
            at = row['official_at'] or row['sent'] or row['created']
            basis = 'provider_created' if row['official_at'] else 'request_sent' if row['sent'] else 'turn_created'
            try:
                partner = provider_for(provider)['partner_id']
            except ValueError:
                partner = provider
            yield record(provider,row['model'],'api_chat',at,row['state'],numbers,id=row['id'],time_basis=basis,partner_id=partner,
                         has_request_receipt=bool(row['official_at'] or row['state'] in ('COMPLETE','COMPLETED')
                                                  or any(n is not None for n in numbers.values())),**source)
        if row['searched'] is not None or row['search_state'] in ('REQUEST_INTENT','EMPTY','COMPLETED'):
            settled = row['search_state'] in ('EMPTY','COMPLETED')
            yield record('deepseek','联网搜索','search',row['searched'] or row['created'],
                         'COMPLETED' if settled else 'SEND_UNKNOWN',usage(None),id=row['id']+':search',**source)


def chat_context(db, rows):
    """Resolve visible workspace names only for receipts linked to a saved room."""
    ids = {row['room_id'] for row in rows if row.get('room_id')}
    if not ids:
        return
    names = {item['id']: dict(item) for item in db.execute("""
        SELECT room.id,p.id AS project_id,p.name AS project,chat.data->>'$.title' AS chat_title
        FROM collaboration room JOIN collaboration chat ON chat.kind='workspace_chat'
            AND chat.id=room.data->>'$.location.chat_id'
            AND (chat.data->>'$.project_id') IS (room.data->>'$.project_id')
        LEFT JOIN projects p ON p.id=room.data->>'$.project_id'
        WHERE room.kind='discussion_room' AND room.id IN (SELECT value FROM json_each(?))
    """, (json.dumps(sorted(ids)),))}
    for row in rows:
        context = names.get(row.get('room_id'))
        if context:
            row.update(project_id=context['project_id'], project=context['project'], chat_title=context['chat_title'])


def task_usage_source(db):
    # Offline/older stores may not have the current task projection yet.
    if db.execute("SELECT 1 FROM sqlite_master WHERE type='index' AND name='task_usage_fields'").fetchone():
        return 'tasks t INDEXED BY task_usage_fields'
    return 'tasks t'


def gateway_records(db,start,end):
    for row in db.execute("""
        SELECT r.id,r.task_id,r.attempt_id,r.provider,r.created,r.state,r.usage,coalesce(
            (SELECT json_extract(e.payload,'$.requested_model') FROM events e
             WHERE e.task_id=r.task_id AND e.attempt_id=r.attempt_id AND e.kind='model_wire_configuration_intent'
               AND json_extract(e.payload,'$.request_id')=r.id ORDER BY e.seq LIMIT 1),
            json_extract(a.result,'$.model'),json_extract(t.spec,'$.model')) AS model
        FROM requests r JOIN tasks t ON t.id=r.task_id JOIN attempts a ON a.id=r.attempt_id
        WHERE r.created>=? AND r.created<? AND coalesce(json_extract(t.spec,'$.execution'),'')!='partner_native'
    """, (start,end)):
        yield record(row['provider'],row['model'],'gateway',row['created'],row['state'],
                     usage(json.loads(row['usage']) if row['usage'] else None),id=row['id'],time_basis='request_created',
                     task_id=row['task_id'],attempt_id=row['attempt_id'])


def sdk_records(db,start,end, *, _tasks='tasks t'):
    for row in db.execute(f"""
        SELECT a.id,a.task_id,a.started,a.state,json_extract(a.result,'$.protocol_result.usage') AS usage,
            coalesce((SELECT json_extract(e.payload,'$.configuration_snapshot.model') FROM events e
                      WHERE e.task_id=t.id AND e.attempt_id=a.id AND e.kind='execution_reserved'
                      ORDER BY e.seq LIMIT 1),json_extract(t.spec,'$.model')) AS model
        FROM attempts a JOIN {_tasks} ON t.id=a.task_id
        WHERE a.started>=? AND a.started<? AND coalesce(json_extract(t.spec,'$.provider'),NULL)='qwen'
          AND coalesce(json_extract(t.spec,'$.execution'),'')!='partner_native'
          AND json_type(a.result,'$.protocol_result.usage')='object'
          AND NOT EXISTS (SELECT 1 FROM requests WHERE attempt_id=a.id)
    """,(start,end)):
        yield record('qwen',row['model'],'qwen_native',row['started'],row['state'],
                     qwen_usage(json.loads(row['usage'])),id=row['id'],task_id=row['task_id'],attempt_id=row['id'])
    seen = set()
    for row in db.execute(f"""
        SELECT e.seq,e.at,e.task_id,e.attempt_id,json_extract(e.payload,'$.payload.sessionId') AS session,
            json_extract(e.payload,'$.payload.event.data.message.id') AS message,
            json_extract(e.payload,'$.payload.event.data.usage') AS usage,
            json_extract(e.payload,'$.payload.event.data.message.source.model') AS served_model,
            json_extract(t.spec,'$.model') AS model
        FROM attempts a JOIN {_tasks} ON t.id=a.task_id
        JOIN events e ON e.task_id=t.id AND e.attempt_id=a.id
        WHERE e.at<? AND coalesce(json_extract(t.spec,'$.provider'),NULL)='deepseek'
          AND coalesce(json_extract(t.spec,'$.execution'),'')!='partner_native'
          AND json_extract(t.spec,'$.runtime_mode')='official' AND e.kind='model_event'
          AND json_extract(e.payload,'$.payload.event.type')='assistant/message'
          AND json_type(e.payload,'$.payload.event.data.usage')='object'
        ORDER BY e.seq
    """,(end,)):
        key = (row['session'],row['message'])
        if not all(key) or key in seen:
            continue
        seen.add(key)
        if row['at'] < start:
            continue
        model = row['served_model'] or row['model']
        yield record('deepseek',model,'deepseek_native',row['at'],'COMPLETE',
                     deepseek_usage(json.loads(row['usage'])),id='dsh:'+str(row['seq']),time_basis='response_observed',
                     task_id=row['task_id'],attempt_id=row['attempt_id'],usage_scope='NATIVE_MESSAGE')


def codex_vector(value):
    if not isinstance(value,dict):
        return None
    result=tuple(count(value.get(key)) for key in ('inputTokens','cachedInputTokens','outputTokens'))
    return result if None not in result and result[1] <= result[0] else None


def codex_records(db,start,end, *, _tasks='tasks t'):
    observations=defaultdict(list)
    for row in db.execute(f"""
        SELECT a.id,a.task_id,a.session_id,a.started,a.state,e.kind,e.at,
            json_extract(e.payload,'$.total') AS total,json_extract(e.payload,'$.last') AS last,
            coalesce((SELECT json_extract(r.payload,'$.configuration_snapshot.model') FROM events r
                      WHERE r.task_id=t.id AND r.attempt_id=a.id AND r.kind='execution_reserved'
                      ORDER BY r.seq LIMIT 1),json_extract(t.spec,'$.model')) AS model
        FROM attempts a JOIN {_tasks} ON t.id=a.task_id
        JOIN events e ON e.task_id=t.id AND e.attempt_id=a.id
        WHERE a.started<? AND coalesce(json_extract(t.spec,'$.provider'),NULL)='codex' AND a.session_id IS NOT NULL
          AND coalesce(json_extract(t.spec,'$.execution'),'')!='partner_native'
          AND e.kind IN ('turn_send_intent','native_token_usage_observation')
        ORDER BY a.started,a.id,e.seq
    """,(end,)):
        observations[row['id']].append(row)
    previous={}
    for identity, events in observations.items():
        head=events[0]
        prior=previous.get(head['session_id'])
        intent=None
        initial=None
        after=[]
        for event in events:
            if event['kind']=='turn_send_intent':
                intent=event['at']
                continue
            total=codex_vector(json.loads(event['total']) if event['total'] else None)
            if total is None:
                continue
            if intent is None:
                initial=total
            else:
                latest=codex_vector(json.loads(event['last']) if event['last'] else None)
                after.append((total,latest))
        if not after:
            continue
        first,recent=after[0]
        final=after[-1][0]
        previous[head['session_id']]=final
        if not start <= intent < end:
            continue
        origin=initial if initial is not None else prior
        if origin is None and first==recent:
            origin=(0,0,0)
        # A comparison across local executions needs corroboration from the
        # first observed request. Otherwise count only increases during this run.
        if origin is None or (first!=origin and
                (recent is None or tuple(n-p for n,p in zip(first,origin))!=recent)):
            origin=first
            if final==first:
                continue
        incoming,hit,output=(n-p for n,p in zip(final,origin))
        if min(incoming,hit,output)<0 or hit>incoming or incoming==output==0:
            continue
        yield record('codex',head['model'],'codex_native',intent,head['state'],
                     split(incoming,output,hit),id=identity,task_id=head['task_id'],attempt_id=identity)


def empty():
    return {**dict.fromkeys(TOKEN_KEYS), 'calls':0, 'native':0, 'records':0,
            'cache_receipts':0, 'estimated_records':0, 'amount':Decimal(0),
            'request_intents':0, 'unknown_usage_records':0}


def add(target,row):
    for key in TOKEN_KEYS:
        if row[key] is not None:
            target[key]=(target[key] or 0)+row[key]
    target['records']+=1
    if 'verified' in row:
        target['calls'] += int(row['verified'])
        target['native'] += int(row['source'] in ('partner_native','qwen_native','deepseek_native','codex_native'))
    elif row['source'] in ('api_chat','gateway','search'):
        target['calls']+=1
    elif row['source'] == 'partner_gateway':
        target['calls']+=int(row.get('has_request_receipt') is True)
    elif row['source'] != 'partner_request_unknown':
        target['native']+=1
    target['request_intents']+=row.get('request_intents',0)
    target['unknown_usage_records']+=int(row.get('usage_complete') is False or row['tokens'] is None)
    if row['cache_hit'] is not None and row['cache_miss'] is not None:
        target['cache_receipts']+=1
    if row['estimate']:
        target['estimated_records']+=1
        target['amount']+=Decimal(row['estimate']['amount'])


def summary(value):
    amount = format(value['amount'], 'f') if value['estimated_records'] else None
    return {**value, 'amount':amount, 'low':amount, 'high':amount,
            'price_complete':value['records'] > 0 and value['estimated_records']==value['records']}


def period_records(db, start, end, provider='all', partner_id='all', api_provider='all', account_id='all', route='all', *, _runs=None, _tasks=None, _quota_only=False, include_unknown=False):
    readers = [chat_records, gateway_records]
    if provider in ('all', 'deepseek', 'qwen'):
        readers.append(sdk_records)
    if provider in ('all', 'codex'):
        readers.append(codex_records)
    for read in readers:
        if read in (sdk_records, codex_records):
            _tasks = _tasks or task_usage_source(db)
            records = read(db, start, end, _tasks=_tasks)
        else:
            records = read(db, start, end)
        for row in records:
            if ((include_unknown or row['provider'] in PROVIDERS) and (provider == 'all' or row['provider'] == provider)
                    and (partner_id == 'all' or row.get('partner_id') == partner_id)
                    and (api_provider == 'all' or row.get('api_provider') == api_provider)
                    and (account_id == 'all' or row.get('account_id') == account_id)
                    and (route == 'all' or row.get('route') == route)
                    and start <= row['at'] < end):
                yield row
    from .partner_usage import run_records
    for row in run_records(db,start,end,partner_id=partner_id,api_provider=api_provider,account_id=account_id,route=route,_runs=_runs,_quota_only=_quota_only):
        if provider == 'all' or row['provider'] == provider:
            yield row


# Both reports must resolve the same saved conversation, including renamed and
# archived chats. The accounting owner stays the original task / room / item.
USAGE_CHAT_JOINS = """
        LEFT JOIN collaboration link ON link.id=t.id AND link.kind='link'
            AND json_extract(link.data,'$.kind')='dialogue'
        LEFT JOIN collaboration d ON d.id=json_extract(link.data,'$.dialogue_id') AND d.kind='dialogue'
        LEFT JOIN collaboration display ON display.kind='display' AND display.id=CASE
            WHEN i.id IS NOT NULL THEN 'display:item:'||i.id
            WHEN d.id IS NOT NULL THEN 'display:dialogue:'||d.id ELSE 'display:task:'||t.id END
        LEFT JOIN projects p ON p.id=CASE WHEN room.id IS NOT NULL THEN json_extract(room.data,'$.project_id')
            ELSE coalesce(i.project_id,json_extract(d.data,'$.project_id'),t.project_id) END
        LEFT JOIN collaboration w ON w.kind='workspace_work' AND w.id='workspace-work:'||t.id
            AND json_extract(w.data,'$.task_id')=t.id AND json_extract(w.data,'$.id')=w.id
        LEFT JOIN collaboration chat ON chat.kind='workspace_chat'
            AND chat.id=coalesce(json_extract(w.data,'$.origin.chat_id'),json_extract(room.data,'$.location.chat_id'))
            AND (json_extract(chat.data,'$.project_id') IS NULL OR json_extract(chat.data,'$.project_id')=p.id)"""
USAGE_CHAT_TITLE = """
        coalesce(nullif(trim(json_extract(chat.data,'$.title')),''),
                 nullif(trim(json_extract(display.data,'$.title')),''),
                 nullif(trim(json_extract(d.data,'$.title')),''),
                 CASE WHEN room.id IS NOT NULL AND json_extract(room.data,'$.location.chat_id') IS NULL
                      THEN json_extract(room.data,'$.title') END,
                 i.title) AS chat_title
"""


def work_context(db, service, *, selected=None, _runs=None):
    """Resolve persisted call ownership without turning manual links into ownership."""
    params = ()
    scope = ''
    if selected is not None:
        ids = {row.get('parent_task_id') or row.get('task_id') for row in selected}
        ids.discard(None)
        if not ids:
            return {}
        scope = 'AND t.id IN (SELECT value FROM json_each(?))'
        params = (json.dumps(list(ids)),)
    plans = {}
    for entry in db.execute("SELECT id,data FROM collaboration WHERE kind='teamwork_plan'"):
        value = json.loads(entry['data'])
        plans[entry['id']] = {unit['key']: unit['title'] for unit in value.get('units', [])}
    visible = service.work_records.visible('task', 't.id')
    item_visible = service.work_records.visible('item', 'i.id')
    dialogue_visible = service.work_records.visible('dialogue', 'd.id')
    contexts = {}
    for row in db.execute(f"""
        WITH dispatches AS (
            SELECT json_extract(data,'$.task_id') AS task_id,
                   min(json_extract(data,'$.item_id')) AS item_id
            FROM collaboration WHERE kind='work_dispatch' GROUP BY task_id
            HAVING count(DISTINCT json_extract(data,'$.item_id'))=1
        )
        SELECT t.id,t.title,json_extract(t.spec,'$.cooperative') AS cooperative,p.id AS project_id,p.name AS project,i.id AS item_id,i.title AS item_title,
            room.id AS room_id,json_extract(room.data,'$.title') AS room_title,d.id AS dialogue_id,
            {USAGE_CHAT_TITLE}
        FROM tasks t LEFT JOIN dispatches ON dispatches.task_id=t.id
        LEFT JOIN work_items i ON i.id=coalesce(json_extract(t.spec,'$.cooperative.item_id'),dispatches.item_id)
        LEFT JOIN collaboration room ON room.kind='discussion_room' AND room.id=json_extract(t.spec,'$.cooperative.room_id')
        {USAGE_CHAT_JOINS}
        WHERE {visible} AND (i.id IS NULL OR {item_visible}) AND (d.id IS NULL OR {dialogue_visible}) {scope}
    """, params):
        cooperative = json.loads(row['cooperative'] or '{}') or {}
        stage = plans.get(cooperative.get('plan_id'), {}).get(cooperative.get('unit_key'))
        stage = {'expert': '第 0 轮 · 专家讨论', 'host': '第 0 轮 · 需求澄清'}.get(cooperative.get('discussion')) or stage
        if cooperative.get('preparation_id'):
            stage = '方案准备'
        if row['room_id']:
            stage = '讨论整理草稿' if cooperative.get('room_operation')=='organize' else '自由讨论'
        contexts[row['id']] = {'business_task_id': row['item_id'] or row['room_id'] or row['dialogue_id'] or row['id'],
            'chat_title': row['chat_title'], 'project_id': row['project_id'],
            'task_title': row['item_title'] or row['room_title'] or row['title'], 'project': row['project'],
            'stage': stage or ('合作工作' if cooperative else '独立工作')}
    project_names = {row['id']: row['name'] for row in db.execute('SELECT id,name FROM projects')}
    for run in (_usage_runs(db, titles=False) if _runs is None else _runs):
        if run.get('mode') == 'run' and not run.get('parent_task_id'):
            contexts[run['id']] = {'business_task_id': run['id'],
                'task_title': '独立工作', 'chat_title': None, 'project_id': run.get('project_id'),
                'project': project_names.get(run.get('project_id')), 'stage': '独立工作'}
    return contexts


def call_context(row, contexts):
    context = contexts.get(row.get('parent_task_id') or row.get('task_id'), {})
    return {**row, **context, 'granularity': row.get('usage_scope') or
            ('REQUEST_RECEIPT' if row['source'] in ('api_chat', 'gateway', 'search') else 'NATIVE_CUMULATIVE')}


def report(service,provider='all',days='365',page='1',partner_id='all',api_provider='all',account_id='all',route='all',api_key_id='all'):
    if provider not in ('all',*PROVIDERS) or str(days) not in ('7','30','90','365'):
        raise ValueError('请选择支持的厂商和日期范围。')
    if not str(page).isdigit() or not 1<=int(page)<=10000:
        raise ValueError('页码无效。')
    partners, api_providers = partner_catalog()
    if partner_id not in ('all',*(row['id'] for row in partners)) or api_provider not in ('all',*(row['id'] for row in api_providers)) or route not in ('all','api','account'):
        raise ValueError('请选择支持的伙伴、API 厂商和接入方式。')
    days,page=int(days),int(page)
    from .network_time import pricing_now
    end=datetime.fromtimestamp(pricing_now(),LOCAL)
    start=end.replace(hour=0,minute=0,second=0,microsecond=0)-timedelta(days=days-1)
    total=empty()
    by_day=defaultdict(empty)
    billing=defaultdict(empty)
    rows=[]
    with service.store.read() as db:
        sources = UsageSources(db, api_provider, api_key_id)
        runs = _usage_runs(db, titles=False)
        for row in period_records(db, start.timestamp(), end.timestamp(), provider,partner_id,api_provider,account_id,route,_runs=runs):
            if not sources.include(row):
                continue
            day=datetime.fromtimestamp(row['at'],LOCAL).date().isoformat()
            add(total,row)
            add(by_day[day],row)
            if row.get('billing_channel') or row.get('api_provider'):
                add(billing[row.get('billing_channel') or 'api'], row)
            rows.append(row)
        rows.sort(key=lambda row:(row['at'],row['id']),reverse=True)
        selected=rows[(page-1)*PAGE_SIZE:page*PAGE_SIZE]
        chat_context(db, selected)
        contexts = work_context(db, service, selected=selected, _runs=runs) if selected else {}
    from .partner_usage import model_rows
    return {'rate_basis': RATE_BASIS, 'provider':provider,'partner_id':partner_id,'api_provider':api_provider,'account_id':account_id,'route':route,
            'calls_basis':'RECORDED_REQUEST_RECEIPTS_NOT_BILLED_COUNT',
            'usage_sources':sources.options(),
            'partners':partners,'api_providers':api_providers,'days':days,'page':page,'page_size':PAGE_SIZE,'count':len(rows),
            'date_first':start.date().isoformat(),'date_last':end.date().isoformat(),
            'totals':summary(total),
            'billing':{key:summary(value) for key,value in billing.items()},
            'daily':[{'date':day,**summary(value)} for day,value in sorted(by_day.items())],
            'models':model_rows(rows, by_model=True),
            'rows':[call_context(row, contexts) for row in selected]}
