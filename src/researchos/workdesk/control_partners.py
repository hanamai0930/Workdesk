"""Application and managed-release facts. Never open an account home or start a worker."""
from functools import lru_cache
from hashlib import sha256
import json
from pathlib import Path, PurePosixPath
import re
from time import time
from urllib.parse import urlsplit

from . import desktop_preferences, instance, partner_connections, workspace
from .cooperation_followup_members import ALIASES
from .partner_usage import catalog, has_partner_tables
from .partners.native_features import catalog as native_catalog
from .store import digest


def _profile(service):
    loc = service.locations
    if service.store.managed:
        profile = instance.load_profile(loc.base)
        if profile:
            instance.validate_locations(loc.base, loc.data, loc.user, profile)
            return profile
    if service.engine and loc.user:
        return {'development_root': str(loc.user.parent)}
    return {}


def app(service):
    marker = instance.release_marker(service.locations.base)
    if marker:
        version = marker.get('version')
        return {'release': True, 'version': version, 'href': '#settings/diagnostics',
                'summary': f'Workdesk 安装版 {version or "版本待核对"}。请在帮助与诊断选择本地更新包，当前没有本体在线查新结果。'}
    revision = getattr(service, 'implementation', '')
    label = '，运行修订 ' + revision[:12] if re.fullmatch('[0-9a-f]{64}', revision) else ''
    return {'release': False, 'href': '#settings/diagnostics',
            'summary': f'当前为源码实例{label}，未提供应用本体在线查新。维护中心的官方更新针对伙伴工作端和模型。'}


def identify(service, value):
    if not value:
        raise ValueError('请指明一位伙伴。')
    key = value.removeprefix('@').casefold()
    aliases = desktop_preferences.read(service.locations.user)['assistantNicknames']
    matches = [p for p in catalog()[0] if key in (p['name'].casefold(), *ALIASES.get(p['id'], ()))
               or any(key == s.casefold() for s in desktop_preferences.assistant_names(aliases.get(p['id'])))]
    if len(matches) != 1:
        raise ValueError('没有找到唯一的指定伙伴，请核对名称。')
    return matches[0]


def _read(path, root, limit):
    workspace.plain(path, root)
    if not path.is_file() or path.stat().st_size > limit:
        raise ValueError('本机安装记录缺失或过大。')
    return json.loads(path.read_text(encoding='utf-8'))


def _releases(profile, partner=None):
    """Match components.Manager's managed location. A saved connection is not installation evidence."""
    if not profile:
        raise ValueError('当前实例无法核实安装目录，请到伙伴连接查看。')
    root = Path(profile['development_root']) / 'components'
    records = workspace.plain(root / '.records', root, missing=True)
    items = []
    try:
        for path in sorted(records.glob('*.json')):
            if path.name.endswith('.files.json') or partner and not path.name.startswith(partner + '-'):
                continue
            r = _read(path, root, 1 << 20)
            provider, version, key = r['component_id'], r['version'], r['id']
            suffix = f"{version}-{r['platform']}-{r['sha256'][:16]}"
            expected = root / provider / suffix
            if (r['schema'] != 1 or r['managed'] is not True or provider not in ALIASES
                    or not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._+-]{0,100}', version)
                    or not re.fullmatch(r'(windows|linux|darwin)-(amd64|arm64)', r['platform'])
                    or not re.fullmatch(r'[0-9a-f]{64}', r['sha256']) or path.stem != key
                    or key != provider + '-' + suffix or Path(r['path']) != expected):
                raise ValueError
            if r['state'] == 'REMOVED':
                continue
            if not workspace.plain(expected, root, missing=True).is_dir():
                r['state'] = 'MISSING'
            items.append(r)
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        raise ValueError('工作端安装记录无法核实，请到伙伴连接核对。') from None
    return items


@lru_cache(maxsize=16)
def _inventory(path, root, expected, stamp):
    # Go signs the compact JSON projection of the three fields in components.File order.
    data = _read(path, root, 64 << 20)
    entries = [{k: item[k] for k in ('path', 'sha256', 'bytes')} for item in data]
    compact = json.dumps(entries, ensure_ascii=False, separators=(',', ':'))
    for char in '<>&\u2028\u2029':
        compact = compact.replace(char, '\\u%04x' % ord(char))
    if sha256(compact.encode()).hexdigest() != expected:
        raise ValueError('工作端文件清单与安装版本不符。')
    skills, servers = set(), set()
    for item in entries:
        name = item['path']
        if name.endswith('/SKILL.md') and not any(skip in name for skip in
                ('/examples/', '/node_modules/.cache/', '/design-resources/')):
            skills.add(PurePosixPath(name).parent.name)
        if name.endswith('/.mcp.json'):
            servers.add(PurePosixPath(name).parent.name)
    return sorted(skills), sorted(servers)


def skills(service, db, args):
    partner = identify(service, args['partner'])
    profile = _profile(service)
    disabled, _ = _occupancy(db)
    connections = partner_connections.projection(db)['connections']
    rows = []
    for release in _releases(profile, partner['id']):
        if release['state'] != 'AVAILABLE' or args.get('version', release['version']) != release['version']:
            continue
        entry = native_catalog().get(release['id'], {})
        defaults = (entry.get('default_skills') or {}).get('names', [])
        root = Path(profile['development_root']) / 'components'
        path = root / '.records' / (release['id'] + '.files.json')
        try:
            stamp = workspace.plain(path, root).stat()
            supplied, servers = _inventory(path, root, release['sha256'], (stamp.st_size, stamp.st_mtime_ns))
        except (OSError, TypeError, KeyError, ValueError, AttributeError):
            supplied, servers = None, []
        from .control_components import matches
        enabled = release['id'] not in disabled
        bindings = [{'ref': '连接-' + digest(c['id'])[:10], 'route': c['route'],
                     'available': enabled and c['available'], 'mcp': c['capabilities']['mcp_transports']}
                    for c in connections if c.get('release_id') == release['id'] and c['provider'] == partner['id']]
        rows.append({'version': release['version'], 'defaults_known': 'default_skills' in entry,
                     'default_skills': [s for s in defaults if matches(args.get('target'), s)][:40],
                     'inventory_checked': supplied is not None, 'enabled': enabled, 'connections': bindings,
                     'mcp_manifests': [s for s in servers if matches(args.get('target'), s)][:40],
                     'bundled_skills': [s for s in supplied or [] if matches(args.get('target'), s)][:40]})
    notice = '官方工作端随附清单和默认技能分别核对。' if rows else '没有匹配的已安装工作端。'
    if any(not r['inventory_checked'] for r in rows):
        notice += '部分版本的随附清单无法核实。'
    return {'partner': partner['name'], 'versions': rows, 'href': '#settings/extensions/native',
            'summary': notice + '未试用，也未核实本轮实际加载。'}


def _update_record(profile, db):
    if not profile.get('instance_id') or not db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='core_meta'").fetchone():
        return {}
    name = profile['instance_id'] + '\0' + profile['data_root']
    row = db.execute('SELECT value FROM core_meta WHERE key=?',
                     ('official_updates/1/' + sha256(name.encode()).hexdigest(),)).fetchone()
    return json.loads(row[0]) if row else {}


def _occupancy(db):
    disabled, busy = set(), {}
    if has_partner_tables(db):
        for kind, key, provider, release, state in db.execute("""
            SELECT kind,id,data->>'$.partner_id',data->>'$.release_id',data->>'$.state'
            FROM core_partner_objects WHERE kind='release-policy' OR
                (kind IN ('operation','run') AND coalesce(data->>'$.state','') NOT IN
                    ('COMPLETED','FAILED','CANCELLED','STOPPED_RUNTIME','FAILED_NO_SEND'))"""):
            if kind == 'release-policy':
                if state == 'DISABLED':
                    disabled.add(key)
            else:
                busy.setdefault(provider, []).append(release)
    return disabled, busy


def status(service, db, args):
    value = args.get('partner') or args.get('target')
    which = identify(service, value)['id'] if value else None
    profile = _profile(service)
    installed = _releases(profile)
    disabled, busy = _occupancy(db)
    ready = {r['id'] for r in installed if r['state'] == 'AVAILABLE'}
    # With no Locations, the existing projection reads only catalog and ledger metadata.
    view = partner_connections.projection(db)
    saved = _update_record(profile, db)
    updates = {r['partner_id']: r for r in saved.get('agents') or []}
    partners = []
    for p in view['partners']:
        provider = p['id']
        if which and provider != which:
            continue
        versions = []
        for r in installed:
            if r['component_id'] != provider or args.get('version', r['version']) != r['version']:
                continue
            versions.append({'version': r['version'], 'ref': r['id'][-10:],
                             'installed': r['id'] in ready, 'enabled': r['id'] in ready - disabled,
                             'pending': busy.get(provider, []).count(r['id'])})
        links = []
        for c in view['connections']:
            if (c['provider'] != provider or args.get('version', c['version']) != c['version']
                    or c.get('state') in ('REMOVED', 'DISCONNECTED')):
                continue
            usable = c['available'] and c['release_id'] in ready - disabled
            label = '官方账号' if c['route'] == 'account' else (c.get('api_name') or '') + ' API'
            links.append({'ref': '连接-' + digest(c['id'])[:10], 'route': label, 'version': c['version'],
                          'enabled': c['enabled'], 'available': usable,
                          'status': '已停用' if not c['enabled'] else (c['reason'] or '工作端未就绪') if not usable
                          else '已配置，待验证' if c['route'] == 'api' and c.get('state') != 'VERIFIED' else '已连接',
                          'mcp': c['capabilities']['mcp_transports'] if usable else []})
        last = updates.get(provider, {})
        check = {key: last[key] for key in ('latest_version', 'state', 'manual_only') if key in last}
        if last:
            url = urlsplit(last.get('source', ''))
            check['source'] = url.hostname if url.scheme == 'https' else None
            check['targets'] = [r['version'] for r in last.get('targets') or [] if r.get('version')]
        partners.append({'partner': p['name'], 'versions': versions, 'connections': links,
                         'preferred': view['preferred_routes'].get(provider, 'auto'), 'pending': len(busy.get(provider, [])),
                         'last_check': check})
    fresh = bool(saved.get('last_check_id') and saved.get('last_checked_at') and time() < saved.get('checked_until', 0))
    notice = '只读上次更新检查，未联网。' if fresh else '更新检查缺失或已过期，请到维护中心核对。'
    return {'summary': '下次使用版本取决于实际选中的连接。可用性按配置判断，实际调用看原生回执。' + notice,
            'href': '#settings/partners' + ('/' + which + '/versions' if which else ''),
            'installed_count': len({r['component_id'] for r in installed if r['id'] in ready}),
            'last_checked_at': saved.get('last_checked_at'), 'check_fresh': fresh, 'partners': partners}


def _same_endpoint(source, target, api):
    """Only propose a switch with a known compatible generation. Go checks it again."""
    provider = source['component_id']
    if provider not in ('gemini', 'grok'):
        return True
    # Match core/internal/app/partner_work_endpoint.go for stable releases. Leave
    # pre-releases and unrecognised migrated API combinations to the version picker.
    if any(not re.fullmatch(r'\d+\.\d+\.\d+', r['version']) for r in (source, target)):
        return False
    migrated = [int(r['version'].split('.')[0]) >= (1 if provider == 'gemini' else 2) for r in (source, target)]
    if migrated[0] != migrated[1]:
        return False
    if not api or not migrated[0]:
        return True
    if provider == 'gemini':
        return api == 'gemini' or api == 'deepseek' and target['version'] == '1.5.25'
    return api == 'deepseek' and target['version'] == '2.0.9'


def _connection(service, db, partner, info, link, verb, version):
    """Use the stored connection, never a projected Chat/Work model or a different form's API."""
    provider = partner['id']
    current = [r for r in partner_connections.projection(db)['connections'] if r['provider'] == provider
               and '连接-' + digest(r['id'])[:10] == link['ref']]
    if len(current) != 1:
        return None
    projected = current[0]
    saved = db.execute("SELECT data FROM core_partner_objects WHERE kind='connection' AND id=?",
                       (projected['id'],)).fetchall()
    if len(saved) != 1:
        return None
    row = json.loads(saved[0][0])
    revision, route = row.get('revision'), row.get('route')
    if (type(revision) is not int or revision < 1 or row.get('superseded_by') is not None
            or row.get('state') in ('REMOVED', 'DISCONNECTED') or route not in ('account', 'api')
            or row.get('id') != projected['id'] or row.get('partner_id') != provider):
        return None
    releases = [r for r in _releases(_profile(service), provider) if r['state'] == 'AVAILABLE']
    source = next((r for r in releases if r['id'] == row.get('release_id')), None)
    bound = row.get('release_snapshot') or {}
    if not source or any(bound.get(k) != source[k] for k in ('id', 'version', 'component_id', 'sha256', 'path')):
        return None
    label = projected.get('account_label') or link['ref']
    summary = f'{partner["name"]} · {link["route"]} · {label} · {source["version"]}（{link["ref"]}）。'
    target = source
    if verb == '停用':
        kind = 'connection.disable'
        payload = {'connection_id': row['id'], 'revision': revision}
        summary += '仅停用这条连接，保留账号、已安装版本和已开始的任务。请核对下次使用的连接及费用。'
    else:
        if verb == '切换':
            candidates = [r for r in releases if r['version'] == version]
            if len(candidates) != 1 or info['pending']:
                return None
            target = candidates[0]
        if target['id'] in _occupancy(db)[0]:
            return None
        candidates = db.execute("""SELECT data->>'$.kind',data->>'$.state',data->>'$.key_ready',
                     data->>'$.api_provider',data->>'$.work_endpoint' FROM core_partner_objects WHERE
                     kind='account' AND id=? AND data->>'$.id'=? AND data->>'$.partner_id'=?""",
                     (row.get('account_id'), row.get('account_id'), provider)).fetchall()
        if len(candidates) != 1 or not projected.get('account_revision'):
            return None
        account_kind, state, ready, api, endpoint = candidates[0]
        options, model = row.get('options') or {}, row.get('model')
        if (state in ('DISABLED', 'REMOVED', 'DISCONNECTED') or not isinstance(model, str)
                or not isinstance(options, dict) or set(options) - {'reasoningEffort'}
                or not isinstance(options.get('reasoningEffort', ''), str)):
            return None
        kind = 'connection.save'
        payload = {'id': row['id'], 'revision': revision, 'partner_id': provider, 'release_id': target['id'],
                   'account_id': row['account_id'], 'route': route, 'model': model, 'options': options}
        if route == 'api':
            if account_kind == 'deepseek_api' and not api:
                api = 'deepseek'
            protocols = next((p['compatibility'] for p in catalog()[1] if p['id'] == api), {})
            if (account_kind not in ('api', 'deepseek_api') or account_kind == 'deepseek_api' and api != 'deepseek'
                    or ready != 1 or not projected.get('secret_version') or not model
                    or any(row.get(k) and row[k] != api for k in ('api_provider', 'driver_provider'))
                    or (row.get('api_provider') or row.get('driver_provider') or 'deepseek') != api
                    or protocols.get(provider, {}).get('state') != 'supported'):
                return None
            payload.update(api_provider=api, driver_provider=api)
        elif account_kind != 'official_login' or (endpoint or '') != (bound.get('work_endpoint') or ''):
            return None
        if not _same_endpoint(source, target, payload.get('api_provider')):
            return None
        summary += (f'只切换该连接至 {target["version"]}，保留旧连接历史。' if verb == '切换'
                    else '只重新启用这条连接。')
        summary += '沿用原账号和型号，保存后请核对验证状态及 Chat、Work 默认选择。'
    snapshot = digest([projected.get(k) for k in ('account_revision', 'auth_generation', 'secret_version',
                       'enabled', 'state', 'model', 'chat_defaults')] + [source['id'], info['preferred']])
    return {'title': verb + '指定连接', 'summary': summary, 'href': '#settings/partners/' + provider,
            'native': {'kind': kind, 'payload': payload}, 'snapshot': snapshot}


def handoff(service, db, action, args):
    if action == 'partner_update' and args.get('change') in ('检查', 'check') and not (args.get('partner') or args.get('target')):
        return {'manual': True, 'href': '#maintenance/updates', 'title': '检查官方工作端更新',
                'summary': '请点「立即检查」联网核对工作端和模型。本次检查不会安装。'}
    name = args.get('partner') or (args.get('target') if action != 'connection_change' else None)
    p = identify(service, name)
    info = status(service, db, {'partner': p['id']})['partners'][0]
    title, version, change = p['name'], args.get('version'), args.get('change')
    if version and not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._+-]{0,100}', version):
        raise ValueError('请提供准确的工作端版本。')
    if action != 'connection_change' and args.get('target') and identify(service, args['target']) != p:
        raise ValueError('伙伴与操作目标不一致，请先核对。')
    base = '#settings/partners/' + p['id']
    versions = base + '/versions'
    available = [r for r in info['versions'] if r['installed']]
    selected = [r for r in available if r['version'] == version]
    prefix = '请等待该伙伴的在途操作退出、核清原回执。' if info['pending'] else ''
    link = versions
    if action == 'connection_change':
        target = args.get('target', '')
        matches = [c for c in info['connections'] if target.casefold() in (c['ref'].casefold(), c['route'].casefold())]
        if len(matches) != 1:
            raise ValueError('未找到唯一的指定连接。请按连接编号选择，不会改动其他连接。')
        c = matches[0]
        label = f'{title} {c["route"]}（{c["ref"]}，当前版本 {c["version"]}）'
        if change in ('切换', 'switch'):
            if len(selected) != 1 or not selected[0]['enabled'] or not c['enabled'] or version == c['version']:
                raise ValueError('请核对目标版本是否已安装、已启用且与当前版本不同，并确认原连接已启用。')
            verb = '切换'
            message = f'{prefix}在「切换版本的连接」选中 {label}，核对兼容性后仅将该连接切到 {version}。'
        elif change in ('启用', '停用', 'enable', 'disable') and (not version or version == c['version']):
            enable = change in ('启用', 'enable')
            if c['enabled'] == enable:
                raise ValueError('指定连接已经处于目标启停状态，无需重复操作。')
            verb = '启用' if enable else '停用'
            message = f'在「连接管理」核对 {label} 并单独{verb}这条连接。请勿改动整个工作端。'
            link = base
        else:
            raise ValueError('请指定启用、停用或切换版本。')
        proposal = _connection(service, db, p, info, c, verb, version)
        if proposal:
            return proposal
        heading = '核对指定连接'
        message = '不能自动核实版本、绑定或当前可用状态。' + message
    elif action == 'partner_install':
        if change not in (None, 'install', 'online', '联网', 'local', '本地', '补充包', '重装', 'reinstall'):
            raise ValueError('请选择联网安装或导入本地补充包。')
        local = change in ('local', '本地', '补充包')
        step = '导入本地补充包，由你选择文件并核对版本' if local else '联网安装'
        if available and not local:
            step, link = '核对可用版本后选择更新', '#maintenance/updates/' + p['id']
        heading = f'安装 {title}' + (f' {version}' if version else '')
        message = f'请在原页面{step}。' + ('若版本不符请取消，不改用最新版。' if version else '') + '安装后需单独核对登录和连接。'
    elif action == 'partner_uninstall':
        if len(selected) != 1:
            raise ValueError('请指定唯一的已安装版本。未卸载任何程序。')
        bindings = sum(c['version'] == version and c['enabled'] for c in info['connections'])
        heading = f'核对卸载 {title} {version}'
        message = ('此版本仍被占用，请等运行结束并核清回执。' if selected[0]['pending'] else '')
        if len(available) == 1:
            message += '这是最后一个已安装版本。'
        message += f'请在原页面核对并确认卸载。将停用 {bindings} 条绑定连接，历史保留。以后恢复可能需要重新下载。'
    else:
        link = '#maintenance/updates/' + p['id']
        if change in ('check', '检查'):
            heading, message = '检查官方工作端更新', '请点「立即检查」联网核对工作端和模型。本次检查不会安装。'
        elif change in (None, 'update', '更新', 'rollback', '回退'):
            back = change in ('rollback', '回退')
            if back and len(selected) != 1:
                raise ValueError('请指定一个已安装的历史版本，再核对可回退的连接。')
            step = '回退' if back else '更新'
            heading = f'核对 {title} {step}' + (f'到 {version}' if version else '')
            message = prefix + ('请打开历史版本。' if back else '请先检查可用版本。')
            message += '核对目标和全部兼容连接后再确认。单条连接请到本地版本单独切换。更换后需复核技能与 MCP 支持。'
        else:
            raise ValueError('请指定检查、更新或回退。')
    return {'manual': True, 'title': heading, 'summary': message, 'href': link}
