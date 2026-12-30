"""Read-only, bounded previews for a file already resolved by the workspace service."""
import codecs
import csv
from io import RawIOBase, TextIOWrapper
from itertools import islice
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from threading import BoundedSemaphore
from zipfile import ZipFile

MiB = 1024 * 1024
TEXT_CHUNK = 128 * 1024
ROWS, COLS, PARAGRAPHS, ENTRIES = 20, 50, 80, 100
DIRECTORY_LIMIT = 16000
_workers = BoundedSemaphore(2)
_IMAGES = {'.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
           '.webp': 'image/webp', '.svg': 'image/svg+xml', '.avif': 'image/avif', '.bmp': 'image/bmp',
           '.tif': 'image/tiff', '.tiff': 'image/tiff'}
_MEDIA = {'.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska',
          '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4', '.flac': 'audio/flac'}
_MIME = {**_IMAGES, **_MEDIA, '.pdf': 'application/pdf'}
_ARCHIVES = {'.zip', '.rar', '.7z'}


def stream_mime(name):
    """Only return types intended for a passive media element or the PDF reader."""
    return _MIME.get(Path(name).suffix.lower(), 'application/octet-stream')


class PreviewLimit(ValueError):
    pass


def _unavailable(reason):
    return {'kind': 'binary', 'reason': reason}


def _number(options, key, limit):
    n = options.get(key, 0)
    if type(n) is not int or not 0 <= n <= limit:
        raise ValueError('预览范围无效。')
    return n


def _text(fp, size, options):
    # Keep old, short text selections in a single Unicode string. For larger
    # files, align both sides of a page to the same complete character.
    step = MiB if size <= MiB else TEXT_CHUNK
    header = fp.read(4)
    encoding = next((enc for bom, enc in (
        (codecs.BOM_UTF32_LE, 'utf-32-le'), (codecs.BOM_UTF32_BE, 'utf-32-be'),
        (codecs.BOM_UTF16_LE, 'utf-16-le'), (codecs.BOM_UTF16_BE, 'utf-16-be'),
    ) if header.startswith(bom)), 'utf-8')

    def boundary(at):
        if not at or at >= size:
            return min(at, size)
        fp.seek(at)
        sample = fp.read(4)
        if encoding == 'utf-8':
            for i, b in enumerate(sample):
                if b & 0xC0 != 0x80:
                    return at + i
            if at + len(sample) == size:
                return size
            raise ValueError('无法确定字符边界。')
        if encoding.startswith('utf-16'):
            unit = int.from_bytes(sample[:2], 'little' if encoding.endswith('le') else 'big')
            if 0xDC00 <= unit <= 0xDFFF:
                return at + 2
        return at

    # Legacy locators count Unicode characters (including a UTF-8 BOM), not
    # bytes. Resolve these only within the old object snapshot size limit.
    pages = max(1, (size + step - 1) // step)
    if pages > 1 and size % step in (1, 2, 3) and boundary((pages - 1) * step) == size:
        pages -= 1
    page = _number(options, 'page', pages - 1)
    start_char = 0
    if encoding == 'utf-8' and size <= 8 * MiB and 'focus' in options:
        focus = _number(options, 'focus', size)
        fp.seek(0)
        text = fp.read(size).decode()
        if focus >= len(text):
            raise ValueError('选区超出原文范围。')
        page = len(text[:focus].encode()) // step
    start, end = boundary(page * step), boundary((page + 1) * step)
    if start and size <= 8 * MiB and encoding == 'utf-8':
        fp.seek(0)
        start_char = len(fp.read(start).decode())
    fp.seek(start)
    value = fp.read(end - start).decode(encoding)
    if re.search(r'[\x00-\x08\x0e-\x1a\x1c-\x1f]', value):
        return _unavailable('文件包含二进制数据，无法显示原文。')
    return {'kind': 'text', 'content': value, 'start': start, 'end': end, 'page': page,
            'pages': pages, 'more': end < size, 'encoding': encoding,
            'char_offset': start_char}


def _table(rows, page, column, width=0):
    values = []
    clipped = False
    for row in islice(rows, ROWS):
        width = max(width, len(row))
        cells = []
        for cell in row[column:column + COLS]:
            text = '' if cell is None else str(cell)
            clipped |= len(text) > 200
            cells.append(text[:200])
        values.append(cells)
    return {'kind': 'table', 'rows': values, 'start': page * ROWS, 'column': column,
            'columns': min(COLS, max(width - column, 0)), 'more_columns': width > column + COLS,
            'clipped': clipped}


def _delimited(fp, size, suffix, options):
    # A page starts at the end of a complete CSV record, including quoted
    # newlines. Never rescan a multi-gigabyte prefix or read an unlimited line.
    offset = _number(options, 'offset', size)
    page = _number(options, 'page', size // ROWS + 1)
    column = _number(options, 'column', 16383)
    fp.seek(offset)
    source = TextIOWrapper(fp, encoding='utf-8', newline='')

    def lines():
        nonlocal offset
        while True:
            line = source.readline(128 * 1024 + 1)
            if not line:
                return
            if len(line) > 128 * 1024 or offset + len(line) - options.get('offset', 0) > 2 * MiB:
                raise PreviewLimit('表格单行或本页内容过长，可另存原件查看。')
            first = not offset
            offset += len(line.encode())
            yield line.removeprefix('\ufeff') if first else line

    try:
        rows = csv.reader(lines(), delimiter='\t' if suffix == '.tsv' else ',', strict=True)
        result = _table(rows, page, column)
        return dict(result, more=offset < size, next_offset=offset, sheet='', sheets=[])
    finally:
        source.detach()


class _DirectoryReader(RawIOBase):
    """Allow sparse seeks, but bound data read even for forged ZIP64 sizes."""
    def __init__(self, fp):
        self.fp = fp
        self.left = 2 * MiB
        self.size = fp.seek(0, os.SEEK_END)
        fp.seek(0)

    def readable(self):
        return True

    def seekable(self):
        return True

    def seek(self, offset, whence=0):
        return self.fp.seek(offset, whence)

    def tell(self):
        return self.fp.tell()

    def read(self, n=-1):
        if n is None or n < 0:
            n = max(0, self.size - self.tell())
        if n > self.left:
            raise PreviewLimit('压缩包目录超过 2 MiB 的预览范围。')
        data = self.fp.read(n)
        self.left -= len(data)
        return data

    def readinto(self, dest):
        data = self.read(len(dest))
        dest[:len(data)] = data
        return len(data)


def _directory(items, page):
    if len(items) > DIRECTORY_LIMIT:
        raise PreviewLimit('压缩包目录超过 16,000 项，无法预览。')
    start = page * ENTRIES
    entries = []
    for name, size, folder in items[start:start + ENTRIES]:
        if len(name) > 1024 or name.replace('\\', '/').count('/') > 64:
            raise PreviewLimit('压缩包目录层级过深或名称过长。')
        entries.append({'name': name, 'bytes': size, 'directory': folder})
    return {'kind': 'archive', 'entries': entries, 'total': len(items), 'start': start,
            'more': start + len(entries) < len(items)}


def _zip(fp, suffix, page):
    # Bound central directory reads *before* constructing the ZipInfo list.
    with ZipFile(_DirectoryReader(fp)) as archive:
        parts = archive.infolist()
        if len(parts) > DIRECTORY_LIMIT:
            raise PreviewLimit('压缩包目录超过 16,000 项，无法预览。')
        if any(p.flag_bits & 1 for p in parts):
            raise PreviewLimit('文件已加密，无法预览。')
        if suffix == '.zip':
            return _directory([(p.filename, p.file_size, p.is_dir()) for p in parts], page)
        if (len(parts) != len(archive.NameToInfo) or sum(p.file_size for p in parts) > 64 * MiB or
                any(p.compress_type not in (0, 8) or p.file_size > max(4 * MiB, p.compress_size * 250)
                    for p in parts)):
            raise PreviewLimit('文档内容过大或压缩格式不支持。')


def _office(fp, suffix, options):
    page, column = options['page'], options['column']
    _zip(fp, suffix, page)
    fp.seek(0)
    if suffix == '.docx':
        from docx import Document
        paragraphs = Document(fp).paragraphs
        start = page * PARAGRAPHS
        texts = [p.text for p in paragraphs[start:start + PARAGRAPHS]]
        return {'kind': 'docx', 'paragraphs': [p[:4000] for p in texts], 'clipped': any(len(p) > 4000 for p in texts),
                'total': len(paragraphs), 'start': start, 'more': start + len(texts) < len(paragraphs)}
    from openpyxl import load_workbook
    book = load_workbook(fp, read_only=True, data_only=False, keep_links=False)
    try:
        names = [s.title for s in book.worksheets]
        if not names or len(names) > 512:
            raise PreviewLimit('工作表为空或数量超过预览范围。')
        name = options.get('sheet') or names[0]
        if name not in names:
            raise PreviewLimit('找不到所选工作表。')
        sheet = book[name]
        if sheet.max_column and sheet.max_column > 16384:
            raise PreviewLimit('工作表列数超过预览范围。')
        start = page * ROWS
        rows = sheet.iter_rows(min_row=start + 1, max_row=start + ROWS + 1,
                               max_col=min(sheet.max_column or 16384, column + COLS + 1), values_only=True)
        values = list(rows)
        total = sheet.max_row
        if total is not None:
            values = values[:max(0, total - start)]
        result = _table(iter(values), page, column, sheet.max_column or 0)
        return dict(result, sheet=name, sheets=names, total=total,
                    more=(start + ROWS < total) if total is not None else len(values) > ROWS)
    finally:
        book.close()


def _optional_archive(fp, suffix, page):
    stream = _DirectoryReader(fp)
    if suffix == '.rar':
        import rarfile
        if not stream.read(8).startswith((rarfile.RAR_ID, rarfile.RAR5_ID)):
            raise PreviewLimit('RAR 文件头已损坏或格式不支持。')
        stream.seek(0)

        # Do not look up other volumes, external helpers or compressed comments.
        def no_comments(*args, **kwargs):
            raise PreviewLimit('压缩包含有不支持的注释。')

        rarfile.rar3_decompress = no_comments
        with rarfile.RarFile(stream, errors='strict', part_only=True) as archive:
            if archive.needs_password():
                raise PreviewLimit('RAR 文件已加密，无法预览。')
            items = [(i.filename, i.file_size, i.isdir()) for i in archive.infolist()]
    else:
        import py7zr
        try:
            with py7zr.SevenZipFile(stream, 'r') as archive:
                if archive.needs_password():
                    raise PreviewLimit('7Z 文件已加密，无法预览。')
                items = [(i.filename, i.uncompressed or 0, i.is_directory) for i in archive.list()]
        except py7zr.exceptions.PasswordRequired:
            raise PreviewLimit('7Z 文件已加密，无法预览。') from None
    return _directory(items, page)


def _worker_limits():
    # Headers and Office XML can expand independently of the file's byte size.
    limit = 384 * MiB
    if os.name == 'nt':
        import win32api
        import win32job
        job = win32job.CreateJobObject(None, '')
        level = win32job.JobObjectExtendedLimitInformation
        info = win32job.QueryInformationJobObject(job, level)
        basic = info['BasicLimitInformation']
        basic['LimitFlags'] = win32job.JOB_OBJECT_LIMIT_PROCESS_MEMORY | win32job.JOB_OBJECT_LIMIT_ACTIVE_PROCESS
        basic['ActiveProcessLimit'] = 1
        info['ProcessMemoryLimit'] = limit
        win32job.SetInformationJobObject(job, level, info)
        win32job.AssignProcessToJobObject(job, win32api.GetCurrentProcess())
        return job
    import resource
    resource.setrlimit(resource.RLIMIT_AS, (limit, limit))


def _worker(suffix, options):
    try:
        job = _worker_limits()
        fp = sys.stdin.buffer
        if suffix in ('.rar', '.7z'):
            return _optional_archive(fp, suffix, options['page'])
        return _office(fp, suffix, options)
    except ImportError:
        return _unavailable(f'当前环境缺少 {suffix[1:].upper()} 预览组件。')
    except PreviewLimit as exc:
        return _unavailable(str(exc))
    except Exception:
        return _unavailable('文件已损坏、加密或超出预览范围。')


def _read_document(fp, suffix, options):
    if not _workers.acquire(blocking=False):
        return _unavailable('其他文档正在读取，请稍后重试。')
    try:
        # Pass only the already-open descriptor. Never forward user paths,
        # arbitrary options, or file contents on the command line.
        result = subprocess.run([sys.executable, '-P', str(Path(__file__).resolve()), suffix, json.dumps(options)],
                                stdin=fp, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=10,
                                env={**os.environ, 'OPENBLAS_NUM_THREADS': '1'},
                                creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        if not result.returncode:
            return json.loads(result.stdout)
    except (OSError, subprocess.TimeoutExpired, ValueError):
        pass
    finally:
        _workers.release()
    return _unavailable('预览已超时或超过可用内存。')


def _contents(fp, suffix, size, options):
    # Old SVG/TSV references used character locators. Reopen those selections
    # against the literal source, even when the default viewer has changed.
    if options.get('source_text') is True and suffix in {'.svg', '.csv', '.tsv'}:
        return _text(fp, size, options)
    if suffix in _IMAGES:
        if size > 64 * MiB:
            raise PreviewLimit('图片超过 64 MiB，无法在此处预览。')
        if suffix != '.svg':
            from PIL import Image
            with Image.open(fp, formats=[_IMAGES[suffix].split('/')[1].upper()]) as img:
                if img.width * img.height > 64_000_000 or max(img.size) > 65536:
                    raise PreviewLimit('图片尺寸超出预览范围。')
        return {'kind': 'image', 'mime': _IMAGES[suffix]}
    if suffix in _MEDIA:
        return {'kind': 'media', 'mime': _MEDIA[suffix]}
    if suffix == '.pdf' and fp.peek(5).startswith(b'%PDF-'):
        return {'kind': 'pdf', 'mime': 'application/pdf'}
    if suffix in ('.csv', '.tsv'):
        return _delimited(fp, size, suffix, options)
    if suffix in ('.zip', '.pptx'):
        if suffix == '.pptx' and size > 32 * MiB:
            raise PreviewLimit('演示文稿超过 32 MiB 的文字预览范围。')
        return _zip(fp, suffix, _number(options, 'page', DIRECTORY_LIMIT // ENTRIES)) or {'kind': 'pptx'}
    if suffix in ('.docx', '.xlsx', '.rar', '.7z'):
        sheet = options.get('sheet')
        if sheet is not None and (not isinstance(sheet, str) or len(sheet) > 256):
            raise ValueError('工作表名称无效。')
        return _read_document(fp, suffix, {'page': _number(options, 'page', 65536),
                                           'column': _number(options, 'column', 16383), 'sheet': sheet})
    return _text(fp, size, options)


def preview(record, options):
    from .workspace import file_stamp, io_path
    result = {k: record[k] for k in ('file', 'bytes', 'sha256')}
    suffix = Path(record['file']).suffix.lower()
    path = io_path(record['path'])
    stamp = file_stamp(path.lstat())
    with path.open('rb') as fp:
        opened = file_stamp(os.fstat(fp.fileno()))
        if (stamp[:4] != opened[:4] or stamp[2] != record['bytes'] or
                ('_proof' in record and opened != record['_proof'])):
            raise ValueError('文件在打开时已变化，请重新查看。')
        try:
            details = _contents(fp, suffix, record['bytes'], options)
        except PreviewLimit as exc:
            details = _unavailable(str(exc))
        except UnicodeError:
            details = _unavailable('无法按文本编码读取此文件。')
        except Exception:
            details = _unavailable('无法读取压缩包目录，文件可能已损坏。' if suffix in _ARCHIVES else '内容与格式不符或文件已损坏。')
        if stamp != file_stamp(path.lstat()) or opened != file_stamp(os.fstat(fp.fileno())):
            raise ValueError('文件在读取时已变化，请重新查看。')
    return {**result, **details}


if __name__ == '__main__':
    print(json.dumps(_worker(sys.argv[1], json.loads(sys.argv[2]))))
