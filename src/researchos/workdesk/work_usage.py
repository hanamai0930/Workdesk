"""Accounting by business task and recorded execution step."""

from collections import defaultdict
import json
import time

from .usage_report import USAGE_CHAT_JOINS, USAGE_CHAT_TITLE, add, codex_records, empty, gateway_records, sdk_records, summary, call_context, work_context
from .partner_usage import work_report as partner_work_report
from .partner_usage import run_records as partner_receipts
from .usage_sources import UsageSources
from itertools import chain

MODEL_FIELDS = ('provider','partner_id','api_provider','account_id','account_label','route','run_id','model','billing_channel',
                'api_key_id','api_key_name','api_key_deleted')


def model_rows(models, runs=None):
    result = [{**(dict(zip(MODEL_FIELDS,key)) if len(key)==len(MODEL_FIELDS) else {'provider':key[0],'partner_id':key[0],'api_provider':None,
              'account_id':None,'account_label':None,'route':None,'run_id':None,'model':key[1]}),**summary(totals)} for key,totals in models.items()]
    for key, row in zip(models, result):
        row['run_ids'] = sorted((runs or {}).get(key, ())) if runs is not None else ([row['run_id']] if row['run_id'] else [])
        if runs is not None:
            row['run_id'] = row['run_ids'][0] if len(row['run_ids']) == 1 else None
    return result


def report(service, identity=None, *, api_provider='all', api_key_id='all'):
    item_visible = service.work_records.visible('item', 'i.id')
    task_visible = service.work_records.visible('task', 't.id')
    dialogue_visible = service.work_records.visible('dialogue', 'd.id')
    with service.store.read() as db:
        sources = UsageSources(db, api_provider, api_key_id)
        options = sources.options()
        partner_groups = partner_work_report(db, identity, sources=sources)
        if identity is not None and partner_groups:
            return {'task': partner_groups[0], 'usage_sources': options}
        # Frozen unit ownership or an unambiguous dispatch binds the costs.
        # Manually linked references can belong to a different business task.
        rows = db.execute(f"""
            WITH dispatches AS (
                SELECT json_extract(data,'$.task_id') AS task_id,
                    min(json_extract(data,'$.item_id')) AS item_id
                FROM collaboration WHERE kind='work_dispatch' GROUP BY task_id
                HAVING count(DISTINCT json_extract(data,'$.item_id'))=1
            ), owned AS (
                SELECT t.id,title,project_id,updated,
                    coalesce(json_extract(spec,'$.cooperative.item_id'),dispatches.item_id) AS item_id,
                    json_extract(spec,'$.cooperative.plan_id') AS plan_id,
                    json_extract(spec,'$.cooperative.unit_key') AS unit_key,
                    json_extract(spec,'$.cooperative.discussion') AS discussion,
                    json_extract(spec,'$.cooperative.room_id') AS room_id,
                    json_extract(spec,'$.cooperative.room_operation') AS room_operation,
                    json_extract(spec,'$.cooperative.preparation_id') AS preparation_id,
                    json_extract(spec,'$.work_mode') AS work_mode,
                    json_extract(spec,'$.provider') AS provider,json_extract(spec,'$.model') AS model
                FROM tasks AS t LEFT JOIN dispatches ON dispatches.task_id=t.id
                WHERE coalesce(json_extract(spec,'$.interaction'),'')!='chat'
            )
            SELECT t.*,coalesce(i.id,room.id,d.id,t.id) AS group_id,
                coalesce(nullif(json_extract(display.data,'$.title'),''),i.title,json_extract(room.data,'$.title'),json_extract(d.data,'$.title'),t.title) AS group_title,
                {USAGE_CHAT_TITLE},p.name AS project,p.id AS group_project_id,COALESCE(i.updated,t.updated) AS group_updated,
                json_extract(conversation.data,'$.mode') AS conversation_mode
            FROM owned t LEFT JOIN work_items i ON i.id=t.item_id
            LEFT JOIN collaboration room ON room.kind='discussion_room' AND room.id=t.room_id
            LEFT JOIN collaboration conversation ON conversation.kind='work_cooperation_conversation'
                AND conversation.id='cooperation-conversation:'||i.id
            {USAGE_CHAT_JOINS}
        WHERE (i.id IS NULL OR {item_visible})
              AND (i.id IS NOT NULL OR (d.id IS NOT NULL AND {dialogue_visible})
                   OR (d.id IS NULL AND {task_visible}))
              AND (EXISTS (SELECT 1 FROM attempts WHERE task_id=t.id) OR ? IN (t.id,i.id,d.id))
            ORDER BY t.updated DESC,t.id
        """, (identity,)).fetchall()
        if identity is not None:
            selected = next((row['group_id'] for row in rows if identity in (row['id'],row['group_id'])),None)
            if selected is None:
                item = db.execute(f"""
                    SELECT i.id,i.title,i.updated,p.name AS project,
                           json_extract(c.data,'$.mode') AS mode
                    FROM work_items i LEFT JOIN projects p ON p.id=i.project_id
                    LEFT JOIN collaboration c ON c.id='cooperation-conversation:'||i.id
                         AND c.kind='work_cooperation_conversation'
                    WHERE i.id=? AND {item_visible}
                """, (identity,)).fetchone()
                if not item:
                    raise ValueError('找不到这项工作的用量记录。')
                return {'task': {**dict(item), 'models': [], 'steps': []}, 'usage_sources': options}
            rows = [row for row in rows if row['group_id']==selected]
        if not rows:
            return {'tasks': partner_groups, 'usage_sources': options}

        plans = {}
        for row in db.execute("SELECT id,data FROM collaboration WHERE kind='teamwork_plan'"):
            plan = json.loads(row['data'])
            plans[row['id']] = (plan.get('mode'), {unit['key']:unit['title'] for unit in plan.get('units',[])})
        tasks = {row['id']: row for row in rows}
        groups = {}
        for row in rows:
            plan_mode = plans.get(row['plan_id'],(None,{}))[0]
            group = groups.setdefault(row['group_id'], {'id':row['group_id'],'title':row['group_title'],'chat_title':row['chat_title'],
                'project':row['project'],'project_id':row['group_project_id'],
                'mode':'discussion' if row['room_id'] else row['conversation_mode'] or plan_mode or row['work_mode'] or 'independent',
                'updated':row['group_updated'],'models':defaultdict(empty),'steps':[]})
            group['updated'] = max(group['updated'], row['updated'])

        by_attempt = defaultdict(lambda: defaultdict(empty))
        calls_by_attempt = defaultdict(list)
        runs_by_group = defaultdict(lambda: defaultdict(set))
        contexts = work_context(db, service) if identity is not None else {}
        end = time.time()
        receipts=chain(*(reader(db,0,end) for reader in (gateway_records,sdk_records,codex_records)),
                       partner_receipts(db,0,end,parent_task_ids=tasks))
        for receipt in receipts:
            task = tasks.get(receipt['task_id'])
            if task is None or not sources.include(receipt):
                continue
            key = tuple(receipt.get(field) for field in MODEL_FIELDS)
            add(by_attempt[receipt['attempt_id']][key], receipt)
            if identity is not None:
                calls_by_attempt[receipt['attempt_id']].append(call_context(receipt, contexts))
            # Task totals group the same account/key/model across runs; attempt
            # details below retain the exact native run identity.
            group_key = (*key[:6], None, *key[7:])
            add(groups[task['group_id']]['models'][group_key], receipt)
            if receipt.get('run_id'):
                runs_by_group[task['group_id']][group_key].add(receipt['run_id'])

        # A versioned execution reservation preserves the requested model when
        # a run has no token receipt or the current task model later changed.
        for attempt in db.execute("""
            SELECT a.id,a.task_id,a.started,a.state,
                json_extract(a.result,'$.ended_at') AS ended,
                (SELECT json_extract(e.payload,'$.configuration_snapshot.model') FROM events e
                 WHERE e.task_id=a.task_id AND e.attempt_id=a.id AND e.kind='execution_reserved'
                 ORDER BY e.seq LIMIT 1) AS model,
                (SELECT SUM(r.reserved_cny) FROM requests r WHERE r.attempt_id=a.id) AS reserved
            FROM attempts a ORDER BY a.started,a.id
        """):
            task = tasks.get(attempt['task_id'])
            if task is None:
                continue
            group = groups[task['group_id']]
            models = by_attempt.get(attempt['id'])
            if not models and sources.filtered:
                continue
            group['started'] = max(group.get('started', 0), attempt['started'] or 0)
            if not models:
                key = (task['provider'], attempt['model'] or task['model'] or '未知型号')
                models = {key: empty()}
                group['models'].setdefault(key, empty())
            if identity is not None:
                units = plans.get(task['plan_id'], (None,{}))[1]
                discussion = ('讨论整理草稿' if task['room_operation']=='organize' else '自由讨论') if task['room_id'] else {
                    'expert':'第 0 轮 · 专家讨论','host':'第 0 轮 · 需求澄清'}.get(task['discussion'])
                started, ended = attempt['started'], attempt['ended']
                ended = ended if type(ended) in (int,float) and ended >= started else None
                group['steps'].append({'id': attempt['id'], 'task_id': task['id'],
                    'title': discussion or ('方案准备' if task['preparation_id'] else None)
                    or units.get(task['unit_key']) or (task['title'] if task['unit_key'] else None),
                    'started': started, 'ended': ended, 'state': attempt['state'],
                    'reserved': attempt['reserved'],
                    'calls': sorted(calls_by_attempt[attempt['id']], key=lambda row: (row['at'], row['id'])),
                    'models': model_rows(models)})
        for group in groups.values():
            group['models'] = model_rows(group['models'], runs_by_group[group['id']])
        visible = (group for group in (*groups.values(), *partner_groups)
                   if identity is not None or not sources.filtered or group['models'])
        ordered = sorted(visible, key=lambda group: (-(group.get('started') or group['updated']), group['id']))
        return {'task': ordered[0], 'usage_sources': options} if identity is not None else {'tasks': ordered, 'usage_sources': options}
