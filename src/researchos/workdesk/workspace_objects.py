"""Version-bound locators for material selected in the workspace sidebar."""
import csv
import base64
from io import BytesIO, StringIO
from itertools import islice
import math
from pathlib import Path
import re
from zipfile import ZipFile

from . import workspace
from .paths import atomic_bytes
from .store import digest


MEDIA = {'.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg',
         '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4'}
IMAGES = {'.png', '.jpg', '.jpeg', '.gif', '.webp'}
SNAPSHOT = 'workspace_object_blob'


def blob_path(fingerprint):
    if not isinstance(fingerprint, str) or not re.fullmatch('[a-f0-9]{64}', fingerprint):
        raise ValueError('对象版本指纹无效。')
    return 'results/workspace-objects/' + fingerprint + '.bin'


def checked_blob(root, name, expected):
    value = workspace.read_blob(root, name)
    if any(value[key] != expected[key] for key in ('sha256', 'bytes')):
        raise ValueError('保存的文件字节与记录版本不一致。')
    return value


def freeze_blob(service, db, record):
    source = {key: record[key] for key in ('file', 'sha256', 'bytes')}
    identity = 'workspace-object:' + digest(source)
    name = blob_path(source['sha256'])
    root = service.locations.data
    path = workspace.io_path(workspace.plain(root / name, root, missing=True))
    if path.exists():
        checked_blob(root, name, source)
    else:
        path.parent.mkdir(parents=True, exist_ok=True)
        atomic_bytes(path, record['raw'])
    service.collaboration.put(db, SNAPSHOT, {'id': identity, **source})
    return identity


def load_blob(service, db, identity):
    record = service.collaboration.get(db, SNAPSHOT, identity)
    file = workspace.relative(record['file'])
    fields = {key: record[key] for key in ('file', 'sha256', 'bytes')}
    if identity != 'workspace-object:' + digest(fields):
        raise ValueError('保存的文件对象与对应版本不一致。')
    return {**checked_blob(service.locations.data, blob_path(record['sha256']), record), 'file': file}


def present_blob(record, *, objects=False, sheet=None, include_data=True):
    file, raw = record['file'], record['raw']
    suffix = Path(file).suffix.lower()
    data = None
    value = {key: item for key, item in record.items() if key != 'raw'}
    value['kind'] = 'binary'
    text = None
    if len(raw) <= workspace.MAX_FILE and b'\0' not in raw:
        try:
            text = raw.decode('utf-8')
        except UnicodeError:
            pass
    if suffix == '.pdf' and raw.startswith(b'%PDF-'):
        value.update(kind='pdf', mime='application/pdf')
    elif suffix in IMAGES:
        mime = {'.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp'}[suffix]
        from .attachments import verify_format
        verify_format({'file': file, 'kind': 'image', 'mime': mime}, raw)
        value.update(kind='image', mime=mime)
        if include_data:
            data = base64.b64encode(raw).decode()
            value['image'] = 'data:' + mime + ';base64,' + data
    elif suffix in MEDIA:
        value.update(kind='media', mime=MEDIA[suffix])
    elif suffix == '.docx' and raw.startswith(b'PK'):
        value.update(kind='docx', mime='application/vnd.openxmlformats-officedocument.wordprocessingml.document')
        if objects:
            value['paragraphs'] = [paragraph[:4000] for paragraph in paragraph_texts(raw)[:80]]
    elif text is not None:
        value.update(kind='text', content=text)
    if objects and suffix in ('.xlsx', '.csv'):
        sheets = spreadsheet_metadata(raw, suffix)
        selected = sheets[0] if sheet is None else sheet
        rows = column_rows(raw, suffix, selected)
        width = max((i for row in rows for i, cell in enumerate(row[:50], 1) if cell is not None), default=0)
        value.update(kind='table', sheets=sheets, sheet=selected, columns=width,
                     rows=[[str(cell)[:200] if cell is not None else '' for cell in row[:width]] for row in rows[:20]])
    if include_data and value['kind'] != 'text':
        value['data'] = data or base64.b64encode(raw).decode()
    return value


def checked_office(raw):
    with ZipFile(BytesIO(raw)) as package:
        parts = package.infolist()
        if len(parts) > 16000 or sum(part.file_size for part in parts) > 64 * 1024 * 1024:
            raise ValueError('文档解压后超出对象预览范围。')
    return BytesIO(raw)


def column_rows(raw, suffix, sheet):
    if suffix == '.csv':
        if sheet:
            raise ValueError('CSV 文件只有一张表。')
        return list(islice(csv.reader(StringIO(raw.decode('utf-8-sig')), strict=True), 100))
    from openpyxl import load_workbook
    book = load_workbook(checked_office(raw), read_only=True, data_only=False, keep_links=False)
    try:
        if sheet not in book.sheetnames:
            raise ValueError('找不到所选工作表。')
        return list(book[sheet].iter_rows(min_row=1, max_row=100, min_col=1, max_col=50, values_only=True))
    finally:
        book.close()


def paragraph_texts(raw):
    from docx import Document
    return [paragraph.text for paragraph in Document(checked_office(raw)).paragraphs]


def spreadsheet_metadata(raw, suffix):
    if suffix == '.csv':
        return ['']
    from openpyxl import load_workbook
    book = load_workbook(checked_office(raw), read_only=True, keep_links=False)
    try:
        return book.sheetnames
    finally:
        book.close()


def rounded_point(value):
    return type(value) in (int, float) and math.isfinite(value) and 0 <= value <= 1


def locator(raw, file, fields):
    kind = fields.get('kind')
    suffix = Path(file).suffix.lower()
    if kind == 'text' and set(fields) == {'kind', 'start', 'end'}:
        text = raw.decode('utf-8')
        start, end = fields['start'], fields['end']
        if '\0' in text or type(start) is not int or type(end) is not int or not 0 <= start < end <= len(text) or end - start > 4000:
            raise ValueError('请在原文中选择最多 4000 个字符。')
        return text[start:end]
    if kind == 'page' and suffix == '.pdf' and set(fields) == {'kind', 'page'}:
        from pypdf import PdfReader
        pages = PdfReader(BytesIO(raw)).pages
        page = fields['page']
        if type(page) is not int or not 1 <= page <= len(pages):
            raise ValueError('PDF 页码超出此版本的范围。')
        return (pages[page - 1].extract_text() or '')[:4000]
    if kind == 'paragraph' and suffix == '.docx' and set(fields) == {'kind', 'paragraph'}:
        paragraphs = paragraph_texts(raw)
        paragraph = fields['paragraph']
        if type(paragraph) is not int or not 1 <= paragraph <= len(paragraphs):
            raise ValueError('Word 段落超出此版本的范围。')
        return paragraphs[paragraph - 1][:4000]
    if kind == 'column' and suffix in {'.csv', '.xlsx'} and set(fields) == {'kind', 'sheet', 'column'}:
        column = fields['column']
        if type(column) is not int or not 1 <= column <= 50 or not isinstance(fields['sheet'], str):
            raise ValueError('请选择前 50 列中的一列。')
        rows = column_rows(raw, suffix, fields['sheet'])
        if not any(len(row) >= column and row[column - 1] is not None for row in rows):
            raise ValueError('此列在当前预览中没有内容。')
        return '\n'.join(f'{i}　{row[column - 1]}' for i, row in enumerate(rows, 1)
                         if len(row) >= column and row[column - 1] is not None)[:4000]
    if kind == 'region' and suffix in IMAGES and set(fields) == {'kind', 'x', 'y', 'width', 'height'}:
        x, y, width, height = (fields[key] for key in ('x', 'y', 'width', 'height'))
        if (not all(rounded_point(v) for v in (x, y, width, height)) or not width or not height
                or x + width > 1.000001 or y + height > 1.000001):
            raise ValueError('图像区域超出此版本的范围。')
        return ''
    if kind == 'time' and suffix in MEDIA and set(fields) == {'kind', 'seconds'}:
        seconds = fields['seconds']
        if type(seconds) not in (int, float) or not math.isfinite(seconds) or not 0 <= seconds <= 24 * 3600:
            raise ValueError('播放位置超出预览范围。')
        return ''
    raise ValueError('所选对象的位置与文件格式不匹配。')
