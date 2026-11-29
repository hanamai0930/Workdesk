"""Check editable Word images and embedded PowerPoint chart data, including their rendered pages."""
import argparse
import hashlib
import json
from io import BytesIO
from pathlib import Path
from zipfile import ZipFile

from docx import Document
from openpyxl import load_workbook
from PIL import Image
from pptx import Presentation
from pptx.chart.data import CategoryChartData
from pptx.enum.chart import XL_CHART_TYPE
from pptx.util import Inches

from researchos.workdesk.professional_tools.document import execute


def check(root):
    root.mkdir(parents=True,exist_ok=False)
    old=root/'before.png'
    new=root/'after.jpg'
    Image.new('RGB',(40,24),'red').save(old)
    Image.new('RGB',(40,24),'blue').save(new)
    doc=Document()
    doc.add_heading('Calibration',level=1)
    doc.sections[0].header.paragraphs[0].text='Shared header'
    for _ in range(2):doc.add_picture(str(old))
    doc.save(root/'study.docx')

    deck=Presentation()
    slide=deck.slides.add_slide(deck.slide_layouts[6])
    slide.notes_slide.notes_text_frame.text='Original speaker notes'
    data=CategoryChartData()
    data.categories=['First','Second']
    data.add_series('Measured',(15,21))
    slide.shapes.add_chart(XL_CHART_TYPE.COLUMN_CLUSTERED, Inches(1), Inches(1), Inches(6), Inches(3), data)
    slide.shapes.add_picture(str(old), Inches(8), Inches(1))
    deck.save(root/'study.pptx')

    def run(fmt,inputs,out,**params):
        result=execute(dict(project_root=str(root),input_files=list(map(str,inputs)),output_dir=str(out),
                            parameters=dict(format=fmt,action='edit',name='revised.'+fmt,**params)))
        assert result['state']=='COMPLETED' and all(c['state']=='PASSED' for c in result['checks'])
        assert any(a['mime']=='image/png' for a in result['artifacts'])
        return result

    word=run('docx',[root/'study.docx',new],root/'word',office_object={'kind':'picture','index':2})
    final=Path(word['artifacts'][0]['path'])
    revised=Document(final)
    colors=[]
    for inline in revised.inline_shapes:
        ref=inline._inline.graphic.graphicData.pic.blipFill.blip.embed
        image=Image.open(BytesIO(revised.part.related_parts[ref].blob))
        colors.append(image.convert('RGB').getpixel((0,0)))
    assert colors[0]==(255,0,0) and colors[1][2]>250
    with ZipFile(root/'study.docx') as orig,ZipFile(final) as edited:
        assert all(orig.read(n)==edited.read(n) for n in orig.namelist() if n not in ('[Content_Types].xml','word/document.xml','word/_rels/document.xml.rels'))

    charts=run('pptx',[root/'study.pptx'],root/'chart',slide=1,office_object={'kind':'chart','index':1,'series':1,'point':2,'value':42})
    updated=Presentation(charts['artifacts'][0]['path'])
    changed=updated.slides[0].shapes[0].chart
    assert list(changed.series[0].values)==[15,42]
    book=load_workbook(BytesIO(changed.part.chart_workbook.xlsx_part.blob),data_only=True)
    assert book.active['B3'].value==42
    book.close()
    assert 'Original speaker notes' in updated.slides[0].notes_slide.notes_text_frame.text
    assert updated.slides[0].shapes[1].image.blob==old.read_bytes()
    result={'word':word,'chart':charts,'input_sha256':{p.name:hashlib.sha256(p.read_bytes()).hexdigest() for p in (old,new,root/'study.docx',root/'study.pptx')},'chart_cache_and_embedded_cell':42,'word_header_and_other_picture_preserved':True}
    (root/'checks.json').write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding='utf8')
    print(root/'checks.json')


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('output',type=Path)
    check(parser.parse_args().output.resolve())
