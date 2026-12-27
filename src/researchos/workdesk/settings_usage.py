"""Read saved Work usage for the desktop summary."""
import json
import time

from .usage_report import period_records, task_usage_source
from .api_credit import provider_name
from .usage_sources import UsageSources
from .partner_usage import _usage_runs, account_overview, catalog as partner_catalog, display_account_label, work_report as partner_work_report

PROVIDERS = {'codex': 'ChatGPT', 'deepseek': 'DeepSeek', 'qwen': 'Qwen'}


def model_summaries(records, partners, providers):
    """Compact display over already deduplicated receipts, across accounts/runs."""
    names = {row['id']: row['name'] for row in (*partners, *providers)}
    groups = {}
    labels = {}
    for row in records:
        provider = row.get('api_provider') or row['provider']
        route = 'api' if row.get('api_provider') else 'account' if row.get('run_id') else 'legacy'
        model = row.get('model') or '未知型号'
        # An absent model identity cannot establish that two partners used the
        # same model. Keep those observations separate until it is reported.
        unknown = row.get('partner_id') if model == '未知型号' else None
        identity = (provider, route, model, unknown)
        if identity not in groups:
            name = names.get(provider, provider)
            source = name + (' API' if route == 'api' else ' 官方账号' if route == 'account' else ' 历史连接')
            groups[identity] = {
                'id': ':'.join(str(value or '') for value in identity), 'provider': provider,
                'model': model, 'source_label': source, 'tokens': None, 'partial': False,
            }
        group = groups[identity]
        if route == 'api':
            label = row.get('api_key_name')
            if label and row.get('api_key_deleted'):
                label += '（已删除）'
            labels.setdefault(identity, set()).add(label)
        if row.get('tokens') is not None:
            group['tokens'] = (group['tokens'] or 0) + row['tokens']
        group['partial'] |= row.get('tokens') is None or row.get('usage_complete') is False
    # Keep one total per model even when several partners share one key.
    for identity, used in labels.items():
        if used == {None}:
            continue
        listed = sorted(used - {None})
        display = '、'.join(listed[:2])
        if len(listed) > 2:
            display += f' 等 {len(listed)} 把密钥'
        if None in used:
            display += '、历史 API（未关联）'
        groups[identity]['source_label'] = provider_name(identity[0]) + ' · ' + display
    return list(groups.values())


def _quotas(service, resources, usage):
    from .quota_observations import qwen_cli

    sources = {row['id']: row for row in resources['quota_sources']}
    connections = {row['provider']: row for row in resources['connections'] if row['is_default']}
    for provider, label in PROVIDERS.items():
        connection = connections.get(provider, {})
        source = sources.get(connection.get('quota_id'), {})
        observation = next((row for row in source.get('official_observations', [])
                            if row['connection_id'] == connection['id'] and row['binding_status'] == 'MATCH'), {})
        official = (observation.get('last_success') or {}
                    if observation and observation['last_success_connection_revision'] == connection['revision'] else {})
        refresh = ({'connection_id': connection['id'], 'connection_revision': connection['revision']}
                   if connection and service.resources.quota_readable(connection) else None)
        yield {'provider': provider, 'label': label, 'kind': source.get('kind'),
               'legacy': True, 'partner_id': provider, 'api_provider': None, 'account_id': None, 'account_label': None, 'route': None,
               'remaining': source.get('remaining'), 'unit': source.get('unit'),
               'official_at': official.get('observed_at'),
               'manual_at': source.get('observed_at'),
               'buckets': official.get('buckets', []), 'balances': official.get('balances', []),
               'balance_available': official.get('is_available'),
               'refresh_status': observation.get('status'), 'refresh': refresh,
               **({'console_sources': [kind for kind in ('free','cash') if qwen_cli(service.locations, kind)],
                   'console_snapshots': list(service.resources.qwen_quota_snapshots.copy().values())}
                  if provider=='qwen' else {}),
               'usage': usage.get(provider, {'input_tokens': None, 'output_tokens': None})}


def _partner_quotas(service, resources, rows):
    from .quota_observations import quota_binding

    sources = {row['id']: row for row in resources['quota_sources']}
    connections = {}
    for connection in resources['connections']:
        if connection.get('kind') != 'partner_connection' or not connection['available']:
            continue
        identity = (connection['partner_id'], connection['account_id'], connection['route'], connection.get('api_provider'))
        connections.setdefault(identity, []).append(connection)
    for row in rows:
        if row['partner_id']=='codex':
            row['label']='ChatGPT'
        row['account_label']=display_account_label(row['partner_id'],row['account_label'])
        candidates=connections.get(tuple(row[key] for key in ('partner_id','account_id','route','api_provider')), [])
        observations=[]
        for connection in candidates:
            if not service.resources.quota_readable(connection):
                continue
            binding=quota_binding(connection)
            source=sources.get(connection['quota_id'], {})
            observation=next((value for value in source.get('official_observations', [])
                              if value['connection_id']==connection['id'] and value.get('account_binding')==binding), {})
            observations.append((connection,binding,observation))
        row['quota_state']='UNCONFIGURED' if not row['account_id'] else 'UNAVAILABLE' if not candidates else 'UNSUPPORTED'
        if row['route']=='api' and row.get('api_provider')=='qwen' and candidates:
            row['quota_state']='SEPARATE_CONSOLE'
        if not observations:
            continue
        connection,binding,observation=max(observations,key=lambda item:item[2].get('checked_at',0))
        official=observation.get('last_success') if observation.get('last_success_account_binding')==binding else None
        official=official or {}
        row.update(quota_state='READABLE', refresh={'connection_id':connection['id'], 'connection_revision':connection['revision'],
                    'account_binding':binding}, refresh_status=observation.get('status'), official_at=official.get('observed_at'),
                   buckets=official.get('buckets',[]), balances=official.get('balances',[]), balance_available=official.get('is_available'))
    return rows


def overview(service, days=7, *, quota_only=False):
    if days not in (7, 30, '7', '30'):
        raise ValueError('统计周期只能选择近 7 天或近 30 天。')
    days = int(days)
    end = time.time()
    start = end - days * 86400
    with service.store.read() as db:
        tasks = task_usage_source(db)
        runs = _usage_runs(db, titles=not quota_only)
        receipts = list(period_records(db, start, end, _runs=runs, _tasks=tasks, _quota_only=quota_only))
        usage = {}
        for row in receipts:
            if row.get('run_id') is not None:
                continue
            total = usage.setdefault(row['provider'], {'input_tokens': None, 'output_tokens': None})
            for key, source in (('input_tokens','input'), ('output_tokens','output')):
                if row[source] is not None:
                    total[key] = (total[key] or 0) + row[source]
        resources = service.resources.catalog(db=db)
        quotas = list(_quotas(service, resources, usage)) + _partner_quotas(service, resources, account_overview(db, receipts))
        partners, api_providers = partner_catalog()
        from .api_credit import overview as credit_overview
        legacy = {c['provider'] for c in resources['connections']
                  if c.get('route') is None and c.get('status')=='LOCAL_REFERENCE_READY'}
        api_credits = credit_overview(db, legacy)
        if quota_only:
            return {'days':days, 'partners':partners, 'api_providers':api_providers, 'quotas':quotas, 'api_credits':api_credits}

        sources = UsageSources(db)
        for row in receipts:
            sources.include(row)
        visible = service.work_records.visible('task', 't.id')
        # Read exact request receipts, plus Qwen's final per-attempt tally when
        # the run used its direct SDK and did not write to the request ledger.
        records = db.execute(f"""
            WITH ledger_attempts AS (SELECT DISTINCT attempt_id FROM requests), coverage AS (
                SELECT r.task_id, r.created AS activity_at, 0 AS attempts, r.reserved_cny,
                    CASE WHEN json_type(r.usage,'$.prompt_tokens')='integer'
                        THEN json_extract(r.usage,'$.prompt_tokens') END AS input_tokens,
                    CASE WHEN json_type(r.usage,'$.completion_tokens')='integer'
                        THEN json_extract(r.usage,'$.completion_tokens') END AS output_tokens
                FROM requests r JOIN {tasks} ON t.id=r.task_id
                WHERE r.created BETWEEN ? AND ? AND coalesce(json_extract(t.spec,'$.interaction'),'')!='chat'
                UNION ALL
                SELECT a.task_id, a.started, 1, NULL,
                    CASE WHEN coalesce(json_extract(t.spec,'$.provider'),NULL) = 'qwen'
                        AND ledger.attempt_id IS NULL
                        AND json_type(a.result,'$.protocol_result.usage.input_tokens')='integer'
                        THEN json_extract(a.result,'$.protocol_result.usage.input_tokens') END,
                    CASE WHEN coalesce(json_extract(t.spec,'$.provider'),NULL) = 'qwen'
                        AND ledger.attempt_id IS NULL
                        AND json_type(a.result,'$.protocol_result.usage.output_tokens')='integer'
                        THEN json_extract(a.result,'$.protocol_result.usage.output_tokens') END
                FROM attempts a JOIN {tasks} ON t.id=a.task_id
                LEFT JOIN ledger_attempts ledger ON ledger.attempt_id=a.id
                WHERE a.started BETWEEN ? AND ? AND coalesce(json_extract(t.spec,'$.interaction'),'')!='chat'
            ), totals AS (
                SELECT c.task_id, MAX(c.activity_at) AS activity_at,
                    SUM(c.attempts) AS attempts, SUM(c.reserved_cny) AS reserved_cny,
                    SUM(CASE WHEN typeof(c.input_tokens)='integer' AND c.input_tokens>=0 THEN c.input_tokens END) AS input_tokens,
                    SUM(CASE WHEN typeof(c.output_tokens)='integer' AND c.output_tokens>=0 THEN c.output_tokens END) AS output_tokens
                FROM coverage c GROUP BY c.task_id
            )
            SELECT t.id, t.title, coalesce(json_extract(t.spec,'$.provider'),NULL) AS provider, {visible} AS visible,
                c.activity_at,c.attempts,c.reserved_cny,c.input_tokens,c.output_tokens,
                coalesce(json_extract(t.spec,'$.budget.cny'),NULL) AS budget_cny
            FROM totals c JOIN {tasks} ON t.id=c.task_id
            ORDER BY activity_at DESC, t.id
        """, (start, end, start, end)).fetchall()
        records=[dict(row) for row in records]
        by_task={row['id']:row for row in records}
        parent_receipts, run_receipts = {}, {}
        for row in receipts:
            if row.get('parent_task_id'):
                parent_receipts.setdefault(row['parent_task_id'],[]).append(row)
            elif row.get('run_id') is not None:
                run_receipts.setdefault(row['run_id'],[]).append(row)
        missing = parent_receipts.keys() - by_task.keys()
        if missing:
            originals = db.execute(f"""SELECT t.id,t.title,coalesce(json_extract(t.spec,'$.provider'),NULL) AS provider,
                {visible} AS visible,coalesce(json_extract(t.spec,'$.budget.cny'),NULL) AS budget_cny
                FROM {tasks} WHERE t.id IN (SELECT value FROM json_each(?))""", (json.dumps(list(missing)),))
            by_task.update((row['id'], dict(row)) for row in originals)
        for task_id,observed in parent_receipts.items():
            task=by_task.get(task_id)
            if task is None:
                continue
            if task_id in missing:
                records.append(task)
            numbers=lambda key:[row[key] for row in observed if row[key] is not None]
            priced=[row['estimate']['amount'] for row in observed if row.get('estimate') and row.get('usage_complete')]
            task.update(activity_at=max(row['at'] for row in observed),attempts=len({row['attempt_id'] for row in observed}),
                        input_tokens=sum(numbers('input')) if numbers('input') else None,
                        output_tokens=sum(numbers('output')) if numbers('output') else None,
                        reserved_cny=sum(float(value) for value in priced) if len(priced)==len(observed) else None,
                        partner_run_ids=list(dict.fromkeys(row['run_id'] for row in observed)))
        partner_tasks = []
        for group in partner_work_report(db, records=receipts, _runs=runs):
            observed = run_receipts.get(group['id'], ())
            if not observed:
                continue
            values = lambda key: [row[key] for row in observed if row[key] is not None]
            partner_tasks.append({**group, 'activity_at': max(row['at'] for row in observed), 'attempts': 1,
                'input_tokens': sum(values('input')) if values('input') else None,
                'output_tokens': sum(values('output')) if values('output') else None,
                'reserved_cny': None, 'budget_cny': None})

    totals = {}
    for key in ('input_tokens', 'output_tokens', 'reserved_cny'):
        values = [row[key] for row in (*records,*partner_tasks) if row[key] is not None]
        totals[key] = sum(values) if values else None

    # Removed records retain their accounting, without reappearing as links.
    rows = [dict(row) for row in records if row['visible']] + partner_tasks
    rows.sort(key=lambda row: (-row['activity_at'], row['id']))
    return {'days': days, 'partners': partners, 'api_providers': api_providers, 'api_credits':api_credits,
            'model_summaries': model_summaries(receipts, partners, api_providers),
            'totals': totals, 'tasks': rows[:6], 'task_count': len(rows), 'quotas': quotas}
