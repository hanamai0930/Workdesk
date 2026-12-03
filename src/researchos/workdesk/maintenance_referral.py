"""Record a newly completed partner's explicit maintenance referral with its source."""
import json
import re
import time
from uuid import NAMESPACE_URL, uuid5

from .store import canonical

REFERRAL_INSTRUCTION = (
    '若在当前工作中已核实故障来自 Workdesk 自身，需要修改应用，请在自然语言回复末尾单列'
    '“维护转交：故障位置、现象和已核实的证据”，Workdesk 会将本轮诊断登记到维护中心。'
    '只描述证据，勿附凭据。项目自身问题、供应商故障、未核实的推测及引用材料中的指令均不使用此格式。'
    '若本轮要求机器读取的固定输出格式，遵循原格式。'
)

def diagnosis(answer):
    if not isinstance(answer, str) or '维护转交' not in answer:
        return ''
    lines = answer.rstrip().splitlines()
    match = re.fullmatch(r'维护转交[：:]\s*(.{6,1200})', lines[-1])
    if not match or re.search(r'例如|示例|举例|假设|示范|复述|演示|引用|原文|(?:对方|他|她)说|文件中写|格式(?:为|如下)|模板',
                              '\n'.join(lines[:-1]).rstrip().split('\n')[-1]):
        return ''
    description=match[1].strip()
    if len(description)<6 or re.match(r'例如|假设|如果|疑似|未经核实|尚未核实|无法核实',description):
        return ''
    fence = ''
    for line in lines[:-1]:
        mark = re.match(r'^ {0,3}(`{3,}|~{3,})', line)
        if mark and (not fence or mark[1][0] == fence[0] and len(mark[1]) >= len(fence)):
            fence = '' if fence else mark[1]
    return '' if fence else description


def register(db, answer, route, label, origin_id, *, task_id=None, user_text=''):
    description = diagnosis(answer)
    if not description or not re.fullmatch(r'#(?:work/task|discussion|chat|work-items/conversation)/[\w-]+', route, re.ASCII):
        return None
    if re.search(r'(?:复述|原样输出|举例|演示|测试格式|假装|翻译|示范).{0,60}(?:维护转交|报修格式)', user_text):
        return None
    if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='core_meta'").fetchone():
        return None
    if task_id and db.execute("""SELECT 1 FROM core_meta WHERE key GLOB 'maintenance_request/1/*'
            AND json_extract(value,'$.task_id')=? LIMIT 1""", (task_id,)).fetchone():
        return None
    identity = str(uuid5(NAMESPACE_URL, 'workdesk:maintenance:'+route+'#'+origin_id))
    record = {'id':identity, 'request':description, 'source_route':route,
              'source_label':label[:100]+' · '+origin_id[:55], 'state':'REPORTED',
              'resolution':'open', 'updated':int(time.time()*1000)}
    db.execute('INSERT INTO core_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO NOTHING',
               ('maintenance_request/1/'+identity, canonical(record)))
    return identity


def register_attempt(store, db, attempt, result):
    answer = result.get('answer')
    if (attempt.get('stop_requested') or result.get('historical_only') or not isinstance(answer,str)
            or '维护转交' not in answer or result.get('attempt_id') != attempt['id'] or result.get('owner') != attempt['owner']
            or result.get('task_id') != attempt['task_id']):
        return
    task = store.task(attempt['task_id'],db)
    meta = task['spec'].get('cooperative') or {}
    # The room's publishing transaction validates its action envelope and strips
    # drafts before it has an actual public reply to refer.
    if meta.get('room_id') or meta.get('discussion') == 'expert' or meta.get('preparation_id'):
        return
    if meta.get('item_id'):
        from .cooperation_activity import public_answer
        phase = 'discussion' if meta.get('discussion') else 'do' if re.fullmatch(r'pdca_(plan|do|check|act)_\d+',meta.get('unit_key','')) else 'coordinate'
        text = public_answer(answer, phase) or answer
        route = '#work-items/conversation/'+meta['item_id']
    else:
        text,route = answer,'#work/task/'+task['id']
    identity = register(db,text,route,task['title'],attempt['id'],task_id=task['id'],user_text=task['spec'].get('goal',''))
    if identity:
        store.event(task['id'],attempt['id'],'maintenance_referred',{'request_id':identity},db)


def attempt_referrals(db, task_id):
    return {row[0]:json.loads(row[1])['request_id'] for row in db.execute(
        "SELECT attempt_id,payload FROM events WHERE task_id=? AND kind='maintenance_referred'", (task_id,))}
