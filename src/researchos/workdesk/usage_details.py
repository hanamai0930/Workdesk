"""Five settings views over one read-only set of saved usage receipts."""
from collections import defaultdict
from dataclasses import dataclass
from threading import Lock
from time import monotonic
from datetime import datetime, timedelta
import json
import math

from .deepseek_pricing import LOCAL, RATE_BASIS
from .network_time import pricing_now
from .partner_usage import _usage_runs, catalog, model_rows
from .usage_report import (TOKEN_KEYS, add, call_context, chat_context,
                           empty, period_records, summary, work_context)
from .usage_sources import UsageSources
from .usage_calls import call_index, classify_gateway, trends


def _window(days, stamp):
    if days not in ('1', '7', '30', '90', '365', 'month'):
        raise ValueError('请选择支持的统计周期。')
    now = pricing_now()
    end = float(stamp) if stamp else now
    if not math.isfinite(end) or not 0 < end <= now + 60:
        raise ValueError('统计截止时间无效，请刷新。')
    last = datetime.fromtimestamp(end, LOCAL)
    midnight = last.replace(hour=0, minute=0, second=0, microsecond=0)
    start = midnight.replace(day=1) if days == 'month' else midnight - timedelta(days=int(days)-1)
    return start, last


def _verified(row):
    if row.get('transport'):
        return row['transport']=='rejected'
    if row['source'] == 'gateway':
        return row['status'] in ('COMPLETE', 'COMPLETED', 'HTTP_ERROR') or row['tokens'] is not None
    if row['source'] == 'search':
        return False
    return row.get('has_request_receipt') is True


def _owners(db, service, rows, runs):
    """Use saved associations only. Never republish a deleted chat or a task prompt."""
    chat_context(db, rows)
    contexts = work_context(db, service, selected=rows, _runs=runs)
    chats = {r['legacy_chat_id'] for r in rows if r.get('legacy_chat_id')}
    old = {}
    if chats:
        scoped = db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='record_scopes'").fetchone()
        joins = ("LEFT JOIN record_scopes s ON s.kind='chat' AND s.record_id=c.id "
                 "LEFT JOIN projects p ON p.id=s.project_id") if scoped else "LEFT JOIN projects p ON 0"
        old = {r['id']: r for r in db.execute(f"""
            SELECT c.id, json_extract(c.data,'$.title') AS title, p.id AS project_id, p.name AS project
            FROM collaboration c {joins} WHERE c.kind='ui_chat' AND c.id IN (SELECT value FROM json_each(?))
        """, (json.dumps(list(chats)),))}
    for row in rows:
        info = contexts.get(row.get('parent_task_id') or row.get('task_id'))
        if info:
            row.update({k: v for k, v in info.items() if k != 'task_title'})
        elif row.get('legacy_chat_id') in old:
            chat = old[row['legacy_chat_id']]
            row.update(business_task_id='chat:' + chat['id'], project_id=chat['project_id'],
                       project=chat['project'], chat_title=chat['title'])
        elif row.get('room_id') and row.get('chat_title'):
            row['business_task_id'] = row['room_id']
        else:
            # A deleted source and an unlinked receipt are still part of the totals.
            row.update(business_task_id='unassigned:' + (row.get('project_id') or ''), unassigned=True)
            row.pop('task_id', None)
        row['granularity'] = (call_context(row, {})['granularity'] if row['verified'] or row.get('usage_scope')
                              else 'REQUEST_INTENT_ONLY' if row['route'] == 'api' else 'NATIVE_CUMULATIVE')


def _unmeasured(db, service, observed, start, end):
    """An execution without a receipt is available for lookup, never a zero-cost call."""
    visible = service.work_records.visible('task', 't.id')
    for step in db.execute(f"""
        SELECT a.id, a.task_id, a.started, a.state FROM attempts a JOIN tasks t ON t.id=a.task_id
        WHERE a.started>=? AND a.started<? AND {visible}
          AND coalesce(json_extract(t.spec,'$.interaction'),'')!='chat'
          AND coalesce(json_extract(t.spec,'$.execution'),'')!='partner_native'
          AND NOT EXISTS (SELECT 1 FROM requests r WHERE r.attempt_id=a.id)
    """, (start, end)):
        if step['id'] not in observed:
            yield dict(id=step['id'], at=step['started'], task_id=step['task_id'], attempt_id=step['id'],
                       status=step['state'], verified=False, source='attempt_without_receipt', route=None,
                       vendor='unknown', provider='unknown', model='未提供型号', usage_scope='NO_USAGE_RECEIPT',
                       estimate=None, **dict.fromkeys(TOKEN_KEYS))


def _tasks(db, rows, identity):
    groups = defaultdict(list)
    for row in rows:
        owner = row['business_task_id']
        if identity and identity in (row.get('task_id'), row.get('run_id')) and not row.get('unassigned'):
            identity = owner
        groups[owner].append(row)
    tasks = []
    for owner, records in groups.items():
        if identity and identity != owner:
            continue
        first = records[0]
        task = {k:first.get(k) for k in ('project', 'project_id', 'chat_title', 'unassigned')}
        task.update(id=owner, updated=first['at'], models=model_rows(records))
        if identity:
            by_step = defaultdict(list)
            for row in reversed(records):
                by_step[row.get('attempt_id') or row['id']].append(row)
            attempts = {r['id']: r for r in db.execute("""
                SELECT id, started, state, json_extract(result,'$.ended_at') AS ended
                FROM attempts WHERE id IN (SELECT value FROM json_each(?))
            """, (json.dumps(list(by_step)),))}
            task['steps'] = []
            for key, calls in by_step.items():
                row = calls[0]
                step = dict(id=key, title=row.get('stage'), started=row['at'], state=row['status'],
                            task_id=row.get('task_id'), run_id=row.get('run_id'), models=model_rows(calls), calls=calls)
                if row.get('attempt_id') in attempts and not row.get('unassigned'):
                    step.update(dict(attempts[row['attempt_id']]))
                task['steps'].append(step)
            return {'task': task}
        tasks.append(task)
    return {'task': None} if identity else {'tasks': tasks}


@dataclass(frozen=True)
class _Snapshot:
    at: float
    runs: list
    rows: list
    calls: tuple | None
    unmeasured: list


def _read_usage(db, service, brands, start, end, view=None):
    rows, seen, observed = [], set(), set()
    providers = set(brands.values())
    runs = _usage_runs(db, titles=False)
    owners = {run['id']: run for run in runs}
    for row in period_records(db, start.timestamp(), end.timestamp(), _runs=runs, include_unknown=True):
        observed.add(row.get('attempt_id'))
        identity = row['source'], row['id']
        if identity in seen:
            continue
        seen.add(identity)
        run = owners.get(row.get('run_id'), {})
        saved = run.get('connection_snapshot') or {}
        # Old readers have compatibility defaults for pricing. They are not
        # evidence of the vendor, channel or credential used at that time.
        if row.get('provider_recorded') is False or (run and (not saved.get('route') or
                (row['route'] == 'api' and not (saved.get('api_provider') or saved.get('driver_provider') or run.get('api_provider'))))):
            row.update(provider='unknown', api_provider='unknown' if row['route']=='api' else None,
                       api_key_id=None, estimate=None, billing_channel=None)
            if not run:
                row['partner_id'] = None
            if run and not saved.get('route'):
                row['route'] = None
        brand = row.get('api_provider') if row['route']=='api' else brands.get(row.get('partner_id')) if row['route']=='account' else None
        row['vendor'] = brand if brand in providers else 'unknown'
        rows.append(row)
    gateway_runs = {r['run_id']: owners[r['run_id']] for r in rows
                    if r['source'] in ('partner_gateway', 'partner_request_unknown') and r.get('run_id') in owners}
    transports = classify_gateway(db, gateway_runs, end.timestamp())
    for row in rows:
        if row.get('run_id') in gateway_runs and row['id'] in transports:
            row['transport']=transports[row['id']]
        row['verified'] = _verified(row)
        if row.get('transport')=='metadata':
            row['usage_scope']='NON_MODEL_REQUEST'
        elif row.get('transport')=='rejected':
            row.update(usage_scope='REQUEST_RECEIPT',status='HTTP_ERROR')
        elif row.get('transport') in ('search','fetch') or row['source']=='search' and row['status']=='COMPLETED':
            row['usage_scope'] = 'TOOL_RECEIPT'
        elif not row['verified'] and row['source'] in ('gateway', 'search', 'api_chat', 'partner_gateway'):
            row['usage_scope'] = 'REQUEST_INTENT_ONLY'
    calls = call_index(db, runs, rows, start.timestamp(), end.timestamp()) if view in (None, 'calls') else None
    unmeasured = (list(_unmeasured(db, service, observed, start.timestamp(), end.timestamp()))
                  if view in (None, 'tasks') else [])
    return _Snapshot(end.timestamp(), runs, rows, calls, unmeasured)


class UsageHistory:
    """One reporting snapshot per running library. Never used to authorize spending."""
    interval = 600

    def __init__(self):
        self._lock = Lock()
        self._snapshot = None
        self._expires = 0

    def current(self, since):
        snapshot = self._snapshot
        if snapshot and snapshot.at >= since and monotonic() < self._expires:
            return snapshot

    def read(self, service, brands, force, since=0):
        previous = self._snapshot
        with self._lock:
            if self.current(since) and (not force or self._snapshot is not previous):
                return self._snapshot, False
            try:
                start, end = _window('365', '')
                with service.store.read() as db:
                    updated = _read_usage(db, service, brands, start, end)
            except Exception:
                if self._snapshot is None:
                    raise
                return self._snapshot, True
            self._snapshot = updated
            self._expires = monotonic() + self.interval
            return updated, False

    def remaining(self):
        return max(1, math.ceil(self._expires - monotonic()))


def project_month(db, service, project_id):
    """Reuse the settings cutoff without taking its read lock from inside a write transaction."""
    start, end = _window('month', '')
    history = getattr(service, 'usage_history', None)
    snapshot = history.current(start.timestamp()) if history else None
    if snapshot:
        end = datetime.fromtimestamp(snapshot.at, LOCAL)
    else:
        brands = {p['partner_id']: p['id'] for p in catalog()[1]}
        snapshot = _read_usage(db, service, brands, start, end, 'tasks')
    since = start.timestamp()
    rows = [r.copy() for source in (snapshot.rows, snapshot.unmeasured) for r in source if r['at'] >= since]
    _owners(db, service, rows, snapshot.runs)
    return start, end, [r for r in rows if r.get('project_id') == project_id]


def report(service, args):
    """A brand includes its accounts and all requests made with its API, regardless of executor."""
    def arg(key, default=''):
        return args.get(key, [default])[0]

    view = arg('view')
    if view not in ('models', 'partners', 'activity', 'calls', 'tasks'):
        raise ValueError('请选择用量分类。')
    page = int(arg('page', '1'))
    if not 1 <= page <= 1000000:
        raise ValueError('页码无效。')
    days, vendor, key = arg('days', '30'), arg('vendor', 'all'), arg('api_key_id', 'all')
    start, end = _window(days, arg('as_of'))
    partners, providers = catalog()
    brands = {row['partner_id']: row['id'] for row in providers}
    if vendor not in ('all', 'unknown', *brands.values()):
        raise ValueError('请选择已有厂商。')
    # Direct, explicit cutoffs remain available to point-in-time readers.
    cached = arg('snapshot') == '1' and not arg('as_of')
    stale = False
    if cached:
        history = service.usage_history
        snapshot, stale = history.read(service, brands, arg('refresh') == '1', start.timestamp() if days == 'month' else 0)
        start, end = _window(days, snapshot.at)
    with service.store.read() as db:
        sources = UsageSources(db, 'all', key)
        if not cached:
            snapshot = _read_usage(db, service, brands, start, end, view)
        # Names and visibility may change. Add them to private copies, never
        # to the shared receipts, even on a failed filter or a deleted chat.
        runs = snapshot.runs
        rows = []
        since = start.timestamp()
        for saved in snapshot.rows:
            if saved['at'] < since or vendor not in ('all', saved['vendor']):
                continue
            row = saved.copy()
            if sources.include(row):
                rows.append(row)
        if view == 'tasks' and vendor in ('all', 'unknown') and key == 'all':
            rows.extend(r.copy() for r in snapshot.unmeasured if r['at'] >= since)
        rows.sort(key=lambda r: (r['at'], r['source'], r['id']), reverse=True)
        totals = empty()
        daily = defaultdict(empty)
        models = defaultdict(empty)
        channels = defaultdict(empty)
        for row in rows:
            add(totals, row)
            if view == 'activity':
                add(daily[datetime.fromtimestamp(row['at'], LOCAL).date().isoformat()], row)
            elif view == 'models':
                # Same vendor + exact model merges accounts and API credentials,
                # never two unrelated vendor-local model names.
                uncertain = row['vendor']=='unknown' or row['model']=='未知型号'
                add(models[row['vendor'],row['model'],row.get('partner_id') if uncertain else None], row)
            elif view == 'partners':
                add(channels[row['vendor'], row['route'] or 'unknown'], row)
        result = dict(view=view, days=(end.date() - start.date()).days+1, date_first=start.date().isoformat(), date_last=end.date().isoformat(),
                      as_of=end.timestamp(), totals=summary(totals), partners=partners, rate_basis=RATE_BASIS,
                      usage_sources={**sources.options(), 'vendor': vendor})
        if days == 'month':
            result['period'] = 'month'
        if cached:
            result.update(refresh_after=60 if stale else history.remaining(), stale=stale)
        if view == 'models':
            result['models'] = [dict(vendor=v, model=m, partner_id=p, **summary(t)) for (v,m,p),t in models.items()]
        elif view == 'partners':
            result['vendors'] = [
                dict(id=v, name=next((p['name'] for p in partners if brands[p['id']]==v), '待核对'),
                     **{route: summary(totals) for (issuer, route), totals in channels.items() if issuer==v})
                for v in [*(brands[p['id']] for p in partners), 'unknown']
                if vendor in ('all', v) and (v!='unknown' or any(issuer==v for issuer, _ in channels))]
        elif view == 'activity':
            result['daily'] = [dict(date=day, **summary(t)) for day,t in sorted(daily.items())]
        elif view == 'calls':
            result['trends'] = trends(snapshot.calls, runs, rows, sources, brands, vendor, start.timestamp(), partners)
            result['count'] = result['trends'][0]['requests']['total']
            result['totals']['calls'] = result['count']
        else:
            _owners(db, service, rows, runs)
            result.update(_tasks(db, rows, arg('id')))
        return result
