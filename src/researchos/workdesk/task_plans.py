"""User-written task drafts. Saving a draft never creates a Work item or a schedule."""

import json
import time

from .contracts import bounded_text
from .store import uid


KIND = 'task_plan'


class TaskPlans:
    def __init__(self, service):
        self.s = service

    def projects(self, db):
        return {p['id']: {'id': p['id'], 'name': p['name'],
                          'archived': bool(p['archived'] or p.get('archived_by_parent'))}
                for p in self.s.workspace_chats.locations.catalog(db, measure=False)
                if p['kind'] != 'pure' and not p.get('directory_execution_only')}

    @staticmethod
    def require_project(projects, project):
        if project is not None and (not isinstance(project, str) or project not in projects or projects[project]['archived']):
            raise ValueError('所属项目已归档或不可用，请重新选择。')

    @staticmethod
    def get(db, identity, revision=None):
        if not isinstance(identity, str) or not identity.startswith('task-plan:'):
            raise ValueError('请选择一条任务草稿。')
        row = db.execute('SELECT data FROM collaboration WHERE kind=? AND id=?', (KIND, identity)).fetchone()
        if not row:
            raise ValueError('任务草稿已删除。本窗口的输入仍保留。')
        plan = json.loads(row[0])
        if revision is not None and (type(revision) is not int or revision != plan['revision']):
            raise ValueError('任务草稿已在其他窗口更改，请重新选择最新内容。本窗口的输入仍保留。')
        return plan

    def save(self, db, payload):
        if set(payload) not in ({'title', 'body', 'project_id'}, {'id', 'revision', 'title', 'body', 'project_id'}):
            raise ValueError('请填写任务草稿标题和正文，并核对所属项目。')
        title = bounded_text(payload['title'], '任务草稿标题', 160)
        body = payload['body']
        bounded_text(body, '任务草稿正文', 80000)
        if '\n' in title or '\r' in title or '\0' in title + body:
            raise ValueError('标题须为单行，正文只能包含文字。')
        if 'id' in payload and type(payload['revision']) is not int:
            raise ValueError('请输入任务草稿的当前版本。')
        now = time.time()
        row = (self.get(db, payload['id'], payload['revision']) if 'id' in payload else
               {'id': 'task-plan:' + uid(), 'revision': 0, 'created': now})
        project = payload['project_id']
        self.require_project(self.projects(db), project)
        row.update(project_id=project, title=title, body=body, updated=now, revision=row['revision'] + 1)
        self.s.collaboration.put(db, KIND, row)
        # Neither command receipts nor the event stream need a second copy of the draft.
        return {'id': row['id'], 'revision': row['revision'], 'no_dispatch': True}

    def delete(self, db, payload):
        if set(payload) != {'id', 'revision'} or type(payload['revision']) is not int:
            raise ValueError('请核对要删除的任务草稿及其版本。')
        row = self.get(db, payload['id'], payload['revision'])
        db.execute('DELETE FROM collaboration WHERE kind=? AND id=?', (KIND, row['id']))
        return {'deleted': row['id'], 'no_dispatch': True}

    def catalog(self, args):
        with self.s.store.read() as db:
            if 'id' in args:
                return {'draft': self.get(db, args['id'][0]), 'no_dispatch': True}
            projects = self.projects(db)
            drafts = [dict(row) for row in db.execute("""
                SELECT id, data->>'$.title' title, data->>'$.project_id' project_id,
                       data->>'$.revision' revision, data->>'$.updated' updated
                FROM collaboration WHERE kind=? ORDER BY updated DESC, id""", (KIND,))]
            result = {'drafts': drafts, 'projects': list(projects.values()), 'no_dispatch': True}
            if args.get('destinations') == ['1']:
                result['chats'] = [dict(row) for row in db.execute("""
                    SELECT id, data->>'$.title' title, data->>'$.project_id' project_id
                    FROM collaboration WHERE kind='workspace_chat' AND NOT coalesce(data->>'$.archived',0)
                    AND coalesce(data->>'$.workspace_owner_id',data->>'$.project_id','')=coalesce(data->>'$.project_id','')
                    ORDER BY updated DESC, id""")
                    if row['project_id'] is None or row['project_id'] in projects and not projects[row['project_id']]['archived']]
            return result

    def append_for_discussion(self, db, selection, chat, text):
        """Read once in the send transaction. Never interpret the quoted body as UI commands."""
        if (not isinstance(selection, dict) or set(selection) != {'id', 'revision', 'project_id'}
                or type(selection['revision']) is not int):
            raise ValueError('请从草稿箱明确选择一条已保存的任务草稿。')
        row = self.get(db, selection['id'], selection['revision'])
        project = chat['project_id']
        if (selection['project_id'] != project or chat.get('archived')
                or row['project_id'] is not None and row['project_id'] != project
                or chat.get('workspace_owner_id') not in (None, project)):
            raise ValueError('聊天与草稿的所属项目不一致，请回到原项目选择草稿。')
        if self.s.workspace_chats.locations.kind(db, project) != 'pure':
            self.require_project(self.projects(db), project)
        body = (f"{text}\n\n引用任务草稿《{row['title']}》（第 {row['revision']} 版）"
                f"\n以下内容仅供讨论，请先和我核对，等我确认后再开始工作。\n\n{row['body']}")
        if len(body) > 16000:
            raise ValueError('草稿与本条消息合计超过 16000 字，请精简后再发送。')
        return body, row['title']
