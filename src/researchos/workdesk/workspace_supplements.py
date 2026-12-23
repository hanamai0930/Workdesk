"""Durable, attempt-bound plain-text supplements for a single workspace assignment."""
import json
import time
from uuid import NAMESPACE_URL, uuid5

from .contracts import bounded_text
from .store import ACTIVE, digest

QUEUE = 'workspace-work.queue'
CANCEL = 'workspace-work.cancel-queue'
DRAIN = 'workspace-work.drain'
KIND = 'workspace_work'


def available(attempt):
    return attempt['state'] in ACTIVE - {'STOP_REQUESTED'} and not attempt.get('stop_requested')


def enqueue(api, db, payload):
    if set(payload) != {'id', 'attempt_id', 'text', 'channel', 'chat_id', 'side'}:
        raise ValueError('运行中只追加文字，文件或版本请在本轮结束后核对。')
    work = api.c.get(db, KIND, payload['id'])
    api.s.work_records.guard(db, 'task', work['task_id'])
    origin = {k: payload[k] for k in ('chat_id', 'channel', 'side')}
    if origin['side'] not in ('chat', 'work') or any(origin[k] != work['origin'][k] for k in ('chat_id', 'channel')):
        raise ValueError('请在原聊天中补充当前任务。')
    attempt = api.s.store.attempt(work['instructions'][-1]['attempt_id'], db)
    if attempt['id'] != payload['attempt_id'] or not available(attempt):
        raise ValueError('本轮已结束或正在停止，补充未发送。请核对最新结果。')
    run, _ = api.active_run(db, work, attempt)
    if run and (run.get('stop_requested') or run.get('workspace_steer_state') == 'unknown'):
        raise ValueError('请先核对本轮停止或补充回执。')
    items = work.setdefault('supplements', [])
    text = bounded_text(payload['text'], '补充', 4000)
    if sum(len(item['text']) for item in items) + len(text) > 12000 or len(items) >= 12:
        raise ValueError('下一轮补充较多，请先核对已排队的内容。')
    # A queued note has not reached the partner. Keep it out of handoff
    # transcripts until drain creates the actual reviewed instruction.
    items.append({'id': api.s.command_identity, 'attempt_id': attempt['id'], 'origin': origin,
                  'text': text, 'at': time.time(), 'privacy_review': 'pending'})
    api.c.put(db, KIND, work)
    return {'id': work['id'], 'queued': items[-1]}


def cancel(api, db, payload):
    if set(payload) != {'id', 'supplement_id'}:
        raise ValueError('请指定要取消的补充。')
    work = api.c.get(db, KIND, payload['id'])
    api.s.work_records.guard(db, 'task', work['task_id'])
    items = work.get('supplements', [])
    item = next((row for row in items if row['id'] == payload['supplement_id']), None)
    if not item:
        raise ValueError('补充已处理，请查看最新执行记录。')
    items.remove(item)
    if not items:
        work.pop('queue_problem', None)
    api.c.put(db, KIND, work)
    return {'id': work['id'], 'cancelled': item['id']}


def key(work):
    return {'id': work['id'], 'batch': digest(work['supplements'])}


def drain(api, db, payload):
    from .workspace_work import delivery_manifest, work_files
    work = api.c.get(db, KIND, payload.get('id'))
    pending = work.get('supplements')
    if not pending or work.get('queue_problem') or payload != key(work):
        raise ValueError('补充已更新。')
    last = work['instructions'][-1]
    identity = last['attempt_id']
    attempt = api.s.store.attempt(identity, db)
    if attempt['worker_instance'] != api.s.instance:
        raise ValueError('服务已重启，原补充未发送。请核对原回合结果后再继续。')
    if (any(item['attempt_id'] != identity for item in pending) or attempt['state'] != 'COMPLETED'
            or attempt.get('stop_requested') or api.s.discussion_rooms.active(identity)):
        raise ValueError('原轮次未正常结束，请核对运行记录。')
    run_id = (attempt.get('result') or {}).get('partner_run_id')
    if run_id:
        saved = db.execute("SELECT data FROM core_partner_objects WHERE kind='run' AND id=?", (run_id,)).fetchone()
        if saved:
            run = json.loads(saved[0])
            if (run.get('stop_requested') or run.get('parent_attempt_id') != identity
                    or run.get('parent_task_id') != work['task_id']
                    or run.get('workspace_steer_state') == 'unknown'):
                raise ValueError('原运行或补充回执待核对。')
    version = work['versions'].get(identity)
    if not version:
        raise ValueError('原轮次没有已核对的结果，请先查看交付。')
    manifest = delivery_manifest(work, version)
    targets = [{'file': name, 'sha256': manifest.get(name, {}).get('sha256', '')} for name in work_files(work)]
    text = '\n'.join(item['text'] for item in pending)
    work.pop('supplements')
    result = api.launch(db, {**pending[-1]['origin'], 'id': work['id'], 'text': text,
                             'targets': targets, 'deliver': last['deliver']}, work)
    work['instructions'][-1]['supplements'] = pending
    api.c.put(db, KIND, work)
    return result


def tick(api):
    if api.s.retiring:
        return
    with api.s.store.read() as db:
        rows = db.execute("""SELECT data FROM collaboration WHERE kind=?
            AND json_array_length(data,'$.supplements')>0 AND json_extract(data,'$.queue_problem') IS NULL""",
            (KIND,)).fetchall()
    for row in rows:
        work = json.loads(row[0])
        identity = work['supplements'][0]['attempt_id']
        if api.s.discussion_rooms.active(identity):
            continue
        attempt = api.s.store.attempt(identity)
        if available(attempt):
            continue
        payload = key(work)
        try:
            api.s.command(DRAIN, payload, str(uuid5(NAMESPACE_URL, DRAIN + digest(payload))))
        except (ValueError, OSError) as error:
            # launch rolled back, including any reservation and snapshot. Never replay a failed dispatch.
            with api.s.lock, api.s.store.write() as db:
                latest = api.c.get(db, KIND, work['id'])
                if latest.get('supplements') and key(latest) == payload:
                    latest['queue_problem'] = str(error)
                    api.c.put(db, KIND, latest)
