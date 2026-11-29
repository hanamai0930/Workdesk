"""Read-only evidence for an exact native delivery and its task's frozen inputs."""
from itertools import islice
import difflib
import json
from pathlib import Path
import re
import subprocess

from . import workspace


CODE_SUFFIXES = frozenset(".py .r .cjs .js .jsx .ts .tsx .go .rs .java .cpp .c .cs .jl .sh .ps1 .sql .ipynb".split())


def text_lines(content):
    """Separate line content from CRLF/LF/CR and the final terminator."""
    parts = re.split(r'(\r\n|\r|\n)', content)
    endings = parts[1::2]
    lines = parts[::2]
    final = bool(endings and not lines[-1])
    if final or not content:
        lines.pop()
    names = {'\r\n': 'CRLF', '\n': 'LF', '\r': 'CR'}
    styles = set(endings)
    style = ' / '.join(label for ending, label in names.items() if ending in styles) or '无'
    return lines, endings, style, final


def compare_input(value, materials, root, requested):
    """Prefer the original path, then a unique same-named input. Surface ambiguity."""
    name = value['file']
    suffix = Path(name).suffix.lower()
    candidates = sorted(n for n in materials if Path(n).suffix.lower() == suffix)
    value.update(baseline='NOT_SELECTED_OR_UNAVAILABLE', baseline_candidates=candidates)
    same_name = [n for n in candidates if Path(n).name.casefold() == Path(name).name.casefold()]
    selected = requested or (name if name in materials else same_name[0] if len(same_name) == 1 else None)
    if not selected:
        return
    if selected not in materials:
        raise ValueError('比较对象不属于任务开始时选定的材料。')
    expected = materials[selected]
    value.update(baseline_file=selected, baseline_sha256=expected['sha256'])
    try:
        before = workspace.read_blob(root, selected)
    except (ValueError, OSError):
        return
    if any(before[k] != expected[k] for k in ('sha256', 'bytes')):
        return
    value['baseline'] = 'UNCHANGED' if before['sha256'] == value['sha256'] else 'CHANGED'
    if value['kind'] != 'text' or before['bytes'] > workspace.MAX_FILE or b'\0' in before['raw']:
        return
    try:
        original = before['raw'].decode('utf-8')
    except UnicodeError:
        return
    old_lines, old_endings, old_style, old_final = text_lines(original)
    new_lines, new_endings, new_style, new_final = text_lines(value['content'])
    if old_style != new_style or (old_lines == new_lines and old_endings != new_endings and ' / ' in old_style):
        value['line_endings'] = {'before': old_style, 'after': new_style}
    if old_final != new_final:
        value['final_newline'] = {'before': old_final, 'after': new_final}
    lines = difflib.unified_diff(old_lines, new_lines, fromfile=selected, tofile=name, lineterm='')
    shown = list(islice(lines, 201))
    value.update(difference='\n'.join(shown[:200]), diff_truncated=len(shown) > 200)


def native_runs(calls, results, name, digest):
    """Pair terminal calls with their native result in the same completed turn."""
    by_id = {}
    for event in results:
        message = event.get('message') or {}
        call_id = message.get('toolCallId') or (message.get('source') or {}).get('callId')
        if call_id:
            by_id[call_id] = message
    records = []
    for event in calls:
        tool = event.get('name')
        if tool not in ('pwsh', 'bash', 'shell'):
            continue
        args = event.get('arguments')
        if isinstance(args, str):
            try:
                args = json.loads(args)
            except ValueError:
                continue
        command = args.get('command') if isinstance(args, dict) else None
        if not isinstance(command, str) or not re.search(
                r'(?<![\w.-])' + re.escape(Path(name).name) + r'(?![\w.-])', command, flags=re.IGNORECASE):
            continue
        call_id = event.get('callId')
        message = by_id.get(call_id)
        if not message:
            continue
        output = '\n'.join(b['text'] for b in message.get('content', [])
                           if isinstance(b, dict) and isinstance(b.get('text'), str))
        record = dict(source='native', command=command[:4000], state='FAILED' if message.get('isError') else 'RETURNED',
                      call_id=call_id, output=output[:8000])
        if re.search(r'(?im)^WORKDESK_SCRIPT_SHA256=' + re.escape(digest) + r'\s*$', output):
            record['reported_sha256'] = digest
        records.append(record)
    return records[::-1]


def terminal_runs(db, row, name, version, data_root):
    if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='core_tool_jobs'").fetchone():
        return []
    sql = """SELECT data FROM core_tool_jobs WHERE state='COMPLETED'
        AND json_extract(data,'$.task_id')=? AND json_extract(data,'$.attempt_id')=?
        AND json_extract(data,'$.spec_hash')=? AND json_extract(data,'$.action')='terminal.run'
        AND json_extract(data,'$.tool_version')='computer/1' ORDER BY updated"""
    result = []
    for data, in db.execute(sql, (row['task_id'], row['attempt_id'], row['snapshot']['spec_hash'])):
        job = json.loads(data)
        if not any(v.get('path') == name and v.get('sha256') == version for v in job.get('input_versions', [])):
            continue
        evidence = {}
        for f in job.get('artifacts', []):
            filename = Path(f['path']).name
            if filename not in ('console.txt', 'receipt.json'):
                continue
            relative = f.get('relative_path')
            if relative != f"results/{job['id']}/{filename}":
                continue
            try:
                blob = workspace.read_blob(data_root, relative)
            except (ValueError, OSError):
                continue
            if blob['sha256'] == f['sha256'] and blob['bytes'] == f['bytes']:
                evidence[filename] = blob['raw']
        if not {'console.txt', 'receipt.json'} <= evidence.keys():
            continue
        receipt = json.loads(evidence['receipt.json'])
        if receipt.get('path') != name or receipt.get('action') != 'terminal.run':
            continue
        entry = dict(source='computer/1', command=subprocess.list2cmdline(
            [receipt.get('python') or receipt['node'], name, *receipt['args']]), state='COMPLETED', call_id=job['id'],
            sha256=version, cwd=receipt['project_root'], exit_code=receipt['exit_code'],
            python_version=receipt.get('python_version', ''), node_version=receipt.get('node_version', ''), output=evidence['console.txt'][:8000].decode('utf8', 'replace'))
        if 'executed_argv' in receipt:
            entry['executed_argv'] = receipt['executed_argv']
        result.append(entry)
    return result
