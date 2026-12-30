"""Task persistence adapter for the Go-owned official partner run.

This module observes one exact native run. It never opens credentials, starts
an Agent, executes a tool or retries an ambiguous dispatch.
"""
from copy import deepcopy
import json
from pathlib import Path
import time

from .store import ACTIVE, UNKNOWN
from .partners.native_features import feature


def native_continuation(binding, *, automatic=False, access=None):
    value = feature(binding, 'resume', 'workspace' if access == 'inherit' else access)
    return bool(value.get('method') and (not automatic or value.get('automatic') is True))


def resume_reference(task, prior, *, access=None):
    """Require the prior turn's original result, not a provisional session ID."""
    if not native_continuation(task['spec'].get('partner_connection') or {}, access=access or task['spec'].get('access', 'workspace')):
        raise ValueError('此工作端版本的准确原生会话续跑尚未核实；原会话保留。')
    return completed_reference(task, prior)


def completed_reference(task, prior):
    result = prior.get('result') or {}
    receipt = result.get('native_result') or {}
    run_id, session_id = result.get('partner_run_id'), prior.get('session_id')
    if (prior.get('task_id') != task['id'] or prior.get('state') != 'COMPLETED' or prior.get('stop_requested')
            or result.get('state') != 'COMPLETED' or result.get('known_tools_exited') is not True
            or (result.get('owned_job') or {}).get('active_processes') != 0
            or result.get('stop_requested') is True or not run_id or not session_id
            or receipt.get('type') != 'result' or receipt.get('receipt_unknown') is True
            or receipt.get('completion_scope') != 'OFFICIAL_NATIVE_TURN'
            or (receipt.get('run_id'), receipt.get('session_id'), receipt.get('partner_id'))
               != (run_id, session_id, task['spec']['provider'])):
        raise ValueError('原回合没有已完成的原生会话及退出证据，未重新派发。')
    return {'resume_session': session_id, 'resume_run_id': run_id, 'resume_attempt_id': prior['id']}


def model_recovery(db, task, prior):
    """Identify a model preflight rejection before the first native turn."""
    import json
    if (not prior or prior.get('state') != 'FAILED' or prior.get('stop_requested') or not selected(task)
            or task['spec'].get('interaction') == 'chat' or task['spec'].get('work_mode') != 'independent'):
        return None
    result = prior.get('result') or {}
    rid = result.get('partner_run_id')
    if (not rid or result.get('state') != 'FAILED' or result.get('known_tools_exited') is not True
            or (result.get('owned_job') or {}).get('active_processes') != 0 or result.get('actual_model')
            or result.get('stop_requested') or result.get('native_result')):
        return None
    row = db.execute("SELECT data FROM core_partner_objects WHERE kind='run' AND id=?", (rid,)).fetchone()
    if not row:
        return None
    run = json.loads(row[0])
    if (run.get('mode') != 'run' or run.get('state') != 'FAILED' or run.get('partner_id') != task['spec']['provider']
            or run.get('parent_task_id') != task['id'] or run.get('parent_attempt_id') != prior['id']
            or run.get('session_id') != prior.get('session_id') or run.get('local_exit_confirmed') is not True
            or any(run.get(k) for k in ('stop_requested','result','reported_model','usage','turn_id'))):
        return None
    reference = {'prior_attempt_id':prior['id'],'prior_run_id':rid,'prior_session_id':prior['session_id']}
    if run.get('model_preflight_rejected') is True:
        return reference
    if run.get('partner_id') != 'codex':
        return None
    legacy_error = 'No models are available. Set `model` explicitly or check your model catalog configuration.'
    if run.get('error') != legacy_error:
        return None
    found = False
    # The old worker recorded a generated session ID even before thread/start.
    # Require its exact initialization-only transcript, including the rejection.
    for row in db.execute('SELECT data FROM core_partner_events WHERE run_id=? ORDER BY seq', (rid,)):
        event = json.loads(row[0])
        kind = event.get('kind')
        if event.get('type') == 'error':
            if (found or event.get('receipt_unknown') is not False
                    or event.get('error_class') != 'NativeRejected' or event.get('error') != legacy_error):
                return None
            found = True
        elif not (event.get('type') == 'ready' or kind in ('native_process_started','native_permission_configured','native_diagnostic')
                  or kind == 'native_event' and (event.get('native') or {}).get('method') in ('remoteControl/status/changed','account/updated')):
            return None
    return reference if found else None


def is_binding(value):
    return isinstance(value, dict) and value.get('execution') == 'partner_native'


def selected(task):
    return task['spec'].get('execution') == 'partner_native'


def descriptor(binding):
    from .partners.providers import catalog
    data,_=catalog()
    partner = next((p for p in data['partners'] if p['id'] == binding.get('partner_id', binding.get('provider'))), None)
    if not partner:
        raise ValueError('所选伙伴未登记，未启动。')
    from .native_permissions import catalog as permissions
    return {'provider': partner['id'], 'name': partner['name'], 'harness': partner['name'] + ' 官方工作端',
            'execution': 'partner_native', 'native_resume': native_continuation(binding), 'context_resume': False,
            'native_tools': True, 'origin': 'MODEL_VENDOR_OFFICIAL', 'agent_loop': 'VENDOR_RUNTIME',
            'third_party_client': False, 'configuration': 'FROZEN_PARTNER_CONNECTION',
            'scope': 'INDEPENDENT_WORK', 'access_modes': binding.get('permission_modes') or permissions(partner['id']),
            'native_controls': [], 'connection_id': binding['id'], 'connection_revision': binding['revision'],
            'release_id': binding.get('release_id'), 'route': binding.get('route'),
            'api_provider': binding.get('api_provider'), 'account_id': binding.get('account_id')}


def model_selection(binding):
    return {'source': 'FROZEN_PARTNER_CONNECTION', 'provider': binding['provider'],
            'tier': binding.get('tier','standard'),
            'model': binding.get('model', ''), 'effort': binding.get('effort','default'), 'connection_id': binding['id'],
            'connection_revision': binding['revision'], 'route': binding.get('route'),
            'api_provider': binding.get('api_provider'), 'account_id': binding.get('account_id'),
            'secret_version': binding.get('secret_version'), 'release_id': binding.get('release_id')}


def prompt_for(task, note='', resume=False, handoff=False, *, baseline=None):
    from .scene_runtime import prompt, skills
    text = prompt(task, note if resume or handoff else task['spec']['goal'], resume, mcp_label='本次选用的 MCP')
    material = task['spec'].get('materials') or {}
    if material:
        text += '\n\n本次已选择的项目材料（由官方工作端的文件工具读取）：\n' + '\n'.join(material)
    references = skills(task)
    if references:
        text += '\n\n本次选用的技能文档，请用官方文件工具读取并按文档处理；这些路径未另作原生技能注册：\n'
        text += '\n'.join(item['name'] + ': ' + item['path'] for item in references)
    spec = task['spec']
    baseline = baseline or {}
    enabled = baseline.get('computer_mcp', bool(spec.get('computer_window'))
                           and 'http' in feature(spec.get('partner_connection') or {},'mcp',spec.get('access')).get('transports',()))
    window_selected = (baseline.get('computer_window', spec.get('computer_window')) is not None or
                       spec.get('access')=='computer_only' or (spec.get('scene_snapshot') or {}).get('scene')=='computer')
    if enabled and window_selected and spec.get('work_mode') == 'independent' and spec.get('interaction') != 'chat' and not spec.get('plan_only'):
        text += '\n\n当用户任务需要查看或操作真实应用窗口时，调用本回合 workdesk_computer。desktop.select 请用户选窗；直接 desktop.inspect 也会在需要时等待用户选窗。根据检查回执查看图像、读取选区、填写或点击。每项操作由用户确认，以回执核实结果。普通任务无需调用此工具。'
    return text


def checked_scene_mcp(task, workdir):
    from .capabilities import mcp_config
    from .scene_runtime import selected
    scene = selected(task) or {}
    servers = scene.get('mcp', [])
    access = task['spec'].get('access') or 'workspace'
    supported = feature(task['spec'].get('partner_connection') or {}, 'mcp', 'workspace' if access == 'inherit' else access)
    if access == 'computer_only' and (servers or any(bundle.get('skills') for bundle in scene.get('bundles', []))):
        raise ValueError('仅操作选定窗口不能加载其他场景工具或项目技能文件。')
    if servers and not supported.get('transports'):
        raise ValueError('此场景使用 MCP；当前工作端版本、连接或权限尚未接入每任务 MCP。')
    for server in servers:
        config = mcp_config(server['config'])
        if config['transport'] not in supported.get('transports', ()):
            raise ValueError('当前工作端未核实这种每任务 MCP 传输方式。')
        if (supported.get('stdio_cwd') == 'project' and config['transport'] == 'stdio'
                and Path(config['cwd']).resolve() != Path(workdir).resolve()):
            raise ValueError('当前工作端的本机 MCP 须使用本次项目目录；不同目录未发送。')
    return servers


def _validate_run(run, task, attempt, binding, run_id=None):
    if not isinstance(run, dict) or not isinstance(run.get('id'), str) or not run['id']:
        raise ValueError('核心未返回准确伙伴运行身份；保留待核对。')
    expected = {'parent_task_id': task['id'], 'parent_attempt_id': attempt['id'],
                'parent_spec_hash': task['spec_hash'], 'connection_id': binding['id'],
                'connection_revision': binding['revision'],
                'partner_id': task['spec']['provider'], 'account_id': binding.get('account_id')}
    if run_id is not None:
        expected['id'] = run_id
    if binding.get('secret_version') is not None:
        expected['secret_version'] = binding['secret_version']
    previous = (attempt.get('baseline') or {}).get('partner_resume', {})
    if previous:
        expected.update(previous)
        if run.get('session_id') and run['session_id'] != previous.get('resume_session'):
            raise ValueError('伙伴工作端回执中的会话与准确续跑身份不同，保留待核对，不重发。')
    for key, value in expected.items():
        if value is None or str(run.get(key)) != str(value):
            raise ValueError('伙伴运行与原任务、尝试或准确连接不一致：' + key)
    snapshot = run.get('connection_snapshot') or {}
    if snapshot.get('route') != binding.get('route'):
        raise ValueError('伙伴运行的账号／API路线与原连接不一致。')
    for key in ('id','revision','account_id','release_id'):
        if binding.get(key) is not None and str(snapshot.get(key))!=str(binding[key]):
            raise ValueError('伙伴运行冻结的连接已变化：'+key)
    if binding.get('route')=='account' and binding.get('saved_model') is not None:
        if (snapshot.get('model') or 'official-default')!=binding['model']:
            raise ValueError('伙伴运行冻结的官方账号型号与本回合选择不符。')
    if binding.get('route')=='api':
        api=snapshot.get('api_provider') or snapshot.get('driver_provider') or 'deepseek'
        if api!=binding.get('api_provider') or snapshot.get('model')!=binding.get('model'):
            raise ValueError('伙伴运行的实际 API 厂商或模型与原选择不一致。')
    return run


def _idle_failure_events(db, run, attempt):
    """After _validate_run, require a single run and no host tool receipts."""
    if (run.get('state') != 'FAILED'
            or not db.execute("SELECT 1 FROM sqlite_master WHERE name='core_partner_events'").fetchone()):
        return None
    # A sibling run or an independently saved client tool action also prevents replay.
    related = db.execute("""SELECT id,kind FROM core_partner_objects
        WHERE (kind='run' AND json_extract(data,'$.parent_attempt_id')=?)
           OR (kind='task_document_request' AND json_extract(data,'$.attempt_id')=?)""",
        (attempt['id'], attempt['id'])).fetchall()
    if [tuple(row) for row in related] != [(run['id'], 'run')]:
        return None
    if db.execute("""SELECT 1 FROM requests WHERE attempt_id=?
            UNION ALL SELECT 1 FROM native_requests WHERE attempt_id=?
            UNION ALL SELECT 1 FROM approvals WHERE attempt_id=? LIMIT 1""",
            (attempt['id'],) * 3).fetchone():
        return None
    if (db.execute("SELECT 1 FROM sqlite_master WHERE name='core_tool_jobs'").fetchone()
            and db.execute("SELECT 1 FROM core_tool_jobs WHERE json_extract(data,'$.attempt_id')=? LIMIT 1",
                           (attempt['id'],)).fetchone()):
        return None
    rows = db.execute('SELECT data FROM core_partner_events WHERE run_id=? ORDER BY seq', (run['id'],))
    return (json.loads(row[0]) for row in rows)


def _verified_subscription_rejection(db, run, task, attempt):
    from .partners.kimi_rejection import rejected_model
    if run.get('partner_id') != 'kimi':
        return None
    model = rejected_model(run, _idle_failure_events(db, run, attempt) or ())
    if not model:
        return None
    return {'kind': 'MODEL_SUBSCRIPTION_REJECTED', 'run_id': run['id'], 'session_id': run['session_id'],
            'model': model, 'provider': 'kimi', 'task_id': task['id'], 'attempt_id': attempt['id'],
            'message': f'Kimi 官方工作端已拒绝使用 {model}，当前订阅未包含此型号。'}


def _exited_failed_run(db, task, attempt):
    provider = task['spec'].get('provider')
    if (not selected(task) or not attempt
            or attempt.get('state') != 'FAILED' or attempt.get('stop_requested')
            or attempt.get('task_id') != task['id']):
        return None
    result = attempt.get('result') or {}
    rid = result.get('partner_run_id')
    if (not rid or result.get('state') != 'FAILED' or result.get('stop_requested') or result.get('native_result')
            or result.get('actual_model') or result.get('answer') or result.get('known_tools_exited') is not True
            or (result.get('task_id'), result.get('attempt_id'), result.get('session_id'),
                result.get('partner_id'), result.get('specification_sha256')) !=
               (task['id'], attempt['id'], attempt.get('session_id'), provider, task['spec_hash'])
            or (result.get('owned_job') or {}).get('active_processes') != 0
            or not db.execute("SELECT 1 FROM sqlite_master WHERE name='core_partner_objects'").fetchone()):
        return None
    row = db.execute("SELECT data FROM core_partner_objects WHERE kind='run' AND id=?", (rid,)).fetchone()
    if not row:
        return None
    run = json.loads(row[0])
    try:
        _validate_run(run, task, attempt, task['spec']['partner_connection'], rid)
    except (KeyError, ValueError, TypeError):
        return None
    if not attempt.get('session_id') or attempt['session_id'] != run.get('session_id'):
        return None
    return run


def subscription_rejection(db, task, attempt):
    """Recheck a saved failure from its exact original run without changing it."""
    run = _exited_failed_run(db, task, attempt) if task['spec'].get('provider') == 'kimi' else None
    if not run:
        return None
    return _verified_subscription_rejection(db, run, task, attempt)


def tracking_closed(db, task, attempt):
    """Only the explicit local disposition ends chat tracking. Remote billing stays unknown."""
    result = attempt.get('result') or {}
    rid = result.get('partner_run_id')
    if (not rid or task['state'] != 'STOPPED_RUNTIME' or attempt['state'] != 'STOPPED_RUNTIME'
            or result.get('state') != 'STOPPED_RUNTIME' or result.get('known_tools_exited') is not True
            or result.get('remote_model_state') != 'UNKNOWN' or result.get('answer')
            or result.get('attempt_id') != attempt['id'] or result.get('task_id') != task['id']
            or result.get('owner') != attempt['owner'] or result.get('specification_sha256') != task['spec_hash']
            or (result.get('owned_job') or {}).get('active_processes') != 0):
        return False
    row = db.execute("SELECT data FROM core_partner_objects WHERE kind='run' AND id=?", (rid,)).fetchone()
    if not row:
        return False
    try:
        run = json.loads(row[0])
        _validate_run(run, task, attempt, task['spec']['partner_connection'], rid)
        return (run.get('state') == 'STOPPED_RUNTIME' and run.get('explicit_local_tracking_closed') is True
                and run.get('result_acceptance') == 'NOT_INFERRED' and run.get('local_exit_confirmed') is True
                and not run.get('pending_requests') and not run.get('unresolved_requests')
                and run.get('session_id') == result.get('session_id'))
    except (KeyError, ValueError, TypeError):
        return False


def account_preflight_failure(db, task, attempt):
    """Recheck legacy failures without rewriting attempts or authorizing a retry."""
    if task['spec'].get('provider') == 'codex' and (task['spec'].get('cooperative') or {}).get('room_reading'):
        rejected = '当前工作端仍有外部工具或目录未核全，未启动只读回合。'
        if _codex_preflight(db,task,attempt,(rejected,),('coordination_readonly',),'NativeRejected'):
            return '此前只读工具清单未获确认，原工作端已退出，未发送模型请求。'
        return None
    if task['spec'].get('provider') != 'deepseek':
        return None
    run = _exited_failed_run(db, task, attempt)
    if run:
        from .partners.deepseek_preflight import before_initialize
        return before_initialize(run, _idle_failure_events(db, run, attempt) or ())


def codex_workspace_preflight_failed(db, task, attempt):
    """Require the exact pre-turn rejection and an initialization-only transcript."""
    from .partners.permissions import CODEX_WORKSPACE_REJECTION
    legacy_error = '所选权限需要工作区写入，Codex 此次只确认了只读权限。请核对原生沙箱设置；未发送模型请求。'
    return _codex_preflight(db, task, attempt, (legacy_error,CODEX_WORKSPACE_REJECTION), ('workspace','auto'), 'ValueError')


def _codex_preflight(db, task, attempt, errors, access, error_class):
    if task['spec'].get('provider') != 'codex':
        return False
    run = _exited_failed_run(db, task, attempt)
    if (not run or run.get('mode') != 'run' or run.get('state') != 'FAILED'
            or run.get('error') not in errors
            or (run.get('resolved_permission') or {}).get('value') not in access
            or any(run.get(k) for k in ('stop_requested', 'result', 'reported_model', 'usage', 'turn_id', 'remote_state'))
            or attempt.get('turn_id')):
        return False
    linked = db.execute("""SELECT id,kind FROM core_partner_objects
        WHERE (kind='run' AND json_extract(data,'$.parent_attempt_id')=?)
           OR (kind='task_document_request' AND json_extract(data,'$.attempt_id')=?)""",
        (attempt['id'], attempt['id'])).fetchall()
    if [tuple(row) for row in linked] != [(run['id'], 'run')] or db.execute("""SELECT 1 FROM requests WHERE attempt_id=?
            UNION ALL SELECT 1 FROM native_requests WHERE attempt_id=?
            UNION ALL SELECT 1 FROM approvals WHERE attempt_id=? LIMIT 1""", (attempt['id'],) * 3).fetchone():
        return False
    if (db.execute("SELECT 1 FROM sqlite_master WHERE name='core_tool_jobs'").fetchone()
            and db.execute("SELECT 1 FROM core_tool_jobs WHERE json_extract(data,'$.attempt_id')=? LIMIT 1",
                           (attempt['id'],)).fetchone()):
        return False
    found = False
    for raw, in db.execute('SELECT data FROM core_partner_events WHERE run_id=? ORDER BY seq', (run['id'],)):
        event = json.loads(raw)
        if (event.get('run_id'), event.get('session_id'), event.get('partner_id')) != (run['id'], run['session_id'], 'codex'):
            return False
        if event.get('type') == 'error':
            if (found or event.get('receipt_unknown') is not False or event.get('error_class') != error_class
                    or event.get('error') != run['error']):
                return False
            found = True
        elif event.get('type') == 'ready' or event.get('kind') in ('native_process_started', 'native_permission_configured', 'native_diagnostic'):
            continue
        elif event.get('kind') != 'native_event' or (event.get('native') or {}).get('method') not in (
                'remoteControl/status/changed', 'account/updated', 'thread/started', 'mcpServer/startupStatus/updated'):
            return False
    return found


def normalize(run, task, attempt, *, stop_requested=False, db=None):
    binding = task['spec']['partner_connection']
    _validate_run(run, task, attempt, binding)
    state = run.get('state')
    exited = run.get('local_exit_confirmed') is True
    result = run.get('result') or {}
    receipt = (result.get('type') == 'result' and result.get('completion_scope') == 'OFFICIAL_NATIVE_TURN'
               and result.get('receipt_unknown') is not True
               and bool(run.get('session_id'))
               and all(result.get(k) == run.get('id' if k == 'run_id' else k)
                       for k in ('run_id', 'partner_id', 'session_id')))
    stopped = stop_requested or run.get('stop_requested') is True
    if state == 'COMPLETED':
        normalized = 'STOPPED_RUNTIME' if stopped and exited else 'COMPLETED' if receipt and exited else 'SEND_UNKNOWN'
    elif state in {'FAILED', 'FAILED_NO_SEND', 'CANCELLED', 'STOPPED_RUNTIME'}:
        normalized = state if exited or state == 'FAILED_NO_SEND' else 'STOP_UNKNOWN' if stopped else 'SEND_UNKNOWN'
    elif state in UNKNOWN:
        normalized = state
    else:
        normalized = 'STOP_UNKNOWN' if stopped else 'SEND_UNKNOWN'
    answer = result.get('text', result.get('output', ''))
    if not isinstance(answer, str):
        answer = ''
    if db is not None and normalized == 'COMPLETED' and not answer.strip():
        # An image-only response is a usable reply. Keep the original native result intact.
        from .generated_images import generated
        if next(generated(db, run), None):
            answer = '已生成图片。'
    remote=run.get('remote_state','NOT_SENT' if state=='FAILED_NO_SEND' else 'UNKNOWN')
    rejection = (_verified_subscription_rejection(db, run, task, attempt)
                 if db is not None and not stopped and normalized == 'FAILED' else None)
    if rejection:
        remote = 'failed'
    if db is not None and run['partner_id'] == 'deepseek' and normalized == 'FAILED' and not stopped:
        from .partners.deepseek_preflight import before_initialize
        if before_initialize(run, _idle_failure_events(db, run, attempt) or ()):
            remote = 'NOT_SENT'
    if normalized=='COMPLETED':remote='completed'
    return {'state': normalized, 'answer': answer, 'task_id': task['id'], 'attempt_id': attempt['id'],
            'owner': attempt['owner'], 'execution': 'partner_native', 'protocol': 'GO_OWNED_OFFICIAL_PARTNER',
            'partner_run_id': run['id'], 'partner_id': run['partner_id'], 'session_id': run.get('session_id'),
            **({'has_subagents': True} if run.get('has_subagents') is True else {}),
            'known_tools_exited': exited or state == 'FAILED_NO_SEND',
            'owned_job': {'active_processes': 0, 'source': 'CORE_OWNED_PARTNER_EXIT'} if exited or state == 'FAILED_NO_SEND' else None,
            'remote_model_state': remote, 'native_remote_state':run.get('remote_state'),
            'connection_snapshot': deepcopy(run.get('connection_snapshot')),
            'native_result': deepcopy(result), 'actual_model': run.get('reported_model'),
            **({'subscription_rejection':rejection} if rejection else {}),
            'requested_model': binding.get('model'), 'selected_model': run.get('resolved_model'),
            'errors': [{'message': run['error']}] if run.get('error') else [],
            'usage_source': 'CORE_PARTNER_REQUEST_RECEIPTS', 'usage_mirrored': False,
            'stop_requested': stopped, 'ended_at': time.time(), 'specification_sha256':task['spec_hash']}


def _start_command(task, attempt):
    # Same identity as taskPartnerCommandID("start", task, attempt) in the core.
    from hashlib import sha256
    raw = sha256(f"partner-task:start:{task['id']}:{attempt['id']}".encode()).hexdigest()
    return f'{raw[:8]}-{raw[8:12]}-4{raw[13:16]}-a{raw[17:20]}-{raw[20:32]}'


def queued_cancellation(db, task, attempt):
    """Prove an old queue-only cancellation from the two immutable command receipts.

    The core only returns CANCELLED to partner.stop before process admission.
    A cancelled status, absence of a PID or elapsed time alone proves nothing.
    """
    result = attempt.get('result') or {}
    rid = result.get('partner_run_id')
    if (not selected(task) or task['state'] != attempt['state'] or attempt['state'] not in UNKNOWN
            or attempt['task_id'] != task['id'] or attempt.get('turn_id') or attempt.get('pid')
            or not rid or result.get('execution') != 'partner_native'
            or result.get('state') != attempt['state'] or result.get('known_tools_exited') is not False
            or any(result.get(k) for k in ('session_id', 'answer', 'manual_close', 'attachments', 'owned_job', 'native_result'))
            or result.get('native_remote_state') not in (None, 'NOT_SENT')
            or not result.get('implementation_revision')
            or result.get('remote_model_state') != 'UNKNOWN'
            or any(result.get(k) != v for k, v in (
                ('owner', attempt['owner']), ('task_id', task['id']), ('attempt_id', attempt['id'])))):
        return None
    if db.execute("SELECT count(*) FROM sqlite_master WHERE type='table' AND name IN "
                  "('core_partner_objects','core_partner_events')").fetchone()[0] != 2:
        return None
    matches = db.execute("""SELECT id,data FROM core_partner_objects WHERE kind='run'
        AND (id=? OR json_extract(data,'$.parent_attempt_id')=?) LIMIT 2""", (rid,attempt['id'])).fetchall()
    if len(matches) != 1 or matches[0][0] != rid:
        return None
    run = json.loads(matches[0][1])
    if (run.get('mode') != 'run' or run.get('state') != 'CANCELLED' or run.get('stop_requested') is not True
            or run.get('revision') != 2 or run.get('workspace') != attempt['workspace']
            or run.get('project_id') != task['project_id']
            or run.get('implementation_revision') != result.get('implementation_revision')
            or any(k in run for k in ('pid','owned_process','result','session_id','error','resume_session','pending_requests'))
            or run.get('remote_state') not in (None, 'NOT_SENT')
            or any(run.get(key,True) is not True for key in ('local_exit_confirmed','cancelled_before_start'))
            or db.execute("SELECT 1 FROM core_partner_events WHERE run_id=? LIMIT 1", (rid,)).fetchone()):
        return None
    try:
        _validate_run(run,task,attempt,task['spec']['partner_connection'],rid)
    except (ValueError,KeyError,TypeError):
        return None
    start = _start_command(task,attempt)
    receipts = db.execute("""SELECT id,kind,created,json_extract(receipt,'$.state'),json_extract(receipt,'$.account_id')
        FROM commands WHERE kind IN ('partner.run','partner.stop') AND json_extract(receipt,'$.run_id')=?
        ORDER BY created,kind LIMIT 3""", (rid,)).fetchall()
    if len(receipts) != 2:
        return None
    first,last = receipts
    if (first[0] != start or first[1] != 'partner.run' or first[3] != 'QUEUED' or first[4] != run['account_id']
            or last[1] != 'partner.stop' or last[3] != 'CANCELLED' or last[2] < first[2]):
        return None
    return {'run_id':rid, 'queued_command':start, 'cancel_command':last[0], 'no_process_started':True,
            'active_processes':0, 'source':'CORE_CANCELLED_BEFORE_START'}


def _account_refused_before_run(db, task, attempt):
    """Read-only migration for the former Go guard's exact pre-admission rejection."""
    result = attempt.get('result') or {}
    binding = task['spec'].get('partner_connection') or {}
    identity = {'task_id':task['id'], 'attempt_id':attempt['id'], 'owner':attempt['owner']}
    if (task['state'] != 'SEND_UNKNOWN' or attempt['state'] != 'SEND_UNKNOWN'
            or attempt['task_id'] != task['id'] or attempt.get('turn_id')
            or result.get('state') != 'SEND_UNKNOWN' or result.get('execution') != 'partner_native'
            or result.get('configuration') != 'FROZEN_PARTNER_CONNECTION'
            or result.get('partner_run_id') or result.get('session_id') or result.get('answer')
            or result.get('manual_close') or result.get('known_tools_exited') is not False
            or result.get('errors') != [{'class':'RuntimeError', 'message':'该账号仍有在途或未知运行，请先核对'}]
            or any(result.get(k) != v for k,v in identity.items()) or not binding.get('account_id')):
        return False
    # Same key as taskPartnerCommandID. A receipt, a bound run, or even an
    # observed run precludes treating an old failure as a rejected reservation.
    command = _start_command(task, attempt)
    if (db.execute("SELECT 1 FROM commands WHERE id=?", (command,)).fetchone()
            or db.execute("SELECT 1 FROM core_partner_objects WHERE kind='run' AND data->>'$.parent_attempt_id'=?",
                          (attempt['id'],)).fetchone()):
        return False
    rows = db.execute("""SELECT kind,payload FROM events WHERE task_id=? AND attempt_id=?
        AND kind IN ('execution_reserved','partner_dispatch_intent','partner_run_bound','partner_run_observed',
                     'partner_waiting_account','attempt_result_saved') ORDER BY seq""", (task['id'], attempt['id'])).fetchall()
    if [k for k,_ in rows] != ['execution_reserved','partner_dispatch_intent','attempt_result_saved']:
        return False
    reserved, intent, saved = (json.loads(payload) for _,payload in rows)
    if (saved != result or reserved.get('owner') != attempt['owner'] or reserved.get('runtime_mode') != 'official'
            or intent != {'task_id':task['id'],'attempt_id':attempt['id'],'spec_hash':task['spec_hash'],
                          'connection_id':binding['id'],'connection_revision':binding['revision'],'no_retry_on_unknown':True}):
        return False
    return bool(db.execute("""SELECT 1 FROM core_partner_objects WHERE kind='run'
        AND data->>'$.account_id'=? AND data->>'$.created'<=? AND data->>'$.updated'>=? LIMIT 1""",
        (binding['account_id'], result.get('ended_at'), attempt['started'])).fetchone())


def inspect(service,task,attempt,db,active):
    """Read only the Go owner's saved run; never initialize a native runtime."""
    from .partner_usage import objects
    from .store import digest,TERMINAL
    report={'checked_at':time.time(),'local_worker_owned_alive':active,'saved_state':attempt['state'],
            'no_resend':True,'known_local_scopes_exited':False,'remote_model_state':'UNKNOWN',
            'arbitrary_external_processes':'UNKNOWN','protocol_terminal':None,
            'protocol':'GO_OWNED_OFFICIAL_PARTNER','source':'SAVED_CORE_PARTNER_RUN'}
    cancellation = None if active else queued_cancellation(db,task,attempt)
    if cancellation:
        # Keep the original unknown result in the event ledger, including its time and errors.
        report.update(source=cancellation['source'],partner_run_id=cancellation['run_id'],
                      known_local_scopes_exited=True,remote_model_state='NOT_SENT',runtime_exit=cancellation,
                      saved_partner_state='CANCELLED',recovered_frozen_result={
                          **attempt['result'],'state':'CANCELLED','stop_requested':True,
                          'known_tools_exited':True,'remote_model_state':'NOT_SENT','owned_job':cancellation})
        return report
    matches=[r for r in objects(db,'run') if r.get('parent_task_id')==task['id'] and r.get('parent_attempt_id')==attempt['id']]
    if (not active and not matches and _account_refused_before_run(db, task, attempt)
            and not service.store.usage(task=task['id'],db=db)['unknown_requests']):
        exit_proof = {'active_processes':0, 'no_process_started':True}
        report.update(source='ACCOUNT_ADMISSION_REFUSED', known_local_scopes_exited=True,
                      remote_model_state='NOT_SENT', runtime_exit=exit_proof,
                      recovered_frozen_result={**attempt['result'],'state':'FAILED_NO_SEND',
                          'known_tools_exited':True, 'remote_model_state':'NOT_SENT', 'owned_job':exit_proof})
        return report
    if len(matches)!=1:
        report['reason']='未找到唯一的原伙伴运行；保留未知，不重新发送。'
        return report
    run=matches[0]
    try:
        result=normalize(run,task,attempt,stop_requested=bool(attempt.get('stop_requested')),db=db)
        known_id=(attempt.get('result') or {}).get('partner_run_id')
        if known_id and run['id']!=known_id:
            raise ValueError('保存的伙伴运行身份已变化。')
    except (ValueError,KeyError,TypeError) as exc:
        report['reason']=str(exc)
        return report
    report.update(partner_run_id=run['id'],known_local_scopes_exited=result['known_tools_exited'],
                  remote_model_state=result['remote_model_state'],runtime_exit=result['owned_job'],
                  saved_partner_state=run.get('state'))
    if result['state']=='COMPLETED':
        report.update(protocol_terminal='completed',exact_turn={'attempt_id':attempt['id'],
            'session_id':run.get('session_id'),'turn_id':attempt.get('turn_id'),
            'connection_fingerprint':digest(task['spec'].get('execution_connection')),
            'account_verified':True,'source':'EXACT_CORE_CONNECTION_AND_OFFICIAL_RESULT'})
    if result['state'] in TERMINAL and result['known_tools_exited']:
        report['recovered_frozen_result']=result
    return report


def _observe(service, task, attempt, run, *, initial=False, known=None):
    """Short ledger transaction only; never call the core while it is open."""
    session = run.get('session_id')
    projected = run.get('state')
    if projected not in ACTIVE:
        projected = 'SEND_INTENT' if projected == 'QUEUED' else 'RUNNING'
    value = {'partner_run_id': run['id'], 'state': projected, 'execution': 'partner_native',
             'task_id':task['id'],'attempt_id':attempt['id'],'owner':attempt['owner'],
             'connection_id': run['connection_id'], 'connection_revision': run['connection_revision'],
             'session_id': session, 'usage_source': 'CORE_PARTNER_REQUEST_RECEIPTS'}
    def unchanged(row):
        state = 'STOP_REQUESTED' if row['stop_requested'] else projected
        return ((row.get('result') or {}).get('partner_run_id') == run['id'] and
                row['state'] == state and (not session or row['session_id'] == session))

    # An unchanged poll need not contend for the writer. Recheck under the
    # lock before any write, including after an uncertain observation commit.
    if not initial and known and unchanged(known):
        return
    with service.store.write() as db:
        current = service.store.attempt(attempt['id'], db)
        if not initial and unchanged(current):
            return
        if current['stop_requested']:
            projected = 'STOP_REQUESTED'
        fields = {'result': {**value, 'state': projected}}
        if session:
            fields['session_id'] = session
        service.store.update_attempt(attempt['id'], projected, db=db, **fields)
        service.store.event(task['id'], attempt['id'], 'partner_run_bound' if initial else 'partner_run_observed', value, db)


def _poll_delay(error, failures, started, interval):
    """Bound retries of a known run's observation, never a start or stop."""
    if (not isinstance(error, TimeoutError) and str(error) != 'context deadline exceeded'
            or failures >= 5 or time.monotonic() - started >= 120):
        raise error
    return min(4.0, interval * 2 ** failures)


def record_mcp_configuration(service, task, attempt, run, response):
    from .scene_runtime import receipt
    for row in response.get('events', []):
        event = row.get('event') or {}
        if (event.get('kind') == 'native_scene_mcp_configured' and event.get('run_id') == run['id']
                and event.get('partner_id') == run['partner_id'] and event.get('session_id') == run.get('session_id')):
            receipt(service.store, task, attempt, 'CONFIGURED',
                    {k: event[k] for k in ('source', 'servers', 'session_id', 'connection_state') if k in event})


def run(service, task, attempt, stop, resume=None, note='', *, rpc=None, poll_interval=.25):
    from .bridge import call
    rpc = rpc or call
    binding = task['spec'].get('partner_connection')
    if not is_binding(binding):
        raise ValueError('任务缺少已冻结伙伴连接，未启动。')
    previous = resume_reference(task, resume) if resume else {}
    if previous != (attempt.get('baseline') or {}).get('partner_resume', {}):
        raise ValueError('原生续跑与本次预订记录不符，未派发。')
    checked_scene_mcp(task, attempt['workspace'])
    handoff = (attempt.get('baseline') or {}).get('partner_handoff') or (attempt.get('baseline') or {}).get('partner_model_recovery')
    if handoff:
        from .result_records import delivered_answer
        from .memory_runtime import handoff_messages
        with service.store.read() as db:
            turns = []
            rows = db.execute('SELECT * FROM attempts WHERE task_id=? AND started<? ORDER BY started DESC LIMIT 8',
                              (task['id'], attempt['started'])).fetchall()
            for row in reversed(rows):
                turn = service.store.attempt_row(row)
                user = db.execute("SELECT COALESCE(json_extract(payload,'$.user_message'),json_extract(payload,'$.human_note')) FROM events WHERE attempt_id=? AND kind IN ('execution_reserved','single_task_continued') ORDER BY seq DESC LIMIT 1",(turn['id'],)).fetchone()
                answer = delivered_answer(db, turn)
                baseline = (turn.get('baseline') or {}).get('memory_context') or {}
                used = (turn.get('result') or {}).get('knowledge_used', baseline.get('knowledge', []))
                turns.append((user[0] if user else '', answer, used if answer else []))
            messages = handoff_messages(db, task, turns)
        note = ('原任务目标：'+task['spec']['goal']+'\n\n近期对话摘录（此前回合）：\n'+'\n'.join(messages)+'\n\n本轮用户要求：'+note)
    relocated = (attempt.get('baseline') or {}).get('workspace_relocation')
    text = prompt_for(task, note, bool(resume), bool(handoff or relocated), baseline=attempt.get('baseline'))
    from .workspace_receipt_outcome import delivery_prompt
    text += delivery_prompt(task, attempt, text)
    identity = {'task_id': task['id'], 'attempt_id': attempt['id'], 'spec_hash': task['spec_hash']}
    if stop.is_set() or attempt.get('stop_requested'):
        return {'state': 'FAILED_NO_SEND', 'answer': '', 'known_tools_exited': True,
                'owned_job': {'active_processes': 0, 'no_process_started': True}, 'remote_model_state': 'NOT_SENT',
                'execution': 'partner_native', 'stop_requested': True, 'errors': []}
    # Start is keyed by the committed parent attempt in Go. Its reply may be
    # lost: that is an unknown delivery, never a reason to call start again.
    started = False
    run_id = None
    object_inputs = None
    tools_exited = False
    try:
        with service.store.write() as db:
            latest=service.store.attempt(attempt['id'],db)
            if latest.get('stop_requested') or stop.is_set():
                return {'state':'FAILED_NO_SEND','answer':'','known_tools_exited':True,
                        'owned_job':{'active_processes':0,'no_process_started':True},'remote_model_state':'NOT_SENT',
                        'execution':'partner_native','stop_requested':True,'errors':[]}
            service.workspace_work.check_start(db, task, latest)
            from .workspace_objects import prepare_native_inputs
            object_inputs = prepare_native_inputs(service, db, task, latest)
            if stop.is_set():
                return {'state':'FAILED_NO_SEND','answer':'','known_tools_exited':True,
                        'owned_job':{'active_processes':0,'no_process_started':True},'remote_model_state':'NOT_SENT',
                        'execution':'partner_native','stop_requested':True,'errors':[]}
            if object_inputs is not None:
                text += object_inputs.prompt()
                service.store.event(task['id'], attempt['id'], 'workspace_object_input_prepared',
                                    {'files': object_inputs.records, 'staging': object_inputs.receipt(),
                                     **({'handoff_originals': object_inputs.handoff_records,
                                         'unavailable_handoff_originals': object_inputs.unavailable_handoff}
                                        if object_inputs.handoff_records or object_inputs.unavailable_handoff else {}),
                                     'comprehension': 'NOT_ATTESTED'}, db)
            service.store.update_attempt(attempt['id'],'SEND_INTENT',db=db)
            service.store.event(task['id'],attempt['id'],'partner_dispatch_intent',
                                {**identity,'connection_id':binding['id'],'connection_revision':binding['revision'],'no_retry_on_unknown':True},db)
        admission = {**identity, **previous, 'connection_id': binding['id'],
                     'connection_revision': binding['revision'], 'workspace': str(Path(attempt['workspace'])), 'prompt': text}
        waiting = False
        while True:
            if stop.is_set():
                raise ValueError('派发前已停止，未发送请求。')
            started = True
            response = rpc('partner.task.start', admission)
            # Only the exact owner's explicit transaction rejection is retryable.
            # Never retry a timeout, an exception, a partial or foreign receipt.
            if response != {**identity, 'no_dispatch': True, 'deferred': 'ACCOUNT_BUSY'}:
                break
            started = False
            if not waiting:
                with service.store.write() as db:
                    service.store.event(task['id'], attempt['id'], 'partner_waiting_account', identity, db)
                waiting = True
            # Read-only observation while busy. Keep the Go admission gate
            # authoritative if another task wins the account as it becomes idle.
            while not stop.wait(1.0):
                with service.store.read() as db:
                    latest = service.store.attempt(attempt['id'], db)
                    if latest['state'] != 'SEND_INTENT' or latest.get('stop_requested') or stop.is_set():
                        raise ValueError('等待账号期间原请求已停止或变化，未发送请求。')
                    if db.execute("""SELECT 1 FROM core_partner_objects WHERE kind='run'
                        AND data->>'$.account_id'=? AND data->>'$.state' NOT IN
                        ('COMPLETED','FAILED','CANCELLED','STOPPED_RUNTIME','FAILED_NO_SEND') LIMIT 1""",
                        (binding['account_id'],)).fetchone():
                        continue
                    service.workspace_work.check_start(db, task, latest)
                    if object_inputs is not None:
                        object_inputs.check_current(service, db)
                    break
            if stop.is_set():
                raise ValueError('等待账号期间已停止，未发送请求。')
        current = _validate_run(response['run'], task, attempt, binding)
        run_id = current['id']
        _observe(service, task, attempt, current, initial=True)
        record_mcp_configuration(service, task, attempt, current, response)
        cursor = response.get('cursor', 0)
        stop_sent = False
        failures = 0
        poll_started = time.monotonic()
        while True:
            try:
                known = service.store.attempt(attempt['id'])
            except (TimeoutError, RuntimeError) as error:
                time.sleep(_poll_delay(error, failures, poll_started, poll_interval))
                failures += 1
                continue
            stop_wanted = stop.is_set() or known.get('stop_requested')
            if stop_wanted and not stop_sent:
                stop_sent = True
                response = rpc('partner.task.stop', {**identity, 'run_id': run_id})
                current = _validate_run(response['run'], task, attempt, binding, run_id)
            state = current.get('state')
            if state in {'COMPLETED', 'FAILED', 'FAILED_NO_SEND', 'CANCELLED', 'STOPPED_RUNTIME'} | UNKNOWN:
                with service.store.read() as db:
                    result = normalize(current, task, attempt, stop_requested=bool(stop_wanted), db=db)
                tools_exited = result.get('known_tools_exited') is True
                return result
            # Event.wait returns immediately after stop; use time.sleep then
            # continue polling the same owner until its exit/unknown receipt.
            if not failures:
                time.sleep(poll_interval)
            try:
                response = rpc('partner.task.poll', {**identity, 'run_id': run_id, 'after_seq': cursor})
                observed = _validate_run(response['run'], task, attempt, binding, run_id)
                _observe(service, task, attempt, observed, known=known)
            except (TimeoutError, RuntimeError) as error:
                # Keep both the cursor and the last confirmed state. Recheck
                # stop requests before each retry. Never replay an MCP event.
                time.sleep(_poll_delay(error, failures, poll_started, poll_interval))
                failures += 1
                continue
            failures = 0
            poll_started = time.monotonic()
            current = observed
            cursor = response.get('cursor', cursor)
            record_mcp_configuration(service, task, attempt, current, response)
    except Exception as exc:
        stopped = stop.is_set() or attempt.get('stop_requested')
        return {'state': 'STOP_UNKNOWN' if stopped and started else 'SEND_UNKNOWN' if started else 'FAILED_NO_SEND',
                'answer': '', 'execution': 'partner_native', 'partner_run_id': run_id,
                'known_tools_exited': not started, 'owned_job': None if started else {'active_processes': 0},
                'remote_model_state': 'UNKNOWN' if started else 'NOT_SENT', 'errors': [{'class': type(exc).__name__, 'message': str(exc)[:1200]}],
                'usage_source': 'CORE_PARTNER_REQUEST_RECEIPTS', 'usage_mirrored': False}
    finally:
        if object_inputs is not None and (not started or tools_exited):
            object_inputs.close()
