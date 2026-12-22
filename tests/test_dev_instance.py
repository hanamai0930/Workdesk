"""Development helper checks use temporary data and mocked owners, never a live app."""
from contextlib import closing, ExitStack
from hashlib import sha256
import importlib.util
import json
from io import BytesIO
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch
import uuid
from urllib.error import HTTPError


SPEC = importlib.util.spec_from_file_location('workdesk_dev_instance',
    Path(__file__).resolve().parents[1] / 'tools/dev_instance.py')
dev = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(dev)


class DevelopmentToolsTests(unittest.TestCase):
    def test_prepared_window_never_receives_an_unverified_address(self):
        with tempfile.TemporaryDirectory() as tmp:
            profile = self.profile(Path(tmp))
            with patch.object(dev, 'configure_environment', return_value=profile), \
                 patch.object(dev, '_prepare_desktop') as prepare, \
                 patch('researchos.workdesk.client.ensure_ui_core', return_value={}), \
                 patch.object(dev, 'checked_ui', return_value=None) as checked:
                with self.assertRaisesRegex(ValueError, '身份未核对'):
                    dev.start(profile)
                prepare.return_value.attach.assert_not_called()
                prepare.return_value.close_input.assert_called_once()
                prepare.reset_mock()
                checked.return_value = {'origin':'http://127.0.0.1:18766'}
                self.assertEqual(dev.start(profile, open_window=False)['state'], 'STARTED')
                prepare.assert_not_called()

    def test_internal_unknown_receipt_is_not_an_explicit_rejection(self):
        address = 'http://127.0.0.1:12345/api/v1/command'
        unknown = HTTPError(address, 503, 'Unavailable', {}, BytesIO(b'{"state":"UNKNOWN","no_resend":true}'))
        with patch.object(dev, 'urlopen', side_effect=unknown):
            with self.assertRaises(dev.RequestUncertain):
                dev.request_json(address, payload={'id': str(uuid.uuid4())})
        rejected = HTTPError(address, 409, 'Conflict', {}, BytesIO(b'{"state":"REJECTED","explicit_rejection":true}'))
        with patch.object(dev, 'urlopen', side_effect=rejected):
            with self.assertRaises(dev.RequestRejected):
                dev.request_json(address, payload={'id': str(uuid.uuid4())})

    def profile(self, root):
        user = root / 'user'
        data = user / 'libraries/main'
        data.mkdir(parents=True)
        return {'instance_id': str(uuid.uuid4()), 'channel': 'development', 'program_root': str(root / 'repo'),
                'user_root': str(user), 'data_root': str(data), 'ui_port': 18766, 'development_root': str(root)}

    def backend(self, profile):
        return {'state': {'instance': 'backend-run', 'pid': 98765, 'control': 'c' * 43},
                'origin': 'http://127.0.0.1:12345', 'identity': {},
                'process': {'alive': True, 'creation': '123'}}

    def test_wrong_owner_refused_before_command(self):
        with tempfile.TemporaryDirectory() as tmp:
            profile = self.profile(Path(tmp))
            state = {'app': 'workdesk-control-v1', 'protocol': 1, 'instance': 'expected', 'pid': 99999,
                     'port': 12345, 'viewer': 'v' * 43, 'control': 'c' * 43}
            (Path(profile['data_root']) / 'backend.json').write_text(json.dumps(state), encoding='utf-8')
            health = {'app': state['app'], 'protocol': 1, 'instance': 'expected', 'program_base': str(Path(tmp) / 'other')}
            with patch.object(dev, 'request_json', return_value=health) as request:
                with self.assertRaisesRegex(ValueError, '身份不符'):
                    dev.checked_backend(profile)
                self.assertEqual(request.call_count, 1)
                self.assertNotIn('payload', request.call_args.kwargs)

    def test_stop_rejection_removes_only_its_fence(self):
        with tempfile.TemporaryDirectory() as tmp:
            profile = self.profile(Path(tmp))
            with patch.object(dev, 'checked_backend', return_value=self.backend(profile)), \
                    patch.object(dev, 'checked_ui', return_value=None), \
                    patch.object(dev, 'command', side_effect=dev.RequestRejected('still active')):
                with self.assertRaises(dev.RequestRejected):
                    dev.stop(profile)
            self.assertFalse((Path(profile['user_root']) / 'runtime/development-stop.json').exists())

    def test_release_launch_uses_one_verified_ui_and_never_falls_back(self):
        with tempfile.TemporaryDirectory() as tmp, ExitStack() as mocks:
            profile = {**self.profile(Path(tmp)), 'channel': 'release'}
            ui = {'origin': 'http://127.0.0.1:18766'}
            mocks.enter_context(patch.object(dev, 'configure_environment', return_value=profile))
            core = mocks.enter_context(patch('researchos.workdesk.client.ensure_ui_core', return_value={'state': 'ready'}))
            check = mocks.enter_context(patch.object(dev, 'checked_ui', return_value=ui))
            launch = mocks.enter_context(patch.object(dev, 'open_desktop'))
            spawn = mocks.enter_context(patch.object(dev.subprocess, 'Popen'))
            self.assertEqual(dev.start(profile)['core_engine'], 'go')
            check.assert_called_once_with(profile)
            launch.assert_called_once_with(profile, ui)
            core.return_value = None
            with self.assertRaisesRegex(ValueError, '安装版核心选择缺失'):
                dev.start(profile)
            launch.assert_called_once()
            spawn.assert_not_called()

    def test_desktop_close_requires_consent_then_fences_final_dispatch(self):
        with tempfile.TemporaryDirectory() as tmp, ExitStack() as mocks:
            profile = self.profile(Path(tmp))
            backend = self.backend(profile)
            backend['state'].update(core_engine='go', viewer='v' * 43)
            owner = {'pid': 12345, 'process_instance': backend['state']['instance']}
            busy = {'active': True, 'actions': [
                {'kind': 'task.pause', 'key': 'original-attempt', 'payload': {'attempt_id': 'original-attempt'}}],
                'waiting': []}
            idle = {'active': False, 'actions': [], 'waiting': []}
            mocks.enter_context(patch.object(dev, 'active_desktop', return_value=owner))
            mocks.enter_context(patch.object(dev, 'checked_backend', return_value=backend))
            mocks.enter_context(patch.object(dev, 'checked_ui', return_value=None))
            mocks.enter_context(patch.object(dev, 'exit_activity', side_effect=[busy, busy, busy, idle]))
            mocks.enter_context(patch.object(dev, 'process_identity', return_value={'alive': False}))
            send = mocks.enter_context(patch.object(dev, 'command', side_effect=[{}, {'retire_service': True}]))
            for probe in (True, False):
                with self.assertRaises(dev.DesktopWorkActive):
                    dev.close_desktop(profile, owner['pid'], probe=probe)
            send.assert_not_called()
            self.assertFalse((Path(profile['user_root']) / 'runtime/development-stop.json').exists())
            self.assertEqual(dev.close_desktop(profile, owner['pid'], pause_running=True)['state'], 'STOPPED')
            self.assertEqual([c.args[2:] for c in send.call_args_list], [
                ('task.pause', busy['actions'][0]['payload']), ('service.reload', {'desktop_exit': True})])

    def test_pause_after_lost_reply_recovers_original_receipt_without_reposting(self):
        with tempfile.TemporaryDirectory() as tmp:
            profile = self.profile(Path(tmp))
            backend = self.backend(profile)
            backend['state']['viewer'] = 'v' * 43
            identity = str(uuid.uuid4())
            payload = {'attempt_id': 'one'}
            recovered = {'state': 'RECORDED', 'kind': 'task.pause', 'receipt': {'attempt_id': 'one'}}
            replies = [dev.RequestUncertain('connection lost'), {'state': 'UNKNOWN_OR_NOT_COMMITTED'}, recovered]
            with patch.object(dev, 'request_json', side_effect=replies) as request:
                for _ in range(2):
                    with self.assertRaises(dev.RequestUncertain):
                        dev.command(profile, backend, 'task.pause', payload, operation_id=identity)
                for _ in range(2):
                    self.assertEqual(dev.command(profile, backend, 'task.pause', payload, operation_id=identity),
                                     recovered['receipt'])
            self.assertEqual(len(request.call_args_list), 3)
            self.assertEqual(request.call_args_list[0].kwargs['payload']['id'], identity)
            for lookup in request.call_args_list[1:]:
                self.assertTrue(lookup.args[0].endswith('/api/v1/receipt?id=' + identity))
                self.assertNotIn('payload', lookup.kwargs)

    def test_unknown_stop_preserves_fence_and_sends_no_exit(self):
        with tempfile.TemporaryDirectory() as tmp:
            profile = self.profile(Path(tmp))
            with patch.object(dev, 'checked_backend', return_value=self.backend(profile)), \
                    patch.object(dev, 'checked_ui', return_value=None), \
                    patch.object(dev, 'command', side_effect=dev.RequestUncertain('unknown')), \
                    patch.object(dev, '_close_desktop') as close:
                with self.assertRaises(dev.RequestUncertain):
                    dev.stop(profile)
                close.assert_not_called()
            fence = dev.read_json(Path(profile['user_root']) / 'runtime/development-stop.json')
            self.assertEqual(fence['instance_id'], profile['instance_id'])

    @unittest.skipUnless(dev.os.name == 'nt', 'Windows development retirement')
    def test_closed_listeners_require_exact_committed_stop_before_finishing_original_owner(self):
        with tempfile.TemporaryDirectory() as tmp:
            profile = self.profile(Path(tmp).resolve())
            backend = {'app': 'workdesk-control-v1', 'protocol': 2, 'viewer': 'v' * 43, 'control': 'c' * 43,
                       'pid': 98765, 'instance': 'backend-run', 'port': 12345, 'core_engine': 'go'}
            revision, identity = 'a' * 64, str(uuid.uuid4())
            executable = Path(profile['program_root']) / 'runtime/workdesk-core' / revision / 'workdesk-core.exe'
            executable.parent.mkdir(parents=True)
            executable.touch()
            data = Path(profile['data_root'])
            (data / 'backend.json').write_text(json.dumps(backend), encoding='utf-8')
            marker = dev.stop_marker(profile)
            marker.parent.mkdir(parents=True)
            marker.write_text(json.dumps({'instance_id': profile['instance_id'], 'operation_id': identity, 'at': 1,
                'go_backend': {'pid': 98765, 'instance': 'backend-run', 'port': 12345,
                               'revision': revision, 'creation': 'original'}}), encoding='utf-8')
            receipt = {'instance': 'backend-run', 'retire_service': True, 'no_dispatch': True, 'history_preserved': True}
            with closing(sqlite3.connect(data / 'tasks.sqlite3')) as db:
                db.execute('CREATE TABLE commands (id TEXT,kind TEXT,payload_hash TEXT,receipt TEXT,created REAL)')
                db.execute('INSERT INTO commands VALUES(?,?,?,?,?)',
                           (str(uuid.uuid4()), 'service.reload', dev.digest(dev.IDLE_EXIT_PAYLOAD), json.dumps(receipt), 2))
                db.commit()
                with patch.object(dev, 'process_identity', return_value={'alive': True, 'creation': 'original'}), \
                        patch.object(dev, 'listener_closed', return_value=True) as closed, \
                        patch.object(dev, 'request_json', side_effect=dev.RequestUncertain('closed')) as request, \
                        patch.object(dev, 'finish_retirement', return_value=True) as finish, \
                        patch.object(dev, '_close_desktop', return_value={'state': 'CLOSED'}), \
                        patch.object(dev, 'active_desktop', return_value={'pid': 12345, 'process_instance': 'backend-run'}):
                    with self.assertRaises(dev.BackendHealthUnknown):
                        dev.stop(profile)
                    finish.assert_not_called()
                    db.execute('INSERT INTO commands VALUES(?,?,?,?,?)',
                               (identity, 'service.reload', dev.digest({}), json.dumps(receipt), 2))
                    db.commit()
                    self.assertIsNone(dev.accepted_retirement(profile))
                    db.execute('UPDATE commands SET payload_hash=? WHERE id=?',
                               (dev.digest(dev.IDLE_EXIT_PAYLOAD), identity))
                    db.commit()
                    self.assertEqual(dev.status(profile)['backend_state'], 'STOPPING')
                    self.assertEqual(dev.close_desktop(profile, 12345, probe=True)['state'], 'FINISHING_RETIREMENT')
                    self.assertIsNone(dev.accepted_retirement(profile, 'replacement-window'))
                    finish.assert_not_called()
                    closed.return_value = False
                    self.assertIsNone(dev.accepted_retirement(profile))
                    closed.return_value = True
                    with patch.object(dev, 'process_identity', return_value={'alive': True, 'creation': 'reused'}):
                        self.assertIsNone(dev.accepted_retirement(profile))
                    finish.side_effect = lambda *_: (data / 'backend.json').unlink() is None
                    self.assertEqual(dev.stop(profile)['state'], 'STOPPED')
                    self.assertEqual(finish.call_args.args[1]['executable'], executable)
                    self.assertEqual(finish.call_args.args[1]['creation'], 'original')
                    self.assertTrue(all('payload' not in call.kwargs for call in request.call_args_list))

    def test_ui_exit_waits_for_the_original_backend_process(self):
        with tempfile.TemporaryDirectory() as tmp:
            profile = self.profile(Path(tmp))
            backend = self.backend(profile)
            ui = {'state': {'token': 'u' * 32, 'pid': 99998}, 'origin': 'http://127.0.0.1:18766',
                  'process': {'alive': True, 'creation': '456'}}
            events = []
            def observed(pid):
                events.append(('process', pid))
                return {'alive': False, 'creation': None}
            def requested(url, **kwargs):
                events.append(('exit', kwargs['payload']))
                return {'state': 'EXITING'}
            with patch.object(dev, 'checked_backend', return_value=backend), \
                    patch.object(dev, 'checked_ui', return_value=ui), \
                    patch.object(dev, 'command', return_value={'retire_service': True}), \
                    patch.object(dev, 'process_identity', side_effect=observed), \
                    patch.object(dev, 'request_json', side_effect=requested), \
                    patch.object(dev, '_close_desktop', return_value={'state': 'CLOSED'}):
                result = dev.stop(profile)
            self.assertEqual(result['state'], 'STOPPED')
            self.assertEqual(events[0], ('process', backend['state']['pid']))
            self.assertEqual(events[1], ('exit', {'instance_id': profile['instance_id']}))

    def test_ui_rejection_after_retirement_preserves_stop_fence(self):
        with tempfile.TemporaryDirectory() as tmp:
            profile = self.profile(Path(tmp))
            ui = {'state': {'token': 'u' * 32, 'pid': 99998}, 'origin': 'http://127.0.0.1:18766',
                  'process': {'alive': True, 'creation': '456'}}
            with patch.object(dev, 'checked_backend', return_value=self.backend(profile)), \
                    patch.object(dev, 'checked_ui', return_value=ui), \
                    patch.object(dev, 'command', return_value={'retire_service': True}), \
                    patch.object(dev, 'process_identity', return_value={'alive': False, 'creation': None}), \
                    patch.object(dev, 'request_json', side_effect=dev.RequestRejected('UI still active')):
                with self.assertRaises(dev.RequestRejected):
                    dev.stop(profile)
            self.assertTrue((Path(profile['user_root']) / 'runtime/development-stop.json').is_file())

    def test_inaccessible_reused_pid_does_not_block_desktop_relaunch(self):
        with tempfile.TemporaryDirectory() as tmp:
            profile = self.profile(Path(tmp))
            record = Path(profile['user_root']) / 'runtime/desktop/launch-identity.json'
            record.parent.mkdir(parents=True)
            saved = {'pid': 3996, 'creation': '123', 'user_root': profile['user_root'],
                     'executable': str(Path(profile['program_root']) / 'runtime/workdesk-desktop/Workdesk.Desktop.exe')}
            record.write_text(json.dumps(saved), encoding='utf-8')
            with patch.object(dev, 'process_identity', return_value={'alive': None, 'creation': None}), \
                    patch.object(dev, '_snapshot_process_name', return_value='svchost.exe') as snapshot, \
                    patch.object(dev, 'activate_window') as activate, patch.object(dev, '_close_desktop') as close:
                self.assertIsNone(dev.active_desktop(profile))
                snapshot.assert_called_once_with(saved['pid'])
                with self.assertRaisesRegex(ValueError, '桌面登记不符'):
                    dev.close_desktop(profile, saved['pid'], probe=True)
                for name in ('WORKDESK.DESKTOP.EXE', None, ''):
                    with self.subTest(name=name), self.assertRaisesRegex(ValueError, '桌面进程身份待核对'):
                        snapshot.return_value = name
                        dev.active_desktop(profile)
                activate.assert_not_called()
                close.assert_not_called()
            self.assertEqual(dev.read_json(record), saved)
            with patch.object(dev, 'process_identity', return_value={'alive': True, 'creation': '123'}), \
                    patch.object(dev, '_snapshot_process_name') as snapshot:
                self.assertEqual(dev.active_desktop(profile), saved)
                snapshot.assert_not_called()

    @unittest.skipUnless(os.name == 'nt', 'Windows process snapshot')
    def test_snapshot_reads_current_executable_name(self):
        self.assertEqual(dev._snapshot_process_name(os.getpid()).casefold(), Path(sys.executable).name.casefold())

    def test_stale_desktop_pid_is_not_closed(self):
        with tempfile.TemporaryDirectory() as tmp:
            profile = self.profile(Path(tmp))
            record = Path(profile['user_root']) / 'runtime/desktop/launch-identity.json'
            record.parent.mkdir(parents=True)
            record.write_text(json.dumps({'pid': 99888, 'creation': 'old', 'user_root': profile['user_root'],
                'executable': str(Path(profile['program_root']) / 'runtime/workdesk-desktop/Workdesk.Desktop.exe')}), encoding='utf-8')
            with patch.object(dev.os, 'name', 'nt'), \
                    patch.object(dev, 'process_identity', return_value={'alive': True, 'creation': 'new'}):
                with self.assertRaisesRegex(ValueError, '旧 PID'):
                    dev._close_desktop(profile)

    def test_recovery_export_and_restore_stay_in_development(self):
        with tempfile.TemporaryDirectory() as tmp, ExitStack() as long_files:
            root = Path(tmp); profile = self.profile(root)
            backup_id, restore_id = str(uuid.uuid4()), str(uuid.uuid4())
            saved = Path(profile['data_root']) / 'backups' / backup_id
            (saved / 'state').mkdir(parents=True)
            with closing(sqlite3.connect(saved / 'state/tasks.sqlite3')) as db:
                for table in ('projects', 'tasks', 'attempts'):
                    db.execute('CREATE TABLE ' + table + '(id TEXT)')
                db.execute("INSERT INTO projects VALUES('sample-project')")
                db.commit()
            raw = (saved / 'state/tasks.sqlite3').read_bytes()
            long_name = 'implementations/' + 'a' * 64 + '/src/researchos/workdesk/work_handoff_' + 'x' * 100 + '.py'
            long_source = saved / 'state' / long_name
            self.assertGreater(len(str(long_source)), 260)
            dev.io_path(long_source.parent).mkdir(parents=True)
            dev.io_path(long_source).write_bytes(b'long path implementation evidence\n')
            long_files.callback(lambda: dev.io_path(long_source).unlink(missing_ok=True))
            long_raw = dev.io_path(long_source).read_bytes()
            body = {'schema': 1, 'files': {'tasks.sqlite3': {'bytes': len(raw), 'sha256': sha256(raw).hexdigest()},
                    long_name: {'bytes': len(long_raw), 'sha256': sha256(long_raw).hexdigest()}}}
            manifest_hash = sha256(json.dumps(body, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
            (saved / 'manifest.json').write_text(json.dumps({**body, 'manifest_hash': manifest_hash}), encoding='utf-8')
            target = Path(profile['user_root']) / 'libraries' / restore_id
            calls = []
            def command(unused_profile, unused_backend, kind, payload):
                calls.append(kind)
                if kind == 'backup.create':
                    return {'state': 'READY', 'root': str(saved), 'manifest_hash': manifest_hash, 'backup_id': backup_id}
                self.assertEqual(kind, 'backup.restore')
                self.assertTrue(Path(payload['source']).is_relative_to(root / 'recovery'))
                target.mkdir(); (target / 'tasks.sqlite3').write_bytes(raw)
                return {'state': 'STAGED', 'target': str(target), 'no_dispatch': True, 'restore_id': restore_id}
            with patch.object(dev, 'required_backend', return_value={}), patch.object(dev, 'command', side_effect=command):
                exported = dev.backup(profile)
                long_export = Path(exported['source']) / 'state' / long_name
                long_files.callback(lambda: dev.io_path(long_export).unlink(missing_ok=True))
                self.assertGreater(len(str(long_export)), 260)
                self.assertEqual(dev.io_path(long_export).read_bytes(), long_raw)
                self.assertFalse(str(exported['source']).startswith('\\\\?\\'))
                result = dev.restore_check(profile, exported['source'])
                with self.assertRaisesRegex(ValueError, 'recovery'):
                    dev.restore_check(profile, profile['data_root'])
            self.assertEqual(calls, ['backup.create', 'backup.restore'])
            self.assertEqual(result['counts']['projects'], 1)
            self.assertEqual(result['active_data_unchanged'], profile['data_root'])
            self.assertTrue((saved / 'state/tasks.sqlite3').exists())
            self.assertFalse((Path(profile['user_root']) / 'config/locations.json').exists())


class DevelopmentCoreRefreshTests(unittest.TestCase):
    """The shortcut may refresh a stopped, registered development checkout only."""
    def setUp(self):
        from researchos.workdesk import core_runtime
        from researchos.workdesk.paths import Locations
        self.cr = core_runtime
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        root = Path(self.stack.enter_context(tempfile.TemporaryDirectory())).resolve()
        self.base, user = root / 'repo', root / 'user'
        self.loc = Locations(self.base, user / 'libraries/main', user)
        self.loc.data.mkdir(parents=True)
        (user / 'runtime').mkdir()
        self.profile = dict(channel='development', instance_id=str(uuid.uuid4()),
                            program_root=str(self.base), user_root=str(user), data_root=str(self.loc.data))
        self.stack.enter_context(patch.object(dev, 'load_profile', return_value=self.profile))
        self.stack.enter_context(patch.object(Locations, 'resolve', return_value=self.loc))
        self.state = self.stack.enter_context(patch.object(dev, 'status', return_value={
            'backend_state':'STOPPED', 'ui_state':'STOPPED'}))
        self.ui = self.base / 'workdesk-ui/dist/assets/app.js'
        self.contract = self.base / 'contracts/core-v2.json'
        for name in ('core/go.mod', 'core/cmd/workdesk-core/main.go','src/researchos/workdesk/core_runtime.py',
                     'workdesk-ui/static/ui-modules.js','workdesk-ui/dist/assets/app.js'):
            path = self.base / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b'original')
        dev.atomic_json(self.contract, dict(storage_schema=3, control_protocol=2))
        dev.atomic_json(self.base / 'workdesk-ui/dist/.vite/manifest.json', {'index.html':{'file':'assets/app.js'}})
        (self.base / 'workdesk-ui/dist/index.html').write_bytes(b'<script src="./assets/app.js"></script>')
        binary = root / 'sample.exe'
        binary.write_bytes(b'test only')
        path, self.previous = core_runtime.install_candidate(self.loc, binary)
        self.config = user / 'config/core.json'
        dev.atomic_json(self.config, dict(schema=1, engine='go', instance_id=self.profile['instance_id'], manifest=str(path)))
        self.original = self.config.read_bytes()

    def test_shortcut_refreshes_once_and_only_for_development_source_mismatch(self):
        with patch('researchos.workdesk.client.ensure_ui_core') as ensure, patch.object(dev, 'prepare_development_core') as prepare:
            ensure.side_effect = [self.cr.SourceMismatch(), {'verified':True}]
            self.assertTrue(dev._ensure_launch_core(self.profile)['verified'])
            prepare.assert_called_once_with(self.profile)
            prepare.reset_mock()
            ensure.side_effect = self.cr.SourceMismatch()
            with self.assertRaises(self.cr.SourceMismatch):
                dev._ensure_launch_core({**self.profile,'channel':'release'})
            ensure.side_effect = ValueError('binary or identity mismatch')
            with self.assertRaisesRegex(ValueError, 'binary'):
                dev._ensure_launch_core(self.profile)
            prepare.assert_not_called()
            ensure.side_effect = self.cr.SourceMismatch()
            with self.assertRaisesRegex(ValueError, '再次变化'):
                dev._ensure_launch_core(self.profile)
            prepare.assert_called_once()

    def test_ui_change_reuses_binary_and_second_start_needs_no_update(self):
        self.ui.write_bytes(b'new ui')
        with patch.object(dev, '_build_development_core') as build:
            receipt = dev.prepare_development_core(self.profile)
            updated = self.cr.verified_selection(self.loc)
            self.assertEqual(updated['implementation_revision'], receipt['implementation_revision'])
            self.assertNotEqual(updated['implementation_revision'], self.previous['implementation_revision'])
            self.assertEqual(updated['binary_sha256'], self.previous['binary_sha256'])
            self.assertTrue(self.cr.snapshot_matches(self.loc, self.previous['implementation_revision']))
            self.assertEqual(dev.prepare_development_core(self.profile)['state'], 'CURRENT')
            build.assert_not_called()

    def test_new_go_file_requires_build_even_when_all_old_files_match(self):
        (self.base / 'core/extra.go').write_bytes(b'package example')
        with patch.object(self.cr, 'checkout_revision', return_value=('local',True)), patch.object(self.cr.subprocess, 'Popen') as launch:
            with self.assertRaises(self.cr.SourceMismatch):
                self.cr.start(self.loc, self.profile)
            launch.assert_not_called()
        with patch.object(dev, '_build_development_core', side_effect=ValueError('failed build')) as build:
            with self.assertRaisesRegex(ValueError, 'failed build'):
                dev.prepare_development_core(self.profile)
            self.assertIn('core/extra.go', build.call_args.args[2])
        self.assertEqual(self.config.read_bytes(), self.original)

    def test_running_owner_incomplete_build_and_schema_change_keep_selection(self):
        self.ui.write_bytes(b'new')
        self.state.return_value['backend_state'] = 'RUNNING'
        with self.assertRaisesRegex(ValueError, '仍在运行'):
            dev.prepare_development_core(self.profile)
        self.state.return_value['backend_state'] = 'STOPPED'
        self.ui.unlink()
        with self.assertRaisesRegex(ValueError, '构建完整'):
            dev.prepare_development_core(self.profile)
        self.ui.write_bytes(b'new')
        dev.atomic_json(self.contract, dict(storage_schema=4, control_protocol=2))
        with self.assertRaisesRegex(ValueError, '未自动迁移'):
            dev.prepare_development_core(self.profile)
        self.assertEqual(self.config.read_bytes(), self.original)

    def test_concurrent_edit_and_failed_final_verification_preserve_old_version(self):
        self.ui.write_bytes(b'first change')
        install = self.cr.install_candidate
        def concurrent_edit(*args):
            result = install(*args)
            self.ui.write_bytes(b'late edit')
            return result
        with patch.object(self.cr, 'install_candidate', side_effect=concurrent_edit):
            with self.assertRaisesRegex(ValueError, '开发文件已变化'):
                dev.prepare_development_core(self.profile)
        self.assertEqual(self.config.read_bytes(), self.original)
        with patch.object(self.cr, 'verified_selection', side_effect=ValueError('late rejection')):
            with self.assertRaisesRegex(ValueError, 'late rejection'):
                dev.prepare_development_core(self.profile)
        self.assertEqual(self.config.read_bytes(), self.original)


if __name__ == '__main__':
    unittest.main()
