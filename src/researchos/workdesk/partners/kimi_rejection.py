"""Recognize a Kimi Code subscription refusal on an otherwise idle ACP run."""
import re


def rejected_model(run, events):
    if (run.get('partner_id') != 'kimi' or run.get('mode') != 'run' or run.get('state') != 'FAILED'
            or run.get('local_exit_confirmed') is not True or not run.get('session_id')
            or any(run.get(key) for key in ('result', 'turn_id', 'reported_model', 'usage', 'stop_requested',
                                             'pending_requests', 'request_id', 'resume_session'))):
        return None
    snapshot = run.get('connection_snapshot') or {}
    model = snapshot.get('model')
    if snapshot.get('route') != 'account' or not isinstance(model, str) or not model:
        return None
    error_pattern = (r'Authentication required: Your current subscription does not have access to '
                     + re.escape(model.removeprefix('kimi-code/')) +
                     r'\. Upgrade to higher-tier Kimi Code plans\.(?: Upgrade: https://(?:www\.)?kimi\.com/\S+)?')
    if not isinstance(run.get('error'), str) or not re.fullmatch(error_pattern, run['error']):
        return None
    started = bound = selected = refused = False
    session = run['session_id']
    for event in events:
        if not isinstance(event, dict) or (event.get('run_id'), event.get('partner_id')) != (run['id'], 'kimi'):
            return None
        kind, typ = event.get('kind'), event.get('type')
        native = event.get('native') or {}
        if not isinstance(native, dict):
            return None
        if kind == 'native_process_started' and typ == 'event':
            if started or event.get('native_protocol') != 'acp' or event.get('route') != 'account':
                return None
            started = True
        elif not started:
            return None
        elif not bound and (typ == 'ready' or typ == 'event' and kind == 'native_permission_configured'):
            continue
        elif event.get('session_id') != session:
            return None
        elif typ == 'event' and kind == 'native_event':
            params = native.get('params') or {}
            if (native.get('method') != 'session/update' or 'id' in native or not isinstance(params, dict)
                    or params.get('sessionId') != session or not isinstance(params.get('update'), dict)):
                return None
            update = params['update']
            if update.get('sessionUpdate') == 'usage_update':
                # ACP context-window occupancy is not an inference or billing receipt.
                if set(update) != {'sessionUpdate', 'used', 'size'} or any(type(update[k]) is not int for k in ('used','size')):
                    return None
            elif refused or update.get('sessionUpdate') not in {
                    'available_commands_update', 'current_mode_update', 'config_option_update', 'session_info_update'}:
                return None
        elif not bound and typ == 'event' and kind == 'native_permission_applied':
            continue
        elif not bound and typ == 'event' and kind == 'native_model_catalog' and event.get('model') == model:
            selected = True
        elif selected and not bound and typ == 'event' and kind == 'native_session_bound' and native.get('sessionId') == session:
            bound = True
        elif bound and not refused and typ == 'error':
            if (event.get('receipt_unknown') is not False or event.get('error_class') != 'NativeRejected'
                    or event.get('rpc_method', 'session/prompt') != 'session/prompt'
                    or event.get('error') != run['error']):
                return None
            refused = True
        else:
            return None
    return model if refused else None
