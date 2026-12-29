"""Confirmed workspace roles and handoffs, dispatched by the existing Work flow."""

import json
from pathlib import Path
from .workspace_receipt_outcome import outcome
import time

from .contracts import bounded_text
from .partners.native_features import feature
from .store import ACTIVE, UNKNOWN, digest
from .work_pdca import member


KIND = 'workspace_collaboration'
RECEIPT = 'workspace_collaboration_receipt'
ENABLE = 'workspace-collaboration.enable'
START = 'workspace-collaboration.start'
SETTING = 'builtin-workspace-collaboration'
MODES = {
    'pair': ('双人协作', ('主办', '复核')),
    'fixed': ('固定流程', ('起草', '复核', '交付')),
    'leader': ('负责人带队', ('负责人', '执行', '复核')),
    'host_experts': ('主持人—专家', ('主持人', '内容专家', '表达专家')),
}
EXPERT_KEYS = frozenset({'content', 'expression'})
EXPERT_SCHEDULING = 'CONTINUOUS_PARALLEL_EXPERTS'
WAITING_ISSUES = frozenset({'CURRENT_TURN', 'LOCAL_WORKER', 'EXIT_UNPROVED', 'NONTERMINAL'})


def record_href(item_id):
    return '#work-items/item/' + item_id + '/record'


class ExpertFrontierMoved(ValueError):
    """A sibling's evidence changed before the second reservation transaction."""


def setting(service, db):
    row = db.execute('SELECT data FROM collaboration WHERE kind=? AND id=?', ('extension_builtin', SETTING)).fetchone()
    return json.loads(row['data']) if row else {'id': SETTING, 'revision': '1', 'enabled': True, 'updated': 0}


def extension_entry(service, db):
    return {**setting(service, db), 'name': '伙伴协作', 'source': 'Workdesk',
            'kind': 'WORKSPACE_COLLABORATION', 'config': {'transport': 'builtin'}}


def enable(service, db, payload):
    row = setting(service, db)
    if set(payload) != {'revision', 'enabled'} or payload['revision'] != row['revision'] or type(payload['enabled']) is not bool:
        raise ValueError('请重新读取伙伴协作 MCP 的启停状态。')
    row.update(revision=str(int(row['revision']) + 1), enabled=payload['enabled'], updated=time.time())
    service.collaboration.put(db, 'extension_builtin', row)
    return {'extension': extension_entry(service, db), 'no_dispatch': True}


def stage_definitions(strategy):
    if strategy == 'pair':
        return [('draft', 0, 'plan', [], '完成初步工作，提交候选结果和需要核对的要点。'),
                ('review', 1, 'review', ['draft'], '核对候选与原要求，指出遗漏、错误和具体修改建议。'),
                ('deliver', 0, 'integrate', ['draft', 'review'], '逐项处理复核意见，交付最终结果并标明未解决的问题。')]
    if strategy == 'fixed':
        return [('draft', 0, 'plan', [], '拟写本次工作候选。'),
                ('review', 1, 'review', ['draft'], '核对候选，指出需修订的地方。'),
                ('deliver', 2, 'integrate', ['draft', 'review'], '整合候选与复核意见，提交交付。')]
    if strategy == 'leader':
        return [('assign', 0, 'plan', [], '按已确认的职责明确交付要求并给两位成员分派具体事项。'),
                ('execute', 1, 'execute', ['assign'], '按负责人分工完成候选。'),
                ('review', 2, 'review', ['assign', 'execute'], '依据负责人要求核对候选，提交复核结论。'),
                ('deliver', 0, 'integrate', ['assign', 'execute', 'review'], '核对执行及复核，确认实际符合要求的部分并提交最终交付。')]
    return [('topic', 0, 'plan', [], '按已确认职责提出供两位专家独立回答的同一议题。'),
            ('content', 1, 'execute', ['topic'], '从内容和论据出发，独立提交意见。'),
            ('expression', 2, 'review', ['topic'], '从术语和表达出发，独立提交意见。'),
            ('deliver', 0, 'integrate', ['topic', 'content', 'expression'], '收齐两位独立意见后汇总结论，标明有分歧的部分。')]


def output_reserved(db, project_id, name, *, exclude=None):
    rows = db.execute("""SELECT json_extract(c.data,'$.output') AS output,
        json_extract(c.data,'$.candidate') AS candidate,
        json_extract(f.data,'$.state') AS flow_state, json_extract(c.data,'$.item_id') AS item_id
        FROM collaboration c LEFT JOIN collaboration f ON f.kind='work_flow' AND f.id='work-flow:'||json_extract(c.data,'$.item_id')
        WHERE c.kind=? AND json_extract(c.data,'$.project_id')=? AND json_extract(c.data,'$.output') IS NOT NULL""",
        (KIND, project_id))
    for row in rows:
        if row['item_id'] == exclude or name.casefold() not in (row['output'].casefold(), (row['candidate'] or '').casefold()):
            continue
        if row['flow_state'] in ('RUNNING', 'SCHEDULED'):
            return True
        runs = db.execute("""SELECT t.state FROM collaboration c JOIN tasks t ON t.id=json_extract(c.data,'$.task_id')
            WHERE c.kind='work_unit_run' AND json_extract(c.data,'$.item_id')=? AND json_extract(c.data,'$.unit_key') IN ('draft','deliver')""",
            (row['item_id'],))
        if any(run['state'] in ACTIVE | UNKNOWN for run in runs):
            return True
    return False


def start(service, db, payload):
    allowed = {'chat_id', 'channel', 'side', 'strategy', 'text', 'bindings', 'scope', 'output', 'quotes', 'confirmed', 'extension_revision', 'review_file', 'repair_missing', 'new_file', 'direct', 'access', 'confirm_full_access', 'quota_handoff'}
    direct = payload.get('direct', False)
    if type(direct) is not bool or direct and (payload.get('strategy') != 'pair' or 'confirmed' in payload):
        raise ValueError('直接发送仅用于双人协作。')
    handoff = payload.get('quota_handoff', False)
    if type(handoff) is not bool or handoff and (not direct or payload.get('scope') != 'workspace' or not payload.get('output')):
        raise ValueError('仅限直接发送的双人工作区文件任务授权额度接手。')
    access = payload.get('access', 'workspace')
    if access not in ('workspace', 'full') or (access == 'full' and
            (not direct or payload.get('confirm_full_access') is not True)):
        raise ValueError('请为本次双人协作明确选择权限。')
    if direct and payload.get('output') is not None and not all(
            payload.get(key) is True for key in ('new_file', 'review_file')):
        raise ValueError('直接协作仅可新建待审稿及成品。')
    if set(payload) - allowed or not direct and payload.get('confirmed') is not True:
        raise ValueError('请确认伙伴、职责、交付及资料范围后再开始。')
    control = setting(service, db)
    if not control['enabled'] or control['revision'] != payload.get('extension_revision'):
        raise ValueError('伙伴协作 MCP 已停用或状态已变化，请重新读取。')
    strategy = payload.get('strategy')
    if not isinstance(strategy, str) or strategy not in MODES:
        raise ValueError('请选择合作方式。')
    side = payload.get('side', 'work')
    if side not in ('chat', 'work'):
        raise ValueError('协作发起位置无效。')
    scope = payload.get('scope')
    if scope not in ('references', 'workspace'):
        raise ValueError('请选择本次资料范围。')
    room = service.workspace_chats.room(db, payload.get('chat_id'), payload.get('channel'))
    service.workspace_chats.locations.require_work(db, room['project_id'])
    project = service.file_inspector.project(db, room['project_id'])
    goal = bounded_text(payload.get('text'), '口头分工', 8000)
    chat = service.workspace_chats.chat(db, payload['chat_id'])
    service.workspace_chats.note_activity(db, chat, goal, room['location']['channel'], side)
    quotes = service.workspace_chats.quotes(db, room, payload.get('quotes', []))
    if sum(len(ref['text']) for ref in quotes) > 24000:
        raise ValueError('协作引用超过 24,000 字，请精简材料。')
    if scope == 'workspace' and payload.get('output') is not None:
        from .teamwork import write_paths
        output, = write_paths([payload['output']], Path(project['root']))
        if output == '.' or not Path(output).suffix:
            raise ValueError('请填写明确的相对成果文件名。')
        service.workspace_work.check_target_available(db, room['project_id'], output)
        baseline = service.work_file_rework_applications.observe(str(Path(project['root']).absolute()), [output])
    elif payload.get('output') is not None:
        raise ValueError('文件交付需要工作区资料范围及明确的成果文件。')
    else:
        output = None
        baseline = None
    if output:
        service.workspace_chats.locations.space.guard(db, room['project_id'], project['root'])
    if type(payload.get('new_file', False)) is not bool:
        raise ValueError('新建文件选项无效。')
    if payload.get('new_file') and (not output or baseline['manifest']):
        raise ValueError('同名文件已存在或路径无效，请更换成果文件名。')
    repair = payload.get('repair_missing', False)
    review_file = payload.get('review_file', False)
    if (type(repair) is not bool or type(review_file) is not bool or
            ((repair or review_file) and (not output or strategy != 'pair'))):
        raise ValueError('文件复核和补交仅用于已确认成果路径的双人协作。')
    candidate = candidate_baseline = None
    if review_file:
        from .store import uid
        target = Path(output)
        candidate, = write_paths([target.with_name(target.stem + '.review-' + uid()[:10] + target.suffix).as_posix()],
                                 Path(project['root']))
        service.workspace_work.check_target_available(db, room['project_id'], candidate)
        candidate_baseline = service.work_file_rework_applications.observe(baseline['root'], [candidate])
        if candidate_baseline['manifest']:
            raise ValueError('待审路径已存在，请重新准备分工。')
    rows = payload.get('bindings')
    if not isinstance(rows, list) or len(rows) != len(MODES[strategy][1]):
        raise ValueError('请为每个角色确认一位伙伴。')
    bindings = []
    parallel_experts = strategy == 'host_experts' and scope == 'references'
    for index, (role, row) in enumerate(zip(MODES[strategy][1], rows)):
        if not isinstance(row, dict) or set(row) != {'member', 'duty'}:
            raise ValueError('角色须包含准确连接及职责。')
        chosen = member(service, db, row['member'])
        from .partner_connections import selected
        ref = chosen['reference']
        native = selected(db, ref['connection_id'], ref['connection_revision'], service.locations) if chosen.get('partner_connection') else {}
        mcp = feature(native, 'mcp', access) if native else {}
        if 'http' not in mcp.get('transports', ()):
            raise ValueError(f'{role}所选官方工作端暂未提供此任务使用的 HTTP MCP 接入。')
        if mcp.get('project_trust'):
            if index != 0:
                parallel_experts = False
            from .partners.launch import _gemini_mcp_workspace_trusted
            home = service.locations.user / 'providers' / chosen['provider'] / 'accounts' / native['account_id']
            if not _gemini_mcp_workspace_trusted(home, Path(project['root'])):
                raise ValueError(f'{role}所选官方工作端需要先信任此工作区才能加载 MCP。')
        bindings.append({'role': role, 'provider': chosen['provider'], 'member': chosen['reference'],
                         'duty': bounded_text(row['duty'], '角色职责', 2000)})
    if len({row['provider'] for row in bindings}) != len(bindings):
        raise ValueError('请为不同角色选择不同的伙伴。')
    units = []
    delivery = bindings[2 if strategy == 'fixed' else 0]
    criteria = '完成已确认的角色职责，并留下可交接的文字结果。'
    for key, index, role, depends, instructions in stage_definitions(strategy):
        bind = bindings[index]
        final = key == 'deliver'
        files = [output] if final and output else []
        if candidate:
            if key == 'draft':
                role, files = 'execute', [candidate]
                instructions = f'先实际生成完整待审文件 {candidate}，检查能否使用。代码应编译并运行代表算例，报告实测结果及未验证项。'
            elif key == 'review':
                instructions = f'逐项审查所附待审文件 {candidate} 的实际内容、逻辑、边界和验证依据，指出可复现的问题。不得修改文件。'
            elif final:
                instructions = f'以已复核的 {candidate} 为基础，落实复核意见并将完整成品写到 {output}。核验成品，说明相对待审版的改动、实测结果和限制。'
        units.append({'key': key, 'title': bind['role'] + (' · 交付' if final and bind['role'] != '交付' else ''),
                      'goal': bind['duty'] + '\n' + instructions, 'acceptance': criteria,
                      **({'checks': [{'kind': 'nonempty', 'file': files[0]}]} if files and (candidate or repair) else {}),
                      'role': role, 'member': bind['member'], 'depends': depends, 'write_paths': files, 'outputs': files})
    record = service.work_items.create(db, {'project_id': room['project_id'], 'title': goal.splitlines()[0][:100], 'goal': goal,
                                           'acceptance': '每个角色完成已确认分工。最后交付' + (output if output else '文字成果。')})['work_item']
    ref = {key: record[key] for key in ('id', 'revision')}
    plan = service.teamwork.save(db, {**ref, 'current_plan': None, 'mode': 'fixed', 'coordinator': bindings[0]['member'],
                                      'max_parallel': 2 if parallel_experts else 1,
                                      'integrator': delivery['member'], 'access': access, 'units': units})['teamwork']['plan']
    plan_ref = {key: plan[key] for key in ('id', 'version')}
    contract = {'id': 'workspace-collaboration:' + record['id'], 'item_id': record['id'], 'project_id': room['project_id'],
                'origin': {**room['location'], 'side': side}, 'title': record['title'], 'strategy': strategy,
                'parallel_experts': parallel_experts, 'access': access, 'direct': direct, 'quota_handoff': handoff,
                'new_file': bool(payload.get('new_file')), 'candidate': candidate, 'candidate_baseline': candidate_baseline, 'repair_missing': repair,
                'bindings': bindings, 'scope': scope, 'output': output, 'output_baseline': baseline, 'quotes': quotes, 'plan': plan_ref,
                'steps': [{key: unit[key] for key in ('key','title','depends','write_paths')} for unit in units],
                'created': time.time(), 'extension_revision': control['revision'], 'memory_policy_version': 3}
    service.collaboration.put(db, KIND, contract)
    driver = service.work_drivers.change(db, {**ref, 'current_driver': None, 'plan': plan_ref, 'action': 'acquire'})['driver']
    ready = {**ref, 'current_driver': driver['reference'], 'plan': plan_ref}
    auth = service.work_units.authorize(db, {**ready, 'authorization': None, 'max_attempts_total': len(units) + int(repair),
                                             'auto_rework_checks': repair,
                                             'dispatch_before': time.time() + 86400})['authorization']
    flow = service.work_flows.change(db, {**ready, 'authorization': service.work_units.auth_ref(auth),
        'frontier': service.work_units.frontier(db, record['id']), 'flow': None, 'action': 'start'})['flow']
    service.store.event(None, None, 'workspace_collaboration_sent' if direct else 'workspace_collaboration_confirmed', {**contract, 'command_id': service.command_identity}, db)
    return {'item_id': record['id'], 'href': record_href(record['id']), 'state': flow['state']}


def role_contract(db, item, plan, unit):
    record = for_item(db, item['id'])
    if record is None:
        return None, None
    if record['plan'] != {key: plan[key] for key in ('id','version')}:
        raise ValueError('协作方案与已确认分工不符，请另建协作。')
    ref = unit['member']['reference']
    result = {'protocol': 'workdesk.collaboration/1', 'item_id': item['id'], 'plan_version': plan['version'],
              'strategy': record['strategy'], 'unit_key': unit['key'], 'role': unit['title'], 'provider': unit['member']['provider'],
              'connection_id': ref['connection_id'], 'scope': record['scope'], 'write_paths': unit['write_paths'],
              'predecessors': unit['depends'], 'steps': record['steps'],
              'references': [{key: quote[key] for key in ('message_id', 'revision', 'text', 'start', 'end', 'href') if key in quote}
                             for quote in record['quotes']]}
    if unit['key'] in expert_units(record, plan):
        result.update(parallel_expert=True, access_boundary='PRIVATE_WORKING_DIRECTORY_NO_APPROVAL_EXPANSION')
    result['sha256'] = digest(result)
    if unit['key'] == 'draft' and record.get('candidate'):
        return result, record['candidate_baseline']
    return result, record['output_baseline'] if unit['write_paths'] else None


def preserve_output(service, db, item, plan, baseline):
    name, = baseline['paths']
    if output_reserved(db, item['project_id'], name, exclude=item['id']):
        raise ValueError('成果文件已有其他伙伴协作在途。')
    service.workspace_work.check_target_available(db, item['project_id'], name, include_collaboration=False)
    checks = service.work_file_rework_applications
    root = checks.root(db, item)
    if Path(root) != Path(baseline['root']):
        move = service.workspace_chats.locations.collaboration_move(db, item, plan)
        if (not move or Path(move['source']) != Path(baseline['root']) or
                baseline['version'] != digest({key: value for key, value in baseline.items() if key != 'version'})):
            raise ValueError('工作区目录已变化，请重新确认合作交付位置。')
        current = checks.observe(root, baseline['paths'])
        if current['manifest'] != baseline['manifest'] or current['missing'] != baseline['missing']:
            raise ValueError('迁移后的交付文件与原协作写入基线不一致。')
        if (any(move['manifest'].get(path) != version for path, version in current['manifest'].items()) or
                not set(current['missing']) <= set(move.get('missing_files', []))):
            raise ValueError('迁移记录缺少原协作写入范围的准确版本。')
        baseline = current
    checks.preserve(baseline)
    return baseline


def for_item(db, item_id):
    row = db.execute('SELECT data FROM collaboration WHERE kind=? AND id=?', (KIND, 'workspace-collaboration:' + item_id)).fetchone()
    return json.loads(row['data']) if row else None


def expert_units(record, plan):
    """Recognize only the two sibling branches of the exact confirmed plan."""
    if (not record or record.get('parallel_experts') is not True or record['strategy'] != 'host_experts'
            or record['scope'] != 'references' or not plan or plan['max_parallel'] != 2
            or record['plan'] != {key: plan[key] for key in ('id','version')}):
        return {}
    units = {unit['key']: unit for unit in plan['units'] if unit['key'] in EXPERT_KEYS}
    if (units.keys() != EXPERT_KEYS or any(unit['depends'] != ['topic'] or unit['write_paths'] or unit['outputs']
                                          or unit.get('scene_preset') for unit in units.values())
            or len({unit['member']['reference']['connection_id'] for unit in units.values()}) != 2):
        return {}
    return units


def live_expert(service, db, flow, run):
    if (not flow or flow['state'] != 'RUNNING' or not run.get('flow')
            or run['flow']['generation'] != flow['generation']
            or run['plan_id'] != flow['plan']['id'] or run['plan_version'] != flow['plan']['version']
            or not run['cooperative'].get('workspace_collaboration', {}).get('parallel_expert')):
        return False
    attempt = service.store.attempt(run['attempt_id'], db)
    worker = service.workers.get(attempt['id'])
    return bool(worker and worker['thread'].is_alive() and not attempt['stop_requested']
                and attempt['state'] in {'RESERVED','SEND_INTENT','RUNNING','WAITING_INPUT','COMPLETED'})


def parallel_sibling(service, db, flow, units, runs, candidate):
    """Return the exact active sibling eligible to overlap this first dispatch."""
    if candidate not in units or not flow:
        return None
    sibling, = units.keys() - {candidate}
    exact = [run for run in runs if run['plan_id'] == flow['plan']['id'] and run['unit_key'] == sibling]
    if len(exact) != 1 or not live_expert(service, db, flow, exact[0]):
        return None
    return exact[0]


def dispatch_sibling(service, db, item, plan, command, *, reservation=None):
    if not command.get('flow'):
        return None
    flow = service.work_flows.current(db, item['id'])
    if (service.work_flows.reference(flow) != command['flow'] or flow.get('scheduling') != EXPERT_SCHEDULING
            or flow['instance'] != service.instance):
        return None
    units = expert_units(for_item(db, item['id']), plan)
    unit = command.get('unit')
    key = reservation['unit_key'] if reservation else unit.get('key') if isinstance(unit, dict) else None
    return parallel_sibling(service, db, flow, units, service.work_units.rows(db, item['id']), key)


def parallel_issues(issues, sibling):
    """Only benign in-flight evidence from the exact sibling can be deferred."""
    if not sibling:
        return issues
    return [issue for issue in issues if not (issue.get('attempt_id') == sibling['attempt_id'] and issue['code'] in WAITING_ISSUES)]


def expert_workspace(service, task, contract):
    """One empty working directory per native expert task, under snapshot rollback."""
    if (contract.get('scope') != 'references' or contract.get('unit_key') not in EXPERT_KEYS
            or contract.get('write_paths') != [] or task['spec'].get('materials')
            or task['spec'].get('access') != 'workspace'):
        raise ValueError('专家回合的资料或执行范围与已确认分工不符。')
    from .workspace import plain
    root = service.locations.data / 'tasks' / task['id']
    branch = plain(root / 'expert-work', root, missing=True)
    branch.mkdir(exist_ok=False)
    return branch


def record_delivery(service, db, flow):
    collaboration = for_item(db, flow['item_id'])
    if collaboration is None:
        return
    identity = 'collaboration-delivery:' + flow['item_id']
    if db.execute('SELECT 1 FROM collaboration WHERE kind=? AND id=?', (RECEIPT, identity)).fetchone():
        return
    final = next((entry for entry in flow['delivery'] if entry['key'] == 'deliver'), None)
    if final is None:
        raise ValueError('合作任务缺少已确认交付角色的结果。')
    run = service.collaboration.get(db, 'work_unit_run', final['run_id'])
    attempt = service.store.attempt(run['attempt_id'], db)
    origin = collaboration['origin']
    row = {'id': identity, 'work_id': flow['item_id'], 'origin': origin,
           'channel': origin['channel'], 'at': (attempt.get('result') or {}).get('ended_at') or flow['updated'],
           'href': record_href(flow['item_id']), 'attempt_id': attempt['id'],
           'provider':service.store.task(run['task_id'], db)['spec']['provider'],
           'text': '已交付《' + Path(collaboration['output']).name + '》' if collaboration['output'] else '协作已交付：' + collaboration['title']}
    service.collaboration.put(db, RECEIPT, row)


def delivery_receipts(service, db, chat_id):
    rows = (json.loads(row[0]) for row in db.execute("SELECT data FROM collaboration WHERE kind=? AND json_extract(data,'$.origin.chat_id')=?",
                                                    (RECEIPT, chat_id)))
    return [{**{key: row[key] for key in ('id','work_id','channel','at','text')},
             'provider':row.get('provider'), 'attempt_id': row.get('attempt_id'), 'href': record_href(row['work_id'])} for row in rows
            if not service.work_records.display(db, 'item', row['work_id']).get('deleted')]


def _control_label(values):
    names = {
        'project_find':'查询项目','source_find':'查聊天与工作记录','knowledge_find':'查知识页','draft_get':'读取草稿','run_find':'查询运行',
        'plan_history':'查看计划历史','partner_status':'核对伙伴连接','extension_status':'核对组件',
        'app_status':'查看应用版本','credit_status':'核对额度状态','usage_status':'查询用量','storage_status':'核对空间',
        'project_create':'新建项目','chat_create':'新建聊天','chat_organize':'整理聊天','project_organize':'整理项目',
        'chat_continue':'开启续篇','draft_save':'保存草稿','knowledge_create':'新增共享知识','knowledge_edit':'追加共享知识',
        'resource_collect':'收藏或整理资料','resource_trash':'资料移入回收站','resource_restore':'恢复资料',
        'work_stop':'停止指定工作','extension_install':'安装组件','extension_change':'变更组件',
        'partner_install':'安装工作端','partner_update':'变更工作端版本','partner_uninstall':'卸载工作端',
        'connection_change':'变更连接','preset_save':'维护预设','tool_change':'维护工具','backup_create':'备份资料库',
        'restore_request':'恢复资料库','app_update':'更新应用','credit_change':'变更额度','permission_request':'申请权限',
    }
    return ' · '.join([names.get(str(values.get('action')),'核对操作'),
                      *(values[k] for k in ('query','target','title','partner','change','version') if isinstance(values.get(k),str))])


def approvals_for_run(run, *, role=None):
    """Project actionable requests from the already matched native run."""
    pending = run.get('pending_requests')
    if (run.get('state') not in ('WAITING_APPROVAL', 'WAITING_INPUT') or run.get('stop_requested') or
            not isinstance(pending, list) or
            not all(isinstance(run.get(key), str) and run[key] for key in ('id', 'parent_attempt_id', 'partner_id'))):
        return []
    result = []
    contract = run.get('workspace_collaboration') or {}
    for request in pending:
        if (not isinstance(request, dict) or request.get('kind') != 'approval' or request.get('sensitive')
                or request.get('input_type') == 'password' or not isinstance(request.get('id'), str) or not request['id']):
            continue
        details = request.get('details')
        details = details if isinstance(details, dict) else {}
        tool = details.get('toolCall')
        tool = tool if isinstance(tool, dict) else {}
        command = details.get('command') or details.get('commandLine')
        if isinstance(command, list) and all(isinstance(part, str) for part in command):
            command = json.dumps(command, ensure_ascii=False)
        operation = command or tool.get('title') or tool.get('name') or details.get('tool_name') or details.get('toolName')
        reason = details.get('reason')
        reason = reason.strip() if isinstance(reason, str) else ''
        raw_input = tool.get('rawInput')
        tool_name = tool.get('name') or (raw_input.get('tool_name') if isinstance(raw_input, dict) else None)
        if contract and tool_name in ('workdesk_collaboration_role', 'mcp_workdesk_collaboration_workdesk_collaboration_role',
                                      'workdesk_collaboration__workdesk_collaboration_role'):
            operation = '读取本任务分工和交接材料'
        if not operation:
            method = request.get('message')
            if method == 'item/fileChange/requestApproval':
                operation = '修改文件'
            elif method == 'item/permissions/requestApproval':
                operation = '请求额外权限'
        locations = tool.get('locations')
        paths = [value.get('path') for value in locations if isinstance(value, dict)] if isinstance(locations, list) else []
        target = next((value for value in [*paths, details.get('path'), details.get('filePath'), details.get('cwd')]
                       if isinstance(value, str) and value.strip()), None)
        native_options = request.get('options')
        can_allow = contract.get('parallel_expert') is not True
        if request.get('message') == 'session/request_permission':
            can_allow = can_allow and isinstance(native_options, list) and any(isinstance(option, dict) and option.get('kind') == 'allow_once'
                                          for option in native_options)
        extra = {}
        if reason:
            extra['reason'] = reason[:800]
        if ((isinstance(operation, str) and len(operation) > 240) or len(target or '') > 512
                or len(reason) > 800 or request.get('message') == 'item/permissions/requestApproval'):
            extra['requires_details'] = True
        if run['partner_id'] == 'codex':
            if request.get('message') == 'mcpServer/elicitation/request':
                meta = details.get('_meta') or {}
                values = meta.get('tool_params') or {}
                if meta.get('tool_name')=='workdesk_github' and details.get('serverName')=='workdesk_github':
                    operation = '读取 GitHub 公开仓库'
                    can_allow = can_allow and run.get('github_mcp') is True
                    target = None
                    extra['reason'] = '只读请求 · '+json.dumps(values,ensure_ascii=False)[:600]
                    if len(json.dumps(values,ensure_ascii=False))>600:
                        extra['requires_details'] = True
                else:
                    operation = {'workdesk_inspect':'查询 Workdesk 记录','workdesk_request':'提交 Workdesk 提议'}.get(meta.get('tool_name'))
                    can_allow = can_allow and bool(operation) and run.get('control_mcp') is True
                    description = _control_label(values)
                    target = None
                    extra['reason'] = description[:620]+'。实际变更仍需在原对话确认。'
                    if values.get('content') or len(description)>620:
                        extra['requires_details'] = True
            if request.get('message') == 'item/permissions/requestApproval':
                extra['turn_permissions'] = True
            choices = details.get('availableDecisions')
            if isinstance(choices, list) and choices:
                can_allow = can_allow and 'accept' in choices
                if 'decline' not in choices:
                    if 'cancel' in choices:
                        extra['cancel_on_deny'] = True
                    else:
                        extra['can_deny'] = False
        result.append({
            **extra, 'run_id': run['id'], 'attempt_id': run['parent_attempt_id'], 'request_id': request['id'],
            'provider': run['partner_id'], 'role': role,
            'operation': operation[:240] if isinstance(operation, str) and operation.strip() else None,
            'target': target[:512] if target else None, 'can_allow': can_allow,
        })
    return result


def collaboration_approvals(service, db, item, flow):
    if (not flow or flow['state'] != 'RUNNING' or flow.get('instance') != service.instance or
            flow['plan'] != item['plan'] or not db.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='core_partner_objects'").fetchone()):
        return []
    result = []
    for unit in service.work_units.rows(db, item['item_id']):
        expected = unit.get('cooperative', {}).get('workspace_collaboration')
        if not expected or (unit.get('flow') or {}).get('generation') != flow['generation']:
            continue
        attempt = service.store.attempt(unit['attempt_id'], db)
        if attempt['state'] not in ACTIVE or attempt['state'] == 'STOP_REQUESTED' or attempt.get('stop_requested'):
            continue
        matches = db.execute("""SELECT r.data FROM core_partner_objects r JOIN tasks t ON t.id=?
            WHERE r.kind='run' AND json_extract(r.data,'$.parent_task_id')=t.id
              AND json_extract(r.data,'$.parent_attempt_id')=?
              AND json_extract(r.data,'$.parent_spec_hash')=t.spec_hash""", (unit['task_id'], unit['attempt_id'])).fetchall()
        if len(matches) != 1:
            continue
        run = json.loads(matches[0][0])
        if (run.get('workspace_collaboration') == expected and run.get('partner_id') == expected['provider'] and
                run.get('connection_id') == expected['connection_id']):
            result.extend(approvals_for_run(run, role=expected['role']))
    return result


def pause_detail(db, item, flow):
    reason = flow.get('reason')
    if item.get('repair_missing') and reason and '已使用一次自动检查返工' in reason:
        return '补交后文件仍缺失或为空。请查看本轮回复，或换伙伴接续。'
    if not reason or '远端结果未知' not in reason or not db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='core_partner_events'").fetchone():
        return reason
    # A native cancellation explains the interruption. The remote-result
    # blocker still applies, so never turn this display hint into a retry.
    cancelled = db.execute("""SELECT 1 FROM collaboration u
        JOIN tasks t ON t.id=json_extract(u.data,'$.task_id')
        CROSS JOIN core_partner_objects r ON r.kind='run' AND json_valid(r.data) AND json_extract(r.data,'$.parent_task_id')=t.id
          AND json_extract(r.data,'$.parent_spec_hash')=t.spec_hash
          AND json_extract(r.data,'$.parent_attempt_id')=json_extract(u.data,'$.attempt_id')
        JOIN core_partner_events e ON e.run_id=r.id
        WHERE u.kind='work_unit_run' AND json_extract(u.data,'$.item_id')=?
          AND json_extract(u.data,'$.flow.generation')=?
          AND json_extract(e.data,'$.type')='stopped'
          AND json_extract(e.data,'$.native.stopReason')='cancelled'
          AND json_extract(e.data,'$.native._meta.cancellationCategory')='PermissionRejected'
        LIMIT 1""", (item['item_id'], flow.get('generation'))).fetchone()
    return '操作未获批准，工作端取消了本轮。' + reason + '，请先核对执行记录。' if cancelled else reason


def partner_turns(service, db, item, *, full_answers=False):
    """Project only this plan's exact, visible partner turns, in reply order."""
    from .result_records import delivered_answer

    turns = []
    for run in service.work_units.rows(db, item['item_id']):
        if (run['plan_id'], run['plan_version']) != (item['plan']['id'], item['plan']['version']):
            continue
        if service.work_records.display(db, 'task', run['task_id']).get('deleted'):
            continue
        attempt, task, result, exact = service.work_units.recorded_attempt(db, run)
        if not exact:
            continue
        answer = delivered_answer(db, attempt) if attempt['state'] == 'COMPLETED' else ''
        turn = {'id': run['id'], 'attempt_id': attempt['id'], 'step': run['unit_key'],
                'provider': task['spec']['provider'], 'at': result.get('ended_at') or run['created'],
                'state': attempt['state'], 'answer': answer if full_answers else answer[:3200], 'truncated': not full_answers and len(answer) > 3200}
        if attempt['state'] in ACTIVE | UNKNOWN:
            identity = {'task_id': task['id'], 'partner_id': task['spec']['provider']}
            native, approvals = service.workspace_work.observed_run(db, identity, attempt)
            if native:
                turn['partner_run_id'] = native['id']
            if not approvals:
                turn['progress'] = service.workspace_work.progress(native, attempt, run['created'])
        elif result.get('partner_run_id'):
            turn['partner_run_id'] = result['partner_run_id']
        if run['unit_key'] in ('draft', 'deliver'):
            file = item.get('candidate' if run['unit_key'] == 'draft' else 'output')
            artifact = service.work_artifacts.current(db, run['id']) if file else None
            if artifact and artifact['snapshot']['check_status'] != 'FAIL':
                entry = artifact['snapshot']['manifest'].get(file)
                if entry:
                    turn.update(file=file, sha256=entry['sha256'])
                    summary = outcome(answer, has_files=True, report=result.get('delivery_report'))
                    if summary:
                        turn['outcome'] = summary
        turns.append(turn)
    return sorted(turns, key=lambda turn: turn['at'])


def catalog_records(service, db, chat_id, channel=None, *, full_answers=False, anchors_only=False):
    rows = db.execute("""SELECT c.data, w.goal, w.state, json_extract(v.snapshot, '$.goal') AS original_goal
        FROM collaboration c JOIN work_items w ON w.id=json_extract(c.data,'$.item_id')
        LEFT JOIN work_item_versions v ON v.item_id=w.id AND v.revision=1
        WHERE c.kind=? AND json_extract(c.data,'$.origin.chat_id')=?
        AND (? IS NULL OR json_extract(c.data,'$.origin.channel')=?)
        ORDER BY json_extract(c.data,'$.created'), c.id""", (KIND, chat_id, channel, channel))
    result = []
    for row in rows:
        item = json.loads(row['data'])
        identity = item['item_id']
        if service.work_records.display(db, 'item', identity).get('deleted'):
            continue
        flow = service.work_flows.current(db, identity) or {}
        state = row['state'] if row['state'] in ('ACCEPTED', 'CANCELLED') else flow.get('state') or row['state']
        if anchors_only:
            result.append({'id':identity,'state':state,'created':item['created']})
            continue
        approvals = collaboration_approvals(service, db, item, flow) if state == 'RUNNING' else []
        reason = pause_detail(db, item, flow) if state == 'PAUSED' else flow.get('reason')
        handoff = None
        waiting = state == 'RUNNING' and bool(flow.get('quota_wait'))
        if waiting:
            reason = flow['quota_wait']['message']
        if (state == 'PAUSED' or waiting) and row['state'] == 'OPEN':
            current = service.work_items.item(db, identity)
            from .workspace_team_handoff import successor
            runtime_state = service.work_runtime.state(db, current)
            if (flow['plan'] == item['plan'] and flow['item_revision'] == current['revision']
                    and runtime_state == 'IDLE' and not successor(db, identity)):
                handoff = flow['revision']
            elif runtime_state == 'NEEDS_RECONCILIATION':
                reason = (reason or '协作暂停') + '。远端是否结束仍待核对，请在任务详情查看执行记录。'
        transfer = db.execute("SELECT data FROM collaboration WHERE kind='workspace_quota_handoff' AND id=?", ('quota-handoff:'+str(flow.get('revision')),)).fetchone() if item.get('quota_handoff') else None
        if transfer:
            transfer = json.loads(transfer[0])
            if transfer['state']=='blocked':
                reason='额度接续未派发。'+transfer['reason']
            elif transfer['state']=='sent':
                reason='额度接续已派发，原协作记录已保留。'
                handoff=None
            else:
                reason='伙伴额度已用尽，正在核对接手条件。'
                handoff=None
        turns = partner_turns(service, db, item, full_answers=full_answers)
        alternate = None
        if handoff and item['strategy']=='pair':
            last_provider=turns[-1]['provider'] if turns else item['bindings'][0]['provider']
            if waiting and turns:
                # The waiting unit may belong to a different person than the
                # last completed turn. Never infer the blocked connection then.
                last_provider=None
            other=next((r for r in item['bindings'] if r['provider']!=last_provider),None)
            if other and last_provider:
                ref=other['member']
                alternate={'id':ref['connection_id'],'revision':ref['connection_revision']}
        result.append({'id': identity, 'title': item['title'], 'strategy': item['strategy'],
                       'origin': item['origin'], 'created': item['created'], 'state': 'WAITING_APPROVAL' if approvals else state,
                       'quota_wait': bool(flow.get('quota_wait')), 'approvals': approvals, 'reason': None if approvals else reason,
                       **({'memory_policy_version': item.get('memory_policy_version'),
                           'restricted': bool(item.get('memory_privacy'))} if full_answers else {}),
                       'requirement': row['original_goal'] or row['goal'], 'turns': turns, 'alternate_connection': alternate,
                       'output': item.get('output'), 'candidate': item.get('candidate'),
                       'handoff_revision': handoff,
                       'participants': [binding['provider'] for binding in item['bindings']],
                       'href': record_href(identity)})
    return result


def view(service, chat_id=None, channel=None):
    with service.store.read() as db:
        result = {'extension': extension_entry(service, db), 'records': []}
        if chat_id is None:
            return result
        room = service.workspace_chats.room(db, chat_id, channel or 'group')
        result['records'] = list(reversed(catalog_records(service, db, chat_id, room['location']['channel'])[-20:]))
        return result
