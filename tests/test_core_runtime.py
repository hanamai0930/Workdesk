import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src'))
from researchos.workdesk import core_runtime
from researchos.workdesk.paths import atomic_json


class CoreRuntimeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        root = Path(self.temp.name)
        self.locations = SimpleNamespace(base=root / 'repo', user=root / 'user', data=root / 'user/libraries/main')
        source = self.locations.base / 'src/researchos/workdesk/example.py'
        source.parent.mkdir(parents=True)
        source.write_text('VERSION = 1\n', encoding='utf-8')
        self.source = source
        partner_catalogs = source.parent / 'partners'
        partner_catalogs.mkdir()
        self.catalogs = {name: partner_catalogs / name for name in ('api_providers.json', 'permissions.json', 'native_features.json')}
        for catalog in self.catalogs.values():
            catalog.write_text('{"schema":1}', encoding='utf-8')
        contract = self.locations.base / 'contracts/core-v2.json'
        contract.parent.mkdir(parents=True)
        contract.write_text(json.dumps({'storage_schema': 2}), encoding='utf-8')
        binary = root / 'candidate.exe'
        binary.write_bytes(b'independent core candidate')
        self.manifest_path, self.manifest = core_runtime.install_candidate(self.locations, binary)
        atomic_json(self.locations.user / 'config/core.json', {'schema': 1, 'engine': 'go', 'manifest': str(self.manifest_path)})

    def tearDown(self):
        self.temp.cleanup()

    def test_mutated_source_and_binary_refuse_new_owner(self):
        self.assertEqual(core_runtime.expected_implementation(self.locations), self.manifest['implementation_revision'])
        self.source.write_text('VERSION = 2\n', encoding='utf-8')
        with self.assertRaisesRegex(ValueError, '源码已变化'):
            core_runtime.expected_implementation(self.locations)
        self.source.write_text('VERSION = 1\n', encoding='utf-8')
        Path(self.manifest['executable']).write_bytes(b'changed binary')
        with self.assertRaisesRegex(ValueError, '内容与清单不符'):
            core_runtime.selection(self.locations)

    def test_missing_selected_core_never_falls_back(self):
        Path(self.manifest['executable']).unlink()
        with self.assertRaisesRegex(ValueError, '缺失'):
            core_runtime.selection(self.locations)

    def test_new_snapshot_owns_package_and_old_install_rebuilds_unchanged(self):
        from researchos.workdesk.workspace import io_path
        from importlib.machinery import PathFinder
        package = self.source.parents[1] / '__init__.py'
        package.write_text('VERSION = 1\n', encoding='utf-8')
        path, candidate = core_runtime.install_candidate(self.locations, self.manifest['executable'])
        self.assertIn('src/researchos/__init__.py', candidate['source_files'])
        revision = candidate['implementation_revision']
        self.assertNotEqual(self.manifest['implementation_revision'], revision)
        root = io_path(self.locations.data / 'implementations' / revision)
        spec = PathFinder.find_spec('researchos', [str(root / 'src'), str(self.locations.base / 'src')])
        self.assertEqual(Path(spec.origin), root / 'src/researchos/__init__.py')
        self.assertEqual(core_runtime.install_candidate(self.locations, self.manifest['executable']), (path, candidate))
        old = core_runtime.freeze(self.locations.base, self.locations.data, self.manifest['executable'],
                                  source_files=self.manifest['source_files'])
        self.assertEqual(old, self.manifest)
        self.assertTrue(core_runtime.snapshot_matches(self.locations, old['implementation_revision']))
        self.assertTrue(core_runtime.snapshot_matches(self.locations, revision))

    def test_cache_tamper_blocks_launch_and_restored_source_only_is_allowed(self):
        from researchos.workdesk.workspace import io_path
        package = self.source.parents[1] / '__init__.py'
        package.write_text('VERSION = 1\n', encoding='utf-8')
        with patch.object(sys, 'pycache_prefix', None):
            path, candidate = core_runtime.install_candidate(self.locations, self.manifest['executable'])
        atomic_json(self.locations.user / 'config/core.json', {'schema': 1, 'engine': 'go', 'manifest': str(path)})
        root = io_path(self.locations.data / 'implementations' / candidate['implementation_revision'])
        cached = root / next(iter(candidate['python_cache']['files']))
        # PEP 552 hash-based bytecode with check_source set.
        self.assertEqual(int.from_bytes(cached.read_bytes()[4:8], 'little'), 3)
        cached.write_bytes(b'changed')
        with patch.object(core_runtime, 'checkout_revision', return_value=('fixture', False)), \
             patch.object(core_runtime.subprocess, 'Popen') as spawn:
            profile = {'channel': 'development', 'config_path': 'fixture'}
            with self.assertRaisesRegex(ValueError, '缓存内容已变化'):
                core_runtime.start(self.locations, profile)
            spawn.assert_not_called()
            cached.unlink()
            core_runtime.start(self.locations, profile)
            spawn.assert_called_once()

    def test_launch_and_reconnect_each_verify_the_installed_build_once(self):
        from researchos.workdesk.client import ensure_ui_core
        profile = {'channel': 'development', 'config_path': 'fixture', 'program_root': str(self.locations.base)}
        connected = {'instance': 'active'}
        for cold in (True, False):
            with self.subTest(cold=cold), \
                    patch('researchos.workdesk.client.Locations.resolve', return_value=self.locations), \
                    patch('researchos.workdesk.client._Endpoint.discover', side_effect=[None, connected] if cold else [connected]), \
                    patch.object(core_runtime, 'selection', wraps=core_runtime.selection) as select, \
                    patch.object(core_runtime, 'checkout_revision', return_value=('fixture', False)), \
                    patch.object(core_runtime.subprocess, 'Popen') as spawn:
                self.assertIs(ensure_ui_core(profile), connected)
                self.assertEqual(select.call_count, 1)
                self.assertEqual(spawn.call_count, int(cold))
        self.source.write_text('VERSION = 2\n', encoding='utf-8')
        for owner in (None, connected):
            # The read-only Git status can now run alongside source verification.
            # Isolate it so the spawn assertion covers the selected executable.
            with patch('researchos.workdesk.client.Locations.resolve', return_value=self.locations), \
                    patch('researchos.workdesk.client._Endpoint.discover', return_value=owner), \
                    patch.object(core_runtime, 'checkout_revision', return_value=('fixture', True)), \
                    patch.object(core_runtime.subprocess, 'Popen') as spawn:
                with self.assertRaisesRegex(ValueError, '源码已变化'):
                    ensure_ui_core(profile)
                spawn.assert_not_called()

    def test_large_source_set_checks_both_halves_of_the_selection(self):
        from hashlib import sha256
        names = [f'file-{i}.py' for i in range(132)]
        for name in names:
            (self.locations.base / name).write_bytes(b'one')
        current = {'source_files': dict.fromkeys(names, sha256(b'one').hexdigest())}
        with patch.object(core_runtime, 'selection', return_value=current):
            self.assertIs(core_runtime.verified_selection(self.locations), current)
            for name in names[-2:]:
                path = self.locations.base / name
                path.write_bytes(b'two')
                with self.assertRaisesRegex(ValueError, '源码已变化'):
                    core_runtime.verified_selection(self.locations)
                path.write_bytes(b'one')

    def test_checkout_reads_revision_and_dirty_state_from_one_git_result(self):
        revision = 'e' * 40
        clean = '# branch.oid ' + revision + '\n# branch.head main\n# branch.ab +? -?\n'
        for output, code, expected in [(clean, 0, (revision, False)),
                                       (clean + '? core/new.go\n', 0, (revision, True)),
                                       ('# branch.oid (initial)\n', 0, ('UNKNOWN', False)),
                                       ('', 128, ('UNKNOWN', True))]:
            status = SimpleNamespace(returncode=code, stdout=output)
            with patch.object(core_runtime.subprocess, 'run', return_value=status) as run:
                self.assertEqual(core_runtime.checkout_revision(self.locations.base), expected)
                run.assert_called_once()

    def test_partner_catalogs_are_frozen_and_changes_refuse_new_work(self):
        from researchos.workdesk.workspace import io_path
        snapshot = io_path(self.locations.data / 'implementations' / self.manifest['implementation_revision'])
        for name, catalog in self.catalogs.items():
            with self.subTest(name=name):
                saved = snapshot / 'src/researchos/workdesk/partners' / name
                original = catalog.read_bytes()
                self.assertEqual(saved.read_bytes(), original)
                catalog.write_text('{"schema":1,"changed":true}', encoding='utf-8')
                with self.assertRaisesRegex(ValueError, '源码已变化'):
                    core_runtime.expected_implementation(self.locations)
                self.assertEqual(saved.read_bytes(), original)
                catalog.write_bytes(original)

    def test_snapshot_can_reconstruct_source_and_runtime(self):
        from researchos.workdesk.workspace import io_path
        snapshot = io_path(self.locations.data / 'implementations' / self.manifest['implementation_revision'])
        manifest = json.loads((snapshot / 'manifest.json').read_text(encoding='utf-8'))
        self.assertIn('core/workdesk-core.exe', manifest)
        self.assertEqual((snapshot / 'src/researchos/workdesk/example.py').read_bytes(), self.source.read_bytes())
        self.assertEqual((snapshot / 'core/workdesk-core.exe').read_bytes(), Path(self.manifest['executable']).read_bytes())
        from researchos.workdesk.paths import freeze_implementation, implementation_matches
        self.assertEqual(freeze_implementation(self.locations), self.manifest['implementation_revision'])
        self.assertTrue(implementation_matches(self.locations, self.manifest['implementation_revision']))
        (snapshot / 'core/workdesk-core.exe').write_bytes(b'modified archived runtime')
        self.assertFalse(implementation_matches(self.locations, self.manifest['implementation_revision']))


if __name__ == '__main__':
    unittest.main()
