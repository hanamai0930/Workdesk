"""Name-only partner observations and separate local UI operations on personal skills."""
import hashlib
import os
from pathlib import Path
import re
import stat
import time
import uuid
import unicodedata


_LIMIT = 128


def _root():
    return Path.home() / '.agents' / 'skills'


def _plain(path, expected):
    info = path.lstat()
    blocked = stat.FILE_ATTRIBUTE_REPARSE_POINT | stat.FILE_ATTRIBUTE_OFFLINE
    if not expected(info.st_mode) or getattr(info, 'st_file_attributes', 0) & blocked:
        raise ValueError('只检查本机普通文件和目录。')
    return info


def _local_root():
    root = _root()
    if not root.is_absolute() or root.as_posix().startswith('//') or '..' in root.parts:
        raise ValueError('用户技能目录必须在本机。')
    if os.name == 'nt':
        import ctypes
        if ctypes.windll.kernel32.GetDriveTypeW(root.anchor) not in {2, 3, 6}:
            raise ValueError('用户技能目录必须在本机。')
    for parent in reversed(root.parents):
        _plain(parent, stat.S_ISDIR)
    _plain(root, stat.S_ISDIR)
    return root


def scan(target=None):
    """Only the local skills view lists names. Queries never supply a filesystem path."""
    names = []
    result = {'names': names, 'complete': True}
    key = unicodedata.normalize('NFKC', target).casefold() if target else None
    try:
        root = _local_root()
        with os.scandir(root) as entries:
            for index, entry in enumerate(entries):
                if index >= _LIMIT:
                    result['complete'] = False
                    break
                name = entry.name
                if name.startswith('.') or not name.isprintable():
                    continue
                if key is not None and key != unicodedata.normalize('NFKC', name).casefold():
                    continue
                try:
                    if not entry.is_dir(follow_symlinks=False):
                        continue
                    folder = root / name
                    _plain(folder, stat.S_ISDIR)
                    _plain(folder / 'SKILL.md', stat.S_ISREG)
                except FileNotFoundError:
                    continue
                except (OSError, ValueError):
                    result['complete'] = False
                    continue
                names.append(name)
    except FileNotFoundError:
        pass
    except (OSError, ValueError, RuntimeError):
        result['complete'] = False
    names.sort(key=str.casefold)
    return result


# The desktop UI alone calls these functions. The control/partner scan above
# never opens instructions or discovers previously removed skills.
_ARCHIVE = '.workdesk-removed-skills'
_KEY = re.compile(r'([0-9]{10,12})-([a-f0-9]{32})')


def _read(path, limit):
    info = _plain(path, stat.S_ISREG)
    if info.st_nlink != 1 or info.st_size > limit:
        raise ValueError('无法读取链接文件或过大的说明文件。')
    with path.open('rb') as stream:
        if not os.path.samestat(info, os.fstat(stream.fileno())):
            raise ValueError('说明文件已变化，请重新打开。')
        data = stream.read(limit + 1)
    if len(data) != info.st_size:
        raise ValueError('说明文件已变化，请重新打开。')
    return data


def _fields(text, locations):
    from .capabilities import yaml_module
    if not text or len(text) > 16384:
        return {}
    try:
        yaml = yaml_module(locations)
    except (OSError, ValueError, ImportError):
        return {}
    try:
        data = yaml.safe_load(text)
    except (yaml.YAMLError, RecursionError, ValueError, TypeError, OverflowError):
        return {}
    return data if isinstance(data, dict) else {}


def _manual(folder, locations):
    _plain(folder, stat.S_ISDIR)
    text = _read(folder / 'SKILL.md', 256 * 1024).decode('utf-8-sig').replace('\r\n', '\n')
    front = re.match(r'\A---[ \t]*\n(.*?)\n---[ \t]*(?:\n|\Z)', text, re.S)
    meta = _fields(front[1], locations) if front else {}
    interface = {}
    try:
        _plain(folder / 'agents', stat.S_ISDIR)
        agent = _read(folder / 'agents/openai.yaml', 16384).decode('utf-8-sig')
        interface = _fields(agent, locations).get('interface')
    except (OSError, ValueError):
        pass

    def field(source, key):
        item = source.get(key) if isinstance(source, dict) else None
        return item.strip() if isinstance(item, str) and item.isprintable() else ''

    return {'title': field(interface, 'display_name')[:128] or folder.name,
            'summary': field(interface, 'short_description')[:512],
            'description': ' '.join(str(meta['description']).split())[:4096] if isinstance(meta.get('description'), str) else '',
            'body': (text[front.end():] if front and meta else text).strip()}


def _version(folder):
    # Bind confirmation to the selected installation, including its resources.
    # No script or reference file needs to be opened.
    pending = [folder]
    stamps = []
    while pending:
        current = pending.pop()
        info = _plain(current, stat.S_ISDIR)
        stamps.append(('.', str(current.relative_to(folder)), info.st_dev, info.st_ino, info.st_mtime_ns))
        with os.scandir(current) as entries:
            for entry in entries:
                if len(stamps) + len(pending) >= 2048:
                    raise ValueError('技能目录项目过多，请在原安装端管理。')
                path = current / entry.name
                if entry.is_dir(follow_symlinks=False):
                    pending.append(path)
                else:
                    info = _plain(path, stat.S_ISREG)
                    stamps.append(('f', str(path.relative_to(folder)), info.st_dev, info.st_ino, info.st_mtime_ns, info.st_size))
    return hashlib.sha256(repr((str(folder), sorted(stamps))).encode('utf-8')).hexdigest()


def _selected(root, name, backup):
    # Resolve only entries selected from an exact directory listing. No user
    # input is interpreted as a path, drive, alternate stream or wildcard.
    if not isinstance(name, str) or not isinstance(backup, str):
        raise ValueError('请选择一个技能。')
    if backup:
        if not _KEY.fullmatch(backup):
            raise ValueError('恢复记录无效。')
        archive = root.parent / _ARCHIVE
        _plain(archive, stat.S_ISDIR)
        root = archive / backup
        _plain(root, stat.S_ISDIR)
        with os.scandir(root) as children:
            found = next(children, None)
            if not found or found.name != name or next(children, None) or name.startswith('.') or not name.isprintable():
                raise ValueError('恢复目录已变化。')
    elif name not in scan(name)['names']:
        raise ValueError('未找到所选个人技能，请刷新列表。')
    folder = root / name
    _plain(folder, stat.S_ISDIR)
    _plain(folder / 'SKILL.md', stat.S_ISREG)
    return folder


def desktop_catalog(locations):
    index = scan()
    index.update(summaries={}, removed=[])
    try:
        root = _local_root()
        for name in index['names']:
            try:
                item = _manual(root / name, locations)
                index['summaries'][name] = {'title': item['title'], 'summary': item['summary'] or item['description'][:512]}
            except (OSError, ValueError):
                continue
        archive = root.parent / _ARCHIVE
        _plain(archive, stat.S_ISDIR)
        with os.scandir(archive) as entries:
            for entry in entries:
                key = _KEY.fullmatch(entry.name)
                if not key:
                    continue
                try:
                    path = archive / entry.name
                    _plain(path, stat.S_ISDIR)
                    with os.scandir(path) as children:
                        child = next(children, None)
                        if not child or next(children, None):
                            continue
                    _selected(root, child.name, entry.name)
                    index['removed'].append({'name': child.name, 'backup': entry.name, 'at': int(key[1])})
                except (ValueError, OSError):
                    continue
        index['removed'].sort(key=lambda item: item['at'], reverse=True)
    except FileNotFoundError:
        pass
    except (OSError, ValueError):
        index['complete'] = False
    return index


def desktop_detail(locations, name, backup=''):
    folder = _selected(_local_root(), name, backup)
    try:
        detail = _manual(folder, locations)
    except (ValueError, OSError):
        detail = {'title': name, 'error': '无法读取说明。请检查 SKILL.md 是否为本机 UTF-8 普通文件，大小不超过 256 KiB。'}
    try:
        detail['revision'] = _version(folder)
    except (OSError, ValueError, UnicodeError):
        detail['restriction'] = '目录含链接、不可访问的文件或项目过多，请在原安装端管理。'
    return dict(detail, name=name, backup=backup)


def desktop_change(data):
    if set(data) != {'action', 'name', 'backup', 'revision', 'confirmed'} or data['confirmed'] is not True:
        raise ValueError('请先在技能详情中确认操作。')
    root = _local_root()
    name, backup = data['name'], data['backup']
    if data['action'] != ('restore' if backup else 'uninstall'):
        raise ValueError('技能操作与所选目录不符。')
    folder = _selected(root, name, backup)
    if data['revision'] != _version(folder):
        raise ValueError('技能文件已变化，请重新打开详情后再确认。')
    if backup:
        target = root / name
        if os.path.lexists(target):
            raise ValueError('个人目录已有同名项目。为避免覆盖，未恢复。')
        folder.rename(target)
        try:
            folder.parent.rmdir()  # Only the now empty receipt directory.
        except OSError:
            pass
    else:
        archive = root.parent / _ARCHIVE
        archive.mkdir(mode=0o700, exist_ok=True)
        _plain(archive, stat.S_ISDIR)
        backup = f'{int(time.time())}-{uuid.uuid4().hex}'
        receipt = archive / backup
        receipt.mkdir(mode=0o700)
        try:
            folder.rename(receipt / name)
        except OSError:
            receipt.rmdir()
            raise
    return {'action': data['action'], 'name': name, 'backup': backup}
