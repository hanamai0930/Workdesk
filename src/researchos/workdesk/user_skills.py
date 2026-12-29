"""Observe user-level SKILL.md markers without loading skills or following links."""
import os
from pathlib import Path
import stat
import unicodedata


_LIMIT = 128


def _root():
    return Path.home() / '.agents' / 'skills'


def _plain(path, expected):
    info = path.lstat()
    blocked = stat.FILE_ATTRIBUTE_REPARSE_POINT | stat.FILE_ATTRIBUTE_OFFLINE
    if not expected(info.st_mode) or getattr(info, 'st_file_attributes', 0) & blocked:
        raise ValueError('只检查本机普通文件和目录。')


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
