"""Presentation and strict decoding of the existing per-turn control lines.

Never execute the result of visible_text. Each consumer validates its own
marker, position, origin and permissions against the untouched response.
"""
import json
import re


PREFIXES = ('WD/', 'WDPLAN/', 'WD-DELIVERY/', 'WDCTRL/', 'WDREVIEW/')
_LINE = re.compile(r'(?m)^[ \t]*(?:WD|WDPLAN|WD-DELIVERY|WDCTRL|WDREVIEW)/[^\n]*(?:\n|$)')


def visible_text(text):
    if not isinstance(text, str) or 'WD' not in text:
        return text
    return _LINE.sub('', text).rstrip() if _LINE.search(text) else text


def control_lines(text):
    return [m.group().strip() for m in _LINE.finditer(text)]


def in_code_fence(lines):
    """Only a matching fence at least as long as the opener closes a code sample."""
    fence = ''
    for line in lines:
        part = line.lstrip()
        if fence:
            if part.startswith(fence) and not part.rstrip().strip(fence[0]):
                fence = ''
        else:
            match = re.match(r'(~{3,}|\x60{3,})', part)
            if match:
                fence = match[0]
    return bool(fence)


def _unique(items):
    value = dict(items)
    if len(value) != len(items):
        raise ValueError('回执中有重复字段。')
    return value


def _invalid(value):
    raise ValueError('回执中有无效数值。')


def decode(text):
    value = json.loads(text, object_pairs_hook=_unique, parse_constant=_invalid)
    # Escaped lone surrogates and floating-point overflows cannot be stored.
    json.dumps(value, allow_nan=False, ensure_ascii=False).encode('utf-8')
    return value


def notice(message, reason):
    """Keep the useful reply, distinguish the verified outcome from its claims."""
    body = visible_text(message.get('text', '')).strip()
    message['text'] = 'Workdesk 已核对，' + reason + ('\n\n伙伴原回复\n\n' + body if body else '')
