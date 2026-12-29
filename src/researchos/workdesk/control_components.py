"""Project-neutral extension metadata and reviewed edits through existing catalog handlers."""
from collections import defaultdict
import json
from pathlib import Path
import unicodedata
from urllib.parse import quote

from . import capabilities, extension_access, user_skills, workspace, workspace_collaboration
from .control_partners import identify
from .scenes import DEFAULTS
from .store import ACTIVE, UNKNOWN, digest


_LABEL = {'skill': '技能', 'plugin': '插件', 'mcp': 'MCP', 'preset': '预设', 'tool': '自定义工具', 'builtin': '内置 MCP'}
_TAB = {'skill': 'skills', 'plugin': 'plugins', 'mcp': 'mcp', 'preset': 'scenes', 'builtin': 'mcp'}
_VERBS = {'enable': '启用', 'disable': '停用', 'remove': '移除', 'restore': '恢复', 'default': '设默认',
          'check': '检查', 'update': '更新', '设为默认': '设默认', '禁用': '停用', '删除': '移除'}
_TABLE = {'skill': 'capability', 'plugin': 'capability', 'mcp': 'extension', 'preset': 'scene_preset'}
_HISTORY = {'capability': ('capability_version', 'capability_id'),
            'extension': ('extension_version', 'extension_id'),
            'scene_preset': ('control_scene_version', 'preset_id')}
_SAVED = ('scene', 'name', 'prompt', 'output', 'capabilities', 'extensions')


def _key(name):
    return unicodedata.normalize('NFKC', name).strip().casefold()


def matches(target, name):
    if not target:
        return True
    target, name = _key(target), _key(name)
    if target in ('表格', '电子表格', 'excel', 'xlsx'):
        return any(word in name for word in ('表格', 'spreadsheet', 'xlsx', 'excel', 'csv'))
    return target in name


def _ref(row):
    return '组件-' + digest(row['id'])[:10]


def _href(kind, row=None, mode='view'):
    if kind == 'tool':
        return '#settings/extensions/tools'
    base = '#extensions/' + _TAB[kind]
    if not row or kind == 'preset' and mode == 'view':
        return base
    return base + '/' + mode + '/' + quote(row['id'], safe='')


def _manual(title, summary, href):
    return {'manual': True, 'title': title, 'summary': summary, 'href': href}


def _catalog(service, db):
    c = service.collaboration
    items = [(r['kind'], r) for r in service.capabilities.catalog(db)]
    items += [('mcp', r) for r in c.all(db, 'extension')]
    items += [('preset', r) for r in c.all(db, 'scene_preset')]
    items.append(('builtin', workspace_collaboration.extension_entry(service, db)))
    if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='core_meta'").fetchone():
        record = db.execute("SELECT value FROM core_meta WHERE key='workspace_kit/1'").fetchone()
        if record:
            kit = json.loads(record[0])
            items += [('tool', {'name': panel['title'], 'id': 'panel:' + panel['id'], 'revision': str(kit['revision']),
                                'operation': panel['operation'], 'enabled': panel['enabled']})
                      for panel in kit['package']['panels']]
    return items


def _find(items, target, only=None):
    if not target:
        raise ValueError('请指定准确的组件名称或编号。')
    rows = [(kind, row) for kind, row in items if (not only or kind == only)
            and _key(target) in (_key(row['name']), _key(_ref(row)))]
    children = [r for k, r in items if k == 'plugin' and any(_key(s['name']) == _key(target) for s in r['skills'])]
    if children and not only:
        raise ValueError('同名技能属于插件。请核对所属插件和独立技能，使用目标组件编号，不会改动整包。')
    if len(rows) != 1:
        raise ValueError('未找到唯一的组件，请先查询来源和编号。')
    return rows[0]


def _bindings(row):
    return row.get('capabilities', []) + row.get('extensions', [])


def _related(items, row):
    services = [r for k, r in items if k == 'mcp' and (r.get('bundle') or {}).get('id') == row['id']]
    affected = {row['id'], *(r['id'] for r in services)}
    presets = [r for k, r in items if k == 'preset' and affected.intersection(_bindings(r))]
    return services, presets


def _usage(db):
    """Count exact active/uncertain snapshot references without returning any work titles or texts."""
    affected = defaultdict(set)
    rows = db.execute("""SELECT a.id, t.spec->>'$.scene_snapshot.id',
                (SELECT json_group_array(b.value->>'$.id') FROM json_each(t.spec,'$.scene_snapshot.bundles') b),
                (SELECT json_group_array(m.value->>'$.extension_id') FROM json_each(t.spec,'$.scene_snapshot.mcp') m)
            FROM attempts a JOIN tasks t ON t.id=a.task_id
            WHERE a.state IN (SELECT value FROM json_each(?)) AND t.spec->>'$.scene_snapshot.id' IS NOT NULL""",
                      (json.dumps(sorted(ACTIVE | UNKNOWN)),))
    for attempt, scene, bundles, services in rows:
        for identity in [scene, *json.loads(bundles), *json.loads(services)]:
            if identity:
                affected[identity].add(attempt)
    for operation, owner in db.execute("""SELECT id,data->>'$.extension.id' FROM collaboration
            WHERE kind='extension_run' AND data->>'$.state' IN ('QUEUED','RUNNING','STOP_REQUESTED','UNKNOWN')"""):
        affected[owner].add(operation)
    return affected


def _history(db, kind, row, version=None):
    if kind not in _TABLE:
        return []
    table, owner = _HISTORY[_TABLE[kind]]
    params = (table, '$.' + owner, row['id'], row['revision'])
    if version:
        return [json.loads(r[0]) for r in db.execute("""SELECT data FROM collaboration WHERE kind=?
                    AND json_extract(data,?)=? AND data->>'$.revision'<>? AND data->>'$.revision'=? LIMIT 2""",
                (*params, version))]
    return [dict(version=revision, name=name, updated=updated) for revision,name,updated in db.execute("""
             SELECT data->>'$.revision',data->>'$.name',data->>'$.updated' FROM collaboration WHERE kind=?
             AND json_extract(data,?)=? AND data->>'$.revision'<>? ORDER BY updated DESC LIMIT 10""", params)]


def _describe(service, db, items, kind, row, usage, details):
    services, presets = _related(items, row)
    active = set().union(*(usage.get(r['id'], ()) for r in [row, *services]))
    item = {'ref': _ref(row), 'type': _LABEL[kind], 'name': row['name'], 'enabled': row['enabled'],
            'version': row['revision'], 'href': _href(kind, row), 'pending_uses': len(active)}
    if kind in ('plugin', 'skill'):
        item.update(source='公开目录' if row.get('public_origin') else '本地导入',
                    skills=[s['name'] for s in row['skills']], bundled_mcp=sorted(row['servers']),
                    registered_mcp=[s['name'] for s in services], native_only_warning=bool(row.get('warnings')))
    elif kind == 'mcp':
        checked = service.extensions.checked(db, row)
        item.update(source='插件登记' if row.get('bundle') else '用户登记',
                    transport=row['config']['transport'], tools_listed=len(checked['tools']) if checked else None,
                    last_successful_check=checked.get('ended') if checked else None)
        if details:
            for operation, state, stamp in db.execute("""SELECT data->>'$.operation',data->>'$.state',updated
                FROM collaboration WHERE kind='extension_run' AND data->>'$.extension.id'=?
                AND data->>'$.extension.revision'=? AND data->>'$.extension.activation' IS ?
                AND data->>'$.operation' IN ('call','check') ORDER BY updated DESC,rowid DESC LIMIT 1""",
                    (row['id'],row['revision'],row.get('activation'))):
                item['last_operation'] = {'operation': operation, 'state': state, 'at': stamp}
    elif kind == 'preset':
        by_id = {r['id']: r for _, r in items}
        item.update(scene=DEFAULTS[row['scene']][0], default=row['default'],
                    dependencies=[{'name': by_id[i]['name'], 'enabled': by_id[i]['enabled']} if i in by_id
                                  else {'missing': True} for i in _bindings(row)])
    elif kind == 'tool':
        item['operation'] = row['operation']
    if presets:
        item['presets'] = [r['name'] for r in presets]
    if details:
        item['history'] = _history(db, kind, row)
    return item


def skill_sources(items, name):
    """Report only exact name collisions. User files are never catalog entries or actionable ids."""
    key = _key(name)
    managed = sum(k == 'skill' and _key(r['name']) == key for k, r in items)
    bundled = sum(k == 'plugin' and any(_key(s['name']) == key for s in r['skills']) for k, r in items)
    external = user_skills.scan(name)
    summary = f'本库登记了 {managed} 项同名独立技能。' if managed else '本库未登记同名独立技能。'
    if bundled:
        summary += f'本库有 {bundled} 个插件附带同名技能。'
    if external['names']:
        summary += '本机用户目录发现同名 SKILL.md，归用户管理。来源仓库、版本和本轮可用性均未核实。'
    elif not external['complete']:
        summary += '本机用户目录未能完整核对。'
    else:
        summary += '本机用户目录未发现同名 SKILL.md。'
    return {'managed': managed, 'bundled': bundled, 'user_directory': bool(external['names']),
            'checked': external['complete'], 'summary': summary}


def status(service, db, args):
    items, target = _catalog(service, db), args.get('target')
    usage = _usage(db)
    found = [(k, r) for k, r in items
             if any(matches(target, v) for v in (r['name'], _LABEL[k], k, _ref(r), *(s['name'] for s in r.get('skills', ()))))
             and (args.get('partner') or not args.get('version') or r['revision'] == args['version'])]
    found.sort(key=lambda pair: _key(target or '') not in (_key(pair[1]['name']), _key(_ref(pair[1]))))
    rows = [_describe(service, db, items, k, r, usage, bool(target) and len(found) <= 5) for k, r in found[:30]]
    result = {'summary': f'本库共享目录匹配 {len(found)} 项。已启用或曾列出工具均不代表本轮已加载或调用。本次没有启动程序或联网。'
                         + ('仅列前 30 项，请按名称缩小范围。' if len(found) > len(rows) else ''),
              'items': rows, 'count': len(found), 'href': rows[0]['href'] if len(rows) == 1 else '#settings/extensions'}
    if target:
        sources = skill_sources(items, target)
        if sources['managed'] or sources['bundled'] or sources['user_directory'] or not sources['checked']:
            result['user_skill'] = sources
            result['summary'] = sources['summary'] + result['summary']
            if sources['user_directory']:
                result['href'] = _href('skill')
    return result


def _dependencies(items, row):
    ids = _bindings(row)
    records = {r['id']: r for _, r in items}
    return [records.get(i) for i in ids]


def _preset_payload(args, old):
    name = args.get('title') or (old or {}).get('name')
    content, change = args.get('content'), args.get('change')
    if not name or len(name) > 100 or not content and (not old or not args.get('title')):
        raise ValueError('新建请填写预设名称和正文，修改请指明原预设及要更新的内容。')
    if old:
        if change not in (None, '修改', 'edit', '正文', 'append', '追加', 'output', '输出要求'):
            raise ValueError('已有预设只可指定修改正文、追加或调整输出要求。')
        payload = {k: old[k] for k in (*_SAVED, 'id', 'revision')}
        payload['name'] = name
        if content:
            if change in ('output', '输出要求'):
                payload['output'] = content
            elif change in ('append', '追加'):
                payload['prompt'] = (old['prompt'] + '\n' + content).strip()
            else:
                payload['prompt'] = content
    else:
        categories = {v[0]: k for k, v in DEFAULTS.items()}
        scene = categories.get(change, change) if change not in (None, '新建', 'create') else 'documents'
        if scene not in DEFAULTS:
            raise ValueError('请选择科研探索、文档处理、电脑操控或应用开发。')
        payload = dict(name=name, scene=scene, prompt=content, output='', capabilities=[], extensions=[])
    if len(payload['output']) > 4000 or len(payload['prompt']) > 16000:
        raise ValueError('提示词或输出要求太长，请缩短。')
    return payload


def _preset(items, args):
    row = _find(items, args['target'], 'preset')[1] if 'target' in args else None
    data = _preset_payload(args, row)
    if any(k == 'preset' and _key(r['name']) == _key(data['name']) and r != row for k, r in items):
        raise ValueError('已有同名预设，请明确原预设后修改或另起名称。')
    if row and all(row[k] == data[k] for k in _SAVED):
        raise ValueError('预设内容未变化，无需重复保存。')
    before = ('现有依赖和默认选择保持原样。' if row else '新预设启用，不设为默认，不附带技能或服务。')
    if row and row['default'] and row['enabled']:
        before += '这是当前默认预设。'
    what = '输出要求' if args.get('change') in ('output', '输出要求') else '追加正文' if args.get('change') in ('append', '追加') else '正文'
    preview = f'{what}共 {len(args["content"])} 字。' if args.get('content') else ''
    if row and row['name'] != data['name']:
        before += '原名称为「' + row['name'] + '」。'
    return {'title': ('修改' if row else '新建') + '预设「' + data['name'] + '」',
            'summary': f'{DEFAULTS[data["scene"]][0]}，本库共用。{before}{preview}已开始的任务沿用原版本。',
            'href': '#extensions/scenes', 'snapshot': digest([row, _dependencies(items, data)])}


def _handoff(items, action, args):
    if action == 'tool_change':
        name = args.get('target') or args.get('title')
        if not name:
            raise ValueError('请指定面板名称。')
        if args.get('target') and args.get('change') not in ('create', 'add', '新增', '新建'):
            _find(items, name, 'tool')
        return _manual(f'核对自定义工具「{name}」', '请在自定义工具页面核对指定面板、字段和公式并保存。不要导入整套配置替换其他面板。',
                       _href('tool'))
    kinds = {'plugin': 'plugin', '插件': 'plugin', '技能': 'skill', 'skill': 'skill', 'mcp': 'mcp'}
    kind = kinds.get(_key(args.get('change', '')))
    name = args.get('target')
    if not kind or not name:
        raise ValueError('请说明组件名称，以及它是技能、插件还是 MCP 服务。')
    existing = [r for k, r in items if k == kind and _key(r['name']) == _key(name)]
    if kind == 'skill':
        sources = skill_sources(items, name)
        if existing or sources['bundled']:
            return _manual(f'核对同名技能「{name}」', sources['summary'] + '请核对导入来源与修订。此次未安装或启用。',
                           _href(kind) if sources['user_directory'] or len(existing) != 1 else _href(kind, existing[0]))
        return _manual(f'导入技能「{name}」', sources['summary'] + '此次未安装。请核对来源并选择含 SKILL.md 的文件夹。'
                       '导入后本库共用，默认停用。', _href(kind) + '/add')
    if existing:
        return _manual('已有同名' + _LABEL[kind], '请先核对来源及历史版本，可优先使用已有项。未重复导入。',
                       _href(kind, existing[0] if len(existing) == 1 else None))
    note = ('请登记服务地址或选择已有本地程序，保存后另行启用、检查。登记不会安装服务程序。' if kind == 'mcp'
            else '请亲自选择本地目录、核对来源和随附服务后导入。导入后默认停用，需另行启用。')
    return _manual(f'登记{_LABEL[kind]}「{name}」', note + '目录为本库共用，不能只安装给某位伙伴。', _href(kind) + '/add')


def _restore(db, kind, row, version):
    choices = _history(db, kind, row, version) if version else []
    if len(choices) != 1 or (kind in ('skill', 'plugin') and choices[0].get('kind') != kind):
        raise ValueError('请选择该组件的准确历史版本编号，当前版本保持不变。')
    if kind == 'preset' and choices[0].get('scene') != row['scene']:
        raise ValueError('历史版本所属场景不同，请另存一份，当前默认选择保持不变。')
    return choices[0]


def _change(service, db, items, args, only=None):
    target = args.get('target')
    if not only and target and not any(_key(target) == _key(_ref(r)) for _, r in items):
        if user_skills.scan(target)['names']:
            raise ValueError('本机用户目录有同名技能，Workdesk 只读展示。操作本库组件请先核对来源并指定组件编号。')
    kind, row = _find(items, args.get('target'), only)
    change = args.get('change', '')
    verb = _VERBS.get(_key(change), change)
    title = verb + _LABEL[kind] + '「' + row['name'] + '」'
    href = _href(kind, row)
    if verb not in _VERBS.values():
        raise ValueError('请明确要启用、停用、移除、设默认、检查、更新或恢复哪一项。')
    if kind in ('tool', 'builtin') or args.get('partner'):
        return _manual(title, '此项由工作台统一管理。请先核对共用范围，指定伙伴可在原对话单独选用，不会自动改变共享设置。', href)
    if verb == '检查':
        if kind != 'mcp':
            raise ValueError('请使用组件查询核对现状，连接检查仅适用于已登记的 MCP。')
        return _manual(title, '请核对程序和来源后点检查连接。检查会启动服务或联网读取工具目录，实际调用需另行授权。', href)
    if verb == '更新':
        return _manual(title, '请在编辑页核对来源、版本及绑定。替换插件、技能或服务后需重新启用。', _href(kind, row, 'edit'))
    if verb in ('启用', '停用') and row['enabled'] == (verb == '启用'):
        raise ValueError('组件已经处于该状态，无需重复操作。')
    if verb == '设默认' and (kind != 'preset' or not row['enabled'] or row['default']):
        raise ValueError('只能将已启用的非默认预设设为默认。')
    if verb != '恢复' and args.get('version', row['revision']) != row['revision']:
        raise ValueError('当前组件修订与要求不符。')
    prior = _restore(db, kind, row, args.get('version')) if verb == '恢复' else None
    services, presets = _related(items, row)
    uses = _usage(db)
    pending = sorted(set().union(*(uses.get(r['id'], ()) for r in [row, *services])))
    if pending and verb == '移除' and kind in ('mcp', 'plugin'):
        raise ValueError('仍有工作或服务调用在途或结果待核对，请先查看原操作，未移除组件。')
    deps = _dependencies(items, prior or row)
    if verb in ('启用', '设默认', '恢复') and any(not dep or not dep['enabled'] for dep in deps):
        raise ValueError('预设依赖缺失或停用，请先核对相关技能、插件与 MCP。')
    default = next((r for k, r in items if k == 'preset' and r['scene'] == row.get('scene') and r['default']), None)
    info = ['影响本库共享目录，已开始的任务沿用原配置。']
    if pending:
        info.append(f'涉及 {len(pending)} 项在途或待核对操作。')
    if services:
        info.append('关联 MCP 为' + '、'.join(r['name'] for r in services) + '，原服务登记需另行核对。')
    if presets:
        info.append('关联预设为' + '、'.join(r['name'] for r in presets) + '。停用、移除或恢复后可能无法加载。')
    if row.get('default'):
        info.append('启用后自动用作本场景默认预设。' if verb == '启用'
                    else '这是默认预设。停用或移除后该场景不再自动加载此预设。')
    if verb == '设默认' and default:
        info.append('将替代「' + default['name'] + '」作为本场景默认预设。')
    if verb == '恢复':
        info.append('目标修订为 ' + prior['revision'] + '。')
        if prior['name'] != row['name']:
            if any(k == kind and r['id'] != row['id'] and _key(r['name']) == _key(prior['name']) for k, r in items):
                raise ValueError('历史名称已由其他组件使用，请先处理同名项。')
            info.append('名称恢复为「' + prior['name'] + '」。')
        if kind == 'preset':
            info.append('恢复提示词、输出要求和依赖选择，保留当前启用和默认状态。')
            if deps:
                info.append('恢复的依赖为' + '、'.join(r['name'] for r in deps) + '。')
        else:
            info.append('恢复后停用，需核实依赖后重新启用。')
            if kind == 'mcp':
                info.append('目标连接方式为 ' + prior['config']['transport'] + '，不沿用上次工具授权。')
        if services or presets:
            previous = {s['name'] for s in prior.get('skills', [])}
            if any(s['name'] not in previous for s in row.get('skills', [])):
                raise ValueError('所选历史版缺少当前引用包中的技能，已保留当前版本，请先处理关联预设和服务。')
    if verb == '移除':
        info.append('仅移除目录登记，保留用户原件、历史任务和外部程序。')
    return {'title': title, 'summary': ''.join(info), 'href': href,
            'snapshot': digest([row, services, presets, pending, deps, default, prior])}


def _preset_toggle(action, args):
    # Some native turns use the preset-specific verb with a title. Neither
    # a name collision with a plugin nor a simultaneous edit may broaden it.
    if action != 'preset_save' or args.get('change') not in ('启用','停用','禁用','enable','disable'):
        return None
    if set(args) not in ({'title','change'},{'target','change'}):
        raise ValueError('启停预设请只指定一个原名称，修改正文另行核对。')
    return {'target':args.get('target') or args.get('title'), 'change':args['change']}


def prepare(service, db, action, args):
    if args.get('partner'):
        identify(service, args['partner'])
    items = _catalog(service, db)
    toggle = _preset_toggle(action,args)
    if toggle:
        return _change(service,db,items,toggle,only='preset')
    if action == 'preset_save':
        return _preset(items, args)
    if action == 'extension_change':
        return _change(service, db, items, args)
    return _handoff(items, action, args)


def _remember(service, db, row):
    # Record only this catalog revision. A task's frozen instructions are not an editable preset.
    key = 'control-scene-version:' + row['revision']
    service.collaboration.put(db, 'control_scene_version', {**row, 'preset_id': row['id'], 'id': key})


def _validate_files(service, db, kind, row):
    try:
        if kind in ('plugin', 'skill'):
            root = service.locations.data / 'capabilities'
            if digest(row['files']) != row['content_hash'] or Path(row['path']) != root / row['content_hash']:
                raise ValueError
            for name in row['files']:
                workspace.plain(root / row['content_hash'] / workspace.relative(name), root)
            capabilities.verify_bundle(row)
        elif kind == 'mcp':
            extension_access.check_dependencies(service, db, row)
        elif kind == 'preset':
            service.scenes.freeze_row(db, row)
    except (OSError, ValueError):
        raise ValueError('组件内容、来源或依赖已变化，请在原管理页面核对。') from None


def execute(service, db, action, args, prepared):
    items = _catalog(service, db)
    toggle = _preset_toggle(action,args)
    if toggle:
        args = toggle
    elif action == 'preset_save':
        old = _find(items, args['target'], 'preset')[1] if 'target' in args else None
        payload = _preset_payload(args, old)
        if old:
            _remember(service, db, old)
        saved = service.scenes.save(db, payload)['preset']
        return {'summary': '已保存预设「' + saved['name'] + '」，下次选用生效。已开始的任务保持原样。',
                'href': '#extensions/scenes'}
    kind, row = _find(items, args['target'], 'preset' if toggle else None)
    handler = {'preset': service.scenes, 'mcp': service.extensions, 'skill': service.capabilities,
               'plugin': service.capabilities}[kind]
    ref = {'id': row['id'], 'revision': row['revision']}
    verb = _VERBS.get(_key(args['change']), args['change'])
    href, note = prepared['href'], ''
    if verb in ('启用', '停用'):
        if verb == '启用':
            _validate_files(service, db, kind, row)
        handler.enable(db, {**ref, 'enabled': verb == '启用'})
        note = '下次选用时另核对实际加载。' if verb == '启用' else '已开始的任务保留原配置。'
    elif verb == '设默认':
        _validate_files(service, db, kind, row)
        handler.set_default(db, ref)
    elif verb == '移除':
        handler.remove(db, ref)
        href = _href(kind)
        note = '仅移除本库登记，原文件、外部程序和历史任务保留。'
    elif verb == '恢复':
        previous = _restore(db, kind, row, args['version'])
        _validate_files(service, db, kind, previous)
        if kind == 'preset':
            _remember(service, db, row)
            handler.save(db, {**ref, **{field: previous[field] for field in _SAVED}})
        else:
            handler.restore(db, {**ref, 'target_revision': args['version']})
            note = '恢复后处于停用状态，请核对后另行启用。'
    else:
        raise ValueError('请从原管理页面继续。')
    return {'summary': '已' + prepared['title'] + '。' + note, 'href': href}
