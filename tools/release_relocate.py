"""Rebind a stopped per-user installation. Never move a library or a component."""
from __future__ import annotations

import json
from pathlib import Path
import sys
import uuid

BASE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BASE / 'src'))
from researchos.workdesk.instance import (load_profile, release_binding, release_marker,
                                         release_state_root, validate_locations)
from researchos.workdesk.paths import atomic_bytes, atomic_json


def plain(path):
    if path.resolve() != path or path.is_symlink():
        raise ValueError('迁移位置含有重定向，已停止。')
    return path


def prepare(old, new):
    """Check the old profile while its program and registration are intact."""
    if not release_marker(old) or not release_marker(new) or old == new:
        raise ValueError('无法核对新旧安装位置。')
    root = release_state_root(old)
    target = release_binding(new)
    config = root / 'instance.json'
    if not config.exists():
        if root.exists() and any(root.iterdir()):
            raise ValueError('旧实例登记不完整，请先核对资料位置。')
        if release_state_root(new).exists():
            raise ValueError('当前安装尚未初始化，新位置已有保留资料。请先启动一次原版或另选空目录。')
        return
    profile = load_profile(old)
    if profile['channel'] != 'release' or Path(profile['config_path']) != config:
        raise ValueError('不属于当前正式安装的资料，已停止迁移。')
    validate_locations(new, profile['data_root'], profile['user_root'], {**profile, 'program_root': str(new)})
    # A retired profile keyed by the destination must remain untouched. The new
    # path maps to the active slot; it never imports the destination's accounts.
    if target.exists():
        release_state_root(new)  # reject broken aliases, including redirected paths
    plain(root / 'user/runtime/desktop/launch-identity.json')
    plain(root / 'relocations').mkdir(exist_ok=True)
    target.parent.mkdir(exist_ok=True)
    for parent in (root, target.parent):
        probe = parent / ('.check-' + uuid.uuid4().hex)
        with probe.open('xb'):
            pass
        probe.unlink()


def apply(old, new):
    """Called only after the old program has been removed by its own uninstaller."""
    root = release_state_root(old)
    config = root / 'instance.json'
    if not config.exists():
        return
    original = config.read_bytes()
    value = json.loads(original)
    if (value.get('channel') != 'release' or Path(value['program_root']) != old
            or Path(value['development_root']) != root or Path(value['user_root']) != root / 'user'
            or Path(value['python_executable']) != old / 'runtime/python/python.exe'):
        raise ValueError('旧安装登记已变化，无法继续。')
    target = release_binding(new)
    before = target.read_bytes() if target.exists() else None
    former = release_binding(old)
    desktop = plain(root / 'user/runtime/desktop/launch-identity.json')
    backup = plain(root / 'relocations') / uuid.uuid4().hex
    backup.mkdir()
    atomic_bytes(backup / 'instance.json', original)
    if before is not None:
        atomic_bytes(backup / 'previous.slot', before)
    value.update(program_root=str(new), python_executable=str(new / 'runtime/python/python.exe'))
    try:
        # A closed desktop's launch receipt names its former executable.
        if desktop.exists():
            desktop.replace(backup / desktop.name)
        atomic_bytes(target, root.name.encode('ascii'))
        atomic_json(config, value)
        current = load_profile(new)
        if current['instance_id'] != value['instance_id'] or Path(current['config_path']) != config:
            raise ValueError('迁移后实例身份未能核对。')
        # Release only our own alias. A pre-existing profile keyed by that
        # directory can then be resumed independently if the path is reused.
        if former != target and former.exists() and former.read_bytes() == root.name.encode('ascii'):
            former.unlink()
    except Exception:
        atomic_bytes(config, original)
        if before is None:
            target.unlink(missing_ok=True)
        else:
            atomic_bytes(target, before)
        if (backup / desktop.name).exists():
            (backup / desktop.name).replace(desktop)
        raise


if __name__ == '__main__':
    try:
        action, source = sys.argv[1:]
        previous = plain(Path(source))
        if not previous.is_absolute() or not release_marker(BASE):
            raise ValueError('无效的程序位置。')
        if action == 'prepare':
            prepare(previous, BASE)
        elif action == 'apply' and not (previous / 'Workdesk.exe').exists():
            apply(previous, BASE)
        else:
            raise ValueError('原程序尚未完成退出或移除。')
    except (ValueError, KeyError, TypeError, OSError, RuntimeError) as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
