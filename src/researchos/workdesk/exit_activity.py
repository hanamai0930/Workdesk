"""Read current dispatch owners and return bound, ordinary stop commands."""
from .store import ACTIVE, UNKNOWN, digest


def inspect(service):
    actions, waiting = [], []

    def action(command, identity, **payload):
        actions.append({'kind': command, 'key': command + ':' + digest(identity), 'payload': payload})

    with service.store.read() as db:
        # Read only identifiers and state. Conversation bodies and tool output may be large.
        for item, revision, fid, generation, flow_rev in db.execute("""
                SELECT w.id,w.revision,f.id,json_extract(f.data,'$.generation'),json_extract(f.data,'$.revision')
                FROM collaboration f JOIN work_items w ON w.id=json_extract(f.data,'$.item_id')
                WHERE f.kind='work_flow' AND json_extract(f.data,'$.state')='RUNNING'"""):
            action('work-item.flow', [fid, flow_rev], id=item, revision=revision, action='pause',
                   flow={'id':fid, 'generation':generation, 'revision':flow_rev})

        prep_kinds = tuple(p.kind for p in (service.fixed_preparation, service.leader_preparation, service.host_preparation))
        for item, revision, preparation, attempt in db.execute("""
                SELECT w.id,json_extract(c.data,'$.revision'),p.id,json_extract(p.data,'$.attempt_id')
                FROM collaboration p JOIN work_items w ON w.id=json_extract(p.data,'$.item_id')
                JOIN collaboration c ON c.kind='work_cooperation_conversation' AND c.id='cooperation-conversation:'||w.id
                WHERE p.kind IN (?,?,?) AND json_extract(p.data,'$.state')='PREPARING'
                  AND json_extract(p.data,'$.instance')=? AND w.state='OPEN' AND json_extract(c.data,'$.state')='RUNNING'
                  AND json_extract(c.data,'$.paused_preparation') IS NULL""", (*prep_kinds, service.instance)):
            action('work-item.cooperation-intervene', [item, revision, preparation, attempt], id=item, revision=revision,
                   action='interrupt', note='退出工作台，暂停当前方案准备。')

        for room, revision, pending in db.execute("""
                SELECT c.id,json_extract(c.data,'$.revision'),a.id FROM collaboration c
                LEFT JOIN attempts a ON a.id=json_extract(c.data,'$.pending.attempt_id')
                WHERE c.kind='discussion_room' AND (json_array_length(c.data,'$.queue')>0
                    OR (a.state IN (""" + ','.join('?' for _ in ACTIVE) + ") AND a.stop_requested=0))", tuple(ACTIVE)):
            action('discussion.stop', [room, revision, pending], id=room, revision=revision)

        for plan, version, activation in db.execute("""SELECT id,json_extract(data,'$.version'),json_extract(data,'$.queue_activation')
                FROM collaboration WHERE kind='plan' AND json_extract(data,'$.queue_state')='RUNNING'"""):
            action('plan.queue', [plan, activation or version], plan_id=plan, version=version, action='pause', activation=activation or version)
        for job, revision in db.execute("""SELECT id,json_extract(data,'$.revision') FROM collaboration
                WHERE kind='goal_job' AND json_extract(data,'$.state')='RUNNING'"""):
            action('planning.state', [job, revision], id=job, revision=revision, kind='goal_job', state='PAUSED')

        states = ','.join('?' for _ in ACTIVE)
        for attempt, task, owner, state, stopped in db.execute(
                'SELECT id,task_id,owner,state,stop_requested FROM attempts WHERE state IN (' + states + ') ORDER BY started', tuple(ACTIVE)):
            if stopped or state == 'STOP_REQUESTED':
                waiting.append('等待任务回合退出：' + attempt)
            else:
                action('task.pause', [task,attempt,owner], task_id=task,attempt_id=attempt,owner=owner)
        for attempt, in db.execute(
                'SELECT id FROM attempts WHERE worker_instance=? AND stop_requested=1 AND state IN ('
                + ','.join('?' for _ in UNKNOWN) + """) AND COALESCE(json_extract(reconciliation,'$.known_local_scopes_exited'),0)=0
                AND NOT (COALESCE(json_extract(result,'$.known_tools_exited'),0)=1
                         AND COALESCE(json_extract(result,'$.owned_job.active_processes'),-1)=0)""", (service.instance,*UNKNOWN)):
            waiting.append('原任务停止后尚未核实本地退出：' + attempt)
        for turn, chat, stopped in db.execute("""SELECT id,json_extract(data,'$.chat_id'),json_extract(data,'$.stop_requested')
                FROM collaboration WHERE kind='ui_chat_turn' AND json_extract(data,'$.state') IN (""" + states + ')', tuple(ACTIVE)):
            if stopped:
                waiting.append('等待 Chat 请求结束：' + turn)
            else:
                action('chat.api-stop', turn, id=chat, turn_id=turn)
        for run, state in db.execute("""SELECT id,json_extract(data,'$.state') FROM collaboration
                WHERE kind='extension_run' AND json_extract(data,'$.state') IN ('QUEUED','RUNNING','STOP_REQUESTED')"""):
            if state == 'STOP_REQUESTED':
                waiting.append('等待扩展调用退出：' + run)
            else:
                action('extension.stop', run, run_id=run)
        for op, task, attempt, owner, live, state, stopped in db.execute("""SELECT id,json_extract(data,'$.task_id'),
                json_extract(data,'$.attempt_id'),json_extract(data,'$.owner'),json_extract(data,'$.live'),
                json_extract(data,'$.state'),json_extract(data,'$.stop_requested') FROM collaboration
                WHERE kind='native_control' AND json_extract(data,'$.state') IN ('QUEUED','SEND_INTENT')"""):
            if stopped or (live and state == 'SEND_INTENT'):
                waiting.append('等待原生操作结束：' + op)
            else:
                action('native.control-stop', op, task_id=task, attempt_id=attempt, owner=owner, operation_id=op)

    for workers, label in ((service.workers, '任务'), (service.ui_features.chats.api.workers, 'Chat'),
                           (service.extensions.workers, '扩展'), (service.native_controls.jobs, '原生操作')):
        if any(worker['thread'].is_alive() for worker in list(workers.values())):
            waiting.append('正在等待' + label + '执行线程结束。')
    if service.account_setup.active():
        waiting.append('请先在账号连接页完成或取消登录。')
    if service.resources.active():
        waiting.append('正在等待额度查询结束。')
    return {'active': bool(actions or waiting), 'actions': actions, 'waiting': waiting}
