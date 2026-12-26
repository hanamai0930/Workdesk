"""Explicit selection of frozen files from visible independent Work deliveries."""
import json
from pathlib import PurePosixPath
import re

from . import memory_privacy, workspace
from .workspace_work import delivery_attempts, delivery_manifest, display_title


def supported(file, size):
    return 0 <= size <= workspace.MAX_BINARY and re.fullmatch(r'\.[a-z0-9]{1,12}', PurePosixPath(file).suffix.lower())


def catalog(service, chat_id, query=''):
    with service.store.read() as db:
        destination = service.workspace_chats.chat(db, chat_id)
        projects = {p['id']: p['name'] for p in service.work_records.projects(db)}
        chats = {c['id']: c['project_id'] for c in service.collaboration.all(db, 'workspace_chat')}
        service.work_records.guard_project(db, destination['project_id'])
        visible = service.work_records.visible('task', "json_extract(w.data,'$.task_id')")
        rows = db.execute(f"SELECT w.data FROM collaboration AS w WHERE w.kind='workspace_work' AND {visible}")
        items = []
        needle = query.casefold().strip()
        for row in rows:
            work = json.loads(row[0])
            project = work['project_id']
            origin = work['origin']['chat_id']
            if project not in projects or chats.get(origin) != project or memory_privacy.protected_work(work):
                continue
            work['title'] = display_title(work)
            for number, attempt in enumerate(delivery_attempts(work), 1):
                version = work['versions'].get(attempt)
                if not version:
                    continue
                for file, record in delivery_manifest(work, version).items():
                    if not supported(file, record['bytes']) or needle not in ' '.join((file, projects[project], work['title'])).casefold():
                        continue
                    items.append({'file':file, 'sha256':record['sha256'], 'project':projects[project],
                                  'title':work['title'], 'number':number, 'at':version['at'],
                                  'rank':0 if origin == chat_id else 1 if project == destination['project_id'] else 2,
                                  'version':{'id':work['id'], 'attempt_id':attempt, 'tab':'after'}})
        items.sort(key=lambda item:(item['rank'], -item['at'], item['file']))
        return {'files':items[:60], 'more':len(items)>60}
