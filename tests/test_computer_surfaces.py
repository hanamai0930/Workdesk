"""Exercise computer/1 against one owned webpage and one temporary Win32 window."""
import json
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import threading
import unittest
from uuid import uuid4
from unittest.mock import Mock, patch

BASE=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(BASE/'src'))
from researchos.workdesk.professional_tools.computer_surface import execute


class SurfaceChecks(unittest.TestCase):
    def test_office_approval_distinguishes_identical_text_in_two_locations(self):
        from researchos.workdesk.professional_tools import computer_office as office

        window = Mock(Hwnd=11)
        target = {'hwnd': 15}
        window.Selection.Type = 2
        rng = window.Selection.Range.Duplicate
        rng.Document.FullName = 'sample.docx'
        rng.Document.ReadOnly = False
        rng.Document.ProtectionType = -1
        rng.Start, rng.End, rng.Text, rng.StoryType = 2, 5, '待确认', 1
        rng.Fields.Count = rng.InlineShapes.Count = 0
        params = {'action': 'desktop.read', 'inspect_job_id': 'inspect', 'inspect_sha256': 'a'*64}
        with patch.object(office, 'document_window', return_value=window):
            read, _ = office.operate_selection(params, target, Mock())
            params.update(action='desktop.set', read_job_id='read', read_sha256='b'*64,
                          office_selection=read['office_selection'], expected=read['value'], text='已完成')
            rng.Start, rng.End = 7, 10
            with self.assertRaisesRegex(ValueError, '选区已变化'):
                office.operate_selection(params, target, Mock())
            self.assertEqual(rng.Text, '待确认')
            rng.Start, rng.End = 2, 5
            receipt, _ = office.operate_selection(params, target, Mock())
            self.assertEqual(receipt['after'], '已完成')

    def test_browser_grants(self):
        visits=[]
        class Page(BaseHTTPRequestHandler):
            def do_GET(self):
                visits.append(self.path)
                self.send_response(200)
                self.send_header('Content-Type','text/html; charset=UTF-8')
                self.end_headers()
                self.wfile.write(b'''<title>Owned fixture</title><body>Stage B<button id="change" type="button" onclick="document.getElementById('status').innerText=7">Change</button><output id="status">0</output><input id="note"><a href="/next" id="next">Next</a><img src="/not-granted"></body>''')
            def log_message(self,*args):pass
        server=ThreadingHTTPServer(('127.0.0.1',0),Page)
        threading.Thread(target=server.serve_forever,daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        origin='http://127.0.0.1:'+str(server.server_port)
        for act,kwargs in [('read',{}),('fill',{'element_id':'note','text':'hello'}),('click',{'element_id':'next','destination_url':origin+'/next'}),('download',{}),('dynamic-click',{'element_id':'change','output_id':'status'})]:
            with self.subTest(act=act), TemporaryDirectory() as tmp:
                execute(dict(action='browser.'+act,origin=origin,url=origin+'/',**kwargs),Path(tmp))
                receipt=json.loads((Path(tmp)/'surface-receipt.json').read_text(encoding='utf8'))
                if act=='click':self.assertEqual(receipt['destination_url'],origin+'/next')
                if act=='dynamic-click':self.assertEqual((receipt['before'],receipt['after']),('0','7'))
                if act=='download':self.assertIn(b'Stage B',(Path(tmp)/'download.bin').read_bytes())
                if act=='read':self.assertIn('Stage B',receipt['text'])
        with TemporaryDirectory() as tmp,self.assertRaises(ValueError):
            execute(dict(action='browser.read',origin=origin,url='http://localhost/'),Path(tmp))
        self.assertNotIn('/not-granted',visits)

    @unittest.skipUnless(sys.platform=='win32','Windows desktop needed')
    def test_bound_window(self):
        import win32gui as ui
        title='Workdesk Surface '+uuid4().hex
        script=r"""
import win32gui as g,win32api as a,win32con as c,sys
inst=a.GetModuleHandle(None)
def proc(hwnd,msg,wp,lp):
    if msg==c.WM_COMMAND and wp&65535==8:
        from pathlib import Path
        Path(sys.argv[2]).write_text(g.GetWindowText(g.GetDlgItem(hwnd,7)),encoding='utf8')
        g.SetWindowText(g.GetDlgItem(hwnd,7),'button-received')
        return 0
    if msg==c.WM_DESTROY:
        g.PostQuitMessage(0)
        return 0
    return g.DefWindowProc(hwnd,msg,wp,lp)
wc=g.WNDCLASS()
wc.hInstance=inst
wc.lpszClassName='WorkdeskOwnedSurface'
wc.lpfnWndProc=proc
g.RegisterClass(wc)
hwnd=g.CreateWindowEx(c.WS_EX_TOOLWINDOW|c.WS_EX_NOACTIVATE,wc.lpszClassName,sys.argv[1],c.WS_OVERLAPPEDWINDOW,-8000,-8000,300,200,0,0,inst,None)
for cls,code,number in [('EDIT','',7),('BUTTON','Check',8)]:
    g.CreateWindowEx(0,cls,code,c.WS_CHILD|c.WS_VISIBLE,2,number*5,200,18,hwnd,number,inst,None)
g.ShowWindow(hwnd,c.SW_SHOWNOACTIVATE)
print('ready',flush=True)
g.PumpMessages()
"""
        persisted=TemporaryDirectory();self.addCleanup(persisted.cleanup)
        saved=Path(persisted.name)/'saved.txt'
        child=subprocess.Popen([sys.executable,'-c',script,title,str(saved)],creationflags=subprocess.CREATE_NO_WINDOW,stdout=subprocess.PIPE)
        try:
            self.assertEqual(child.stdout.readline().strip(),b'ready')
            with TemporaryDirectory() as tmp:
                root=Path(tmp)
                def call(action,**kwargs):
                    execute(dict(action='desktop.'+action,**kwargs),root)
                    return json.loads((root/'surface-receipt.json').read_text(encoding='utf8'))
                receipt=call('inspect',window_title=title)
                target=receipt['target']
                edit,button=[next(c for c in receipt['controls'] if c['control_id']==n) for n in (7,8)]
                call('set',target=target,control_id=7,control_hwnd=edit['control_hwnd'],text='local sample')
                with self.assertRaises(ValueError):call('invoke',target={**target,'process_start':'0'},control_id=8,control_hwnd=button['control_hwnd'])
                call('invoke',target=target,control_id=8,control_hwnd=button['control_hwnd'])
                self.assertEqual(saved.read_text(encoding='utf8'),'local sample')
                from researchos.workdesk.professional_tools.computer_windows import send
                import ctypes
                buffer=ctypes.create_unicode_buffer(100)
                send(edit['control_hwnd'],0x000d,100,ctypes.addressof(buffer))
                self.assertEqual(buffer.value,'button-received')
                call('screenshot',target=target)
                self.assertTrue((root/'window.png').read_bytes().startswith(b'\x89PNG'))
                work = call('inspect', work_surface=True, window_title=title)
                self.assertEqual([item['control_id'] for item in work['controls']], [7, 8])
                inspected_button = work['controls'][1]
                self.assertEqual((inspected_button['name'], inspected_button['actions']), ('Check', ['desktop.click']))
                selected_window = call('inspect', work_surface=True, target=target)
                self.assertEqual(selected_window['target'], target)
                with self.assertRaises(ValueError):
                    call('inspect', work_surface=True, target={**target, 'process_start': '0'})
                self.assertNotIn('button-received', json.dumps(work))
                selection = dict(work_surface=True, target=work['target'], control_id=7, control_hwnd=edit['control_hwnd'],
                                 inspect_job_id='inspect', inspect_sha256='i')
                view_scope = {k:selection[k] for k in ('work_surface', 'target', 'inspect_job_id', 'inspect_sha256')}
                viewed = call('view', **view_scope)
                from PIL import Image
                with Image.open(root/'window.png') as image:
                    self.assertEqual(list(image.size), viewed['image_size'])
                    self.assertGreater(len(image.getcolors(image.width * image.height)), 1)
                self.assertLessEqual((root/'window.png').stat().st_size, 4 * 1024 * 1024)
                read = call('read', **selection)
                self.assertEqual(read['value'], 'button-received')
                action = {**selection, 'read_job_id':'read', 'read_sha256':'r', 'text':'校对😀'}
                with self.assertRaisesRegex(ValueError, '原值已变化'):
                    call('set', expected='stale', **action)
                wrote = call('set', expected=read['value'], **action)
                self.assertEqual((wrote['before'], wrote['requested'], wrote['after'], wrote['verified']),
                                 ('button-received', '校对😀', '校对😀', True))
                self.assertEqual(call('read', **selection)['value'], '校对😀')
                click = {**selection, 'control_id':8, 'control_hwnd':button['control_hwnd']}
                with self.assertRaisesRegex(ValueError, '按钮名称'):
                    call('click', **click, expected_name='other')
                self.assertEqual(saved.read_text(encoding='utf8'), 'local sample')
                clicked = call('click', **click, expected_name='Check')
                self.assertTrue(clicked['dispatched'] and clicked['verified'])
                self.assertEqual((clicked['before']['name'], clicked['after']['kind']), ('Check', 'push'))
                self.assertEqual(saved.read_text(encoding='utf8'), '校对😀')
                self.assertEqual(call('read', **selection)['value'], 'button-received')
                send(edit['control_hwnd'], 0x00CF, 1, 0)  # EM_SETREADONLY
                with self.assertRaises(ValueError):
                    call('read', **selection)
                send(edit['control_hwnd'], 0x00CF, 0, 0)
                send(edit['control_hwnd'], 0x00CC, ord('*'), 0)  # EM_SETPASSWORDCHAR
                with self.assertRaises(ValueError):
                    call('read', **selection)
                (root/'window.png').unlink()
                with self.assertRaisesRegex(ValueError, '密码框'):
                    call('view', **view_scope)
                self.assertFalse((root/'window.png').exists())
                ui.PostMessage(target['hwnd'],0x0010,0,0)
        finally:
            child.terminate()
            child.wait(timeout=5)
            child.stdout.close()

if __name__=='__main__':unittest.main()
