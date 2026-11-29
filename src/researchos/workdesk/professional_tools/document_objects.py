"""Update one selected drawing without rewriting unrelated template parts."""
from io import BytesIO
from math import isfinite, isclose
from posixpath import dirname, basename, normpath, join, relpath
from uuid import uuid4
from zipfile import ZipFile, ZIP_DEFLATED

from lxml import etree

from .document_sheet import xml, update_sheet

A = '{http://schemas.openxmlformats.org/drawingml/2006/main}'
C = '{http://schemas.openxmlformats.org/drawingml/2006/chart}'
R = '{http://schemas.openxmlformats.org/officeDocument/2006/relationships}'
T = '{http://schemas.openxmlformats.org/package/2006/content-types}'


def select(items, number):
    if type(number) is not int or not 1 <= number <= len(items):
        raise ValueError(f'目标序号不存在。此处含 {len(items)} 项。')
    return items[number - 1]


def target(archive, part, node, attr, kind):
    relpath_ = join(dirname(part), '_rels', basename(part) + '.rels')
    tree = xml(archive.read(relpath_))
    links = [r for r in tree if r.get('Id') == node.get(R + attr) and r.get('Type','').endswith('/' + kind)]
    if len(links) != 1 or links[0].get('TargetMode','Internal') != 'Internal':
        raise ValueError('选定对象需要一份嵌入文件。')
    loc = links[0].get('Target','')
    path = normpath(join(dirname(part), loc)) if not loc.startswith('/') else loc[1:]
    if path not in archive.namelist():
        raise ValueError('找不到对象引用的文件。')
    return relpath_,tree,links[0],path


def package(source, dest, changes, omit=()):
    with ZipFile(source) as src, ZipFile(dest,'w',compression=ZIP_DEFLATED) as dst:
        for item in src.infolist():
            if item.filename not in omit:
                dst.writestr(item,changes.pop(item.filename) if item.filename in changes else src.read(item))
        for name,data in changes.items():
            dst.writestr(name,data)


def copied_link(links, old, node, attribute, part, name):
    rel_id='rId'+uuid4().hex
    etree.SubElement(links,old.tag,Id=rel_id,Type=old.get('Type'),Target=relpath(name,dirname(part)))
    node.set(R+attribute,rel_id)


def picture(src, part, tree, number, asset):
    from PIL import Image
    if asset is None: raise ValueError('请提供一份 PNG 或 JPEG 插图。')
    blips=[b for b in tree.iter(A+'blip') if b.get(R+'embed')]
    chosen=select(blips,number)
    refs,links,old,_=target(src,part,chosen,'embed','image')
    with Image.open(asset) as img:
        if img.format not in ('PNG','JPEG') or img.width*img.height>24_000_000:
            raise ValueError('请选择不超过 2400 万像素的 PNG 或 JPEG 插图。')
        img.load()
        buf=BytesIO()
        img.convert('RGBA').save(buf,format='PNG')
    name=part.split('/')[0]+'/media/'+uuid4().hex+'.png'
    copied_link(links,old,chosen,'embed',part,name)
    types=xml(src.read('[Content_Types].xml'))
    etree.SubElement(types,T+'Override',PartName='/'+name,ContentType='image/png')
    return {name:buf.getvalue(),refs:etree.tostring(links),part:etree.tostring(tree),'[Content_Types].xml':etree.tostring(types)}


def chart(src, part, tree, edit):
    from openpyxl import load_workbook
    from openpyxl.utils.cell import range_boundaries,get_column_letter
    import re
    obj=select(list(tree.iter(C+'chart')),edit.get('index'))
    _,_,_,name=target(src,part,obj,'id','chart')
    values=xml(src.read(name))
    # Copied chart parts keep other drawings, including references to the same chart, intact.
    ser=select(list(values.iter(C+'ser')),edit.get('series'))
    ref=ser.find(C+'val/'+C+'numRef')
    if ref is None:ref=ser.find(C+'yVal/'+C+'numRef')
    formula=ref.findtext(C+'f','') if ref is not None else ''
    match=re.fullmatch(r"('(?:[^']|'')+'|[^'!\[\]]+)!([\$A-Z0-9:]+)",formula)
    if not match:raise ValueError('请选择使用嵌入工作表数值区域的图表系列。')
    sheet=match[1][1:-1].replace("''","'") if match[1].startswith("'") else match[1]
    c1,r1,c2,r2=range_boundaries(match[2])
    point=edit.get('point')
    if type(point) is not int or not 1<=point<=max(c2-c1,r2-r1)+1 or (c2!=c1 and r2!=r1):
        raise ValueError('请选择系列中已有的一维数据点。')
    row=r1+(point-1 if r1!=r2 else 0)
    col=c1+(point-1 if c1!=c2 else 0)
    for f in values.iter(C+'f'):
        if f.getparent()==ref:continue
        other=re.fullmatch(r"('(?:[^']|'')+'|[^'!\[\]]+)!([\$A-Z0-9:]+)",f.text or '')
        if not other:continue
        label=other[1][1:-1].replace("''","'") if other[1].startswith("'") else other[1]
        if label==sheet:
            left,top,right,bottom=range_boundaries(other[2])
            if left<=col<=right and top<=row<=bottom:
                raise ValueError('多个图表系列共用这一单元格，请在源工作表中修改。')
    cached=next((p.find(C+'v') for p in ref.iter(C+'pt') if p.get('idx')==str(point-1)),None)
    val=edit.get('value')
    if cached is None or type(val) not in (float,int) or not isfinite(val):
        raise ValueError('该点缺少数值缓存，或新数值无效。')
    prior=cached.text
    cached.text=str(val)
    external=select(list(values.iter(C+'externalData')),1)
    _,bookrels,booklink,bookname=target(src,name,external,'id','package')
    raw=src.read(bookname)
    with ZipFile(BytesIO(raw)) as wbzip:
        if len(wbzip.infolist())>12000 or sum(i.file_size for i in wbzip.infolist())>96*1024**2:
            raise ValueError('图表工作簿超出处理范围。')
        wb=load_workbook(BytesIO(raw),read_only=True,keep_links=False)
        try:
            if sheet not in wb.sheetnames:raise ValueError('图表工作表与缓存不匹配。')
            cell=get_column_letter(col)+str(row)
            original=wb[sheet][cell]
            if type(original.value) not in (float,int) or not isclose(float(prior),original.value,rel_tol=1e-10,abs_tol=1e-10):
                raise ValueError('图表缓存与工作表不一致，请先更新模板中的数据。')
            if original.data_type=='f':raise ValueError('该图表数据点来自公式，请修改源工作表。')
            sheetpart=wb[sheet]._worksheet_path
        finally:wb.close()
        sheetxml=update_sheet(wbzip.read(sheetpart),{cell:val})
    newbook=BytesIO()
    package(BytesIO(raw),newbook,{sheetpart:sheetxml})
    newchart=join(dirname(name),'chart-'+uuid4().hex+'.xml')
    newbookname=join(dirname(bookname),'chart-'+uuid4().hex+'.xlsx')
    booklink.set('Target',relpath(newbookname,dirname(newchart)))
    refs,links,old,_=target(src,part,obj,'id','chart')
    copied_link(links,old,obj,'id',part,newchart)
    types=xml(src.read('[Content_Types].xml'))
    etree.SubElement(types,T+'Override',PartName='/'+newchart,ContentType='application/vnd.openxmlformats-officedocument.drawingml.chart+xml')
    etree.SubElement(types,T+'Override',PartName='/'+newbookname,ContentType='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    return {newchart:etree.tostring(values),newbookname:newbook.getvalue(),join(dirname(newchart),'_rels',basename(newchart)+'.rels'):etree.tostring(bookrels),
            refs:etree.tostring(links),part:etree.tostring(tree),'[Content_Types].xml':etree.tostring(types)}


def rewrite_object(template,path,params,asset=None):
    from .document_pages import slide_part_name
    edit=params['office_object']
    if not isinstance(edit,dict):raise ValueError('文档对象参数无效。')
    part=slide_part_name(template,params.get('slide')) if path.suffix.lower()=='.pptx' else 'word/document.xml'
    with ZipFile(template) as src:
        tree=xml(src.read(part))
        if edit.get('kind')=='picture':changes=picture(src,part,tree,edit.get('index'),asset)
        elif edit.get('kind')=='chart':changes=chart(src,part,tree,edit)
        else:raise ValueError('请选择插图或图表。')
    package(template,path,changes)


def chart_preview_source(source, temporary):
    """Drop chart workbooks from the converter's copy; preserve the editable originals."""
    folder='ppt' if source.suffix.lower()=='.pptx' else 'word'
    with ZipFile(source) as src:
        names=src.namelist()
        if len(names)>12000 or sum(i.file_size for i in src.infolist())>192*1024**2:
            raise ValueError('Office 文件展开后超过渲染上限。')
        embeddings={n for n in names if '/embeddings/' in n.lower()}
        if not embeddings:return source
        changes={}
        owned=set()
        for part in names:
            if not part.startswith(folder+'/charts/') or not part.endswith('.xml'):continue
            tree=xml(src.read(part))
            nodes=list(tree.iter(C+'externalData'))
            if not nodes:continue
            # Each standard chart has one embedded workbook.
            el=select(nodes,1)
            if len(nodes)!=1:continue
            refs,links,link,name=target(src,part,el,'id','package')
            if name not in embeddings or not name.lower().endswith('.xlsx'):continue
            owned.add(name)
            links.remove(link)
            el.getparent().remove(el)
            changes.update({part:etree.tostring(tree),refs:etree.tostring(links)})
        if owned!=embeddings:
            raise ValueError('文档含其他嵌入对象，无法按普通图表渲染。')
        types=xml(src.read('[Content_Types].xml'))
        for node in list(types):
            if node.get('PartName','').lstrip('/') in owned:types.remove(node)
        changes['[Content_Types].xml']=etree.tostring(types)
    preview=temporary/source.name
    package(source,preview,changes,omit=owned)
    return preview
