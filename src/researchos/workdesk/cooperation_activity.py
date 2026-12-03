"""Read public cooperation turns without changing dispatch or native state."""
import json
import re

from .store import ACTIVE, TERMINAL
from .output_images import unit_images


def public_answer(answer, phase):
    if not isinstance(answer, str):
        return ''
    if phase in ('plan', 'do', 'check', 'act'):
        return answer
    try:
        value = json.loads(answer.strip().removeprefix('```json\n').removesuffix('```'))
    except (ValueError, TypeError):
        return answer if phase == 'discussion' else ''
    if not isinstance(value, dict):
        return ''
    if phase == 'discussion':
        return value.get('message', '') if isinstance(value.get('message'), str) else ''
    if phase == 'coordinate':
        return value.get('reason', '') if isinstance(value.get('reason'), str) else ''
    return ''


def transcript(service, db, item, messages):
    """Keep retries, preparation and coordination attached to their exact attempt."""
    messages = [dict(message) for message in messages]
    runs = {run['attempt_id']: run for run in service.work_units.rows(db, item['id'])}
    native = {}
    if db.execute("SELECT 1 FROM sqlite_master WHERE name='core_partner_objects'").fetchone():
        for record in db.execute("""SELECT data FROM core_partner_objects WHERE kind='run'
                AND json_extract(data,'$.parent_task_id') IN (
                    SELECT id FROM tasks WHERE json_extract(spec,'$.cooperative.item_id')=?)""", (item['id'],)):
            value = json.loads(record[0])
            native.setdefault(value.get('parent_attempt_id'), []).append(value)
    exits = {}
    for event in db.execute("""SELECT e.attempt_id,e.at,e.payload FROM events e JOIN tasks t ON t.id=e.task_id
            WHERE e.kind='attempt_result_saved' AND json_extract(t.spec,'$.cooperative.item_id')=?
            ORDER BY e.seq""", (item['id'],)):
        exits.setdefault(event['attempt_id'], []).append((event['at'],json.loads(event['payload'])))
    turns = []
    referrals={record[0]:json.loads(record[1])['request_id'] for record in db.execute(
        """SELECT e.attempt_id,e.payload FROM events e JOIN tasks t ON t.id=e.task_id
           WHERE e.kind='maintenance_referred' AND json_extract(t.spec,'$.cooperative.item_id')=?""",(item['id'],))}
    last_round = 1
    for record in db.execute("""SELECT a.*,t.spec AS task_spec,t.spec_hash AS task_spec_hash FROM attempts a JOIN tasks t ON t.id=a.task_id
            WHERE json_extract(t.spec,'$.cooperative.item_id')=? ORDER BY a.started,a.id""", (item['id'],)):
        attempt = service.store.attempt_row(record)
        spec = json.loads(record['task_spec'])
        task = {'id':attempt['task_id'],'spec':spec}
        meta = spec.get('cooperative') or {}
        result = attempt.get('result') or {}
        exact = not result or all(result.get(key) == value for key, value in (
            ('task_id', task['id']), ('attempt_id', attempt['id']), ('owner', attempt['owner'])))
        run = runs.get(attempt['id']) or {}
        unit = (run.get('input') or {}).get('unit') or {}
        match = re.fullmatch(r'pdca_(plan|do|check|act)_(\d+)', meta.get('unit_key', ''))
        phase = match[1] if match else ('discussion' if meta.get('discussion') else
                    'preparation' if meta.get('preparation_id') else 'coordinate')
        if match:
            last_round = int(match[2])
        if phase == 'preparation':
            saved = db.execute('SELECT data FROM collaboration WHERE id=?', (meta['preparation_id'],)).fetchone()
            if saved:
                last_round = (json.loads(saved[0]).get('continuation') or {}).get('round_offset', 0)+1
        number = last_round if phase != 'discussion' else None
        member = (run.get('input') or {}).get('stage_member') or unit.get('member') or {}
        resource = (spec.get('execution_connection') or {}).get('member') or {}
        candidates = [value for value in native.get(attempt['id'], [])
                      if value.get('parent_task_id')==task['id'] and value.get('parent_spec_hash')==record['task_spec_hash']
                      and value.get('partner_id')==spec['provider']]
        native_run = candidates[0] if len(candidates)==1 else {}
        model = (result.get('actual_model') if exact else None) or native_run.get('reported_model') or spec.get('model')
        started = attempt['started']
        ended = result.get('ended_at') if attempt['state'] in TERMINAL and exact else None
        if ended is None and attempt['state'] in TERMINAL and exact:
            ended = next((at for at,payload in exits.get(attempt['id'], []) if payload==result), None)
        run_id = native_run.get('id') if exact and (not result.get('partner_run_id') or result['partner_run_id']==native_run.get('id')) else None
        active = attempt['state'] in ACTIVE
        text = public_answer(result.get('answer'), phase) if exact else ''
        # Expert notes are inputs to the host, not public discussion messages.
        if meta.get('discussion') == 'expert':
            text = ''
        turn = {'id': attempt['id'], 'task_id': task['id'], 'run_id': run_id,
                'round': number, 'stage': phase, 'state': attempt['state'], 'active': active,
                'started_at': started, 'ended_at': ended,
                'elapsed_seconds': max(0, ended-started) if isinstance(ended, (float, int)) else None,
                'member': member.get('name') or resource.get('name'), 'provider': spec['provider'],
                'model': model, 'requested_model': spec.get('model'), 'text': text,
                'retry': bool((run.get('input') or {}).get('resume_from') or run.get('retry_of')
                              or meta.get('format_correction_of')),
                'error': '；'.join(str(error.get('message', '')) for error in (result.get('errors') or [])
                                  if isinstance(error, dict))[:1500] if exact else '回执身份待核对。'}
        if attempt['id'] in referrals:turn['maintenance_request_id']=referrals[attempt['id']]
        if exact and run and attempt['state'] == 'COMPLETED':
            artifact = service.work_artifacts.current(db, run['id'])
            if artifact:
                images = unit_images(item['id'], run['id'], artifact['version'], artifact['snapshot']['manifest'])
                if images:
                    turn['output_images'] = images[:12]
        if phase == 'discussion' and meta.get('discussion') != 'expert':
            message = next((message for message in messages if message.get('source_attempt_id') == attempt['id']), None)
            if not message and text:
                message = next((message for message in messages if message.get('role') == 'host'
                                and not message.get('activity') and message.get('text') == text), None)
            if message:
                message['activity'] = turn
                turn['represented_by_message'] = True
        turns.append(turn)
    return messages, turns
