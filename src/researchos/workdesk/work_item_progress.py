"""Read-only project list projection. A completed unit is not a completed cooperative flow."""
from collections import defaultdict
from datetime import datetime
import json
import re

from .store import ACTIVE, UNKNOWN


def _title(item, partner_title, chat_title):
    goal = ' '.join(item['goal'].split())
    title = ' '.join(item['title'].split())
    first = next((line.strip() for line in re.split(r'[\n。！？]', item['goal']) if line.strip()), goal)
    # The form suggests a sentence, collaboration uses up to 100 characters of the first line.
    first_line = ' '.join(item['goal'].partition('\n')[0][:100].split())
    generated = {goal, first, first[:49].rstrip() + '…', first_line, '工作任务'}
    for candidate in (title, partner_title, chat_title):
        title = ' '.join((candidate or '').split())
        if title and title not in generated and not title.startswith('WORKDESK_') and not (
                len(title) >= 32 and goal.startswith(title.rstrip('…'))):
            break
    else:
        kind = '合作任务' if item.get('mode') or item.get('cooperation_conversation') else '任务'
        title = f"{kind} · {datetime.fromtimestamp(item['created']):%Y-%m-%d %H:%M}"
    return title if len(title) <= 36 else title[:35].rstrip() + '…'


def _requests(db, attempts):
    """A persisted waiting label alone does not mean a reply can still be sent."""
    from .record_catalog import native_task_runs
    from .runtime_monitor import actionable
    waiting = {r['attempt_id']: r for r in attempts if not r['stop_requested']
               and r['state'] in {'RUNNING', 'WAITING_INPUT', 'WAITING_APPROVAL'}}
    if not waiting:
        return {}
    ids = json.dumps(list(waiting))
    pending = {}
    for task, attempt, kind in db.execute("""
          SELECT task_id,attempt_id,'approval' FROM approvals WHERE state='PENDING'
            AND attempt_id IN (SELECT value FROM json_each(?))
          UNION ALL
          SELECT task_id,attempt_id,CASE WHEN method IN ('item/tool/requestUserInput','tool/requestUserInput')
                 THEN 'input' ELSE 'approval' END FROM native_requests WHERE state='PENDING'
            AND attempt_id IN (SELECT value FROM json_each(?))""", (ids, ids)):
        if waiting[attempt]['task_id'] == task and not waiting[attempt]['native']:
            pending[attempt] = kind
    tasks = [r['task_id'] for r in waiting.values() if r['native']]
    bindings = {r['run_id']:r['attempt_id'] for rows in native_task_runs(db, tasks).values()
                for r in rows if r.get('run_id') and r['attempt_id'] in waiting}
    if bindings:
        for run_id, data in db.execute("""SELECT id,json_object('state',data->>'$.state',
                'pending_requests',data->'$.pending_requests','stop_requested',data->'$.stop_requested',
                'local_exit_confirmed',data->'$.local_exit_confirmed')
                FROM core_partner_objects WHERE kind='run' AND id IN (SELECT value FROM json_each(?))""",
                (json.dumps(list(bindings)),)):
            actions = actionable(json.loads(data))
            if actions:
                pending[bindings[run_id]] = actions[0]['kind']
    return pending


def _status(item, info, runs, requests, files):
    flow = info['flow_state']
    current = [r for r in runs if (r['plan_id'],r['plan_version']) == (info['plan_id'],info['plan_version'])]
    if item['state'] == 'CANCELLED':
        return '已停止'
    if item['state'] == 'ACCEPTED':
        return '已结束'
    request = next((r for r in current if r['attempt_id'] in requests),None)
    if request:
        item.update(progress_action='request', progress_task_id=request['task_id'])
    if flow == 'PAUSED' or item['state'] in {'PAUSED','READY_FOR_ACCEPTANCE'} or info['paused_preparation']:
        item['progress_reason'] = ((info['reason'] if flow == 'PAUSED' else '') or item.get('pause_reason') or '')[:120]
        return '已暂停'
    if request:
        return '等你补充' if requests[request['attempt_id']] == 'input' else '等你授权'
    if flow == 'SCHEDULED':
        return '已计划'
    if flow == 'RESULTS_AVAILABLE' and info['plan_id'] and info['flow_plan'] == info['plan_id'] and info['flow_version'] == info['plan_version']:
        # An older delivery or an empty saved marker can remain in history, never advertise it as this round.
        if item.get('delivery_saved') and any(r['delivered'] and r['state']=='COMPLETED' for r in current):
            item['progress_action'] = 'delivery'
            return '已交付'
        return '流程已结束'
    if info['conversation_state'] == 'ABANDONED':
        return '已结束'
    if any(r['state'] == 'STOP_REQUESTED' for r in current):
        return '正在停止'
    if any(r['state'] in {'WAITING_INPUT','WAITING_APPROVAL'} for r in current):
        return '请求待核对'
    if flow == 'RUNNING' or any(r['state'] in ACTIVE for r in current):
        return '运行中'
    if current:
        last = current[0]
        if last['state'] in UNKNOWN:
            return '运行结果未知'
        if last['state'] in {'STOPPED','CANCELLED','STOPPED_RUNTIME'}:
            return '已停止'
        if last['state'] in {'FAILED','FAILED_NO_SEND','ERROR'}:
            return '运行失败'
        if last['state'] in {'COMPLETED','SUCCEEDED'}:
            if last['plan_id']:
                return '最近一步已结束'
            if (last['task_id'], last['attempt_id']) in files:
                item.update(progress_action='files', progress_task_id=last['task_id'])
                return '已交付'
            if last['has_reply']:
                item.update(progress_action='reply', progress_task_id=last['task_id'])
            return '已结束'
        return '已有运行记录'
    if info['conversation_state'] == 'DISCUSSING':
        return '讨论中'
    if info['plan_id']:
        return '已有历史运行' if runs or flow else '未开始'
    return '已登记'


def summarize(service, db, items):
    """Project and all-task views use the same state snapshot and verified record associations."""
    if not items:
        return
    ids = json.dumps([item['id'] for item in items])
    context = {r['id']: r for r in db.execute("""
        SELECT i.id,p.id AS plan_id,p.data->>'$.version' AS plan_version,coalesce(p.data->>'$.mode',c.data->>'$.mode') AS mode,
            f.data->>'$.state' AS flow_state,f.data->>'$.reason' AS reason,f.data->>'$.plan.id' AS flow_plan,
            f.data->>'$.plan.version' AS flow_version,
            f.data->>'$.updated' AS flow_at,c.data->>'$.state' AS conversation_state,
            c.data->>'$.paused_preparation' AS paused_preparation,
            coalesce(display.data->>'$.title',chat.data->>'$.title',c.data->>'$.title',
                (SELECT u.data->>'$.title' FROM work_item_records ref
                 JOIN collaboration u ON u.kind='ui_chat' AND u.id=ref.record_id
                 WHERE ref.item_id=i.id AND ref.kind='chat' ORDER BY ref.created DESC LIMIT 1)) AS chat_title,
            (SELECT json_group_array(DISTINCT coalesce(j.value->>'$.member.name',j.value->>'$.member.provider'))
             FROM json_each(p.data,'$.units') j) AS members
        FROM work_items i
        LEFT JOIN collaboration l ON l.kind='teamwork_current' AND l.id='teamwork-current:'||i.id
        LEFT JOIN collaboration p ON p.kind='teamwork_plan' AND p.id=l.data->>'$.plan_id' AND p.data->>'$.item_id'=i.id
        LEFT JOIN collaboration f ON f.kind='work_flow' AND f.id='work-flow:'||i.id AND f.data->>'$.item_id'=i.id
        LEFT JOIN collaboration c ON c.kind='work_cooperation_conversation' AND c.id='cooperation-conversation:'||i.id
        LEFT JOIN collaboration display ON display.kind='display' AND display.id='display:item:'||i.id
        LEFT JOIN collaboration w ON w.kind='workspace_collaboration' AND w.id='workspace-collaboration:'||i.id
        LEFT JOIN collaboration chat ON chat.kind='workspace_chat' AND chat.id=w.data->>'$.origin.chat_id'
        WHERE i.id IN (SELECT value FROM json_each(?))""", (ids,))}
    grouped = defaultdict(list)
    for row in db.execute("""WITH links AS (
        SELECT ref.item_id,ref.record_id AS task_id,NULL AS plan_id,NULL AS plan_version,NULL AS run_id,
            (SELECT id FROM attempts WHERE task_id=ref.record_id ORDER BY started DESC,id DESC LIMIT 1) AS attempt_id
        FROM work_item_records ref JOIN tasks exec ON exec.id=ref.record_id
        WHERE ref.kind='task' AND exec.spec->>'$.cooperative' IS NULL
            AND ref.item_id IN (SELECT value FROM json_each(?)) AND """ +
        service.work_records.visible('task','ref.record_id') + """
        UNION ALL
        SELECT u.data->>'$.item_id',a.task_id,u.data->>'$.plan_id',u.data->>'$.plan_version',u.id,a.id
        FROM collaboration u JOIN attempts a ON a.id=u.data->>'$.attempt_id'
            AND a.owner=u.data->>'$.owner' AND a.task_id=u.data->>'$.task_id'
        WHERE u.kind='work_unit_run' AND u.data->>'$.item_id' IN (SELECT value FROM json_each(?))
        )
        SELECT l.*,a.state,a.started,a.stop_requested,t.updated,t.spec->>'$.provider' AS provider,
               t.spec->>'$.execution'='partner_native' AS native,
               w.data->>'$.partner_title' AS partner_title, chat.data->>'$.title' AS chat_title,
               length(trim(a.result->>'$.answer'))>0 AS has_reply,
               l.run_id IS NOT NULL AND EXISTS (
                   SELECT 1 FROM collaboration f,json_each(f.data,'$.delivery') d
                   WHERE f.kind='work_flow' AND f.id='work-flow:'||l.item_id
                     AND d.value->>'$.run_id'=l.run_id AND d.value->>'$.task_id'=l.task_id
                     AND (d.value->>'$.manifest'!='{}' OR length(trim(a.result->>'$.answer'))>0)
               ) AS delivered
        FROM links l JOIN tasks t ON t.id=l.task_id JOIN attempts a ON a.id=l.attempt_id AND a.task_id=t.id
        LEFT JOIN collaboration w ON w.kind='workspace_work' AND w.id='workspace-work:'||l.task_id
            AND w.data->>'$.task_id'=l.task_id
        LEFT JOIN collaboration chat ON chat.kind='workspace_chat' AND chat.id=w.data->>'$.origin.chat_id'
        ORDER BY a.started DESC,a.id DESC""", (ids, ids)):
        grouped[row['item_id']].append(row)
    requests = _requests(db, [row for history in grouped.values() for row in history])
    files = {(task, attempt) for task, attempt in db.execute("""
        SELECT data->>'$.task_id',data->>'$.attempt_id' FROM collaboration
        WHERE kind='work_result' AND data->>'$.snapshot.manifest'!='{}'
          AND data->>'$.task_id' IN (SELECT record_id FROM work_item_records WHERE kind='task'
            AND item_id IN (SELECT value FROM json_each(?)))""",(ids,))}
    for item in items:
        info, runs = context[item['id']], grouped[item['id']]
        if info['mode']:
            item['mode'] = info['mode']
        names = [s for s in json.loads(info['members']) if s] or list(dict.fromkeys(r['provider'] for r in runs if r['provider']))
        title = _title(item, runs[0]['partner_title'] if runs else None, info['chat_title'] or (runs[0]['chat_title'] if runs else None))
        item.update(summary_title=title, partner_names=names,
                    progress_at=max(item['updated'], info['flow_at'] or 0, max((r['updated'] for r in runs), default=0)),
                    progress_state=_status(item, info, runs, requests, files))
