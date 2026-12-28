"""Read-only business projection of the versioned official partner connections."""
from collections import Counter
from contextlib import contextmanager
from contextvars import ContextVar
from copy import deepcopy
from dataclasses import dataclass
from threading import get_ident
import json
from pathlib import Path

from .partner_usage import catalog, display_account_label
from .partners.native_features import capabilities
from .store import digest


def codex_account_models(row, locations, login_at=0):
    from uuid import UUID
    try:
        identity = str(UUID(row['account_id']))
        if not locations or identity != row['account_id']:
            return []
        path = locations.user / 'providers' / 'codex' / 'accounts' / identity / '.codex' / 'models_cache.json'
        if login_at and path.stat().st_mtime < login_at:
            return []
        return codex_cache_models(path,row.get('release_snapshot',{}).get('version'))
    except (ValueError, OSError, KeyError, TypeError, AttributeError):
        return []


def codex_cache_models(path,release_version):
    from .partners.model_options import codex_tiers
    try:
        if path.stat().st_size > 16 * 1024 * 1024:
            return []
        cache = json.loads(path.read_text(encoding='utf-8'))
        if cache.get('client_version') != release_version:
            return []
        return [{'id':m['slug'], 'name':m.get('display_name') or m['slug'],
                 'efforts':[r['effort'] for r in m.get('supported_reasoning_levels',[]) if isinstance(r.get('effort'),str)],
                 'default_effort':m.get('default_reasoning_level'),'tiers':codex_tiers(m)}
                for m in sorted(cache['models'],key=lambda m:m.get('priority',9999))
                if m.get('visibility')=='list' and isinstance(m.get('slug'),str) and m['slug']]
    except (ValueError, OSError, KeyError, TypeError, AttributeError):
        return []


def kimi_account_models(row, locations, login_at=0):
    """Kimi Code names ACP models by the keys of the managed account catalog."""
    import tomllib
    from uuid import UUID
    if not locations or row.get('release_snapshot', {}).get('version') != '2.8.0':
        return []
    try:
        identity = str(UUID(row['account_id']))
        if identity != row['account_id']:
            return []
        path = locations.user / 'providers' / 'kimi' / 'accounts' / identity / '.kimi-code' / 'config.toml'
        if login_at and path.stat().st_mtime < login_at:
            return []
        with path.open('rb') as stream:
            config = tomllib.load(stream)
        entries = [{'id': key, 'name': model.get('display_name') or key}
                   for key, model in config.get('models', {}).items()
                   if isinstance(model, dict) and model.get('provider') == 'managed:kimi-code'
                   and key.startswith('kimi-code/') and isinstance(model.get('model'), str)]
        return sorted(entries, key=lambda entry: entry['id'] != config.get('default_model'))
    except (OSError, KeyError, ValueError, TypeError, AttributeError):
        return []


def stock_deepseek_efforts(row,locations):
    """0.2.2-rc.5 model-info.ts publishes the same reasoning levels for its stock account and API adapters."""
    if not locations or row.get('release_id')!='deepseek-0.2.2-rc.5-windows-amd64-c4b343ff0602332a':
        return False
    from uuid import UUID
    try:
        identity=str(UUID(row['account_id']))
        if identity!=row['account_id']:
            return False
        profile=locations.user/'providers'/'deepseek'/'accounts'/identity/'.dsh'/'profiles'/'sdk'
        if not profile.exists():
            return True
        manifest=json.loads((profile/'package.json').read_text(encoding='utf8'))
        if manifest.get('dependencies') or manifest.get('dsh',{}).get('profile',{}).get('bundles')!=['@deepseek-ai/dsh-base','@deepseek-ai/dsh-sdk-app']:
            return False
        for filename in ('cordis.yml','cordis.patch.yml'):
            source=(profile/filename).read_text(encoding='utf8')
            content=''.join(line.strip() for line in source.splitlines() if not line.lstrip().startswith('#'))
            if content!='[]':
                return False
        return True
    except (OSError,ValueError,TypeError,KeyError):
        return False


def _catalog_tables(db):
    return {row[0] for row in db.execute("""SELECT name FROM sqlite_master WHERE type='table' AND
        name IN ('core_partner_objects','core_partner_events','meta','collaboration')""")}


def _account_receipts(db, rows, tables, inspect_run=None):
    """Look up the newest matching receipt per binding in one bridge request."""
    if not rows or 'core_partner_objects' not in tables:
        return {}
    pairs = [(row.get('account_id'), row.get('release_id')) for row in rows]
    params = [json.dumps(pairs)]
    receipt = 'NULL'
    if 'core_partner_events' in tables:
        # The first models predicate matches the partial event index. Only a
        # real model option may win over an older list, e.g. for ACP sessions.
        exact = '' if inspect_run is None else 'AND r.id=?'
        if inspect_run is not None:
            params.append(inspect_run)
        receipt = f"""(SELECT e.data FROM core_partner_objects r
            JOIN core_partner_events e ON r.id=e.run_id
            WHERE r.kind='run' AND json_valid(r.data) AND json_valid(e.data) {exact}
            AND json_extract(r.data,'$.account_id')=x.account_id AND json_extract(r.data,'$.release_id')=x.release_id
            AND COALESCE(json_extract(r.data,'$.created'),0)>=x.login_at
            AND (json_extract(r.data,'$.mode')='inspect' OR json_extract(r.data,'$.connection_snapshot.route')='account')
            AND (json_array_length(e.data,'$.models')>0 OR json_array_length(e.data,'$.native.models.availableModels')>0
                 OR json_type(e.data,'$.native.configOptions')='array')
            AND (json_array_length(e.data,'$.models')>0 OR json_array_length(e.data,'$.native.models.availableModels')>0
                 OR EXISTS (SELECT 1 FROM json_each(e.data,'$.native.configOptions') WHERE json_extract(value,'$.category')='model'))
            ORDER BY json_extract(r.data,'$.created') DESC,e.seq DESC LIMIT 1)"""
    found = db.execute(f"""WITH requests AS MATERIALIZED (
        SELECT w.key, json_extract(w.value,'$[0]') account_id, json_extract(w.value,'$[1]') release_id,
               coalesce(json_extract(login.data,'$.created'),0) login_at
        FROM json_each(?) w
        LEFT JOIN core_partner_objects a ON a.kind='account' AND a.id=json_extract(w.value,'$[0]')
        LEFT JOIN core_partner_objects login ON login.kind='run'
            AND login.id=coalesce(json_extract(a.data,'$.auth_generation'),json_extract(a.data,'$.login_run_id')))
        SELECT x.key, x.login_at, {receipt} FROM requests x""", params)
    return {rows[index].get('id'): (login_at, raw) for index, login_at, raw in found}


def _receipt_models(row, locations, receipt, inspect_run=None):
    login_at, raw = receipt
    models = []
    if raw:
        event = json.loads(raw)
        from .partners.model_options import acp_catalog
        models, active, _, _ = acp_catalog(event['native']) if isinstance(event.get('native'), dict) else ([], None, None, None)
        models = event.get('models') or models
        active = event.get('model') or (event.get('selection') or {}).get('model') or active
        if active:
            models = sorted(models, key=lambda m: m.get('id') != active)
    if not models and not inspect_run and locations and row.get('partner_id') in ('codex','kimi'):
        reader=codex_account_models if row['partner_id']=='codex' else kimi_account_models
        models=reader(row,locations,login_at)
    return models


def account_models(db, row, locations=None, inspect_run=None):
    receipts = _account_receipts(db, [row], _catalog_tables(db), inspect_run)
    return _receipt_models(row, locations, receipts.get(row.get('id'), (0, None)), inspect_run)


def turn_models(db, row, api, default_model, locations=None, saved=None, observed=None):
    """Read only the catalog of the selected account, release and billing route."""
    if saved:
        models=saved['models']
    elif row.get('route')=='api':
        models=api.get('models',[])
    else:
        models=account_models(db,row,locations) if observed is None else observed
    entries=[{'id':m['id'],'name':m.get('name') or m['id'],
              'efforts':m.get('efforts') or [],'default_effort':m.get('default_effort')}
             for m in models if isinstance(m,dict) and isinstance(m.get('id'),str) and m['id']]
    if row.get('partner_id')=='codex' and row.get('route')=='account':
        for entry,native in zip(entries,(m for m in models if isinstance(m,dict) and isinstance(m.get('id'),str) and m['id'])):
            if native.get('tiers')==['standard','fast']:
                entry['tiers']=['standard','fast']
    if entries and row.get('partner_id')=='deepseek' and (row.get('route')=='account' or api.get('id')=='deepseek') and stock_deepseek_efforts(row,locations):
        for entry,native in zip(entries,(m for m in models if isinstance(m,dict) and isinstance(m.get('id'),str) and m['id'])):
            if 'efforts' not in native and (not saved or entry['id']=='deepseek-flash'):
                entry.update(efforts=['off','low','high','max'],default_effort='high')
    if not entries and default_model:
        entries=[{'id':default_model,'name':'工作端默认' if default_model=='official-default' else default_model,'efforts':[]}]
    return entries


def connection_status(row, account, policies, apis):
    partner, route = row.get('partner_id'), row.get('route')
    api = row.get('api_provider') or row.get('driver_provider') if route == 'api' else None
    account_api = account.get('api_provider') or ('deepseek' if account.get('kind') == 'deepseek_api' else None)
    if route == 'api' and not api:
        api = account_api
    release = row.get('release_snapshot') or {}
    available, reason = True, ''
    if row.get('state') in ('DISABLED', 'REMOVED', 'DISCONNECTED') or account.get('state') in ('DISABLED', 'REMOVED', 'DISCONNECTED'):
        available, reason = False, '连接已停用'
    elif not account or account.get('partner_id') != partner:
        available, reason = False, '账号引用不匹配'
    elif not release.get('path') or not Path(release['path']).is_dir() or policies.get(row.get('release_id'), {}).get('state') in ('DISABLED', 'REMOVED'):
        available, reason = False, '工作端版本未就绪'
    elif route not in ('api', 'account'):
        available, reason = False, '连接方式未知'
    elif route == 'api' and (not row.get('model') or not account.get('secret_version') or account.get('key_ready') is False
                             or not account_api or api != account_api or (row.get('driver_provider') or api) != api
                             or api not in apis or apis[api]['compatibility'].get(partner, {}).get('state') != 'supported'):
        available, reason = False, 'API 凭据或连接未就绪'
    elif route == 'account' and account.get('auth_state', account.get('state')) != 'AUTHENTICATED':
        available, reason = False, '官方账号待登录或核对'
    return api, available, reason


@dataclass
class _Dispatch:
    db: object
    locations: object
    thread: int
    current: dict | None = None


_dispatch = ContextVar('workspace_dispatch_connections', default=None)


@contextmanager
def dispatch_snapshot(db, locations):
    """Share the connection catalog only while reserving one workspace command.

    These handlers may create members and tasks, but do not edit the connection
    registry. Member, quota, permission and frozen-binding checks still run.
    """
    state = _Dispatch(db, locations, get_ident())
    token = _dispatch.set(state)
    try:
        yield
    finally:
        state.current = None
        state.db = None  # Also invalidate copies of the context.
        _dispatch.reset(token)


def in_dispatch(db, locations):
    scope = _dispatch.get()
    return (scope is not None and scope.db is db and scope.locations is locations
            and scope.thread == get_ident() and db.in_transaction)


def projection(db, locations=None, *, historical_connection=None):
    value = _read_catalog(db, locations, historical_connection)
    return deepcopy(value) if in_dispatch(db, locations) else value


def _read_catalog(db, locations, historical_connection):
    """Borrowed inside a snapshot. Only copy the part the caller will own."""
    if not in_dispatch(db, locations):
        return _projection(db, locations, historical_connection=historical_connection)
    scope = _dispatch.get()
    if scope.current is None:
        scope.current = _projection(db, locations)
    current = scope.current
    if historical_connection is not None and not any(row['id'] == historical_connection
                                                      for row in current['connections']):
        # Never mix an explicitly requested superseded binding into the active catalog.
        return _projection(db, locations, historical_connection=historical_connection)
    return current


def _projection(db, locations=None, *, historical_connection=None):
    partners, providers = catalog()
    from .official_model_catalog import conversation_models, snapshots, work_target
    from .partners.permissions import catalog as permission_catalog
    permission_rows = {row['partner_id']: row for row in permission_catalog()}
    names = {p['id']: p['name'] for p in partners}
    apis = {p['id']: p for p in providers}
    tables = _catalog_tables(db)
    accounts, policies, adapters, preferred_routes = {}, {}, {}, {}
    rows = []
    if 'core_partner_objects' in tables:
        for kind, raw in db.execute("""SELECT kind,data FROM core_partner_objects
                WHERE kind IN ('account','release-policy','native-adapter','preferred-route','connection')"""):
            item = json.loads(raw)
            if kind == 'connection':
                if not item.get('superseded_by') or item['id'] == historical_connection:
                    rows.append(item)
            elif kind == 'preferred-route':
                preferred_routes[item['id']] = item['route']
            elif kind == 'account':
                accounts[item['id']] = item
            elif kind == 'release-policy':
                policies[item['id']] = item
            else:
                adapters[item['id']] = item
    saved_models = snapshots(db, (work_target(row, accounts.get(row.get('account_id'), {}))
                                  for row in rows)) if 'meta' in tables else {}
    unsaved = [row for row in rows if row.get('route') == 'account' and row['id'] not in saved_models]
    receipts = _account_receipts(db, unsaved, tables)
    defaults = {}
    if 'collaboration' in tables:
        for (data,) in db.execute("SELECT data FROM collaboration WHERE kind='partner_model_defaults'"):
            pref = json.loads(data)
            defaults[(pref.get('scope','work'),pref['connection_id'])] = pref
    from .desktop_preferences import read as desktop_preferences
    try:
        access_defaults = desktop_preferences(getattr(locations,'user',None))['workAccess']
    except (OSError, ValueError):
        access_defaults = {}
    from .api_credit import key_catalog, provider_name
    key_names = {(k['provider'], k['secret_version']): k['name'] for k in key_catalog(db) if not k.get('deleted')}
    connections = []
    for row in rows:
        account = accounts.get(row.get('account_id'), {})
        partner, route = row.get('partner_id'), row.get('route')
        release = row.get('release_snapshot') or {}
        api, available, reason = connection_status(row,account,policies,apis)
        model = row.get('model') if route == 'api' else row.get('model') or 'official-default'
        source = (apis.get(api, {}).get('name', api or '') + ' API') if route == 'api' else '官方账号'
        configured_model=model
        saved=saved_models.get(row['id'])
        observed=_receipt_models(row, locations, receipts[row['id']]) if row['id'] in receipts else []
        selectable_models=turn_models(db,row,apis.get(api,{}),model,locations,saved,observed)
        if route=='api' and api=='qwen':
            pinned = {configured_model}
            for scope in ('work','chat'):
                pref = defaults.get((scope,row['id']),{})
                if str(pref.get('revision')) == str(row.get('revision')):
                    pinned.add(pref.get('model'))
            selectable_models=conversation_models(selectable_models,api,pinned)
        if model=='official-default' and selectable_models and selectable_models[0]['id']!='official-default':
            model=selectable_models[0]['id']
        native_model = model
        by_model = {m['id']:m for m in selectable_models}
        def model_defaults(scope):
            pref=defaults.get((scope,row['id']),{})
            if str(pref.get('revision'))!=str(row.get('revision')):
                pref={}
            selected=pref.get('model',native_model)
            entry=by_model.get(selected,{})
            effort=pref.get('effort') or (row.get('options') or {}).get('reasoningEffort') or entry.get('default_effort') or 'default'
            return pref,selected,effort
        _,chat_model,chat_effort=model_defaults('chat')
        pref,model,effort=model_defaults('work')
        if model!=configured_model:
            row['saved_model']=configured_model
        # The account label is user supplied; include each visible field only once.
        model_name = '默认模型' if model == 'official-default' else model
        account_label = display_account_label(partner,account.get('label'))
        if route == 'api' and (key_name := key_names.get((api, account.get('secret_version')))):
            account_label = key_name
            source = provider_name(api)
            parts = (names.get(partner, partner), model_name, source, key_name)
        else:
            parts = (names.get(partner, partner), model_name, account_label)
        choice_label = ' · '.join(dict.fromkeys(part for part in parts if part))
        row['native_adapter'] = adapters.get(row.get('release_id'))
        features = capabilities({'provider':partner,'route':route,'api_provider':api,'native_adapter':row['native_adapter'],
                                 'release_id':row.get('release_id'),'version':release.get('version')})
        permission_row = permission_rows.get(partner, {})
        access_allowlist = release.get('work_access_allowlist')
        modes = [mode for mode in permission_row.get('modes', [])
                 if access_allowlist is None or mode['id'] in access_allowlist]
        if release.get('work_endpoint') == 'antigravity':
            descriptions = {'workspace': '通过官方工作端将操作审批交给你。',
                            'full': '使用 Antigravity 官方完全访问模式。'}
            modes = [{**mode, 'description': descriptions[mode['id']]} for mode in modes]
        work_access=pref.get('work_access') or access_defaults.get(partner,'workspace')
        if not any(mode['id']==work_access and mode['supported'] for mode in modes):
            work_access='workspace'
        if access_allowlist is None and permission_row.get('computer_only') and 'http' in features.get('mcp_transports', []):
            modes.append(permission_row['computer_only'])
        row.update(configured_model=configured_model,catalog_complete=bool(saved or observed or pref),effort=effort,choice_label=choice_label, turn_models=selectable_models, kind='partner_connection', execution='partner_native', provider=partner,
                   chat_defaults={'model':chat_model,'effort':chat_effort}, work_access=work_access,
                   saved_work_access=pref.get('work_access'),
                   revision=str(row.get('revision', '')), api_provider=api, api_name=apis.get(api, {}).get('name'),
                   account_label=account_label, account_revision=account.get('revision'),
                   auth_generation=account.get('auth_generation') or account.get('login_run_id'),
                   secret_version=account.get('secret_version'), available=available, enabled=row.get('state') != 'DISABLED',
                   reason=reason, status='CONNECTED' if available else 'UNAVAILABLE',
                   model=model, model_label='官方默认模型' if model == 'official-default' else model,
                   models=[{'id': model, 'name': '官方默认模型' if model == 'official-default' else model}],
                   name=names.get(partner, partner) + ' · ' + source + ' · ' + (account_label or '账号待核对'),
                   version=release.get('version'), is_default=False, quota_id='partner-quota:' + row['id'],
                   credential_reference={'credential_revision': account.get('secret_version') or str(account.get('revision', '')),
                                         'reference': 'partner:' + row['id'], 'file_revision': None},
                   source_label=source, auth_options=account.get('auth_options') or {},
                   permission_modes=modes,
                   capabilities=features)
        connections.append(row)
    # Give otherwise identical choices (e.g. two releases of one account) distinct labels.
    duplicates = Counter(row['choice_label'] for row in connections if row['available'])
    for row in connections:
        if duplicates[row['choice_label']] > 1:
            row['choice_label'] += ' · ' + str(row.get('version') or '') + ' (' + row['id'][-8:] + ')'
    return {'partners': partners, 'api_providers': providers, 'connections': connections, 'preferred_routes': preferred_routes,
            'source': 'VERSIONED_PARTNER_RECORDS', 'no_dispatch': True}


def selected(db, identity, revision=None, locations=None, *, historical=False):
    view = _read_catalog(db, locations, identity if historical else None)
    row = next((c for c in view['connections'] if c['id'] == identity), None)
    if not row or revision is not None and str(revision) != row['revision']:
        raise ValueError('伙伴连接已变化，请刷新后重新选择。')
    if not row['available']:
        raise ValueError(row['reason'])
    return deepcopy(row) if in_dispatch(db, locations) else row


def check_frozen(db, frozen, locations=None):
    current = selected(db, frozen.get('id'), frozen.get('revision'),locations,historical=True)
    for key in ('provider', 'account_id', 'secret_version', 'auth_generation', 'release_id', 'route', 'api_provider', 'model'):
        expected = frozen.get('saved_model', frozen.get('model')) if key == 'model' else frozen.get(key)
        if expected != (current.get('configured_model',current.get(key)) if key=='model' else current.get(key)):
            raise ValueError('伙伴账号、凭据、版本或模型已变化；未改用其他连接。')
    result={**current,'model':frozen['model'],'effort':frozen.get('effort','default')}
    if frozen.get('tier')=='fast':
        result['tier']='fast'
    result.pop('saved_model',None)
    if 'saved_model' in frozen:
        result['saved_model']=frozen['saved_model']
    return result


def model_member(connection):
    version={k:connection.get(k) for k in ('id','revision','account_id','auth_generation','secret_version','release_id')}
    if connection.get('saved_model') is not None or connection.get('effort','default')!='default':
        version.update(model=connection['model'],effort=connection.get('effort','default'))
    if connection.get('tier')=='fast':
        version['tier']='fast'
    revision=int(digest(version)[:13],16)+1
    return {'id': 'partner-member:' + connection['id'], 'revision': revision,
            'name': connection['name'], 'choice_label': connection['choice_label'], 'role': '工作伙伴', 'provider': connection['provider'],
            'model': connection['model'], 'effort': connection.get('effort','default'), 'tier': connection.get('tier','standard'),
            'connection_id': connection['id'], 'connection_revision': connection['revision'],
            'kind': 'partner_connection', 'enabled': True, 'available': connection['available']}


class PartnerConnectionContext:
    def __init__(self, locations, connection):
        self.source, self.connection = locations, connection
        self.provider = connection['provider']
        self.credential_revision = digest({k: connection.get(k) for k in ('id', 'revision', 'account_id', 'secret_version', 'release_id')})

    def __getattr__(self, name):
        return getattr(self.source, name)

    def validate(self):
        return self

    def credentials(self):
        raise ValueError('伙伴凭据只由 Go 核心交给准确官方工作端，不提供给旧执行器。')
