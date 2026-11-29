"""Inert, versioned connection for tests that save a paused goal."""
import json
import sqlite3
import time


def seed_goal_connection(root,db_path):
    from researchos.workdesk.partners.native_features import catalog
    release_id,release=next((key,row) for key,row in catalog().items() if row['partner_id']=='codex' and row['resume'].get('automatic'))
    component=root/'fixture-goal-component'
    component.mkdir(exist_ok=True)
    account=dict(id='fixture-goal-account',partner_id='codex',kind='official_login',label='验收账号',state='AUTHENTICATED',revision=1)
    connection=dict(id='fixture-goal-connection',partner_id='codex',account_id=account['id'],route='account',
                    revision=1,state='READY',release_id=release_id,release_snapshot=dict(path=str(component),version=release['version']))
    with sqlite3.connect(db_path) as db:
        db.execute('CREATE TABLE IF NOT EXISTS core_partner_objects(kind TEXT,id TEXT,revision INTEGER,data TEXT,updated REAL,PRIMARY KEY(kind,id))')
        for kind,row in [('account',account),('connection',connection)]:
            db.execute('INSERT INTO core_partner_objects(kind,id,revision,data,updated) VALUES(?,?,?,?,?)',
                       (kind,row['id'],1,json.dumps(row,ensure_ascii=False),time.time()))
    return {'connection_id':connection['id'],'connection_revision':'1'}
