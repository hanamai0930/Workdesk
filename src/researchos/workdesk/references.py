"""Exchange local bibliography metadata without looking up or inventing missing fields."""
import re

from .resource_space import checked_text


def parse_entries(text):
    from pybtex.database.input.bibtex import Parser
    from pybtex.exceptions import PybtexError

    class MetadataParser(Parser):
        def handle_error(self, error):
            raise ValueError(f'BibTeX 格式无效：{error}')

        def process_entry(self, entry_type, key, fields):
            if key in self.data.entries:
                raise ValueError(f'BibTeX 引用键重复：{key}')
            if len(self.data.entries) >= 256:
                raise ValueError('每次最多处理 256 条参考文献。')
            super().process_entry(entry_type, key, fields)

        def process_preamble(self, value_list):
            raise ValueError('当前仅交换条目元数据，请单独保留 @preamble。')

    try:
        data = MetadataParser(person_fields=()).parse_string(text)
    except (PybtexError, RecursionError) as exc:
        raise ValueError(f'无法读取 BibTeX：{exc}') from exc
    if not data.entries:
        raise ValueError('未找到有引用键的 BibTeX 条目。')
    result = []
    for key, entry in data.entries.items():
        fields = {name.lower(): value for name, value in entry.fields.items()}
        missing = [name for name in ('author', 'title', 'year') if not fields.get(name)]
        result.append({'key': key, 'type': entry.type, 'fields': fields, 'missing': missing})
    return result


def import_bibtex(db, payload):
    if set(payload) != {'text'}:
        raise ValueError('请提供 BibTeX 原文。')
    text = checked_text(payload['text'], 'BibTeX', 262144, required=True)
    return {'entries': parse_entries(text.lstrip('\ufeff'))}


def export_bibtex(db, payload):
    entries = payload.get('entries')
    if set(payload) != {'entries'} or not isinstance(entries, list) or not 1 <= len(entries) <= 256:
        raise ValueError('请选择 1 至 256 条参考文献。')
    blocks, expected = [], []
    for entry in entries:
        if not isinstance(entry, dict) or set(entry) - {'key', 'type', 'fields', 'missing'}:
            raise ValueError('参考文献结构无效。')
        key = checked_text(entry.get('key'), '引用键', 256, required=True)
        kind = checked_text(entry.get('type'), '条目类型', 64, required=True).lower()
        fields = entry.get('fields')
        if (not re.fullmatch(r'[^\s\x00-\x1f,{}%"#=()]+', key) or not re.fullmatch(r'[a-z][a-z0-9_-]*', kind)
                or not isinstance(fields, dict) or len(fields) > 128):
            raise ValueError('请核对引用键、条目类型及字段。')
        lines = []
        for name, raw in fields.items():
            if not re.fullmatch(r'[a-zA-Z][a-zA-Z0-9:_-]*', name):
                raise ValueError('BibTeX 字段名称无效。')
            value = checked_text(raw, '文献字段', 262144, trim=False)
            lines.append(f'  {name} = {{{value}}}')
        blocks.append(f'@{kind}{{{key},\n' + ',\n'.join(lines) + '\n}')
        expected.append((key, kind, {name.lower(): ' '.join(v.split()) for name, v in fields.items()}))
    text = '\n\n'.join(blocks) + '\n'
    reread = import_bibtex(db, {'text': text})['entries']
    if [(e['key'], e['type'], e['fields']) for e in reread] != expected:
        raise ValueError('导出后字段无法完整回读，请核对花括号及字段内容。')
    return {'text': text}
