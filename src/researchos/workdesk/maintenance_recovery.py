"""File transaction shared by the maintenance updater and its offline recovery copy."""
from contextlib import contextmanager
from hashlib import sha256
import json
import os
from pathlib import Path, PurePosixPath
import uuid


def encoded(value):
    return json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False).encode('utf-8')


def physical(path):
    # Keep this module usable as a standalone restore.py outside a broken installation.
    if os.name == 'nt':
        value = str(path.absolute())
        if not value.startswith('\\\\?\\'):
            return Path('\\\\?\\UNC\\' + value[2:] if value.startswith('\\\\') else '\\\\?\\' + value)
    return path


def write(path, raw):
    path = physical(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name('.' + uuid.uuid4().hex + '.tmp')
    try:
        with temp.open('xb') as out:
            out.write(raw)
            out.flush()
            os.fsync(out.fileno())
        temp.replace(path)
    finally:
        temp.unlink(missing_ok=True)


def read(path):
    return json.loads(physical(path).read_text('utf-8-sig'))


def digest(raw):
    return sha256(raw).hexdigest() if raw is not None else None


def checked(root, name):
    parts = PurePosixPath(name).parts
    if (not parts or any(part in ('', '.', '..') or ':' in part or '\\' in part or part.startswith('/') for part in parts)
            or str(PurePosixPath(name)) != name):
        raise ValueError('程序文件相对位置无效')
    path = root.joinpath(*parts)
    if physical(root).resolve() != physical(root) or physical(path).resolve() != physical(path) or not path.is_relative_to(root):
        raise ValueError('维护目录或程序文件存在重定向')
    return path


def file_bytes(path):
    path = physical(path)
    return path.read_bytes() if path.exists() else None


def change(folder, plan, relative, value):
    head, name = relative.split('/', 1)
    path = checked(Path(plan['roots'][head]), name)
    old = file_bytes(path)
    if old == value:
        return
    old_hash, new_hash = digest(old), digest(value)
    for key, raw in ((old_hash, old), (new_hash, value)):
        if key:
            blob = checked(folder, 'blobs/' + key)
            if not physical(blob).exists():
                write(blob, raw)
    plan['files'][relative] = [old_hash, new_hash]


def file_steps(folder, plan, forward, partial=False):
    """Verify every target and blob before replacing the first file."""
    steps = []
    for relative, versions in plan['files'].items():
        owner, name = relative.split('/', 1)
        if owner == 'user' and name not in ('config/core.json', 'config/maintenance-source.json'):
            raise ValueError('维护事务只能更新用户根的程序选择')
        if owner not in ('program', 'user'):
            raise ValueError('维护事务目标无效')
        target = checked(Path(plan['roots'][owner]), name)
        source, dest = versions if forward else reversed(versions)
        current = digest(file_bytes(target))
        if partial and current == dest:
            continue
        if current != source:
            raise ValueError('文件已有其他改动，保留现状：' + name)
        value = None
        if dest is not None:
            value = physical(checked(folder, 'blobs/' + dest)).read_bytes()
            if digest(value) != dest:
                raise ValueError('程序文件校验失败：' + name)
        steps.append((target, value))
    return steps


def install_files(steps):
    for path, raw in steps:
        if raw is None:
            physical(path).unlink(missing_ok=True)
        else:
            write(path, raw)


@contextmanager
def exclusive(path):
    path = physical(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open('a+b') as stream:
        try:
            if os.name == 'nt':
                import msvcrt
                stream.seek(0)
                msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(stream.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            raise ValueError('已有运行或其他维护操作，稍后再试') from None
        # Closing the descriptor releases its OS lock, including on failure.
        yield


def offline_recover(folder):
    journal = read(folder / 'switch.json')
    plan = read(folder / 'plan.json')
    if digest(file_bytes(folder / 'plan.json')) != journal['plan_sha256']:
        raise ValueError('恢复清单校验失败')
    if journal['state'] != 'CHANGING' and not (journal['state'] == 'VERIFIED' and journal['forward']):
        raise ValueError('此版本没有可恢复的安装')
    roots = plan['roots']
    with exclusive(Path(roots['user']) / 'runtime/maintenance-update.lock'), exclusive(Path(plan['data']) / 'backend.lock'):
        install_files(file_steps(folder, plan, not journal['forward'], partial=journal['state']=='CHANGING'))
        write(folder / 'switch.json', encoded({**journal, 'state':'RESTORED_OFFLINE'}))
        if journal.get('operation_id'):
            receipt = checked(folder.parent, journal['operation_id']+'/result.json')
            write(receipt, encoded({'operation_id':journal['operation_id'],
                  'state':'ROLLED_BACK' if journal['forward'] else 'INSTALLED',
                  'message':'已由离线恢复工具撤回程序切换', 'plan_sha256':journal['plan_sha256']}))
    print('已恢复切换前的程序文件，请通过原 Workdesk 入口启动。')


if __name__ == '__main__':
    offline_recover(Path(__file__).resolve().parent)
