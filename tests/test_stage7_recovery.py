"""Portable preferences and restored project execution ownership."""
import json
import sqlite3
import tempfile
import unittest

from researchos.workdesk import desktop_preferences
from researchos.workdesk.persistence import Persistence


class Stage7Recovery(unittest.TestCase):
    def test_portable_values_are_atomic_and_exclude_permissions(self):
        with tempfile.TemporaryDirectory() as root:
            before = desktop_preferences.read(root)
            selected = {name: before[name] for name in desktop_preferences.PORTABLE_KEYS}
            package = {'format': 'workdesk-preferences/1', 'values': {**selected, 'launch': 'work'}, 'expected': selected}
            desktop_preferences.save(root, 'portable', package)
            self.assertEqual(desktop_preferences.read(root)['launch'], 'work')
            with self.assertRaisesRegex(ValueError, '已变化'):
                desktop_preferences.save(root, 'portable', package)
            with self.assertRaisesRegex(ValueError, '范围'):
                desktop_preferences.save(root, 'portable', {**package, 'values': {**selected, 'workAccess': {'codex':'full'}}})
            self.assertEqual(desktop_preferences.read(root)['workAccess'], before['workAccess'])

    def test_restore_fences_members_and_preserves_plan_history(self):
        with sqlite3.connect(':memory:') as db:
            db.execute('CREATE TABLE core_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL)')
            key = 'coordination/1/p'
            plan = {'project_id': 'p', 'revision': 5, 'state': 'ACTIVE', 'nodes': [{'state':'RECONCILE'}]}
            db.execute('INSERT INTO core_meta VALUES(?,?)', (key, json.dumps(plan)))
            with self.assertRaisesRegex(ValueError, '项目成员'):
                Persistence.pause_restored_coordination(db)
            plan['nodes'][0]['state'] = 'PENDING'
            db.execute('UPDATE core_meta SET value=? WHERE key=?', (json.dumps(plan),key))
            Persistence.pause_restored_coordination(db)
            latest = db.execute('SELECT value FROM core_meta WHERE key=?', (key,)).fetchone()[0]
            history = db.execute("SELECT value FROM core_meta WHERE key='coordination_history/1/p/000000000006'").fetchone()[0]
            self.assertEqual(latest, history)
            self.assertEqual(json.loads(latest)['state'], 'PAUSED')
            self.assertEqual(json.loads(latest)['nodes'], plan['nodes'])
