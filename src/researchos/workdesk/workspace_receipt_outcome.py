"""Optional, turn-bound partner delivery information. Prose is never a file list."""
import json


def delivery_prompt(task, attempt, prompt):
    spec = task['spec']
    if (spec.get('work_mode') != 'independent' or spec.get('interaction') == 'chat'
            or spec.get('plan_only') or spec.get('cooperative') or spec.get('computer_window')
            or 'WD-GOAL/' in prompt or 'WORKDESK_GOAL_COMPLETE' in prompt):
        return ''
    marker = 'WD-DELIVERY/' + attempt['id']
    return ('\n\n需要交付时，正文写清结果和限制。可另起一行附本轮交付信息，放在正文后、记忆信息前。'
            '只列本轮实际交付的工作区相对文件路径，不列参考材料或草稿。无文件时用空数组。'
            '题名写任务名称，摘要保留重要限制，另列未解决的事项。严格输出格式要求优先，无交付时省略此行。\n'
            + marker + ' {"title":"任务名称","summary":"简短结果","limitations":"","files":[]}')


def _unique(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError('重复字段')
    return obj


def separate_delivery(result):
    """Accept only one attempt-bound trailing record on a completed native turn."""
    text = result.get('answer')
    identity = result.get('attempt_id')
    if not isinstance(text, str) or not identity or result.get('state') != 'COMPLETED':
        return
    prefix = 'WD-DELIVERY/' + identity + ' '
    body, separator, line = text.rstrip().rpartition('\n')
    if (not separator or not body.strip() or not line.startswith(prefix)
            or len(line) > 16000 or any(l.startswith(prefix) for l in body.splitlines())
            or sum(l.lstrip().startswith(('\x60\x60\x60', '~~~')) for l in body.splitlines()) % 2):
        return
    try:
        report = json.loads(line[len(prefix):], object_pairs_hook=_unique)
        if not isinstance(report, dict) or set(report) - {'title', 'summary', 'limitations', 'files'}:
            return
        for key, limit in [('title', 100), ('summary', 800), ('limitations', 800)]:
            value = report.get(key, '')
            if not isinstance(value, str) or len(value) > limit or '\0' in value:
                return
            report[key] = ' '.join(value.split())
        names = report.get('files', [])
        if (not isinstance(names, list) or len(names) > 64 or any(
                not isinstance(name, str) or not name.strip() or len(name) > 1024 or '\0' in name for name in names)):
            return
        if not any(report.values()):
            return
        json.dumps(report, ensure_ascii=False).encode('utf8')
    except (ValueError, RecursionError):
        return
    result['delivery_report'] = report
    result['answer'] = body.rstrip()


def outcome(answer, *, has_files, report=None):
    """Never extract or truncate isolated sentences. Full replies stay in the conversation."""
    if not report:
        return []
    return [report[key] for key in ('summary', 'limitations') if report.get(key)]
