"""One-time transition to the 2.1.4 task format. Only the selected release owns this operation."""
from __future__ import annotations

from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import stat
import sys
import uuid


FORMAT = 'task-format-214'
ACCOUNT_KINDS = ('account', 'chat-api-key', 'connection', 'api-key')
AUTH_FILES = ('credential-references.json', 'provider-keys.env', 'codex-profile.json')
# Component installations, providers (native account homes and protected secrets),
# workspace-files and separately saved external files never enter the discard set.
OWNED = ('libraries', 'config', 'runtime')


def plain(path):
    if not path.is_absolute() or path.resolve() != path:
        raise ValueError('资料位置已被重定向。')
    for part in (path, *path.parents):
        try:
            attributes = getattr(part.lstat(), 'st_file_attributes', 0)
        except FileNotFoundError:
            continue
        if attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT or part.is_symlink():
            raise ValueError('资料位置含重定向，未清理。')
    return path


def read(path):
    return json.loads(plain(path).read_text('utf-8-sig'))


def binding(program):
    key = hashlib.sha256(os.path.normcase(str(plain(program))).encode()).hexdigest()[:16]
    return plain(Path(os.environ['LOCALAPPDATA']) / 'Workdesk-v1.2/bindings' / (key + '.slot'))


def location(program):
    link = binding(program)
    name = link.read_text('ascii') if link.exists() else link.stem
    if len(name) != 16 or not all(c in '0123456789abcdef' for c in name):
        raise ValueError('无效的安装位置登记。')
    return plain(link.parent.parent / 'instances' / name)


def accounts(library):
    database = plain(library / 'tasks.sqlite3')
    if not database.exists():
        if library.exists() and any(library.iterdir()):
            raise ValueError('旧库缺少数据库，无法核对账号。')
        return []
    for suffix in ('-wal', '-shm', '-journal'):
        plain(Path(str(database) + suffix))
    with closing(sqlite3.connect(database.as_uri() + '?mode=ro', uri=True, timeout=2)) as db:
        db.execute('PRAGMA query_only=ON')
        db.execute('PRAGMA trusted_schema=OFF')
        db.execute('BEGIN')
        meta = dict(db.execute('SELECT key,value FROM meta'))
        if meta.get('schema') not in ('1', '2', '3') or 'retired_to' in meta:
            raise ValueError('旧资料库版本或归属不符。')
        if meta['schema'] != '3' and not db.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='core_partner_objects'").fetchone():
            return []
        rows = []
        for kind, key, revision, raw, updated in db.execute(
                'SELECT kind,id,revision,data,updated FROM core_partner_objects WHERE kind IN (?,?,?,?)', ACCOUNT_KINDS):
            value = json.loads(raw)
            if not isinstance(value, dict) or value.get('id') != key:
                raise ValueError('旧账号登记不完整，无法安全重装。')
            if kind == 'connection' and value.get('superseded_by'):
                continue
            if kind == 'account':
                for field in ('inspection_run_id', 'inspection_state', 'login_run_id'):
                    value.pop(field, None)
            rows.append((kind, key, revision, json.dumps(value, ensure_ascii=False), updated))
        return rows


def inspect(old, new, expected):
    root = location(old)
    if expected != root or old == old.parent or new == new.parent:
        raise ValueError('安装资料位置已变化。')
    for program in (old, new):
        if program.is_relative_to(root.parent.parent) or root.is_relative_to(program):
            raise ValueError('安装位置与资料位置冲突。')
    config = plain(root / 'instance.json')
    if not config.exists():
        if (binding(old).exists() or (root.exists() and any(root.iterdir()))
                or (old != new and location(new).exists())):
            raise ValueError('资料登记缺失或目标已有保留资料。')
        return None
    profile = read(config)
    user = plain(root / 'user')
    if (profile.get('schema') != 1 or profile.get('channel') != 'release'
            or Path(profile['development_root']) != root or Path(profile['program_root']) != old
            or Path(profile['user_root']) != user
            or Path(profile['python_executable']) != old / 'runtime/python/python.exe'):
        raise ValueError('资料不属于选中的正式安装。')
    uuid.UUID(profile['instance_id'])
    if plain(root / FORMAT).exists():
        raise ValueError('这份资料已是新格式，请使用对应版本修复，不重复清空。')
    for name in OWNED:
        plain(user / name)
    pointer = plain(user / 'config/locations.json')
    library = plain(Path(read(pointer)['active_data'] if pointer.exists() else profile['data_root']))
    if (library.parent != user / 'libraries' or
            (pointer.exists() and not (library / 'tasks.sqlite3').is_file())):
        raise ValueError('当前库未能核对。')
    for name in AUTH_FILES:
        plain(user / 'config' / name)
    refs = user / 'config/credential-references.json'
    if refs.exists():
        path = read(refs).get('api_env')
        if path and any(Path(path).resolve().is_relative_to(user / name) for name in OWNED):
            if Path(path).resolve() != user / 'config/provider-keys.env':
                raise ValueError('账号引用位于将清理的目录，请先改为外部凭据文件。')
    return profile, accounts(library)


def discard(stage, root):
    # Only a private, newly-created staging directory directly under this verified slot.
    if (plain(stage).parent != plain(root) or stage.name != 'reset-' + uuid.UUID(stage.name[6:]).hex):
        raise ValueError('暂存目录不属于当前安装。')
    def retry_readonly(function, name, error):
        flags = os.lstat(name).st_file_attributes
        if (not isinstance(error, PermissionError) or function not in (os.unlink, os.remove, os.rmdir)
                or flags & stat.FILE_ATTRIBUTE_REPARSE_POINT or not flags & stat.FILE_ATTRIBUTE_READONLY):
            raise error
        os.chmod(name, stat.S_IWRITE)
        function(name)

    # Frozen source snapshots use a 64-character revision. Renaming their parent
    # can take paths beyond MAX_PATH even on an otherwise short installation.
    if os.name == 'nt':
        if len(stage.drive) != 2 or stage.drive[1] != ':':
            raise ValueError('暂存目录不在本机磁盘。')
        shutil.rmtree('\\\\?\\' + str(stage), onexc=retry_readonly)
    else:
        shutil.rmtree(stage)


def initialize(new, rows):
    from researchos.workdesk.instance import load_profile
    from researchos.workdesk.store import Store
    from release_upgrade import migrate
    current = load_profile(new)
    target = Path(current['data_root'])
    Store(target)
    for flag, version in (('--migrate-only', '2'), ('--migrate-partners-only', '3')):
        receipt = migrate(current, flag)
        if Path(receipt['data_root']) != target or str(receipt['storage_schema']) != version:
            raise ValueError('新资料库初始化未通过。')
    with closing(sqlite3.connect(target / 'tasks.sqlite3')) as db, db:
        db.executemany('INSERT INTO core_partner_objects(kind,id,revision,data,updated) VALUES(?,?,?,?,?)', rows)
        if (db.execute('PRAGMA quick_check').fetchone()[0] != 'ok' or
                db.execute('SELECT COUNT(*) FROM core_partner_objects').fetchone()[0] != len(rows) or
                any(db.execute('SELECT 1 FROM ' + table + ' LIMIT 1').fetchone()
                    for table in ('tasks','projects','work_items','collaboration','core_partner_events'))):
            raise ValueError('新资料库账号或任务核对失败。')


def reset(old, new, expected):
    from researchos.workdesk.instance import release_marker, validate_locations
    from researchos.workdesk.paths import atomic_bytes, atomic_json
    if not release_marker(new):
        raise ValueError('新版安装标识缺失。')
    result = inspect(old, new, expected)
    if result is None:
        return
    profile, rows = result
    user, config = expected / 'user', expected / 'instance.json'
    new_data = user / 'libraries/main'
    profile.update(program_root=str(new), python_executable=str(new / 'runtime/python/python.exe'),
                   data_root=str(new_data))
    validate_locations(new, new_data, user, profile)
    original = config.read_bytes()
    link, prior = binding(new), binding(old)
    saved = link.read_bytes() if link.exists() else None
    stage = expected / ('reset-' + uuid.uuid4().hex)
    stage.mkdir()
    moved = []
    try:
        for name in OWNED:
            path = plain(user / name)
            if path.exists():
                path.rename(stage / name)
            moved.append(name)
        (user / 'config').mkdir(parents=True)
        for name in AUTH_FILES:
            file = stage / 'config' / name
            if file.is_file():
                atomic_bytes(user / 'config' / name, file.read_bytes())
        if old != new:
            link.parent.mkdir(exist_ok=True)
            atomic_bytes(link, expected.name.encode('ascii'))
        atomic_json(config, profile)
        initialize(new, rows)
        atomic_bytes(expected / FORMAT, b'1')
        if old != new and prior.exists() and prior.read_bytes() == expected.name.encode('ascii'):
            prior.unlink()
    except Exception:
        (expected / FORMAT).unlink(missing_ok=True)
        atomic_bytes(config, original)
        if old != new:
            if saved is None:
                link.unlink(missing_ok=True)
            else:
                atomic_bytes(link, saved)
        for name in reversed(moved):
            if (user / name).exists():
                (user / name).rename(stage / ('incomplete-' + name))
            if (stage / name).exists():
                (stage / name).rename(user / name)
        discard(stage, expected)
        raise
    try:
        discard(stage, expected)
    except OSError:
        print('新资料库已就绪，但旧资料暂存目录仍被占用，请退出其他程序后清理 ' + str(stage), file=sys.stderr)
        return 2


if __name__ == '__main__':
    try:
        action, source, destination, slot = sys.argv[1:]
        old, new, root = map(Path, (source, destination, slot))
        if action == 'inspect':
            inspect(old, new, root)
        elif action == 'reset' and Path(__file__).resolve() == new / 'tools/release_reset.py':
            sys.path[:0] = [str(new / 'src'), str(new / 'tools')]
            sys.exit(reset(old, new, root) or 0)
        else:
            raise ValueError('请从正式安装向导确认重装。')
    except (OSError, ValueError, RuntimeError, TypeError, KeyError, sqlite3.Error) as exc:
        print('未能安全重装 Workdesk。' + str(exc), file=sys.stderr)
        sys.exit(1)
