"""Read a public delivery summary on demand, bound to its saved attempt and file versions."""
import json
from pathlib import Path

from . import workspace
from .result_records import answer_names, delivered_answer, eligible_files
from .workspace_objects import present_blob
from .workspace_receipt_outcome import outcome
from .workspace_collaboration import for_item, RECEIPT
from .workspace_work import baseline_manifest, delivery_attempts, delivery_manifest, KIND


def summary(requirement, provider, answer, steps, files, report=None):
    if not answer or not answer.strip():
        return None
    answer = answer.strip()
    return {'requirement': requirement, 'provider': provider, 'answer': answer[:3200],
            'outcome': outcome(answer, has_files=bool(files), report=report),
            'truncated': len(answer) > 3200, 'steps': steps, 'files': files}


def independent(service, db, work, attempt_id):
    service.work_records.guard(db, 'task', work['task_id'])
    if attempt_id not in delivery_attempts(work):
        return None
    instruction = next((r for r in work['instructions'] if r['attempt_id'] == attempt_id), None)
    version = work['versions'].get(attempt_id)
    if not instruction or not version or version['attempt_id'] != attempt_id:
        return None
    attempt = service.store.attempt(attempt_id, db)
    if attempt['state'] != 'COMPLETED' or attempt['task_id'] != work['task_id']:
        return None
    provider = work['partner_id']
    steps = []
    if attempt.get('started'):
        steps.append({'provider': provider, 'label': '开始处理本轮委托', 'at': attempt['started']})
    if instruction.get('continuation') == 'handoff':
        steps.append({'provider': provider, 'label': '在新会话接续原任务', 'at': instruction['at']})
    validation = (attempt.get('result') or {}).get('validation') or {}
    checks = list((validation.get('latest_checks') or {}).values())
    if checks:
        passed = sum(row.get('exit_code') == 0 and not row.get('cancelled') for row in checks)
        steps.append({'provider': provider, 'label': f'运行项目检查，{passed}/{len(checks)} 项通过', 'at': version['at']})
    commands = [row for row in validation.get('native_command_observations', []) if type(row.get('exit_code')) is int]
    if commands:
        passed = sum(row['exit_code'] == 0 for row in commands)
        steps.append({'provider': provider, 'label': f'执行本机命令，{passed}/{len(commands)} 条正常退出', 'at': version['at']})
    before = baseline_manifest(work, instruction)
    files = []
    manifest = delivery_manifest(work, version)
    for name in version.get('file_order') or manifest:
        entry = manifest[name]
        files.append({'file': name, 'sha256': entry['sha256'], 'bytes': entry['bytes']})
        original = before.get(name)
        if not original or original['sha256'] != entry['sha256']:
            steps.append({'provider': provider, 'label': ('更新' if original else '新建') + ' ' + name,
                          'at': version['at']})
    answer = delivered_answer(db, attempt)
    unarchived = any(name not in manifest for name in answer_names(Path(attempt['workspace']), answer))
    if not files:
        steps.append({'provider': provider, 'label': '原回复包含文件链接，仅供参考' if unarchived else '交付文字结果', 'at': version['at']})
    steps.sort(key=lambda step: step['at'])
    preview = summary(instruction['text'], provider, answer, steps, files, (attempt.get('result') or {}).get('delivery_report'))
    if preview and unarchived:
        preview['unarchived'] = True
        preview['current_files'] = current_names(service, db, work, attempt, answer)
    if preview and version.get('verification'):
        preview['verification'] = version['verification']['state']
    return preview


def current_names(service, db, work, attempt, answer):
    if (work['instructions'][-1]['attempt_id'] != attempt['id']
            or (work.get('delivery') or {}).get('attempt_id') != attempt['id']):
        return []
    project = service.file_inspector.project(db, work['project_id'])
    if Path(project['root']) != Path(attempt['workspace']):
        return []
    task = service.store.task(work['task_id'], db)
    names, _ = eligible_files(task, attempt, list(answer_names(Path(attempt['workspace']), answer)), reference=True)
    manifest = delivery_manifest(work, work['delivery'])
    return [name for name in names if name not in manifest]


def current_file(service, work_id, attempt_id, name, *, metadata=False):
    with service.store.read() as db:
        work = service.collaboration.get(db, KIND, work_id)
        preview = independent(service, db, work, attempt_id)
        if not preview or name not in preview.get('current_files', []):
            raise ValueError('此回合未核实该工作区文件。')
        project = service.file_inspector.project(db, work['project_id'])
        workspace.select_files(project['root'], [name], service.locations.data, directories=False)
        if metadata:
            return workspace.describe_file(project['root'], name)
        return present_blob(workspace.read_blob(project['root'], name), objects=True)


def cooperative(service, db, work_id, attempt_id):
    contract = for_item(db, work_id)
    if not contract:
        return None
    service.work_records.guard(db, 'item', work_id)
    receipt = db.execute("SELECT data FROM collaboration WHERE kind=? AND id=?",
                         (RECEIPT, 'collaboration-delivery:' + work_id)).fetchone()
    if not receipt or json.loads(receipt[0]).get('attempt_id') != attempt_id:
        return None
    current = service.work_flows.current(db, work_id)
    flow = service.work_flows.latest_delivery(db, current)
    if not flow or flow['plan'] != contract['plan']:
        return None
    steps = []
    final = None
    for entry in flow.get('delivery') or []:
        run = service.collaboration.get(db, 'work_unit_run', entry['run_id'])
        if (run['item_id'] != work_id or run['plan_id'] != contract['plan']['id']
                or run['plan_version'] != contract['plan']['version'] or run['unit_key'] != entry['key']
                or run['task_id'] != entry['task_id'] or service.work_records.display(db, 'task', run['task_id']).get('deleted')):
            continue
        attempt, task, result, exact = service.work_units.recorded_attempt(db, run)
        if not exact or attempt['state'] != 'COMPLETED':
            continue
        steps.append({'provider': task['spec']['provider'], 'label': entry['title'],
                      'at': result.get('ended_at') or run['created']})
        if entry['key'] == 'deliver' and attempt['id'] == attempt_id:
            final = (task['spec']['provider'], delivered_answer(db, attempt), result.get('delivery_report'),
                     [{'file': name, 'sha256': row['sha256'], 'bytes': row['bytes'], 'run_id': run['id']}
                      for name, row in entry['manifest'].items() if name == contract.get('output')])
    if not final:
        return None
    original = db.execute("SELECT json_extract(snapshot,'$.goal') FROM work_item_versions WHERE item_id=? AND revision=1",
                          (work_id,)).fetchone()
    provider, answer, report, files = final
    return summary(original[0] if original else contract['title'], provider, answer,
                   sorted(steps, key=lambda row: row['at']), files, report)


def view(service, work_id, attempt_id):
    with service.store.read() as db:
        if not work_id or not attempt_id:
            return {'preview': None}
        if work_id.startswith('workspace-work:'):
            work = service.collaboration.get(db, KIND, work_id)
            return {'preview': independent(service, db, work, attempt_id)}
        return {'preview': cooperative(service, db, work_id, attempt_id)}
