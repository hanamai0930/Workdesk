"""Read-only observations of automatic compression from official turn events."""

from datetime import datetime
import json
import re


PROVIDERS = {'codex', 'deepseek'}
QUESTION = re.compile(r'几次|几轮|多少|状态|情况|次数|轮次|(?:查|看).{0,12}压缩|压缩.{0,12}(?:了吗|过吗)')


def room_attempts(room):
    return [entry['attempt_id'] for entry in room.get('replies', ()) if entry.get('attempt_id')]


def _session_key(run):
    return tuple(run.get(k) for k in ('partner_id', 'account_id', 'connection_id', 'session_id'))


def _observe_session(db, key):
    provider, account, connection, session = key
    rows = db.execute("""SELECT e.run_id,e.at,e.data FROM core_partner_events e JOIN core_partner_objects p
        ON p.kind='run' AND p.id=e.run_id
        WHERE json_extract(p.data,'$.partner_id')=? AND json_extract(p.data,'$.account_id') IS ?
        AND json_extract(p.data,'$.connection_id')=? AND json_extract(p.data,'$.session_id')=?
        AND json_extract(p.data,'$.parent_attempt_id') IS NOT NULL
        AND json_extract(e.data,'$.native.method') IN ('turn/started','item/completed','session.event')
        AND (json_extract(e.data,'$.native.method')!='session.event' OR
            json_extract(e.data,'$.native.params.event.type') IN ('turn/start','compaction/start','compaction/summary','compaction/end') OR
            (json_extract(e.data,'$.native.params.event.type')='user/message' AND
             json_extract(e.data,'$.native.params.event.data.source.kind')='compact-checkpoint'))
        ORDER BY e.seq""", (provider, account, connection, session))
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


def observations(db, attempts):
    attempts = list(dict.fromkeys(attempts))
    if not attempts or db.execute("""SELECT count(*) FROM sqlite_master
            WHERE type='table' AND name IN ('core_partner_objects','core_partner_events')""").fetchone()[0] != 2:
        return {}
    rows = db.execute("""SELECT id,data FROM core_partner_objects WHERE kind='run'
        AND json_extract(data,'$.parent_attempt_id') IN (SELECT value FROM json_each(?))""", (json.dumps(attempts),))
    sessions, result = {}, {}
    for run_id, raw in rows:
        run = json.loads(raw)
        key = _session_key(run)
        if key[0] not in PROVIDERS or not key[2] or not key[3]:
            continue
        if key not in sessions:
            sessions[key] = _observe_session(db, key)
        rounds, notices = sessions[key]
        if not rounds:
            continue
        result[run['parent_attempt_id']] = {'provider': key[0], 'connection': key[2], 'rounds': rounds,
                                            'count': len(notices), 'last_at': notices[-1]['at'] if notices else None,
                                            'events': [{k: v for k, v in event.items() if k != 'run_id'}
                                                       for event in notices if event['run_id'] == run_id]}
    return result


def query_context(db, text, attempts, provider, connection):
    if '压缩' not in text or not QUESTION.search(text):
        return ''
    observed = observations(db, attempts)
    latest = next((row for attempt in reversed(attempts) if (row := observed.get(attempt))
                   and row['provider'] == provider and row['connection'] == connection), None)
    if latest is None:
        facts = '没有可核对的当前工作端原生会话压缩记录，次数和轮次未知。'
    else:
        facts = (f'当前聊天中该连接最近一次原生会话已核对 {latest["rounds"]} 轮，'
                 f'其中已确认 {latest["count"]} 次自动压缩。')
        if latest['last_at'] is not None:
            stamp = datetime.fromtimestamp(latest['last_at']).astimezone().isoformat(timespec='seconds')
            facts += f'最近一次完成时间为 {stamp}。'
    return ('\n\nWorkdesk 后台只读会话记录。只回答用户问到的状态，勿执行压缩或其他操作，勿给出建议或选项。'
            '所列数字仅代表 Workdesk 已核对的记录。\n' + facts)
