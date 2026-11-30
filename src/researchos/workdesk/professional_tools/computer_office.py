"""Operate on the selected plain text of one visible Word-compatible document window."""
from pathlib import Path
import hashlib

from .computer_surface import OutcomeUnknown


def document_window(target):
    """Obtain Office's native Window from its visible document pane, without opening an app."""
    if target['class_name'] != 'OpusApp':
        return None
    import pythoncom
    import pywintypes
    import win32api
    import win32gui
    import win32process
    from win32com.client import Dispatch

    root = target['hwnd']
    candidates = []

    def program(pid):
        handle = win32api.OpenProcess(0x1000, False, pid)
        try:
            return Path(win32process.GetModuleFileNameEx(handle, 0))
        finally:
            handle.Close()

    try:
        office_program = program(target['pid'])
    except pywintypes.error:
        return None
    if office_program.name.lower() not in ('wps.exe', 'winword.exe'):
        return None

    def collect(hwnd, _):
        if win32gui.IsWindowVisible(hwnd) and win32gui.GetClassName(hwnd) == '_WwG':
            candidates.append(hwnd)
        return True

    win32gui.EnumChildWindows(root, collect, None)
    for hwnd in candidates:
        try:
            pane_pid = win32process.GetWindowThreadProcessId(hwnd)[1]
            if pane_pid != target['pid'] and program(pane_pid) != office_program:
                continue
            # Microsoft Office exposes its native Window through OBJID_NATIVEOM.
            _, token = win32gui.SendMessageTimeout(hwnd, 0x003D, 0, -16, 2, 2000)
            if not token:
                continue
            window = Dispatch(pythoncom.ObjectFromLresult(token, pythoncom.IID_IDispatch, 0))
            window_id = int(window.Hwnd)
            if (win32gui.GetAncestor(window_id, 2) == root
                    and win32process.GetWindowThreadProcessId(window_id)[1] == pane_pid
                    and int(window.Application.ActiveWindow.Hwnd) == window_id):
                return window
        except (pywintypes.error, pywintypes.com_error, AttributeError, ValueError):
            continue
    return None


def selection_control(target):
    return {'class_name': 'OfficeSelection', 'label': '文档选区',
            'control_id': 0, 'control_hwnd': target['hwnd'], 'actions': ['desktop.read', 'desktop.set']}


def selection_value(window):
    selection = window.Selection
    rng = selection.Range.Duplicate
    # wdSelectionNormal, wdMainTextStory. Guard structural content before replacing any text.
    if selection.Type != 2 or rng.StoryType != 1 or not 0 < rng.End - rng.Start <= 8192:
        raise ValueError('请在文档正文中选中一段普通文字。')
    value = str(rng.Text)
    if (not value or len(value) > 4096 or any(ord(ch) < 32 for ch in value)
            or rng.Fields.Count or rng.InlineShapes.Count):
        raise ValueError('选区须为同一段落中的普通文字，不含字段、图片或段落标记。')
    doc = rng.Document
    # The token binds approval to a document, a window, and the exact selected occurrence.
    full_name = str(doc.FullName)
    binding = {'window': int(window.Hwnd), 'document': Path(full_name).name,
               'document_hash': hashlib.sha256(full_name.encode('utf-8')).hexdigest(),
               'start': int(rng.Start), 'end': int(rng.End)}
    return rng, value, binding


def operate_selection(p, target, validate):
    validate(target)
    window = document_window(target)
    if window is None:
        raise ValueError('所选文档窗口已关闭或当前文档已切换。')
    rng, before, binding = selection_value(window)
    receipt = {'work_surface': True, 'target': target, 'control': selection_control(target),
               'inspect_job_id': p['inspect_job_id'], 'inspect_sha256': p['inspect_sha256'],
               'office_selection': binding}
    if p['action'] == 'desktop.read':
        return {**receipt, 'value': before, 'summary': '已读取当前文档选区。'}, []
    if p['action'] != 'desktop.set' or before != p.get('expected') or p.get('office_selection') != binding:
        raise ValueError('文档或选区已变化，请重新读取后确认。')
    text = p.get('text')
    if not isinstance(text, str) or len(text) > 4096 or any(ord(ch) < 32 for ch in text):
        raise ValueError('请输入不超过 4096 字的单段普通文本。')
    if rng.Document.ReadOnly or rng.Document.ProtectionType != -1:
        raise ValueError('所选文档为只读或受保护。')
    validate(target)
    try:
        rng.Text = text
        after = str(rng.Text or '')
        if after != text:
            raise ValueError('选区替换后的回读与确认值不同。')
    except Exception as exc:
        raise OutcomeUnknown('文档修改已派发，结果需要在原窗口核对。') from exc
    return {**receipt, 'read_job_id': p['read_job_id'], 'read_sha256': p['read_sha256'],
            'before': before, 'requested': text, 'after': after, 'verified': True,
            'summary': '已替换并核对文档选区。'}, []
