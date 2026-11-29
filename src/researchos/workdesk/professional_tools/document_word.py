"""Build editable headings, tables, simple equations and document fields from a report outline."""
import re

from docx.oxml import OxmlElement
from docx.oxml.ns import qn


def field(paragraph, instruction, placeholder):
    item=OxmlElement('w:fldSimple')
    item.set(qn('w:instr'),instruction)
    run=OxmlElement('w:r')
    text=OxmlElement('w:t')
    text.text=placeholder
    run.append(text)
    item.append(run)
    paragraph._p.append(item)


def equation(paragraph, value):
    obj=OxmlElement('m:oMath')
    run=OxmlElement('m:r')
    text=OxmlElement('m:t')
    text.text=value
    run.append(text)
    obj.append(run)
    paragraph._p.append(obj)


def create_report(document, content, spec):
    if not isinstance(spec,dict) or set(spec)-{'header','footer','toc','page_number'}:
        raise ValueError('报告格式参数无效。')
    for key in ('header','footer'):
        label=spec.get(key,'')
        if not isinstance(label,str) or len(label)>1000:raise ValueError('页眉或页脚文字过长。')
        if label:getattr(document.sections[0],key).paragraphs[0].text=label
    if spec.get('page_number'):
        p=document.sections[0].footer.paragraphs[0]
        if p.text:p.add_run('  ')
        field(p,' PAGE ','1')
    if spec.get('toc'):
        document.add_heading('目录',level=0)
        field(document.add_paragraph(),' TOC \\o "1-3" \\h ','请在 Word 中更新目录')
        refresh=OxmlElement('w:updateFields')
        refresh.set(qn('w:val'),'true')
        document.settings.element.append(refresh)
    lines=iter(content.splitlines())
    table=None
    for line in lines:
        if line.startswith('|') and line.endswith('|'):
            values=[v.strip() for v in line[1:-1].split('|')]
            if values and all(re.fullmatch(r':?-{3,}:?',v) for v in values):continue
            if len(values)>40:raise ValueError('表格每行最多 40 列。')
            if table is None:
                table=document.add_table(rows=0,cols=len(values))
                table.style='Table Grid'
            if len(values)!=len(table.columns):raise ValueError('同一表格的列数须一致。')
            for cell,text in zip(table.add_row().cells,values):cell.text=text
            continue
        table=None
        heading=re.fullmatch(r'(#{1,6})\s+(.+)',line)
        if heading:document.add_heading(heading[2],level=len(heading[1]))
        elif len(line)>4 and line.startswith('$$') and line.endswith('$$'):
            equation(document.add_paragraph(),line[2:-2].strip())
        else:document.add_paragraph(line)
