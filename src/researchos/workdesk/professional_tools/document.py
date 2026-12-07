"""Local document/1 worker. Reads only selected versions and emits verified files."""
from hashlib import sha256
import csv
import html
from io import StringIO
import json
import mimetypes
from pathlib import Path, PureWindowsPath
import re
import sys
from zipfile import ZipFile

from .document_pages import office, pdf_file
from .document_sheet import csv_file, xlsx_file

FORMATS={'xlsx','csv','docx','pptx','pdf','md','tex','html'}
CONVERT_INPUTS={'pdf','docx','md','markdown','html','txt','csv','pptx'}
CONVERT_OUTPUTS={'pdf','docx','md','html'}
MIME={'xlsx':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'docx':'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'pptx':'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'md':'text/markdown','tex':'application/x-tex','csv':'text/csv','html':'text/html',
      'pdf':'application/pdf','png':'image/png'}


def inspect_inputs(root,names,fmt):
    files=[]
    for name in names:
        source=(root/name).resolve(strict=True)
        if not source.is_relative_to(root) or not source.is_file() or source.suffix.lower()!='.'+fmt:
            raise ValueError('输入应为已授权的同格式文件。')
        if source.stat().st_size>64*1024*1024:
            raise ValueError('单个模板超过 64 MiB。')
        if fmt in {'xlsx','docx','pptx'}:
            with ZipFile(source) as archive:
                if len(archive.infolist())>16000 or sum(i.file_size for i in archive.infolist())>160*1024*1024:
                    raise ValueError('模板解压后的内容超过处理限额。')
                if len(set(archive.namelist()))!=len(archive.infolist()):
                    raise ValueError('模板有重复部件，无法核实版本。')
        files.append(source)
    return files


def text_files(path,template,p):
    if template:
        old=template.read_text(encoding='utf-8-sig')
        rep=p.get('replace') or {}
        if not rep.get('from') or rep['from'] not in old or not isinstance(rep.get('to'),str):
            raise ValueError('指定的替换文字无效或未找到。')
        source=old.replace(rep['from'],rep['to'])
    else:
        source=p['content']
    path.write_text(source,encoding='utf-8',newline='')
    if path.read_bytes()!=source.encode('utf-8'):
        raise ValueError('源码回读不一致。')
    checks=[('源码回读','PASSED','已保存 UTF-8 源文件。')]
    fmt=p['format']
    if fmt=='md':
        from markdown_it import MarkdownIt
        body=MarkdownIt('commonmark',{'html':False}).render(source)
    elif fmt=='tex':
        from pylatexenc.latex2text import LatexNodes2Text
        body='<pre>'+html.escape(LatexNodes2Text().latex_to_text(source))+'</pre>'

    else:
        body=source
    import nh3
    def local_attribute(tag, attr, val):
        if tag=='input' and attr=='type':
            return val if val in {'checkbox','radio','text','number','range'} else 'text'
        return val
    body=nh3.clean(body,tags={'p','br','div','span','b','i','u','code','pre','em','strong','ol','ul','li',
                                'details','summary','input','label','textarea','select','option','table','thead','tbody','tr','th','td','blockquote','hr',*('h'+str(i) for i in range(1,7))},
                   attributes={'input':{'type','checked','value','placeholder','min','max','step'},
                               'details':{'open'},'option':{'selected'},'textarea':{'placeholder'}},
                   attribute_filter=local_attribute)
    preview=path.parent/'preview'/'index.html'
    preview.parent.mkdir()
    preview.write_text('<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" '
                       'content="default-src \'none\'"><main>'+body+'</main>',encoding='utf-8')
    checks.append(('静态预览','PASSED','HTML 预览已导出。'))
    if fmt=='tex':
        from .tex_render import render_tex
        steps, extras = render_tex(path,path.parent/'typeset',p)
        return checks+steps,[preview,*extras]
    return checks,[preview]


def slides_to_text(deck):
    def text_blocks(shapes):
        for shape in shapes:
            if shape.has_text_frame:
                yield shape.text_frame.text
            if shape.has_table:
                for row in shape.table.rows:
                    yield '\t'.join(cell.text for cell in row.cells)
            if hasattr(shape, 'shapes'):
                yield from text_blocks(shape.shapes)

    slides = []
    has_text = False
    for page, slide in enumerate(deck.slides, 1):
        blocks = [text for text in text_blocks(slide.shapes) if text.strip()]
        has_text = has_text or bool(blocks)
        slides.append(f'第 {page} 张幻灯片\n' + ('\n'.join(blocks) if blocks else '（无可读取文字）'))
    if not has_text:
        raise ValueError('演示文稿没有可提取的文字。可使用 PDF 导出保留图片与版式。')
    return '\n\n'.join(slides)


def csv_table(source):
    if source.stat().st_size > 4 * 1024 * 1024:
        raise ValueError('CSV 转换支持 4 MiB 内的 UTF-8 文件。')
    with source.open(encoding='utf-8-sig', newline='') as stream:
        content = stream.read()
    rows = []
    cells = 0
    for row in csv.reader(StringIO(content, newline=''), strict=True):
        cells += len(row)
        if len(rows) >= 100_000 or cells > 200_000:
            raise ValueError('CSV 转换最多支持 10 万行或 20 万个单元格。')
        rows.append(row)
    if not any(any(cell.strip() for cell in row) for row in rows):
        raise ValueError('CSV 文件没有可转换的数据。')
    return content, rows


def convert_file(path, source, source_format, params):
    fmt = params['format']
    csv_rows = None
    if source_format in ('docx', 'pptx') and fmt == 'pdf':
        from .office_render import convert
        from .document_pages import preview
        rendered = convert(source, path.parent / 'render', 'pdf')
        rendered.replace(path)
        expected_pages = None
        if source_format == 'pptx':
            from pptx import Presentation
            expected_pages = len(Presentation(source).slides)
        checks, extra = preview(path, params, expected_pages=expected_pages)
        return checks + [('Office 导出', 'PASSED', '已用本机 Office 转换器导出原始版式。')], extra
    if source_format == 'pdf':
        from pypdf import PdfReader
        content = '\n\n'.join(page.extract_text() or '' for page in PdfReader(source).pages)
    elif source_format == 'docx':
        from docx import Document
        from docx.table import Table
        document = Document(source)
        content = '\n\n'.join('\n'.join('\t'.join(cell.text for cell in row.cells) for row in block.rows)
                               if isinstance(block, Table) else block.text for block in document.iter_inner_content())
    elif source_format == 'pptx':
        from pptx import Presentation
        content = slides_to_text(Presentation(source))
    elif source_format == 'csv':
        content, csv_rows = csv_table(source)
    else:
        content = source.read_text(encoding='utf-8-sig')
        if source_format == 'html':
            from lxml.html import fromstring
            body = fromstring(content)
            for element in body.xpath('//*[self::script or self::style or self::template or self::head]'):
                element.drop_tree()
            content = '\n'.join(text.strip() for text in body.itertext() if text.strip())
    if not content.strip() or len(content.encode('utf-8')) > 4 * 1024 * 1024:
        raise ValueError('转换需要可读取的正文，且提取内容须在 4 MiB 内。扫描 PDF 可先提取或识别文字。')
    markdown = source_format in {'md', 'markdown'}
    if fmt == 'md' and csv_rows is not None:
        content = '\n'.join('    ' + line for line in content.split('\n'))
    if fmt == 'html':
        if csv_rows is not None:
            content = '<table><tbody>' + ''.join('<tr>' + ''.join(
                '<td>' + html.escape(cell) + '</td>' for cell in row
            ) + '</tr>' for row in csv_rows) + '</tbody></table>'
        elif markdown:
            from markdown_it import MarkdownIt
            content = MarkdownIt('commonmark', {'html': False}).render(content)
        else:
            content = '<pre>' + html.escape(content) + '</pre>'
        content = ('<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" '
                   'content="default-src \'none\'; base-uri \'none\'; form-action \'none\'">' + content)
    destination = {**params, 'action': 'create', 'content': content}
    if fmt == 'docx':
        if markdown:
            destination['report_layout'] = {}
        checks, extra = office(path, None, destination)
    elif fmt == 'pdf':
        checks, extra = pdf_file(path, [], destination)
    else:
        checks, extra = text_files(path, None, destination)
    detail = {
        'csv': '已验证 CSV 行和单元格，保留数据正文。HTML 成果使用表格。',
        'pptx': '已按幻灯片顺序提取文字与表格正文。',
    }.get(source_format, '使用原文件的可读取正文生成目标格式。')
    return checks + [('正文转换', 'PASSED', detail)], extra


def execute(request):
    p=request.get('parameters') or {}
    fmt=p.get('format')
    action=p.get('action')
    if fmt not in FORMATS or action not in ('create','edit','convert'):
        raise ValueError('文档格式或动作不支持。')
    root=Path(request['project_root']).resolve(strict=True)
    output=Path(request['output_dir']).resolve()
    name=p.get('name') or ('成果.'+fmt)
    if (not isinstance(name,str) or len(name)>140 or re.search(r'[<>:"/\\|?*\x00-\x1f]',name)
        or Path(name).suffix.lower()!='.'+fmt or name.startswith('.') or PureWindowsPath(name).is_reserved()):
        raise ValueError('请指定与文档格式一致的普通文件名。')
    names=request.get('input_files') or []
    object_edit=p.get('office_object')
    asset=None
    if object_edit is not None:
        if not isinstance(object_edit,dict) or fmt not in {'docx','pptx'} or p['action']!='edit':
            raise ValueError('对象修改需要指定 Word 或 PowerPoint 模板。')
        if object_edit.get('kind')=='picture':
            if len(names)!=2:raise ValueError('请依次选择模板和替换插图。')
            asset=(root/names[1]).resolve(strict=True)
            if not asset.is_relative_to(root) or not asset.is_file() or asset.suffix.lower() not in ('.png','.jpg','.jpeg') or asset.stat().st_size>16*1024*1024:
                raise ValueError('插图应为项目内 16 MiB 以内的 PNG 或 JPEG 文件。')
            names=names[:1]
    source_format=p.get('source_format') if action=='convert' else fmt
    if action=='convert' and (source_format not in CONVERT_INPUTS or fmt not in CONVERT_OUTPUTS or len(names)!=1
                             or source_format==fmt or source_format=='markdown' and fmt=='md'):
        raise ValueError('请选择支持的源文件和不同的输出格式。')
    inputs=inspect_inputs(root,names,source_format)
    if p['action']=='create' and inputs or p['action']=='edit' and not inputs:
        raise ValueError('创建使用空模板，修改须指定输入版本。')
    if len(inputs)>1 and fmt!='pdf':
        raise ValueError('此动作只支持一个模板。')
    if p.get('content') is not None and not isinstance(p['content'],str):
        raise ValueError('正文应为文本。')
    if p['action']=='create' and fmt not in ('xlsx','csv') and not p.get('content'):
        raise ValueError('请填写待写入的正文。')
    template=inputs[0] if inputs else None
    output.mkdir(parents=True,exist_ok=False)
    path=output/name
    if action=='convert':
        if sha256(template.read_bytes()).hexdigest()!=p.get('expected_input_sha256'):
            raise ValueError('输入文件与已确认的版本不符。')
        checks,extra=convert_file(path,template,source_format,p)
    elif fmt=='xlsx':
        checks,extra=xlsx_file(path,template,p),[]
    elif fmt=='csv':
        checks,extra=csv_file(path,template,p),[]
    elif fmt in ('pptx','docx'):
        checks,extra=office(path,template,p,asset)
    elif fmt=='pdf':
        checks,extra=pdf_file(path,inputs,p)
    else:
        checks,extra=text_files(path,template,p)
    artifacts=[]
    for item in [path,*extra]:
        raw=item.read_bytes()
        artifact={'path':str(item),'bytes':len(raw),'sha256':sha256(raw).hexdigest(),
                  'mime':MIME.get(item.suffix.lower()[1:],mimetypes.guess_type(item.name)[0] or 'application/octet-stream')}
        if fmt in {'pptx','docx','md','html','tex'} and item!=path:
            artifact['source_sha256']=artifacts[0]['sha256']
            if fmt=='pptx' and item.suffix.lower()=='.png':
                artifact['preview_page']=int(item.stem.removeprefix('page-'))
        artifacts.append(artifact)
    details=[{'kind':k,'state':s,'detail':v,'sha256':artifacts[0]['sha256']} for k,s,v in checks]
    return {'state':'COMPLETED','tool_version':'document/1','real_model_requests':0,
            'summary':f'已保存 {name}，附 {len(extra)} 份预览或导出材料。','checks':details,'artifacts':artifacts}


def main():
    try:
        raw=sys.stdin.buffer.read(4*1024*1024+1)
        if len(raw)>4*1024*1024:
            raise ValueError('文档操作参数超过 4 MiB。')
        result=execute(json.loads(raw))
    except Exception as exc:
        print(json.dumps({'state':'FAILED','error':str(exc),'artifacts':[]},ensure_ascii=False))
        return 1
    print(json.dumps(result,ensure_ascii=False,allow_nan=False))
    return 0


if __name__=='__main__':
    sys.exit(main())
