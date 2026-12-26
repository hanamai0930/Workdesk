"""Select an immutable Go core without falling back to a different execution owner."""
from __future__ import annotations
from hashlib import sha256
import json
import os
from pathlib import Path
import shutil
import subprocess
import time


class SourceMismatch(ValueError):
    """The selected implementation no longer describes the checkout."""
    def __init__(self):
        super().__init__('源码已变化，请重新构建Go候选；未向旧实现发送新操作。')


def read_json(path):
    return json.loads(Path(path).read_text(encoding='utf-8-sig'))


def selection(locations):
    if locations.user is None:
        return None
    path = Path(locations.user) / 'config/core.json'
    if not path.exists():
        return None
    value = read_json(path)
    if value.get('schema') != 1 or value.get('engine') != 'go':
        raise ValueError('应用核心选择无效；未回退旧核心。')
    manifest_path = Path(value['manifest']).resolve()
    core_root = (locations.base / 'runtime/workdesk-core').resolve()
    if not manifest_path.is_relative_to(core_root):
        raise ValueError('核心清单越出程序位置。')
    manifest = read_json(manifest_path)
    executable = Path(manifest['executable'])
    if not executable.is_absolute():
        executable = manifest_path.parent / executable
    executable = executable.resolve()
    manifest['executable'] = str(executable)
    if not executable.is_relative_to(core_root) or not executable.is_file():
        raise ValueError('所选Go核心缺失，未回退旧核心。')
    if sha256(executable.read_bytes()).hexdigest() != manifest['binary_sha256']:
        raise ValueError('Go核心内容与清单不符。')
    return manifest


def _windows_source_reader(root):
    """Check the actual open file, avoiding another open for each junction lookup."""
    import ctypes
    from ctypes import wintypes
    import msvcrt
    from .workspace import io_path

    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    disk_type = kernel.GetFileType
    disk_type.argtypes = [wintypes.HANDLE]
    disk_type.restype = wintypes.DWORD
    final_path = kernel.GetFinalPathNameByHandleW
    final_path.argtypes = [wintypes.HANDLE, wintypes.LPWSTR, wintypes.DWORD, wintypes.DWORD]
    final_path.restype = wintypes.DWORD
    prefix = os.path.normcase(os.fspath(io_path(root)) + os.sep)
    buf = ctypes.create_unicode_buffer(32768)

    def read(name):
        if os.path.isabs(name) or '..' in name.replace('\\', '/').split('/'):
            raise ValueError
        with open(os.path.join(root, name), 'rb', buffering=0) as stream:
            handle = msvcrt.get_osfhandle(stream.fileno())
            if (disk_type(handle) != 1 or not 0 < final_path(handle, buf, len(buf), 0) < len(buf)
                    or not os.path.normcase(buf.value).startswith(prefix)):
                raise ValueError
            return stream.read()
    return read


def _verify_sources(base, sources):
    root = os.fspath(base)
    read = _windows_source_reader(root) if os.name == 'nt' and len(sources) >= 64 else None
    for name, expected in sources:
        try:
            if read:
                raw = read(name)
            else:
                path = os.path.realpath(os.path.join(root, name), strict=True)
                if os.path.commonpath((root, path)) != root or not os.path.isfile(path):
                    raise ValueError
                with open(path, 'rb', buffering=0) as stream:
                    raw = stream.read()
            if sha256(raw).hexdigest() != expected:
                raise ValueError
        except (OSError, ValueError):
            raise SourceMismatch() from None


def verified_selection(locations):
    """Verify one selection and all its sources together, without caching across launches."""
    current = selection(locations)
    if current is None:
        return None
    _check_sources(locations, current)
    return current


def _check_sources(locations, current):
    sources = list(current['source_files'].items())
    if os.name == 'nt' and len(sources) >= 128:
        # Overlap Windows path checks and reads, with just one helper and no
        # file metadata cache. Both halves must pass before use.
        from concurrent.futures import ThreadPoolExecutor
        with ThreadPoolExecutor(max_workers=1) as pool:
            checking = pool.submit(_verify_sources, locations.base, sources[::2])
            _verify_sources(locations.base, sources[1::2])
            checking.result()
    else:
        _verify_sources(locations.base, sources)


def expected_implementation(locations):
    current = verified_selection(locations)
    return current['implementation_revision'] if current is not None else None


def bound_revision(locations):
    from .bridge import enabled, binding
    if enabled():
        value = binding()
        if value and Path(value['data']).resolve() == Path(locations.data).resolve():
            return value['implementation']
    return expected_implementation(locations)


def snapshot_matches(locations, revision):
    return verified_snapshot_manifest(locations, revision) is not None


def verified_snapshot_manifest(locations, revision):
    """Return the exact inventory whose identity and bytes were verified."""
    from .workspace import io_path
    root = io_path(locations.data / 'implementations' / revision)
    saved = read_json(root / 'manifest.json')
    if sha256(json.dumps(saved, sort_keys=True).encode()).hexdigest() != revision:
        return None
    for name, expected in saved.items():
        path = root / name
        if not path.is_file() or sha256(path.read_bytes()).hexdigest() != expected:
            return None
    return saved


def development_sources(base):
    """Inventory shared by freezing and the development launcher, including new files."""
    names = []
    # A namespace-only snapshot loses to a regular researchos package in
    # an editable Python installation, even with the snapshot first on sys.path.
    package = base / 'src/researchos/__init__.py'
    if package.is_file():
        names.append(package)
    for folder, suffixes in [(base / 'src/researchos/workdesk', {'.py', '.mjs'}),
                             (base / 'core', {'.go', '.mod', '.sum'}),
                             (base / 'contracts', {'.json'})]:
        names.extend(p for p in folder.rglob('*') if p.is_file() and p.suffix in suffixes and '__pycache__' not in p.parts)
    for declaration in ('api_providers.json', 'permissions.json', 'native_features.json'):
        catalog = base / 'src/researchos/workdesk/partners' / declaration
        if catalog.is_file():
            names.append(catalog)
    names.extend(p for p in (base / 'workdesk-ui').glob('*.py') if p.is_file())
    names.extend(p for p in (base / 'workdesk-ui/archive_sources').glob('*.py') if p.is_file())
    for folder in ('workdesk-ui/static', 'workdesk-ui/dist'):
        names.extend(p for p in (base / folder).rglob('*') if p.is_file() and not p.is_symlink())
    return {p.relative_to(base).as_posix(): p for p in sorted(names)}


def freeze(base, data, executable, *, source_files=None):
    base, data, executable = Path(base).resolve(), Path(data).resolve(), Path(executable).resolve()
    if source_files is None:
        content = {name: p.read_bytes() for name, p in development_sources(base).items()}
    else:
        content = {}
        for name in source_files:
            path = (base / name).resolve()
            if not path.is_relative_to(base) or path.relative_to(base).as_posix() != name:
                raise ValueError('安装版本清单的路径无效。')
            content[name] = path.read_bytes()
    source = {name: sha256(raw).hexdigest() for name, raw in content.items()}
    if source_files is not None and source != source_files:
        raise ValueError('程序内容与安装版本不符，请重新运行安装程序。')
    # The stable snapshot path is independent from its eventual installation directory.
    content['core/workdesk-core.exe'] = executable.read_bytes()
    manifest = {name: sha256(raw).hexdigest() for name, raw in sorted(content.items())}
    binary_hash = manifest['core/workdesk-core.exe']
    revision = sha256(json.dumps(manifest, sort_keys=True).encode()).hexdigest()
    from .workspace import io_path
    root = io_path(data / 'implementations' / revision)
    root.mkdir(parents=True, exist_ok=True)
    for name, raw in content.items():
        target = root / name
        target.parent.mkdir(parents=True, exist_ok=True)
        if target.exists() and target.read_bytes() != raw:
            raise ValueError('不可变实现快照内容已变化。')
        if not target.exists():
            target.write_bytes(raw)
    (root / 'manifest.json').write_text(json.dumps(manifest, sort_keys=True), encoding='utf-8')
    contract = read_json(base / 'contracts/core-v2.json')
    return {'schema': 1, 'engine': 'go', 'protocol': 2, 'storage_schema': contract['storage_schema'],
            'executable': str(executable), 'binary_sha256': binary_hash,
            'implementation_revision': revision, 'source_files': source}


def install_candidate(locations, executable):
    executable = Path(executable)
    digest = sha256(executable.read_bytes()).hexdigest()
    manifest = freeze(locations.base, locations.data, executable)
    target = locations.base / 'runtime/workdesk-core' / manifest['implementation_revision'] / 'workdesk-core.exe'
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.exists() and sha256(target.read_bytes()).hexdigest() != digest:
        raise ValueError('候选程序内容异常。')
    if not target.exists():
        shutil.copyfile(executable, target)
    manifest['executable'] = str(target)
    path = target.parent / 'manifest.json'
    from .paths import atomic_json
    if path.exists():
        saved = read_json(path)
        if {k: v for k, v in saved.items() if k != 'python_cache'} != manifest:
            raise ValueError('已登记的不可变候选清单不符，未覆盖。')
        _verify_python_cache(locations, saved)
        return path, saved
    if 'src/researchos/__init__.py' in manifest['source_files']:
        manifest['python_cache'] = _compile_candidate(locations, manifest)
    atomic_json(path, manifest)
    return path, manifest


def _compile_candidate(locations, manifest):
    """Compile once at development install. Never trust a pre-existing .pyc."""
    import importlib.util
    import py_compile
    import sys
    import tempfile
    from .workspace import io_path
    revision = manifest['implementation_revision']
    root = io_path(locations.data / 'implementations' / revision)
    files = {}
    if sys.pycache_prefix is None:
        # Hash only the bytecode produced by the compiler in private staging.
        # A stale cache can neither supply the expected hash nor be overwritten.
        with tempfile.TemporaryDirectory() as temp:
            staged = Path(temp) / 'compiled.pyc'
            for name in manifest['source_files']:
                if not name.startswith('src/researchos/') or not name.endswith('.py'):
                    continue
                cache = Path(importlib.util.cache_from_source(str(root / name)))
                if cache.parent.resolve() != cache.parent:
                    raise ValueError('候选快照缓存位置已变化，未覆盖。')
                py_compile.compile(str(root / name), cfile=str(staged), dfile=name, doraise=True,
                                   invalidation_mode=py_compile.PycInvalidationMode.CHECKED_HASH)
                raw = staged.read_bytes()
                cache.parent.mkdir(exist_ok=True)
                if cache.exists():
                    if cache.read_bytes() != raw:
                        raise ValueError('候选快照的 Python 缓存内容已变化，未覆盖。')
                else:
                    with cache.open('xb') as stream:
                        stream.write(raw)
                files[cache.relative_to(root).as_posix()] = sha256(raw).hexdigest()
    return {'revision': revision, 'files': files}


def _verify_python_cache(locations, manifest):
    # The installed program manifest is the authority, never a checksum
    # alongside cached code in the library. Older and restored source-only
    # snapshots can run without bytecode. Maintenance can change the revision.
    cache = manifest.get('python_cache')
    if not cache or cache['revision'] != manifest['implementation_revision']:
        return
    from .workspace import io_path
    root = os.fspath(io_path(locations.data / 'implementations' / cache['revision']))
    for name, expected in cache['files'].items():
        try:
            with open(os.path.join(root, name.replace('/', os.sep)), 'rb', buffering=0) as stream:
                if sha256(stream.read()).hexdigest() != expected:
                    raise ValueError('候选快照的 Python 缓存内容已变化，未启动。')
        except FileNotFoundError:
            continue


def start(locations, profile, *, fixture=False, manifest=None):
    if fixture:
        manifest = manifest or selection(locations)
    else:
        current = selection(locations)
        if manifest is not None and manifest != current:
            raise ValueError('核心选择已变化，请重新启动。')
        manifest = current
    if manifest is None:
        raise ValueError('没有选择Go候选。')
    if (Path(locations.user) / 'runtime/development-stop.json').exists():
        raise ValueError('开发实例已请求停止，请从显式开发启动入口重开。')
    if profile['channel'] == 'release':
        from .instance import release_marker
        if not fixture:
            _check_sources(locations, manifest)
        source = release_marker(locations.base)['source_revision']
        dirty = False
    else:
        # None of these reads depends on another. Require all three proofs
        # before starting the executable, including when the checkout is dirty.
        from concurrent.futures import ThreadPoolExecutor
        with ThreadPoolExecutor(max_workers=2) as pool:
            checking = pool.submit(_verify_python_cache, locations, manifest)
            revision = pool.submit(checkout_revision, locations.base)
            if not fixture:
                if profile['channel'] == 'development' and development_sources(locations.base).keys() != manifest['source_files'].keys():
                    raise SourceMismatch()
                _check_sources(locations, manifest)
            checking.result()
            source, dirty = revision.result()
    args = [manifest['executable'], '--config', profile['config_path'], '--base', str(locations.base),
            '--implementation', manifest['implementation_revision'], '--source', source]
    if fixture:
        args.append('--fixture')
    if dirty:
        args.append('--source-dirty')
    log = Path(locations.user) / 'runtime/core-launch.log'
    log.parent.mkdir(parents=True, exist_ok=True)
    with log.open('ab') as stream:
        process = subprocess.Popen(args, cwd=locations.base, stdin=subprocess.DEVNULL,
                                   stdout=stream, stderr=stream,
                                   creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0)
    return process


def checkout_revision(base):
    status = subprocess.run(['git', '-C', str(base), 'status', '--porcelain=v2', '--branch', '--no-ahead-behind', '--',
                             'src', 'core', 'contracts', 'workdesk-ui', 'tools/dev_instance.py'],
                            capture_output=True, text=True,
                            creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0)
    source = 'UNKNOWN'
    if status.returncode:
        return source, True
    lines = status.stdout.splitlines()
    for line in lines:
        if line.startswith('# branch.oid '):
            oid = line.split()[-1]
            if oid != '(initial)':
                source = oid
            break
    return source, any(line and not line.startswith('# ') for line in lines)


def prepare_migration(profile, executable, *, fixture=False):
    args = [str(executable), '--config', profile['config_path'], '--base', profile['program_root'], '--migrate-only']
    if fixture:
        args.append('--fixture')
    result = subprocess.run(args, cwd=profile['program_root'], capture_output=True, text=True,
                            encoding='utf-8', timeout=30,
                            creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0)
    if result.returncode:
        raise ValueError(result.stderr.strip() or 'Go资料迁移未通过。')
    return json.loads(result.stdout)
