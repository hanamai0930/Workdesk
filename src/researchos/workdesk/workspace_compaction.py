"""Read-only observations of automatic compression from official turn events."""

from datetime import datetime
import json


PROVIDERS = {'codex', 'deepseek'}


def room_attempts(room):
    return [entry['attempt_id'] for entry in room.get('replies', ()) if entry.get('attempt_id')]


def _observe_sessions(db, keys):
    # A long collaboration can have a separate session for each handoff.
    # Read their events in one database round trip, preserving per-session order.
    if not keys:
        return {}
    rows = db.execute("""SELECT k.key,e.run_id,e.at,e.data
        FROM json_each(?) k CROSS JOIN core_partner_objects p JOIN core_partner_events e ON p.id=e.run_id
        WHERE p.kind='run' AND json_valid(p.data) AND json_valid(e.data)
        AND json_extract(p.data,'$.partner_id')=json_extract(k.value,'$[0]')
        AND json_extract(p.data,'$.account_id') IS json_extract(k.value,'$[1]')
        AND json_extract(p.data,'$.connection_id')=json_extract(k.value,'$[2]')
        AND json_extract(p.data,'$.session_id')=json_extract(k.value,'$[3]')
        AND json_extract(p.data,'$.parent_attempt_id') IS NOT NULL
        AND (json_extract(e.data,'$.native.method')='turn/started'
            OR (json_extract(e.data,'$.native.method')='item/completed' AND json_extract(e.data,'$.native.params.item.type')='contextCompaction')
            OR (json_extract(e.data,'$.native.method')='session.event' AND
                (json_extract(e.data,'$.native.params.event.type') IN ('turn/start','compaction/start','compaction/summary','compaction/end')
                 OR json_extract(e.data,'$.native.params.event.data.source.kind')='compact-checkpoint')))
        ORDER BY k.key,e.seq""", (json.dumps(keys),))
    events = {key: [] for key in keys}
    for index, run_id, at, raw in rows:
        events[keys[index]].append((run_id, at, raw))
    return {key: _session_counts(key, stream) for key, stream in events.items()}


def _session_counts(key, rows):
    provider, _, _, session = key
    turns, active_turns, seen, notices = set(), {}, set(), []
    brackets, summaries, checkpoints = {}, set(), set()
    for run_id, at, raw in rows:
        native = json.loads(raw).get('native') or {}
        method, params = native.get('method'), native.get('params') or {}
        if provider == 'codex' and params.get('threadId') == session:
            if method == 'turn/started':
                turn = (params.get('turn') or {}).get('id')
                if isinstance(turn, str) and turn:
                    turns.add(turn)
                    active_turns[run_id] = turn
            item = params.get('item') or {}
            if (method != 'item/completed' or item.get('type') != 'contextCompaction' or not item.get('id')
                    or item.get('error') or item.get('status') in {'failed', 'cancelled', 'interrupted'}):
                continue
            if active_turns.get(run_id) != params.get('turnId') or run_id not in active_turns:
                continue
            event_id = item['id']
        elif provider == 'deepseek' and method == 'session.event' and params.get('sessionId') == session:
            event = params.get('event') or {}
            kind, data = event.get('type'), event.get('data') or {}
            if kind == 'turn/start' and type(data.get('turn')) is int and data['turn'] > 0:
                turns.add(data['turn'])
                active_turns[run_id] = data['turn']
            if kind == 'user/message':
                source = data.get('source') or {}
                if source.get('kind') == 'compact-checkpoint' and source.get('compactionId'):
                    checkpoints.add((run_id, source['compactionId']))
            event_id = data.get('compactionId')
            if not event_id:
                continue
            bracket = (run_id, event_id)
            if kind == 'compaction/start' and data.get('turn') == active_turns.get(run_id) and run_id in active_turns:
                brackets[bracket] = data['turn']
            if kind == 'compaction/summary' and bracket in brackets:
                summaries.add(bracket)
            if (kind != 'compaction/end' or data.get('error') or data.get('success') is False
                    or bracket not in summaries or bracket not in checkpoints
                    or data.get('turn') != brackets.get(bracket)):
                continue
            stamp = event.get('time')
            if type(stamp) is int and stamp > 0:
                at = stamp / 1000
        else:
            continue
        if event_id not in seen:
            seen.add(event_id)
            notices.append({'id': event_id, 'provider': provider, 'run_id': run_id, 'at': at, 'number': len(notices) + 1})
    return (max(turns, default=0) if provider == 'deepseek' else len(turns)), notices


def observations(db, attempts, *, latest_for=None):
    attempts = list(dict.fromkeys(attempts))
    if not attempts or db.execute("""SELECT count(*) FROM sqlite_master
            WHERE type='table' AND name IN ('core_partner_objects','core_partner_events')""").fetchone()[0] != 2:
        return {}
    sql = """SELECT p.id,json_extract(p.data,'$.parent_attempt_id'),
            json_extract(p.data,'$.partner_id'),json_extract(p.data,'$.account_id'),
            json_extract(p.data,'$.connection_id'),json_extract(p.data,'$.session_id')
        FROM core_partner_objects p JOIN json_each(?) a ON json_extract(p.data,'$.parent_attempt_id')=a.value
        WHERE p.kind='run' AND json_valid(p.data)"""
    params = [json.dumps(attempts)]
    if latest_for:
        sql += """ AND json_extract(p.data,'$.partner_id')=? AND json_extract(p.data,'$.connection_id')=?
                   AND coalesce(json_extract(p.data,'$.session_id'),'')!='' ORDER BY a.key DESC LIMIT 1"""
        params.extend(latest_for)
    rows = db.execute(sql, params)
    matches, result = [], {}
    for run_id, attempt_id, provider, account, connection, session in rows:
        key = (provider, account, connection, session)
        if key[0] not in PROVIDERS or not key[2] or not key[3]:
            continue
        matches.append((run_id, attempt_id, key))
    sessions = _observe_sessions(db, list(dict.fromkeys(row[2] for row in matches)))
    for run_id, attempt_id, key in matches:
        rounds, notices = sessions[key]
        if not rounds:
            continue
        result[attempt_id] = {'provider': key[0], 'connection': key[2], 'rounds': rounds,
                                            'count': len(notices), 'last_at': notices[-1]['at'] if notices else None,
                                            'events': [{k: v for k, v in event.items() if k != 'run_id'}
                                                       for event in notices if event['run_id'] == run_id]}
    return result


def session_facts(db, attempts, provider, connection):
    """A measured value, never an instruction or classification of the current question."""
    if not attempts or not connection or provider not in PROVIDERS:
        return ''
    observed = observations(db, attempts, latest_for=(provider, connection))
    latest = next(iter(observed.values()), None)
    if not latest:
        return ''
    facts = (f'当前聊天中该连接最近一次原生会话已核对 {latest["rounds"]} 轮，'
             f'其中已确认 {latest["count"]} 次自动压缩。')
    if latest['last_at'] is not None:
        stamp = datetime.fromtimestamp(latest['last_at']).astimezone().isoformat(timespec='seconds')
        facts += f'最近一次完成时间为 {stamp}。'
    return '\n\nWorkdesk 会话记录（只读）\n' + facts
