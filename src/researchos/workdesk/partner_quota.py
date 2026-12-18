"""Bound, read-only quota evidence for workspace display and dispatch checks."""
import json
import math
import threading
import time

from .partner_connections import projection
from .quota_observations import normalize, quota_binding

# Status refresh is independent of the frequency of UI polling.
CHECK_INTERVAL = 120
FRESH_SECONDS = 300
LOW_PERCENT = 15
_guard = threading.Lock()


def _numeric(value):
    return type(value) in (int, float) and math.isfinite(value)


def _record(db, c):
    row = db.execute("SELECT data FROM collaboration WHERE kind='resource_quota_observation' AND id=?",
                     ('quota-observation:'+c['id'],)).fetchone()
    return json.loads(row[0]) if row else {}


def _status(c, official, readable, now):
    observed = official.get('observed_at')
    result = dict(connection_id=c['id'], connection_revision=str(c['revision']), readable=readable, checking=False,
                  source=official.get('source'), observed_at=observed, remaining_percent=None, reset_at=None,
                  windows=[], balances=official.get('balances') or [], state='unknown')
    if not _numeric(observed) or observed > now+2:
        return result
    active, expired = [], False
    for bucket in official.get('buckets', []):
        # Other Codex limit IDs may describe optional models or distinct products.
        applicable = official.get('source') != 'OFFICIAL_CODEX' or bucket.get('limit_id') in ('codex','legacy')
        for slot in ('primary','secondary'):
            window = bucket.get(slot) or {}
            value = window.get('remaining_percent')
            if not _numeric(value) or not 0 <= value <= 100:
                continue
            reset = window.get('resets_at')
            reset = reset if _numeric(reset) else None
            row = dict(minutes=window.get('duration_minutes'),remaining_percent=value,reset_at=reset,
                       name=bucket.get('name') or bucket.get('limit_id') or slot)
            result['windows'].append(row)
            if applicable:
                if reset is not None and reset <= now:
                    expired = True
                else:
                    active.append(row)
    if now-observed > FRESH_SECONDS:
        result['state'] = 'stale'
        return result
    if active:
        lowest = min(active,key=lambda row:row['remaining_percent'])
        result.update(remaining_percent=lowest['remaining_percent'],reset_at=lowest['reset_at'])
        if lowest['remaining_percent'] == 0:
            resets = [row['reset_at'] for row in active if row['remaining_percent']==0]
            result.update(state='exhausted',reset_at=max(resets) if all(resets) else None)
        elif expired:
            result.update(state='stale',remaining_percent=None,reset_at=None)
        else:
            result['state'] = 'low' if lowest['remaining_percent'] <= LOW_PERCENT else 'available'
    elif expired:
        result['state'] = 'stale'
    elif official.get('run_denied') or official.get('is_available') is False:
        result['state'] = 'exhausted'
    elif official.get('is_available') is True:
        result['state'] = 'available'
    # A wallet alone does not prove that the selected model can be used.
    return result


def _events(db, rid):
    # Only inspect a bounded tail and project protocol fields. Never interpret
    # conversational content, stderr, or free-form HTTP 429s as an account limit.
    return db.execute("""WITH tail AS MATERIALIZED (
        SELECT at,data FROM core_partner_events WHERE run_id=? ORDER BY seq DESC LIMIT 128)
        SELECT at,json_extract(data,'$.type'),json_extract(data,'$.native.status'),
               json_extract(data,'$.native.error.codexErrorInfo'),json_extract(data,'$.native.method'),
               CASE WHEN json_extract(data,'$.native.method')='account/rateLimits/updated' THEN
               json_extract(data,'$.native.params.rateLimits') END,json_extract(data,'$.error_class'),
               json_extract(data,'$.rpc_method'),CASE WHEN json_extract(data,'$.type')='error'
               THEN substr(json_extract(data,'$.error'),1,100) END FROM tail ORDER BY at DESC""", (rid,))


def _denied(provider, e):
    if e[1]!='error':
        return False
    if provider=='codex' and e[2]=='failed' and e[3]=='usageLimitExceeded':
        return True
    return provider=='kimi' and e[6]=='NativeRejected' and e[7]=='session/prompt' and e[8] in (
        'insufficient_quota','quota_exhausted','usage_limit_exceeded')


def run_exhausted(db, run_id):
    """A definitive rejection from this run, independently of account polling."""
    if not run_id or not db.execute("SELECT 1 FROM sqlite_master WHERE name='core_partner_events'").fetchone():
        return False
    row=db.execute("""SELECT json_extract(data,'$.partner_id'),json_extract(data,'$.state') FROM core_partner_objects
                      WHERE kind='run' AND id=?""",(run_id,)).fetchone()
    return bool(row and row[1] in ('FAILED','ERROR_RECEIVED') and any(_denied(row[0],e) for e in _events(db,run_id)))


def _native(db,c,now,has_events=None):
    if c.get('route')!='account' or c.get('provider') not in ('codex','kimi') or not c.get('auth_generation'):
        return None
    if has_events is None:
        has_events = db.execute("SELECT 1 FROM sqlite_master WHERE name='core_partner_events'").fetchone()
    if not has_events:
        return None
    # The quota index treats active and errored runs as having no expiry.
    rows=db.execute("""SELECT r.id,coalesce(json_extract(t.spec,'$.partner_connection'),
         json_extract(t.spec,'$.execution_connection')) FROM core_partner_objects r
         JOIN tasks t ON t.id=json_extract(r.data,'$.parent_task_id') WHERE r.kind='run' AND json_valid(r.data)
         AND json_extract(r.data,'$.connection_id')=? AND json_extract(r.data,'$.account_id')=?
         AND CASE WHEN json_extract(r.data,'$.state') IN ('RUNNING','ERROR_RECEIVED') THEN 9223372036854775807
              ELSE max(coalesce(json_extract(r.data,'$.updated'),0),coalesce(json_extract(r.data,'$.created'),0)) END>=?
         ORDER BY r.rowid DESC LIMIT 8""",(c['id'],c['account_id'],now-FRESH_SECONDS))
    newest = None
    for rid,raw in rows:
        frozen=json.loads(raw) if raw else {}
        if not frozen or any(frozen.get(k)!=c.get(k) for k in ('id','auth_generation','account_id','release_id','route')) or str(frozen.get('revision'))!=str(c['revision']):
            continue
        for e in _events(db,rid):
            if e[0]<now-FRESH_SECONDS or newest and e[0]<=newest['observed_at']:
                break
            if _denied(c['provider'],e):
                newest=dict(source='NATIVE_QUOTA_ERROR',observed_at=e[0],run_denied=True)
                break
            if c['provider']=='codex' and e[1]=='event' and e[4]=='account/rateLimits/updated' and e[5]:
                try:
                    value=normalize({'rateLimits':json.loads(e[5])})
                except (TypeError, ValueError):
                    continue
                if any(bucket.get('limit_id') in ('codex','legacy') and
                       any((bucket.get(k) or {}).get('remaining_percent') is not None for k in ('primary','secondary'))
                       for bucket in value['buckets']):
                    newest=dict(value,observed_at=e[0])
                    break
    return newest


def snapshot(service,db,connection):
    return _snapshot(service,db,connection,_record(db,connection))


def _snapshot(service,db,connection,record,has_events=None):
    c=connection
    binding=quota_binding(c)
    now=time.time()
    official=record.get('last_success') if binding and record.get('last_success_account_binding')==binding else None
    official=official or {}
    recent=_native(db,c,now,has_events)
    if recent and recent['observed_at']>official.get('observed_at',0):
        official=recent
    result=_status(c,official,service.resources.quota_readable(c),now)
    with _guard:
        result['checking']=binding in getattr(service,'_monitor_reading',())
    return result


def lookup(service,db,connection_id,revision):
    c=next((c for c in projection(db,service.locations)['connections'] if c['id']==connection_id and
            str(c['revision'])==str(revision)),None)
    return snapshot(service,db,c) if c else None


def refresh(service,connection):
    c=connection
    if not service.resources.quota_readable(c) or service.retiring:
        return False
    binding=quota_binding(c)
    if not binding:
        return False
    with _guard:
        busy=service.__dict__.setdefault('_monitor_reading',set())
        times=service.__dict__.setdefault('_monitor_checked',{})
        mono=time.monotonic()
        for key,t in list(times.items()):
            if mono-t>=CHECK_INTERVAL:
                del times[key]
        if binding in busy or binding in times or len(busy)>=2:
            return False
        times[binding]=mono
        busy.add(binding)
    def read():
        try:
            service.resources.quota_check(dict(connection_id=c['id'],connection_revision=c['revision'],account_binding=binding))
        except (OSError,ValueError,RuntimeError):
            pass  # The existing quota reader persists failures and rejects retired/stale bindings.
        finally:
            with _guard:
                busy.discard(binding)
    try:
        threading.Thread(target=read,daemon=True,name='partner-quota-reader').start()
    except RuntimeError:
        with _guard:
            busy.discard(binding)
        raise
    return True


_request_refresh=refresh


def overview(service,*,refresh=False,connection_ids=None):
    with service.store.read() as db:
        connections=projection(db,service.locations)['connections']
        if connection_ids is not None:
            requested=set(connection_ids)
            connections=[c for c in connections if c['id'] in requested]
        keys={'quota-observation:'+c['id']:c['id'] for c in connections}
        records={keys[key]:json.loads(data) for key,data in db.execute("""
            SELECT id,data FROM collaboration WHERE kind='resource_quota_observation'
            AND id IN (SELECT value FROM json_each(?))""", (json.dumps(list(keys)),))} if keys else {}
        has_events=bool(db.execute("SELECT 1 FROM sqlite_master WHERE name='core_partner_events'").fetchone())
        statuses={c['id']:_snapshot(service,db,c,records.get(c['id'],{}),has_events) for c in connections}
        if refresh:
            selected=set(connection_ids or ())
            candidates=[]
            for c in connections:
                if c['id'] not in selected:
                    continue
                obs=records.get(c['id'],{})
                checked=obs.get('checked_at',0) if obs.get('account_binding')==quota_binding(c) else 0
                if time.time()-checked>=CHECK_INTERVAL:
                    candidates.append((checked,c))
    if refresh:
        for _,c in sorted(candidates,key=lambda pair:pair[0]):
            if _request_refresh(service,c):
                statuses[c['id']]['checking']=True
    return {'connections':statuses,'no_dispatch':True}
