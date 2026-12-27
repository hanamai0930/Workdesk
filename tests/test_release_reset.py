"""The task-format boundary applies to one verified installation only."""
from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch
import uuid

from researchos.workdesk.paths import atomic_json

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'tools'))
import release_reset as reset


class ReleaseResetTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name).resolve()
        env = patch.dict(os.environ, LOCALAPPDATA=str(self.base / 'local'), USERPROFILE=str(self.base / 'home'))
        env.start()
        self.addCleanup(env.stop)
        self.old = self.base / 'Workdesk-1.2'
        self.new = self.base / 'Workdesk'
        self.old.mkdir()
        self.new.mkdir()
        atomic_json(self.new / 'release.json', dict(schema=1, profile_layout=1, product='Workdesk', channel='release'))
        self.root = reset.location(self.old)
        self.user = self.root / 'user'
        self.lib = self.user / 'libraries/main'
        self.lib.mkdir(parents=True)
        self.profile = dict(instance_id=str(uuid.uuid4()), schema=1, channel='release',
                            program_root=str(self.old), development_root=str(self.root), user_root=str(self.user),
                            python_executable=str(self.old / 'runtime/python/python.exe'), data_root=str(self.lib), ui_port=58127)
        atomic_json(self.root / 'instance.json', self.profile)
        atomic_json(self.user / 'config/locations.json', dict(schema=1, active_data=str(self.lib)))
        atomic_json(self.user / 'config/credential-references.json', dict(schema=1, revision='qa'))
        for name in ('components/.records/qa', 'user/workspace-files/qa', 'user/providers/partner-secrets/test.vault',
                     'user/runtime/history', 'user/config/preferences'):
            path = self.root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b'test')
        with closing(sqlite3.connect(self.lib / 'tasks.sqlite3')) as db, db:
            db.executescript("""CREATE TABLE meta(key,value);
                INSERT INTO meta VALUES('schema','3');
                CREATE TABLE core_partner_objects(kind,id,revision,data,updated);""")
            for kind in ('account','connection','chat-api-key','api-key','run','operation','preferred-route'):
                db.execute('INSERT INTO core_partner_objects VALUES(?,?,?,?,?)',
                           (kind, kind, 1, json.dumps({'id':kind}), 0))

    def test_reset_moves_only_verified_account_rows_and_keeps_working_files(self):
        def initialize(new, rows):
            self.assertEqual(new, self.new)
            self.assertEqual({row[0] for row in rows}, {'account','connection','chat-api-key','api-key'})
            self.assertFalse(self.lib.exists())
        with patch.object(reset, 'initialize', initialize):
            reset.reset(self.old, self.new, self.root)
        self.assertEqual(reset.location(self.new), self.root)
        self.assertFalse((self.user / 'config/preferences').exists())
        self.assertFalse((self.user / 'runtime/history').exists())
        self.assertTrue((self.user / 'config/credential-references.json').exists())
        for name in ('components/.records/qa','user/workspace-files/qa','user/providers/partner-secrets/test.vault'):
            self.assertEqual((self.root / name).read_bytes(), b'test')
        self.assertFalse(list(self.root.glob('reset-*')))
        with self.assertRaisesRegex(ValueError, '新格式'):
            reset.inspect(self.new, self.new, self.root)

    def test_failed_initialization_restores_profile_library_and_other_binding(self):
        link = reset.binding(self.new)
        link.parent.mkdir()
        link.write_bytes(b'0123456789abcdef')
        before = (self.lib / 'tasks.sqlite3').read_bytes()
        def fail(new, rows):
            self.lib.mkdir(parents=True)
            (self.lib / 'partial').write_bytes(b'partial')
            raise ValueError('test failure')
        with patch.object(reset,'initialize',fail), self.assertRaisesRegex(ValueError, 'test failure'):
            reset.reset(self.old, self.new, self.root)
        self.assertEqual(link.read_bytes(), b'0123456789abcdef')
        self.assertEqual(reset.read(self.root / 'instance.json'), self.profile)
        self.assertEqual((self.lib / 'tasks.sqlite3').read_bytes(), before)
        self.assertTrue((self.user / 'runtime/history').is_file())
        self.assertFalse((self.root / reset.FORMAT).exists())
        self.assertFalse(list(self.root.glob('reset-*')))

    def test_refuses_foreign_profile_and_external_library(self):
        with self.assertRaises(ValueError):
            reset.inspect(self.old, self.new, self.root.parent / 'another')
        atomic_json(self.user / 'config/locations.json', dict(schema=1, active_data=str(self.base)))
        with self.assertRaises(ValueError):
            reset.inspect(self.old, self.new, self.root)
        self.assertTrue((self.lib / 'tasks.sqlite3').is_file())
        with self.assertRaises(ValueError):
            reset.discard(self.user, self.root)
