"""Bind an official Work reservation to its original, pointer-only memory selection."""
import json

from .store import digest


def reservation_evidence(baseline, cooperation):
    # These are the first cooperative runs that can become handoff sources.
    # Do not mirror the selected memories or knowledge in the event ledger.
    if cooperation.get('driver_id') and 'memory_context' in baseline:
        return {'work_baseline_version': digest(baseline)}
    return {}


def _legacy_empty(baseline):
    if baseline == {'runtime_mode': 'official'}:
        return True
    if (not isinstance(baseline, dict) or set(baseline) != {'runtime_mode', 'memory_context'} or
            baseline['runtime_mode'] != 'official'):
        return False
    memory = baseline['memory_context']
    if not isinstance(memory, dict) or memory.get('memories') != []:
        return False
    if memory.get('state') == 'NOT_CONNECTED':
        return set(memory) == {'state', 'memories'}
    if memory.get('state') == 'UNAVAILABLE':
        return (set(memory) == {'state', 'memories', 'message'} and
                isinstance(memory['message'], str) and len(memory['message']) <= 400)
    policy = memory.get('policy')
    return (memory.get('state') == 'READY' and
            memory.get('usage') == 'context_only; recall_history_only_if_user_asks' and
            isinstance(policy, dict) and set(policy) == {'automatic', 'recall'} and
            all(type(v) is bool for v in policy.values()) and
            set(memory) <= {'state', 'memories', 'policy', 'usage', 'knowledge', 'valid_knowledge'} and
            memory.get('knowledge', []) == [] and memory.get('valid_knowledge', []) == [])


def original_baseline(db, task, attempt):
    """Return the exact fields to include in a reconstructed reservation.

    Old first attempts predate both memory and its reservation witness.
    Intermediate versions can still prove that no material was selected.
    Never reinterpret unbound material, resumed sessions or a different mode.
    """
    baseline = attempt['baseline']
    rows = list(db.execute("SELECT payload FROM events WHERE kind='execution_reserved' "
                           "AND task_id=? AND attempt_id=?", (task['id'], attempt['id'])))
    if len(rows) != 1:
        raise ValueError('交接必须绑定唯一原执行保留事件。')
    event = json.loads(rows[0][0])
    if not isinstance(event, dict):
        raise ValueError('交接的原执行保留事件格式无效。')
    if 'work_baseline_version' not in event:
        if _legacy_empty(baseline):
            return {}
        raise ValueError('交接的原执行基线没有准确的记忆保留记录。')
    if (not isinstance(baseline, dict) or set(baseline) != {'runtime_mode', 'memory_context'} or
            baseline['runtime_mode'] != 'official' or not isinstance(baseline['memory_context'], dict) or
            event['work_baseline_version'] != digest(baseline)):
        raise ValueError('交接的原执行基线或记忆引用已变化。')
    return {'work_baseline_version': event['work_baseline_version']}
