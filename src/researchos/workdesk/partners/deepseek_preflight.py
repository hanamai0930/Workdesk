"""Proof of a rejected account lookup before DeepSeek SDK initialization."""

LEGACY = 'DeepSeek官方账号尚未登录，或账号目录当前不可用；请先从官方登录入口连接账号'
UNCONFIRMED = 'DeepSeek 官方账号核验未得到确认，本轮未发送给模型。请检查连接后重新提交。'
SIGNED_OUT = 'DeepSeek 官方账号未登录，本轮未发送给模型。请先从官方登录入口连接账号。'


def rejection(facts):
    if facts == dict(state='ACCOUNT_VERIFICATION_UNKNOWN', models=[], selection=None,
                     verification='OFFICIAL_DSH_PROFILE_UNCONFIRMED'):
        return UNCONFIRMED
    if facts == dict(state='NOT_AUTHENTICATED', authenticated=False, models=[], selection=None):
        return SIGNED_OUT
    if (isinstance(facts, dict) and isinstance(facts.get('reason'), str)
            and facts == dict(state='ACCOUNT_DISCOVERY_FAILED', authenticated=False, models=[],
                              selection=None, reason=facts['reason'])):
        return UNCONFIRMED
    return None


def before_initialize(run, events):
    if (run.get('partner_id') != 'deepseek' or run.get('mode') != 'run' or run.get('state') != 'FAILED'
            or run.get('local_exit_confirmed') is not True or not run.get('session_id')
            or (run.get('connection_snapshot') or {}).get('route') != 'account'
            or any(run.get(k) for k in ('result', 'turn_id', 'reported_model', 'usage', 'remote_state',
                                         'stop_requested', 'pending_requests', 'request_id', 'resume_session'))):
        return None
    started = ready = refused = False
    facts = None
    for event in events:
        if (refused or not isinstance(event, dict) or
                (event.get('run_id'), event.get('partner_id'), event.get('session_id')) !=
                (run['id'], 'deepseek', run['session_id'])):
            return None
        typ, kind = event.get('type'), event.get('kind')
        if not started:
            if (typ, kind, event.get('route'), event.get('native_protocol')) != (
                    'event', 'native_process_started', 'account', 'deepseek'):
                return None
            started = True
        elif not facts and typ == 'event' and kind in ('native_permission_configured', 'native_diagnostic'):
            continue
        elif not facts and typ == 'event' and kind == 'native_event':
            native = event.get('native')
            if (not isinstance(native, dict) or native.get('method') != 'workdesk.accountSelection'
                    or 'id' in native or not rejection(native.get('params'))):
                return None
            facts = native['params']
        elif facts and not ready and typ == 'ready' and event.get('account_selection') == facts:
            ready = True
        elif ready and typ == 'error' and event.get('error_class') == 'NativeRejected':
            if (event.get('receipt_unknown') is not False or event.get('no_resend') is not True
                    or event.get('error') != run.get('error') or event.get('rpc_method')
                    or run.get('error') not in (LEGACY, rejection(facts))):
                return None
            refused = True
        else:
            return None
    return rejection(facts) if refused else None
