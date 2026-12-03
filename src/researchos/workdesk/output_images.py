"""Describe saved image outputs without granting access to model-supplied paths."""
import json
import ntpath
from pathlib import PurePosixPath
import re
from urllib.parse import unquote

from .store import digest


SUFFIXES = {'.png', '.jpg', '.jpeg', '.gif', '.webp'}
LINK = re.compile(r'!?\[[^\]\n]*\]\((?:<([^<>\n]+)>|([^()\n]+))\)')


def saved_images(manifest, **source):
    return [{'file': name, 'sha256': record['sha256'], **source}
            for name, record in manifest.items()
            if PurePosixPath(name).suffix.lower() in SUFFIXES and record.get('bytes', 0) > 0]


def unit_images(item, run, version, manifest):
    return saved_images(manifest, source='unit', item=item, run=run, version=version) if version else []


def result_images(identity, snapshot_hash, manifest):
    return saved_images(manifest, source='result', id=identity, snapshot_hash=snapshot_hash)


def referenced_images(db, room_id, message_id, references, text):
    """Only a reply's original reference may bind a Markdown path to old bytes."""
    links = set()
    fence = None
    for line in text.splitlines():
        marker = re.match(r'^[ \t]*(`{3,}|~{3,})', line)
        if marker:
            mark = marker.group(1)
            if fence is None:
                fence = mark
            elif mark[0] == fence[0] and len(mark) >= len(fence) and not line[marker.end():].strip():
                fence = None
        elif fence is None:
            links.update(normal_path(a or b) for a, b in LINK.findall(line))
    if not links:
        return []
    by_path = {}
    for ref in references:
        if ref.get('unavailable') or ref['kind'] not in ('cooperation', 'task'):
            continue
        row = db.execute("SELECT data FROM collaboration WHERE kind='discussion_reference_snapshot' AND id=?",
                         (ref.get('snapshot_id'),)).fetchone()
        if not row:
            continue
        saved = json.loads(row[0])
        snapshot = saved['snapshot']
        if (saved['room_id'] != room_id or saved['message_id'] != message_id
                or saved['snapshot_hash'] != ref['snapshot_hash'] or digest(snapshot) != ref['snapshot_hash']
                or snapshot['id'] != ref['id'] or snapshot['kind'] != ref['kind']
                or snapshot['project_id'] != ref['project_id']):
            continue
        project = db.execute('SELECT root FROM projects WHERE id=?', (ref['project_id'],)).fetchone()
        for unit in snapshot.get('delivery') or []:
            if ref['kind'] == 'cooperation':
                candidates = unit_images(ref['id'], unit['run_id'], (unit.get('artifact') or {}).get('version'),
                                         unit['manifest'])
            else:
                result = db.execute("SELECT data FROM collaboration WHERE kind='work_result' AND id=?",
                                    (unit['id'],)).fetchone()
                result = json.loads(result[0]) if result else None
                candidates = (result_images(result['id'], result['snapshot_hash'], unit['manifest'])
                              if result and result['task_id'] == ref['id']
                              and result['revision'] == unit['revision']
                              and result['snapshot']['manifest'] == unit['manifest'] else [])
            for image in candidates:
                path = image['file']
                aliases = {normal_path(path), normal_path(PurePosixPath(path).name)}
                if project:
                    aliases.add(normal_path(ntpath.join(project[0], path)))
                for alias in aliases & links:
                    by_path.setdefault(alias, []).append(image)
    images = []
    for values in by_path.values():
        # A path that names different saved versions is ambiguous.
        if all(value == values[0] for value in values) and values[0] not in images:
            images.append(values[0])
    return images[:12]


def normal_path(value):
    path = unquote(value).replace('\\', '/')
    if not path or path.startswith('//') or any(char in path for char in '\x00?#') or re.match(r'^\w+://', path):
        return ''
    if re.match(r'^/[A-Za-z]:/', path):
        path = path[1:]
    if '..' in path.split('/'):
        return ''
    return ntpath.normpath(path).casefold()
