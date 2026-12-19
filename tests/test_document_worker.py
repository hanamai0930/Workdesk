"""Regression cases for editable artifacts and checks bound to the delivered bytes."""
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from zipfile import ZipFile

from openpyxl import Workbook, load_workbook

from researchos.workdesk.professional_tools.document import execute
from researchos.workdesk.professional_tools.office_render import office_executable


class DocumentWorkerTest(unittest.TestCase):
    def test_recalculate_retries_an_empty_conversion_only_in_a_fresh_profile(self):
        from subprocess import CompletedProcess
        from researchos.workdesk.professional_tools import office_render
        with TemporaryDirectory() as directory:
            root = Path(directory)
            source = root/'sample.xlsx'
            book = Workbook()
            book.save(source)
            book.close()
            original = source.read_bytes()
            profiles = []
            def convert_once(argv, **options):
                profiles.append((options['cwd'], options['timeout']))
                if len(profiles)==2:
                    (Path(argv[argv.index('--outdir')+1])/source.name).write_bytes(original)
                return CompletedProcess(argv, 0)
            with patch.object(office_render,'office_executable',return_value='fixture'), \
                    patch.object(office_render.subprocess,'run',side_effect=convert_once):
                result = office_render.convert(source,root/'first','xlsx')
                self.assertEqual(result.read_bytes(),original)
                self.assertNotEqual(profiles[0][0],profiles[1][0])
                self.assertLessEqual(profiles[1][1],profiles[0][1])
                with self.assertRaises(FileExistsError):
                    office_render.convert(source,root/'first','xlsx')
                with self.assertRaisesRegex(ValueError,'未生成有效'):
                    office_render.convert(source,root/'second','xlsx')
            self.assertEqual(len(profiles),4)
            self.assertFalse((root/'second'/source.name).exists())
            self.assertEqual(source.read_bytes(),original)

    def test_csv_to_html_escapes_cells_and_preserves_rows(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / 'values.csv'
            raw = '\ufeff名称,观测\r\n"样品,一","001 <tag>"\r\n'.encode()
            source.write_bytes(raw)
            params = {'format': 'html', 'name': 'values.html', 'action': 'convert',
                      'source_format': 'csv', 'expected_input_sha256': sha256(raw).hexdigest()}
            result = execute({'project_root': str(root), 'input_files': [source.name],
                              'output_dir': str(root / 'out'), 'parameters': params})
            self.assertEqual(result['state'], 'COMPLETED')
            body = (root / 'out' / 'values.html').read_text(encoding='utf-8')
            self.assertIn('<tr><td>样品,一</td><td>001 &lt;tag&gt;</td></tr>', body)
            self.assertEqual(source.read_bytes(), raw)

    def test_pptx_to_markdown_uses_slide_order(self):
        from pptx import Presentation
        from pptx.util import Inches

        with TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / 'talk.pptx'
            deck = Presentation()
            for title in ('阶段一', '阶段二'):
                slide = deck.slides.add_slide(deck.slide_layouts[6])
                slide.shapes.add_textbox(0, 0, Inches(4), Inches(1)).text = title
            deck.save(source)
            raw = source.read_bytes()
            params = {'format': 'md', 'name': 'talk.md', 'action': 'convert',
                      'source_format': 'pptx', 'expected_input_sha256': sha256(raw).hexdigest()}
            result = execute({'project_root': str(root), 'input_files': [source.name],
                              'output_dir': str(root / 'out'), 'parameters': params})
            self.assertEqual(result['state'], 'COMPLETED')
            self.assertEqual((root / 'out' / 'talk.md').read_text(encoding='utf-8'),
                             '第 1 张幻灯片\n阶段一\n\n第 2 张幻灯片\n阶段二')
            self.assertEqual(source.read_bytes(), raw)
            pdf = {**params, 'format': 'pdf', 'name': 'talk.pdf'}
            with patch('researchos.workdesk.professional_tools.office_render.office_executable',
                       side_effect=FileNotFoundError('未发现 LibreOffice')):
                with self.assertRaisesRegex(FileNotFoundError, '未发现 LibreOffice'):
                    execute({'project_root': str(root), 'input_files': [source.name],
                             'output_dir': str(root / 'without-office'), 'parameters': pdf})
            self.assertFalse((root / 'without-office' / 'talk.pdf').exists())

    def test_conversion_uses_confirmed_version_and_keeps_source(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / 'source.md'
            raw = '# 摘要\n\n正文 **结果**。\n'.encode()
            source.write_bytes(raw)
            params = {'format': 'html', 'name': 'converted.html', 'action': 'convert',
                      'source_format': 'md', 'expected_input_sha256': sha256(raw).hexdigest()}
            request = {'project_root': str(root), 'input_files': [source.name],
                       'output_dir': str(root / 'out'), 'parameters': params}
            result = execute(request)
            self.assertEqual(result['state'], 'COMPLETED')
            self.assertIn('<strong>结果</strong>', (root / 'out' / 'converted.html').read_text(encoding='utf-8'))
            self.assertEqual(source.read_bytes(), raw)
            source.write_text('后来变更。', encoding='utf-8')
            with self.assertRaisesRegex(ValueError, '输入文件与已确认的版本不符'):
                execute({**request, 'output_dir': str(root / 'unexpected')})

    def test_template_preserves_unmodified_parts_and_persists_recalculated_values(self):
        try:
            office_executable()
        except FileNotFoundError:
            self.skipTest('requires local LibreOffice')
        with TemporaryDirectory() as directory:
            root = Path(directory)
            template = root / 'template.xlsx'
            wb = Workbook()
            sheet = wb.active
            sheet.title = 'Budget'
            sheet['B2'], sheet['B3'], sheet['B4'] = 10, 80, '=SUM(B2:B3)'
            sheet['B2'].number_format = '0.00'
            wb.create_sheet('Notes')['A1'] = 'keep'
            wb.create_sheet('Summary')['A1'] = '=Budget!B4*2'
            wb.save(template)
            wb.close()
            original = template.read_bytes()
            request = dict(project_root=directory, input_files=[str(template)], output_dir=str(root/'out'),
                           parameters=dict(format='xlsx', action='edit', name='budget.xlsx', sheet='Budget',
                                           cells={'B2':120}, expected={'B4':200}))
            result = execute(request)
            final = root/'out/budget.xlsx'
            self.assertEqual(result['state'], 'COMPLETED')
            self.assertEqual(template.read_bytes(), original)
            self.assertTrue(all(c['state']=='PASSED' and c['sha256']==sha256(final.read_bytes()).hexdigest()
                                for c in result['checks']))
            with ZipFile(template) as before, ZipFile(final) as after:
                self.assertEqual(before.namelist(), after.namelist())
                for name in before.namelist():
                    if name not in ('xl/worksheets/sheet1.xml','xl/worksheets/sheet3.xml'):
                        self.assertEqual(before.read(name), after.read(name), name)
            wb = load_workbook(final)
            self.assertEqual(wb['Budget']['B2'].number_format, '0.00')
            self.assertEqual(wb['Budget']['B4'].value, '=SUM(B2:B3)')
            wb.close()
            wb = load_workbook(final, data_only=True)
            self.assertEqual(wb['Budget']['B4'].value, 200)
            self.assertEqual(wb['Summary']['A1'].value, 400)
            wb.close()
            # The previous deliverable already contains caches. Change only
            # a precedent: both untouched formulas must get fresh results.
            result = execute({**request, 'input_files':[str(final)], 'output_dir':str(root/'second'),
                              'parameters':{**request['parameters'],'cells':{'B3':100},'expected':{'B4':220}}})
            wb = load_workbook(result['artifacts'][0]['path'],data_only=True)
            self.assertEqual(wb['Budget']['B4'].value, 220)
            self.assertEqual(wb['Summary']['A1'].value, 440)
            wb.close()


    def test_replace_across_run_styles_and_preserve_remaining_text(self):
        from docx import Document
        from researchos.workdesk.professional_tools.document_pages import rewrite_office
        with TemporaryDirectory() as directory:
            template = Path(directory)/'source.docx'
            target = Path(directory)/'edited.docx'
            doc = Document()
            first = doc.add_paragraph()
            first.add_run('first bud').bold = True
            first.add_run('get remaining').italic = True
            last = doc.add_paragraph('bud')
            last.add_run().add_break()
            last.add_run('get')
            doc.save(template)
            self.assertEqual(rewrite_office(template,target,{'replace':{'from':'budget','to':'plan'}}),1)
            result = Document(target)
            self.assertEqual(result.paragraphs[0].text, 'first plan remaining')
            self.assertTrue(result.paragraphs[0].runs[0].bold)
            self.assertTrue(result.paragraphs[0].runs[1].italic)
            self.assertEqual(result.paragraphs[1].text, 'bud\nget')

    def test_pptx_edit_follows_display_order_preserves_other_parts_and_renders_hidden_pages(self):
        from pptx import Presentation
        from pypdf import PdfReader
        from researchos.workdesk.professional_tools.document_pages import rewrite_office
        try:
            office_executable()
        except FileNotFoundError:
            self.skipTest('requires local LibreOffice')
        with TemporaryDirectory() as directory:
            root = Path(directory)
            template = root/'template.pptx'
            deck = Presentation()
            for title in ('First', 'Target', 'Middle'):
                slide = deck.slides.add_slide(deck.slide_layouts[1])
                slide.shapes.title.text = title
                body = slide.placeholders[1].text_frame.paragraphs[0]
                body.add_run().text = 'Old'
                second = body.add_run()
                second.text = ' title'
                second.font.italic = True
            deck.slides[0]._element.set('show', '0')
            order = deck.element.sldIdLst
            order.append(order[1])
            deck.save(template)
            params = dict(format='pptx', action='edit', name='deck.pptx', slide=3,
                          replace={'from':'Old title','to':'Reviewed'})
            with self.assertRaisesRegex(ValueError, '第 3 页'):
                rewrite_office(template,root/'wrong.pptx',{**params,'replace':{'from':'Middle','to':'Changed'}})
            with self.assertRaisesRegex(ValueError, '页码'):
                rewrite_office(template,root/'wrong.pptx',{**params,'slide':0})
            result = execute(dict(parameters=params, input_files=[str(template)],
                                  output_dir=str(root/'out'), project_root=directory))
            main, pdf, png = result['artifacts']
            with ZipFile(template) as source, ZipFile(main['path']) as final:
                self.assertEqual(source.namelist(), final.namelist())
                differences = [n for n in source.namelist() if source.read(n) != final.read(n)]
                self.assertEqual(differences, ['ppt/slides/slide2.xml'])
            edited = Presentation(main['path'])
            self.assertEqual(edited.slides[2].placeholders[1].text, 'Reviewed')
            self.assertTrue(edited.slides[2].placeholders[1].text_frame.paragraphs[0].runs[1].font.italic)
            self.assertEqual((png['preview_page'],png['source_sha256']), (3,main['sha256']))
            self.assertEqual(pdf['source_sha256'], main['sha256'])
            pages = PdfReader(pdf['path']).pages
            self.assertEqual(len(pages), 3)
            self.assertIn('Reviewed', pages[2].extract_text())
