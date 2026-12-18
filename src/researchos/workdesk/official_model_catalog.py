"""Account-bound model metadata for the update center and the actual model pickers."""
import json
import re
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, build_opener

from . import chat_api_credentials as credentials
from .partner_usage import objects
from .partners.providers import provider_for
from .profiles import NoRedirect
from .store import canonical, digest

PREFIX = 'official-models/1/'
MODEL_ID = re.compile(r'[^\s\x00-\x1f\x7f]{1,200}\Z')


def work_target(row, account):
    route = row.get('route')
    provider = (row.get('api_provider') or row.get('driver_provider') or
                account.get('api_provider') or 'deepseek') if route == 'api' else row['partner_id']
    stamp = digest([row['id'], str(row.get('revision', '')), row.get('release_id'), route, provider,
                    account.get('id'), account.get('secret_version') if route == 'api'
                    else account.get('auth_generation') or account.get('login_run_id')])
    return {'connection_id':row['id'], 'provider':provider, 'route':route, 'stamp':stamp,
            'account_id':account.get('id'), 'release_id':row.get('release_id'),
            'connection_label':' · '.join(filter(None, (row.get('partner_id'), account.get('label'), (row.get('release_snapshot') or {}).get('version'))))}


def chat_target(provider, binding, secret):
    if binding.get('source') == 'legacy':
        binding = {**binding, 'credential':digest(secret.reveal_for_provider())}
    return {'connection_id':'chat:'+provider, 'provider':provider, 'route':'chat_api', 'stamp':digest(binding), 'connection_label':'Chat · '+provider}


def snapshots(db, targets):
    """Read only requested model snapshots and validate each binding afresh."""
    requested = {PREFIX + target['connection_id']: target for target in targets}
    if not requested:
        return {}
    result = {}
    for key, raw in db.execute('SELECT key,value FROM meta WHERE key IN (SELECT value FROM json_each(?))',
                               (json.dumps(list(requested)),)):
        saved = json.loads(raw)
        target = requested[key]
        if saved.get('stamp') == target['stamp']:
            result[target['connection_id']] = saved
    return result


def snapshot(db, target):
    if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta'").fetchone():
        return None
    return snapshots(db, [target]).get(target['connection_id'])


def conversation_models(models, provider, explicit=()):
    """Project the mixed DashScope API index onto the conversational model picker."""
    if provider != 'qwen':
        return models
    result = []
    for row in models:
        model = row['id']
        family = model.lower().removeprefix('qwen/')
        if model not in explicit:
            if not re.match(r'^(?:qwen|qwq|qvq)(?:[0-9._-]|$)', family):
                continue
            if re.search(r'(?:^|[-_/])(?:image|audio|asr|ocr|tts|embedding|reranker|mt|live|realtime)(?:[-_/]|$)', family):
                continue
        result.append(row)
    return result


def chat_model_ids(db, provider, binding, baseline, secret, *, retained=None):
    saved = snapshot(db, chat_target(provider, binding, secret)) if binding else None
    if not saved:
        return list(baseline)
    ids = [model['id'] for model in conversation_models(saved['models'], provider, {*baseline, retained})]
    # A provider account can also list speech, embedding, image-generation,
    # live, and Responses-only models. A plain Chat turn can't use those.
    if provider not in ('deepseek', 'qwen'):
        ids = [model for model in ids if model in baseline or (
            not re.search(r'(?:^|[-_/.])(embeddings?|image|imagine|audio|tts|live|'
                          r'transcribe|realtime|moderation|whisper|video|imagen|sora|dall-e|codex|'
                          r'deep-research|computer-use|search-preview)(?:$|[-_/.])', model, re.I)
            and not (provider=='openai' and re.match(r'^(?:o\d+|gpt-\d+(?:\.\d+)?)-pro(?:-|$)',model,re.I))
        )]
    return [m for m in baseline if m in ids] + [m for m in ids if m not in baseline]


def targets(service, db, only=None):
    from .partner_connections import connection_status
    from .partners.providers import catalog
    rows = []
    if only is None or not only.startswith('chat:'):
        policies = {p['id']:p for p in objects(db, 'release-policy')}
        providers = {p['id']:p for p in catalog()[0]['api_providers']}
        accounts = {a['id']:a for a in objects(db, 'account')}
        for row in objects(db,'connection'):
            if row.get('superseded_by') or only is not None and only != row['id']:
                continue
            account = accounts.get(row.get('account_id'), {})
            if connection_status(row,account,policies,providers)[1]:
                rows.append(work_target(row,account))
    for provider in credentials.PROVIDERS:
        if only is not None and only != 'chat:'+provider:
            continue
        try:
            secret, binding = credentials.resolve(service, provider, db)
        except (ValueError, OSError):
            continue
        rows.append(chat_target(provider, binding, secret))
    return rows


def fetch_api_models(provider, secret):
    config = provider_for(provider)
    endpoint = config['endpoints'].get('models')
    if not endpoint:
        raise NotImplementedError
    typ = config['auth']['type']
    headers = {'Accept':'application/json', **config['auth'].get('headers', {})}
    if typ == 'bearer':
        headers['Authorization'] = 'Bearer '+secret
    elif typ == 'x-api-key':
        headers.update({'x-api-key':secret, 'anthropic-version':'2023-06-01'})
    elif typ == 'x-goog-api-key':
        headers['x-goog-api-key'] = secret
    else:
        raise NotImplementedError
    opener = build_opener(NoRedirect())
    seen, entries, cursor = set(), {}, {}
    for _ in range(20):
        url = endpoint + ('?'+urlencode(cursor) if cursor else '')
        with opener.open(Request(url, headers=headers), timeout=8) as response:
            raw = response.read(2*1024*1024+1)
        if len(raw) > 2*1024*1024:
            raise ValueError('oversized catalog')
        page = json.loads(raw)
        models = page.get('models' if provider == 'gemini' else 'data')
        if not isinstance(models, list):
            raise ValueError('missing catalog')
        for item in models:
            if not isinstance(item, dict):
                raise ValueError('invalid catalog record')
            if provider == 'gemini' and 'generateContent' not in item.get('supportedGenerationMethods', []):
                continue
            model = item.get('id') if provider != 'gemini' else str(item.get('name', '')).removeprefix('models/')
            if not isinstance(model, str) or not MODEL_ID.fullmatch(model):
                raise ValueError('invalid model ID')
            if item.get('type') in ('embedding','rerank','audio','image','video') or re.search(
                    r'(?:^|[-_/.])(embedding[s]?|rerank(?:er)?|tts|whisper|transcribe|moderation|dall-e|imagen|video|realtime)(?:$|[-_/.])',model,re.I):
                continue
            name = item.get('display_name') or item.get('displayName') or model
            entries[model] = {'id':model, 'name':str(name)[:240]}
        next_page = page.get('nextPageToken') if provider == 'gemini' else page.get('last_id') if page.get('has_more') else None
        if page.get('has_more') and not next_page:
            raise ValueError('incomplete catalog')
        if not next_page:
            if not entries:
                raise ValueError('empty catalog')
            return list(entries.values())
        if not isinstance(next_page, str) or len(next_page) > 4096 or next_page in seen:
            raise ValueError('invalid model cursor')
        seen.add(next_page)
        cursor = {'pageToken' if provider == 'gemini' else 'after_id':next_page}
    raise ValueError('incomplete catalog')


def refresh(service, expected, inspect_run=None):
    def result(state, message, count=0):
        return {**{k:expected[k] for k in ('connection_id','provider','route')},
                'state':state, 'message':message, 'count':count, 'checked_at':time.time(), 'connection_label':expected.get('connection_label',identity)}

    identity = expected['connection_id']
    try:
        with service.store.read() as db:
            current = next(iter(targets(service, db, identity)), None)
            if current != expected:
                return result('DEFERRED', '连接绑定已变化，请重新检查。')
            route, provider = current['route'], current['provider']
            if route == 'account':
                from .partner_connections import account_models
                row = next(row for row in objects(db, 'connection') if row['id'] == identity)
                models = account_models(db, row, service.locations, inspect_run=inspect_run)
                if not models:
                    return result('UNAVAILABLE', '此版本尚无可读取的账号型号目录，已保留原有选择。')
            elif route == 'api':
                if not provider_for(provider)['endpoints'].get('models'):
                    return result('UNAVAILABLE', '此厂商没有登记官方型号查询接口，已保留原目录。')
                account = next(a for a in objects(db, 'account') if a['id'] == current['account_id'])
                key = credentials.read_key(service.locations, account['id'], account['secret_version']).decode('utf-8')
            else:
                key = credentials.resolve(service, provider, db)[0].reveal_for_provider()
        if route != 'account':
            models = fetch_api_models(provider, key)
        with service.store.write() as db:
            if next(iter(targets(service, db, identity)), None) != expected:
                return result('DEFERRED', '检查期间连接绑定已变化，请重新检查。')
            if route == 'account' and not inspect_run:
                # Session observations may precede a fresh account inspect. Keep them
                # live in the native projection instead of overwriting a checked list.
                return result('OBSERVED', '沿用此账号与版本最近一次原生会话或本机目录。', len(models))
            saved = {'stamp':expected['stamp'], 'models':models, 'checked_at':time.time()}
            db.execute('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)', (PREFIX+identity,canonical(saved)))
        return result('REFRESHED', '已从官方工作端读取型号。' if route == 'account' else '已从官方 API 的型号接口读取目录。', len(models))
    except NotImplementedError:
        return result('UNAVAILABLE', '此厂商尚无支持的型号查询接口。')
    except (ValueError, OSError, HTTPError, URLError, UnicodeError, TypeError):
        return result('FAILED', '本次未取得完整的官方型号目录，已保留上次结果。')
