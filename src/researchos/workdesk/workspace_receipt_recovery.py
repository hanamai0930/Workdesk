"""Observe an exact late native receipt. Never start, poll or stop a provider."""
import json
from pathlib import Path

from . import partner_task
from .execution_constraints import blockers
from .store import UNKNOWN, digest


def pending_reason(attempt, reasons):
    if attempt.get('stop_requested'):
        if 'EXIT_UNPROVED' not in reasons:
            return '本机已退出，原请求在工作端的处理结果待核对，未重发。'
        return '停止请求已登记，仍在核对原运行是否退出。'
    if 'REQUEST_UNKNOWN' in reasons:
        return '原请求的用量或费用回执待核对，未重发。'
    return '正在核对原运行的完成和退出回执，未重发。可打开原运行查看。'


def expire_actions(row, instance):
    """A pending invitation or retry button cannot carry authorization across restart."""
    changed = False
    messages = {m['id']: m for m in row['messages']}
    for entry in row.get('replies', ()):
        if entry.get('recovery') and entry.get('recovery_instance') != instance:
            entry.pop('recovery')
            entry.pop('recovery_instance', None)
            changed = True
        if entry['status'] != 'action_pending':
            continue
        flow = messages.get(entry['message_id'], {}).get('flow', {})
        pending = flow.get('pending') or {}
        if pending.get('instance') == instance:
            continue
        if pending.get('id') == entry['id']:
            flow.pop('pending')
        entry.update(status='paused', problem='服务已重启，上次邀请已失效，未派发。请核对后重新安排。')
        entry.pop('proposal', None)
        handoff = messages.get(entry.get('reply_id'), {}).get('handoff', {})
        if handoff.get('status') == 'pending':
            handoff['status'] = 'blocked'
        changed = True
    return changed


def _matches_reservation(db, task, attempt, run):
    """An unacknowledged start has a provisional session. An observed one is binding."""
    events = db.execute("""SELECT kind,payload FROM events WHERE task_id=? AND attempt_id=?
        AND kind IN ('execution_reserved','partner_dispatch_intent','partner_run_bound','partner_run_observed')""",
        (task['id'], attempt['id']))
    reserved = intended = False
    result = attempt.get('result') or {}
    known = [result]
    for kind, raw in events:
        event = json.loads(raw)
        if kind == 'execution_reserved':
            if reserved or event.get('runtime_mode') != 'official' or event.get('owner') != attempt['owner']:
                return False
            reserved = True
        elif kind == 'partner_dispatch_intent':
            if (intended or event.get('spec_hash') != task['spec_hash']
                    or event.get('connection_id') != run.get('connection_id')
                    or str(event.get('connection_revision')) != str(run.get('connection_revision'))):
                return False
            intended = True
        known.append(event)
    expected = {'task_id': task['id'], 'attempt_id': attempt['id'], 'owner': attempt['owner'],
                'partner_run_id': run['id'], 'partner_id': run['partner_id'],
                'session_id': run['session_id'], 'specification_sha256': task['spec_hash']}
    for value in known:
        if any(value.get(k) is not None and value[k] != v for k, v in expected.items()):
            return False
        if value.get('session_id') and attempt['session_id'] != run['session_id']:
            return False
    return (reserved and intended and not result.get('manual_close')
            and not (result.get('stop_requested') and not attempt.get('stop_requested'))
            and not any('artifact_save_error' in e for e in result.get('errors', ())))


def _source(service, db, task, attempt, room, request):
    if room is not None:
        meta = task['spec'].get('cooperative') or {}
        binding = task['spec']['partner_connection']
        member = request['member']
        if ((room['project_id'] or '') != (task['project_id'] or '') or meta.get('room_id') != room['id']
                or meta.get('room_operation') != request['kind'] or meta.get('source_message_ids') != request['message_ids']
                or member['provider'] != task['spec']['provider'] or member['connection_id'] != binding['id']
                or str(member['connection_revision']) != str(binding['revision'])
                or request['instance'] != attempt['worker_instance']
                or not any(r['id'] == request['id'] and r.get('attempt_id') == attempt['id']
                           and r['message_id'] == request['message_ids'][0] and r['member']['provider'] == member['provider']
                           for r in room['replies'])
                or not any(m['id'] == request['message_ids'][0] for m in room['messages'])):
            return False
        origin = room['location']
    else:
        work, instruction = service.workspace_work.linked(db, task, attempt)
        if (not work or work['instructions'][-1] is not instruction
                or work['id'] != 'workspace-work:' + task['id'] or work['task_id'] != task['id']
                or work['project_id'] != task['project_id'] or work['partner_id'] != task['spec']['provider']
                or attempt['id'] in work['versions']):
            return False
        origin = work['origin']
    chat = service.workspace_chats.chat(db, origin['chat_id'])
    return (chat['project_id'] or '') == (task['project_id'] or '') and not chat.get('archived')


def proof(service, db, task, attempt, room=None, request=None):
    """Only an unambiguous completed native turn may change the settlement command key."""
    if (attempt['state'] not in UNKNOWN or task['state'] != attempt['state']
            or attempt['task_id'] != task['id'] or not partner_task.selected(task)
            or task['spec'].get('runtime_mode') != 'official'
            or attempt['state'] == 'STOP_UNKNOWN' and not attempt.get('stop_requested')
            or service.discussion_rooms.active(attempt['id']) or not service.operations.is_current(db, task['id'])
            or not db.execute("SELECT 1 FROM sqlite_master WHERE name='core_partner_objects'").fetchone()):
        return None
    try:
        known = (attempt.get('result') or {}).get('partner_run_id')
        # An in-progress or missing bound run needs just one primary-key lookup.
        # A final candidate must still be the sole run for the parent attempt.
        if known and not db.execute("""SELECT 1 FROM core_partner_objects
                WHERE kind='run' AND id=? AND data->>'$.state'='COMPLETED'""", (known,)).fetchone():
            return None
        matches = db.execute("""SELECT id,data FROM core_partner_objects
            WHERE kind='run' AND data->>'$.parent_attempt_id'=? LIMIT 2""", (attempt['id'],)).fetchall()
        if len(matches) != 1:
            return None
        identity, raw = matches[0]
        run = json.loads(raw)
        if (identity != run['id'] or run.get('mode') != 'run' or run.get('state') != 'COMPLETED'
                or run.get('remote_state') != 'OFFICIAL_NATIVE_TURN_COMPLETED'
                or run.get('pending_requests') or run.get('unresolved_requests') or run.get('stop_requested')
                or 'release_id' in run and run['release_id'] != task['spec']['partner_connection']['release_id']
                or run.get('local_exit_confirmed') is not True or run.get('error') or run.get('receipt_unknown')
                or run.get('workspace_steer_state') in ('queued', 'accepted', 'unknown')
                or run.get('workspace') and Path(run['workspace']) != Path(attempt['workspace'])
                or not _matches_reservation(db, task, attempt, run)):
            return None
        # Validate completion even when a local stop will take precedence in _reconcile.
        verified = partner_task.normalize(run, task, attempt, db=db)
        if verified['state'] != 'COMPLETED' or not verified['answer'].strip():
            return None
        service._latest(db, {'task_id': task['id'], 'attempt_id': attempt['id'], 'owner': attempt['owner']})
        service.work_records.guard(db, 'task', task['id'])
        if task['project_id']:
            service.work_records.guard_project(db, task['project_id'])
        if (not _source(service, db, task, attempt, room, request)
                or set(blockers(service, db, task, attempt, include_state=False)) - {'EXIT_UNPROVED', 'REMOTE_UNKNOWN'}
                or service.store.usage(task=task['id'], db=db)['unknown_requests']):
            return None
        return digest(run)
    except (LookupError, ValueError, TypeError, AttributeError):
        return None


def reconcile(service, db, task, attempt, room=None, request=None):
    # Recheck the immutable parent and the receipt under the command's write lock.
    if not proof(service, db, task, attempt, room, request):
        return None
    report = service._reconcile(db, {'task_id': task['id'], 'attempt_id': attempt['id'], 'owner': attempt['owner']})
    if report.get('recovered_state') not in ('COMPLETED', 'STOPPED_RUNTIME'):
        return None
    task = service.store.task(task['id'], db)
    attempt = service.store.attempt(attempt['id'], db)
    if attempt['state'] == 'COMPLETED':
        if room is not None and (attempt.get('result') or {}).get('memory_review_hash'):
            # Reconciliation may have protected this turn (or the preceding
            # one). Don't overwrite those changes with the pre-recovery copy.
            saved = service.discussion_rooms.row(db, room['id'])
            room.update(title=saved['title'], messages=saved['messages'])
        service.results.capture_delivered(db, task, attempt)
    return task, attempt


def pending_work(service, db):
    if not db.execute("""SELECT 1 FROM attempts WHERE state IN
            ('SEND_UNKNOWN','ORPHANED_UNKNOWN','STOP_UNKNOWN') LIMIT 1""").fetchone():
        return
    rows = db.execute("""SELECT c.id,a.task_id,a.id FROM attempts a JOIN collaboration c
        ON c.kind='workspace_work' AND c.id='workspace-work:'||a.task_id
        AND c.data->>'$.instructions[#-1].attempt_id'=a.id
        WHERE a.state IN ('SEND_UNKNOWN','ORPHANED_UNKNOWN','STOP_UNKNOWN')""")
    for identity, task_id, attempt_id in rows:
        task = service.store.task(task_id, db)
        attempt = service.store.attempt(attempt_id, db)
        fingerprint = proof(service, db, task, attempt)
        if fingerprint:
            yield identity, attempt_id, fingerprint


def settle_work(service, db, payload):
    attempt = service.store.attempt(payload['attempt_id'], db)
    if payload['id'] != 'workspace-work:' + attempt['task_id']:
        raise ValueError('原委托回执身份不一致。')
    task = service.store.task(attempt['task_id'], db)
    recovered = reconcile(service, db, task, attempt)
    return {'no_dispatch': True, 'receipt_recovered': bool(recovered)}
