"""Scoped management actions. The caller owns the transaction and the user's decision."""
import re
from time import monotonic
from urllib.parse import quote

from . import api_credit, control_components, control_partners, usage_details
from .network_time import pricing_now
from .store import digest
from .usage_report import add, empty


INSPECT = frozenset({'partner_status', 'extension_status', 'app_status', 'credit_status',
                     'usage_status', 'storage_status'})
ACTIONS = frozenset({'partner_install', 'partner_update', 'partner_uninstall', 'connection_change',
                     'extension_install', 'extension_change', 'preset_save', 'tool_change',
                     'app_update', 'credit_change', 'permission_request', 'backup_create', 'restore_request'})
GUIDE = (
    '查(query) partner_status伙伴，extension_status组件或“伙伴 关键词”，credit_status用户点名的密钥，'
    'app_status 只读 Workdesk 本体，usage_status 只查本项目本月，storage_status 查资料空间，三项默认无需参数。'
    '提议 partner_install/partner_update/partner_uninstall(partner,version)，connection_change(partner,target编号,change启用/停用/切换,version)。'
    '仅明示导入本库用extension_install(target,change技能/插件/MCP)，extension_change(target,change启用/停用/移除/检查/设默认/恢复,version)，'
    'preset_save(title新建/target修改,content)仅用于提示词内容。查询预设用extension_status，预设启停和移除用extension_change。'
    'tool_change/app_update/credit_change/permission_request/backup_create 交用户。restore_request 不填其他字段，只提供恢复入口，不执行恢复或换库。'
)

# No paths, commands, connection payloads or approval flags from a partner.
_FIELDS = {
    'partner_status': 'partner target version', 'extension_status': 'partner target version',
    'app_status': 'target', 'credit_status': 'target partner', 'usage_status': 'target', 'storage_status': 'target',
    'partner_install': 'partner target version change', 'partner_update': 'partner target version change',
    'partner_uninstall': 'partner target version', 'connection_change': 'partner target version change',
    'extension_install': 'partner target change', 'extension_change': 'partner target change version',
    'preset_save': 'target title change content', 'tool_change': 'target title change content version',
    'app_update': 'version change', 'credit_change': 'target partner change content',
    'permission_request': 'target partner change', 'backup_create': 'target', 'restore_request': 'target version',
}


def _arguments(action, args, allowed):
    if not isinstance(action, str) or action not in allowed or not isinstance(args, dict):
        raise ValueError('不支持这项管理操作。')
    values = {}
    for key, value in args.items():
        if key not in {'target', 'title', 'content', 'change', 'partner', 'version'} or not isinstance(value, str):
            raise ValueError('管理操作只接受指定文字字段。')
        if not value.strip():
            continue
        if (key not in _FIELDS[action].split() or len(value) > (16000 if key == 'content' else 200)
                or '\0' in value or key != 'content' and not value.isprintable()):
            raise ValueError('请核对本项管理操作的字段及长度。')
        values[key] = value.strip()
    return values


def _credit(db, args):
    name = args.get('target')
    if not name:
        raise ValueError('请指定要核对的密钥名称，无需提供密钥正文。')
    issuer = args.get('partner', '').casefold()
    found = [row for row in api_credit.overview(db, legacy=())
             if row.get('key_id') and row['name'].casefold() == name.casefold()
             and (not issuer or issuer in (row['provider'], api_credit.provider_name(row['provider']).casefold()))]
    if len(found) != 1:
        raise ValueError('未找到唯一的指定密钥，请核对名称及厂商。')
    row = found[0]
    state = ('待核对上次用量，已暂停请求' if row['uncertain'] else '使用中，等待结算' if row['busy']
             else '未设置本地限制' if row['mode'] == 'off' else '已用尽' if row['remaining'] == '0'
             else '已设置本地额度，尚有余额')
    return row, state


def _project(db, project_id, args):
    row = db.execute('SELECT name FROM projects WHERE id=?', (project_id,)).fetchone()
    if not row or args.get('target') not in (None, row[0], '当前项目', '本项目'):
        raise ValueError('仅可核对当前项目，请先回到指定项目。')


def _usage(service, db, project_id, args):
    if args.get('target') in ('本月', '本月用量', '本项目本月', '当前项目本月'):
        args = {}
    _project(db, project_id, args)
    start, end, rows = usage_details.project_month(db, service, project_id)
    total, owners = empty(), {}
    for row in sorted(rows, key=lambda x: x['at'], reverse=True):
        add(total, row)
        owners.setdefault(row['business_task_id'], row['at'])
    links = ['#settings/usage/tasks/' + quote(key, safe='') + '/month' for key in list(owners)[:5]]
    return {'summary': f'本项目北京时间 {start.date()} 至 {end:%Y-%m-%d %H:%M:%S} 的用量。只合计已知值，原生汇总可能没有单笔回执。',
            'href': '#settings/usage/projects/' + quote(project_id, safe='') + '/month', 'task_links': links,
            'as_of': end.timestamp(),
            **{key: total[key] for key in ('records', 'calls', 'native', 'tokens', 'unknown_usage_records')}}


def _space(service, db, project_id, args):
    scope = r'(?:(?:当前|本|此|这个)项目的?)?'
    if re.fullmatch(scope + r'(?:(?:资料空间|存储空间|空间)(?:的?占用(?:情况)?)?|资料占用)', args.get('target','')):
        args = {}
    _project(db, project_id, args)
    # The project link is the source of a stored copy. Never crawl a user-selected folder.
    rows = db.execute("""SELECT w.project_id IS NULL,r.trashed_at IS NOT NULL,count(*),sum(f.bytes)
        FROM resource_space_files f JOIN resource_space_items r ON f.item_id=r.id
        LEFT JOIN resource_space_workspaces w ON w.item_id=r.id
        WHERE w.project_id=? OR w.project_id IS NULL
        GROUP BY w.project_id IS NULL,r.trashed_at IS NOT NULL""", (project_id,))
    sizes = {(bool(shared), bool(trash)): {'files': count, 'bytes': size} for shared,trash,count,size in rows}
    report = {'summary': '本项目收录到资料空间的文件副本，按来源统计，不含外部项目原件。未清理任何文件。',
              'href': '#settings/storage/space', 'resources': sizes.get((False, False), {'files': 0, 'bytes': 0}),
              'trash': sizes.get((False, True), {'files': 0, 'bytes': 0}),
              'unassigned': sizes.get((True, False), {'files': 0, 'bytes': 0}),
              'unassigned_trash': sizes.get((True, True), {'files': 0, 'bytes': 0})}
    if report['unassigned']['files'] or report['unassigned_trash']['files']:
        report['summary'] += f'另有未归属项目的资料 {report["unassigned"]["bytes"]} 字节、回收站 {report["unassigned_trash"]["bytes"]} 字节。'
    space = service.workspace_chats.locations.space
    cached = space.report
    if cached is not None:
        saved = next((p for p in cached['projects'] if p['id'] == project_id), None)
        if saved:
            report['last_temporary_usage'] = {k: saved[k] for k in ('folder_bytes', 'asset_bytes', 'bytes')}
            report['last_temporary_usage']['age_seconds'] = max(0, int(monotonic() - space.reported_at))
            report['summary'] += ('临时项目另列空间管理上次读取的占用，部分大小未知。' if saved['bytes'] is None
                                  else f'空间管理上次读取的临时项目占用为 {saved["bytes"]} 字节。')
    return report


def inspect(service, db, project_id, action, args):
    """Return only public projections. In particular no prompt bodies, credentials or balances."""
    args = _arguments(action, args, INSPECT)
    if action == 'partner_status':
        result = control_partners.status(service, db, args)
    elif action == 'extension_status':
        if 'partner' not in args and args.get('target'):
            prefix, _, keyword = args['target'].partition(' ')
            try:
                partner = control_partners.identify(service, prefix)
            except ValueError:
                pass
            else:
                args = {**args, 'partner': partner['id'], 'target': keyword.strip()}
        result = control_components.status(service, db, args)
        if args.get('partner'):
            result['native'] = control_partners.skills(service, db, args)
            result['summary'] += result['native']['summary']
    elif action == 'app_status':
        if args.get('target', '').casefold() not in ('', 'workdesk', '版本', 'workdesk 版本'):
            raise ValueError('此项仅核对 Workdesk 本体。')
        result = control_partners.app(service)
    elif action == 'credit_status':
        row, state = _credit(db, args)
        unit = {'tokens': '（Token）', 'amount': '（金额）'}.get(row['mode'], '')
        result = {'summary': f'指定密钥{unit}{state}。各项目的 Chat 和 Work 共用本地额度，官方账号另计。请在 API 额度页核对数值。',
                  'href': '#settings/usage/budget'}
    elif action == 'usage_status':
        result = _usage(service, db, project_id, args)
    else:
        result = _space(service, db, project_id, args)
    return {**result, 'checked_at': int(pricing_now())}


def _handoff(service, db, action, args):
    if action == 'credit_change':
        row, state = _credit(db, args)
        if 'content' in args and not re.fullmatch(r'[0-9]{1,15}(?:\.[0-9]{1,12})?', args['content']):
            raise ValueError('请只填写希望保留的非负数值，单位和价格由你在额度页核对。')
        desired = '拟调整为 ' + args['content'] + '，请核对单位。' if 'content' in args else ''
        return {'title': '核对指定密钥的本地额度',
                'summary': f'指定密钥{state}。{desired}待在途请求结算后，请核对厂商账单及最新余额，再在原页面保存。影响各项目的 Chat 和 Work。',
                'href': '#settings/usage/budget/' + quote(row['provider'], safe='') + '/' + quote(row['key_id'], safe='')}
    if action == 'permission_request':
        if not args.get('target'):
            raise ValueError('请先指定本次申请的目录或资料。')
        return {'title': '核对本次工作权限', 'href': '#settings/access',
                'summary': f'目标为「{args["target"]}」。在原对话核对工作端提出的范围和期限，仅批准本次所需操作。设置页供查看权限方式，不能代替本次授权。'}
    if action == 'app_update':
        app = control_partners.app(service)
        if app.get('release'):
            return {'title': '选择 Workdesk 发行包', 'href': app['href'],
                    'summary': '请在帮助与诊断选择更新包，核对版本及发行摘要，按向导备份并重启。旧任务格式不兼容时须另存资料，不能自动重装。'}
        return {'title': '核对 Workdesk 版本', 'href': app['href'],
                'summary': '当前源码版没有发行包更新入口。请在诊断页核对版本，按原集成流程更新。维护中心的升级需求另行审阅。'}
    target = '请核对目标「' + args['target'] + '」。' if args.get('target') else ''
    if action == 'backup_create':
        return {'title': '创建本地资料库备份', 'href': '#settings/storage/backups',
                'summary': target + '仅备份当前活动资料库。请等本轮及其他在途工作结束、回执核清后创建，并在备份历史核对结果。'}
    if action == 'restore_request':
        return {'title': '核对资料库恢复', 'href': '#libraries',
                'summary': target + '请在空闲后选择同台账已登记的备份。暂存到新目录，保留原库。另行确认切换会暂停计划、撤销旧授权并保留当前额度。'}
    raise ValueError('没有对应的用户操作入口。')


def prepare(service, db, project_id, action, args):
    args = _arguments(action, args, ACTIONS)
    if action in ('partner_install', 'partner_update', 'partner_uninstall', 'connection_change'):
        proposal = control_partners.handoff(service, db, action, args)
    elif action in ('extension_change', 'extension_install', 'tool_change', 'preset_save'):
        proposal = control_components.prepare(service, db, action, args)
    else:
        proposal = {**_handoff(service, db, action, args), 'manual': True}
    return {**proposal, 'request_hash': digest([project_id, action, args])}


def execute(service, db, project_id, action, args, prepared):
    """Called only by the trusted decision handler, never by a model-supplied confirmation."""
    args = _arguments(action, args, ACTIONS)
    if action not in ('extension_change', 'preset_save') or prepared.get('manual'):
        raise ValueError('请从用户入口继续办理，未执行任何变更。')
    current = prepare(service, db, project_id, action, args)
    if current != prepared or current.get('manual'):
        raise ValueError('目标、版本或影响范围已变化，请重新核对。')
    return control_components.execute(service, db, action, args, current)
