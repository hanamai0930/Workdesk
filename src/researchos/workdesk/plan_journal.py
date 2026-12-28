"""User-visible arrangements. A note never calls a partner or changes an authorization."""
from datetime import datetime
import json
import time
from urllib.parse import quote

from .contracts import bounded_text
from .store import digest, uid

PLAN = 'partner_plan'
NOTE = 'plan_adjustment'
CHANGE = 'partner_plan_change'
KINDS = (PLAN, 'scheduled_job', 'goal_job', 'cooperative_job', 'work_flow', 'tool_schedule', 'ui_schedule')
TYPES = {'once': '单次预约', 'repeat': '周期任务', 'goal': '持续目标'}
STATES = {'PROPOSED': '伙伴已安排', 'ACTIVE': '已安排', 'RUNNING': '进行中', 'DISPATCHED': '已发送',
          'COMPLETE': '已结束', 'COMPLETED': '已完成', 'SUCCEEDED': '已完成', 'CANCELLED': '已取消',
          'FAILED': '未完成', 'FAILED_NO_SEND': '未发送', 'PAUSED': '已暂停', 'STOPPED': '已停止',
          'STOP_REQUESTED': '正在停止', 'STOPPED_RUNTIME': '本地已停止', 'WAITING_INPUT': '等待补充',
          'WAITING_APPROVAL': '等待审批', 'SCHEDULED': '已预约', 'QUEUED': '已排队', 'RESERVED': '准备中',
          'RESULTS_AVAILABLE': '已有交付', 'EXPIRED': '已过期', 'MISSED': '已错过'}
NAMES = {'codex':'ChatGPT', 'deepseek':'DeepSeek', 'claude':'Claude', 'gemini':'Gemini',
         'grok':'Grok','qwen':'Qwen','kimi':'Kimi','glm':'GLM'}


def _get(db, kind, key):
    raw = db.execute('SELECT data FROM collaboration WHERE kind=? AND id=?', (kind, key)).fetchone()
    return json.loads(raw[0]) if raw else {}


def _rows(db, kind):
    for raw, in db.execute('SELECT data FROM collaboration WHERE kind=? ORDER BY updated DESC', (kind,)):
        yield json.loads(raw)


def _at(value):
    if type(value) in (float, int) and 0 < value < 100000000000000:
        return value / 1000 if value > 100000000000 else value
    return None


def _ref(kind, key):
    return kind + '/' + key


def _scope(origin):
    return (origin.get('chat_id'), origin.get('channel') or 'group', origin.get('side') or 'chat')


def _href(origin, work_id=None, message=None):
    if not origin.get('chat_id'):
        return ''
    link = '#workspace/' + '/'.join(quote(str(part), safe='') for part in _scope(origin))
    if work_id:
        return link + '/task/' + quote(work_id, safe='')
    if message:
        return link + '/message/' + quote(message, safe='')
    return link


def _condition(row):
    if row.get('when') or row.get('criteria'):
        return row.get('when') or row['criteria']
    freq = str(row.get('frequency') or row.get('repeat') or '').lower()
    label = {'daily':'每天', 'weekly':'每周', 'hourly':'每小时'}.get(freq, '每小时' if row.get('interval') else '')
    due = _at(row.get('due') or row.get('start_at') or row.get('next_at') or row.get('first_at'))
    if not due:
        return label or '未记录时间'
    stamp = datetime.fromtimestamp(due).strftime('%Y-%m-%d %H:%M')
    return (label+' · ' if label else '') + stamp + '（本机时间）'


def _brief(row):
    return row.get('brief') or row.get('goal') or row.get('content') or row.get('title') or '原计划未记录说明'


def _snapshot(row, *, history=False):
    value = {'brief': _brief(row), 'when': _condition(row), 'title': row.get('title', '')}
    # Retain the type at execution without changing existing revision digests.
    if history and row.get('type') in TYPES:
        value['type'] = row['type']
    return value


def pending(db, ref):
    return [json.loads(raw) for raw, in db.execute(
        "SELECT data FROM collaboration WHERE kind=? AND json_extract(data,'$.ref')=? "
        "AND json_extract(data,'$.applied') IS NULL ORDER BY updated,id", (NOTE, ref))]


def unreviewed(db, kind, key):
    return bool(pending(db, _ref(kind, key)))


def _revision(kind, row, notes):
    return digest([kind, row.get('revision'), row.get('generation'), row.get('state'),
                   _snapshot(row), sorted(n['id'] for n in notes)])


def _owner(db, kind, row):
    task = row.get('task_id') or (row.get('target_id') if row.get('target_kind') == 'task' else None)
    project = row.get('project_id')
    item = row.get('item_id')
    provider = row.get('provider', '')
    origin = row.get('origin') or {}
    title = row.get('title')
    if task:
        meta = db.execute("SELECT project_id, json_extract(spec,'$.provider') FROM tasks WHERE id=?", (task,)).fetchone()
        if meta:
            project, provider = meta[0], meta[1] or provider
        work = _get(db, 'workspace_work', 'workspace-work:'+task)
        if work:
            origin = {**work['origin'], 'side':work.get('display_side','work')}
            title = work.get('partner_title') or work.get('title') or title
    if item:
        meta = db.execute('SELECT project_id,title FROM work_items WHERE id=?', (item,)).fetchone()
        if meta:
            project, title = meta
    name = db.execute('SELECT name FROM projects WHERE id=?', (project,)).fetchone()
    href = _href(origin, row.get('work_id') or (work.get('id') if task else None))
    if kind==PLAN and origin and not _get(db,'workspace_chat',origin.get('chat_id')):
        href = ''
    if not href and item:
        href = '#work-items/item/' + quote(item, safe='')
    if not href and task and meta:
        href = '#work-items/view-work/' + quote(task, safe='')
    if not href and row.get('target_kind') == 'chat':
        href = '#chat/' + quote(row['target_id'], safe='')
    if kind == 'tool_schedule':
        title = (name[0]+' · ' if name else '')+'工具预约'
    title = ' '.join((title or '未命名计划').split())
    if title.startswith(('WORKDESK_', 'WD/')):
        title = '伙伴安排'
    partner = NAMES.get(provider,provider) or ('合作伙伴' if item else '项目工具' if kind=='tool_schedule' else '原工作')
    return dict(origin=origin, title=title[:100], project_id=project, project=name[0] if name else '',
                partner=(NAMES.get(provider) if kind==PLAN else None) or row.get('partner') or partner,
                href=href, task_id=task, item_id=item)


def _note_status(note):
    if note.get('applied'):
        return '伙伴已采纳'
    return '伙伴已读，待处理' if note.get('read_at') else '已保存，待伙伴确认'


def _editable(row, owner):
    return bool(owner['origin'] and owner['href']) and row.get('state') not in (
        'CANCELLED', 'EXPIRED', 'COMPLETE', 'COMPLETED')


def _identity(kind, row):
    return row['schedule_id'] if kind=='tool_schedule' else row['id']


def _category(kind, row):
    if kind == PLAN:
        return row['type']
    if kind == 'goal_job':
        return 'goal'
    frequency = str(row.get('frequency') or row.get('repeat') or '').lower()
    return 'repeat' if frequency in ('daily','weekly','hourly') or row.get('interval') else 'once'


class PlanJournal:
    def __init__(self, planning):
        self.planning = planning
        self.s = planning.s
        self.c = planning.c

    def annotate(self, db, p):
        if set(p) != {'ref','revision','note'} or not isinstance(p['ref'],str):
            raise ValueError('这里只能补充或调整计划要求。')
        kind, _, key = p['ref'].partition('/')
        row = _get(db,kind,key) if kind in KINDS else None
        if not row or kind=='work_flow' and not row.get('start_at'):
            raise ValueError('原计划已不存在。')
        if not _editable(row, _owner(db,kind,row)):
            raise ValueError('这条历史安排没有可接收调整的原对话。')
        notes = pending(db,p['ref'])
        if p['revision'] != _revision(kind,row,notes):
            raise ValueError('计划已更新，请重新核对后保存。')
        note = bounded_text(p['note'], '补充或调整', 2000).strip()
        if not note:
            raise ValueError('请先填写补充或调整。')
        change = {'id':'plan-note:'+uid(), 'ref':p['ref'], 'created':time.time(), 'text':note,
                  'source':p['revision'], 'before':_snapshot(row, history=True)}
        self.c.put(db, NOTE, change)
        return {'id':change['id'],'no_dispatch':True}

    def catalog(self, chat=None, channel=None, side=None):
        with self.s.store.read() as db:
            return self.build(db,chat,channel,side)

    def build(self, db, chat=None, channel=None, side=None):
        plans, changes, history = [], [], []
        notes, versions, tools = {}, {}, {}
        for row in _rows(db, NOTE):
            notes.setdefault(row['ref'], []).append(row)
        for row in (() if chat else _rows(db, CHANGE)):
            versions.setdefault(row['ref'], []).append(row)
        for row in (() if chat else _rows(db, 'tool_schedule_round')):
            tools.setdefault(row['schedule_id'], []).append(row)
        cooperative = list(_rows(db, 'cooperative_job'))
        cycles = {(j['item_id'], i.get('flow_generation')) for j in cooperative for i in [*j['cycles'],j]}
        for kind in KINDS:
            for row in cooperative if kind=='cooperative_job' else _rows(db,kind):
                if kind=='work_flow' and (not row.get('start_at') or (row['item_id'],row.get('generation')) in cycles):
                    continue
                key = _identity(kind,row)
                ref = _ref(kind,key)
                if chat and ((kind==PLAN and _scope(row.get('origin',{}))!=(chat,channel or 'group',side or 'chat')) or
                             (kind!=PLAN and ref not in notes)):
                    continue
                meta = _owner(db,kind,row)
                editable = _editable(row, meta)
                origin = meta.pop('origin')
                if chat and _scope(origin) != (chat, channel or 'group', side or 'chat'):
                    continue
                waiting = sorted((n for n in notes.get(ref,[]) if not n.get('applied')),key=lambda n:n['created'])
                category = _category(kind,row)
                status = STATES.get(row.get('state'),'状态待核对')
                last = row.get('progress') or status
                if kind in ('scheduled_job','cooperative_job') and row.get('state')=='RUNNING' and row.get('phase')!='CYCLE':
                    last = '已预约'
                entry = {**meta, 'ref':ref, 'id':key,'type':category,'category':TYPES[category],
                         'state':row.get('state'), 'status':last,'when':_condition(row),'brief':_brief(row),
                         'revision':_revision(kind,row,waiting), 'created':_at(row.get('created')),
                         'pending':[{'text':n['text'],'created':n['created'],'status':_note_status(n)} for n in waiting],
                         'editable':editable,
                         'trigger':row.get('trigger','')}
                if chat and row.get('wake') and kind == PLAN and row.get('state') in ('ACTIVE','PROPOSED'):
                    entry.update(wake=row['wake'], origin=origin)
                plans.append(entry)
                if chat:
                    continue
                for note in notes.get(ref, []):
                    changes.append({'ref':ref, 'id':note['id'], 'at':note['created'], 'who':'我', 'what':'补充或调整',
                                    'text':note['text'], 'status':_note_status(note),
                                    'title':note['before'].get('title') or entry['title'],
                                    'category':TYPES.get(note['before'].get('type'),entry['category']),
                                    'when':note['before']['when']})
                if kind==PLAN:
                    for version in versions.get(ref,[]):
                        changes.append({**version, 'category':TYPES.get(version.get('type'),entry['category']),
                                        'who':'我' if version['who']=='我' else entry['partner']})
                else:
                    changes.append({'ref':ref,'id':'created:'+ref,'at':entry['created'],'who':'原记录',
                                    'what':'原有安排','text':entry['brief'],'when':entry['when'],'status':'已登记'})
                for i, run in enumerate(row.get('runs') or row.get('rounds') or row.get('cycles') or tools.get(key,[])):
                    at = _at(run.get('at') or run.get('finished'))
                    state = run.get('state')
                    link = run.get('href') or meta['href']
                    if kind==PLAN and not meta['href']:
                        link = ''
                    if run.get('attempt_id'):
                        info = db.execute('SELECT state,started FROM attempts WHERE id=? AND task_id=?',
                                          (run['attempt_id'],run.get('task_id'))).fetchone()
                        if info:
                            state, at = info[0],info[1]
                    if run.get('finished') and run.get('delivery'):
                        state = 'RESULTS_AVAILABLE'
                    snapshot = run.get('snapshot') or {}
                    history.append({'ref':ref,'id':str(run.get('round_id') or run.get('attempt_id') or ref+':'+str(i)),
                                    'at':at,'who':entry['partner'],'what':snapshot.get('title') or entry['title'],
                                    'category':TYPES.get(snapshot.get('type'),entry['category']),
                                    'result':run.get('result') or '', 'text':snapshot.get('brief') or '旧记录未保留当时的安排。',
                                    'when':snapshot.get('when') or '', 'href':link,'status':STATES.get(state,'结果未知')})
        plans.sort(key=lambda p: (bool(p['pending']),p['created'] or 0),reverse=True)
        for rows in (history,changes):
            rows.sort(key=lambda r:r['at'] or 0,reverse=True)
        return {'plans':plans,'changes':changes,'history':history,'no_dispatch':True}

    def handlers(self):
        from . import plan_wake
        return {'planning.annotate':self.annotate,
                'planning.allow-wake':lambda db,p:plan_wake.authorize(self,db,p),
                'planning.wake':lambda db,p:plan_wake.fire(self,db,p)}

    def tick(self):
        from .plan_wake import tick
        tick(self)
