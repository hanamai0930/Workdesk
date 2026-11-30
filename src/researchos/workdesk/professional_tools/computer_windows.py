"""Bind operations to one Win32 top-level window, process lifetime and child handle."""
import ctypes
from ctypes import wintypes
from io import BytesIO
from .computer_surface import OutcomeUnknown

LIMIT = 160
MAX_VIEW_BYTES = 4 * 1024 * 1024
BUTTON_KINDS = {
    0: 'push', 1: 'default_push', 2: 'checkbox', 3: 'auto_checkbox',
    4: 'radio', 5: 'three_state', 6: 'auto_three_state', 9: 'auto_radio',
}

def native():
    import win32gui as ui
    import win32process
    import win32api
    return ui,win32process,win32api


def identity(hwnd):
    ui,proc,api=native()
    pid=proc.GetWindowThreadProcessId(hwnd)[1]
    process=api.OpenProcess(0x1000,False,pid)
    try:
        from ctypes import byref
        times=[wintypes.FILETIME() for _ in range(4)]
        if not ctypes.windll.kernel32.GetProcessTimes(wintypes.HANDLE(int(process)),*[byref(v) for v in times]):
            raise ctypes.WinError()
        created=(times[0].dwHighDateTime<<32) | times[0].dwLowDateTime
    finally:process.Close()
    return dict(hwnd=hwnd,pid=pid,process_start=str(created),title=ui.GetWindowText(hwnd),class_name=ui.GetClassName(hwnd))


def validated(target):
    ui,_,_=native()
    if not isinstance(target,dict) or type(target.get('hwnd'))!=int:
        raise ValueError('先按准确标题检查目标窗口。')
    hwnd=target['hwnd']
    if not ui.IsWindow(hwnd) or not ui.IsWindowVisible(hwnd) or ui.GetAncestor(hwnd,2)!=hwnd or identity(hwnd)!=target:
        raise ValueError('目标窗口的标题、进程或身份已变化。')
    return hwnd


def selectable_windows():
    """Return top-level window identities for the local user's target picker."""
    import sys
    if sys.platform != 'win32':
        return {'supported': False, 'windows': []}
    import pywintypes
    ui, _, _ = native()
    windows = []
    cloak = ctypes.windll.dwmapi.DwmGetWindowAttribute

    def collect(hwnd, _):
        try:
            if not ui.IsWindowVisible(hwnd) or not ui.GetWindowText(hwnd).strip():
                return True
            hidden = wintypes.DWORD()
            if cloak(wintypes.HWND(hwnd), 14, ctypes.byref(hidden), ctypes.sizeof(hidden)) == 0 and hidden.value:
                return True
            window = identity(hwnd)
            if window['class_name'] not in ('Progman', 'WorkerW') and 0 < len(window['title']) <= 512:
                windows.append(window)
        except (pywintypes.error, OSError):
            # A window may close or its process may deny inspection during enumeration.
            pass
        return True

    ui.EnumWindows(collect, None)
    return {'supported': True, 'windows': windows}


def elements(hwnd):
    ui,_,_=native()
    controls=[]
    sensitive=False
    def collect(child,_):
        nonlocal sensitive
        if not ui.IsWindowVisible(child):return True
        name=ui.GetClassName(child)
        # Native password edit controls must not be read or individually captured.
        style=ui.GetWindowLong(child,-16)
        if ((name.lower()=='edit' or name.lower().startswith('richedit'))
                and (style&0x20 or send(child, 0x00D2, 0, 0))):
            sensitive=True
            return True
        actions=[]
        if name.lower()=='edit' and not style&0x800:actions=['desktop.set']
        elif name.lower()=='button' and style&15 in BUTTON_KINDS:actions=['desktop.invoke']
        if actions and ui.IsWindowEnabled(child):
            controls.append(dict(control_id=ui.GetDlgCtrlID(child),control_hwnd=child,class_name=name,actions=actions))
        if len(controls)>LIMIT:raise ValueError('可操作控件数量超过本次检查上限。')
        return True
    ui.EnumChildWindows(hwnd,collect,None)
    return controls,sensitive


def capture(hwnd):
    import win32ui
    from PIL import Image
    ui,_,_=native()
    left,top,right,bottom=ui.GetWindowRect(hwnd)
    width,height=right-left,bottom-top
    if not (0<width<=8192 and 0<height<=8192 and width*height<=16000000):
        raise ValueError('窗口尺寸不适合截图。')
    dc=ui.GetWindowDC(hwnd)
    try:
        source=win32ui.CreateDCFromHandle(dc)
        dest=source.CreateCompatibleDC()
        bmp=win32ui.CreateBitmap()
        try:
            bmp.CreateCompatibleBitmap(source,width,height)
            old=dest.SelectObject(bmp)
            try:
                ok=ctypes.windll.user32.PrintWindow(wintypes.HWND(hwnd),wintypes.HDC(dest.GetSafeHdc()),2)
                if not ok:raise ValueError('应用未提供指定窗口的图像。')
                return Image.frombytes('RGB',(width,height),bmp.GetBitmapBits(True),'raw','BGRX')
            finally:dest.SelectObject(old)
        finally:
            dest.DeleteDC()
            if bmp.GetHandle():ui.DeleteObject(bmp.GetHandle())
            # CreateDCFromHandle wraps a borrowed window DC. Release it below.
    finally:ui.ReleaseDC(hwnd,dc)


def work_view(p, target, root):
    from PIL import Image
    image = capture(validated(target))
    original_size = image.size
    image.thumbnail((2048, 2048), Image.Resampling.LANCZOS)
    while True:
        encoded = BytesIO()
        image.save(encoded, format='PNG')
        if encoded.tell() <= MAX_VIEW_BYTES:
            break
        image.thumbnail((max(1, image.width * 3 // 4), max(1, image.height * 3 // 4)), Image.Resampling.LANCZOS)
    _, sensitive = elements(validated(target))
    if sensitive:
        raise ValueError('目标包含可见密码框，不采集图像。')
    path = root / 'window.png'
    path.write_bytes(encoded.getvalue())
    return {'work_surface': True, 'target': target, 'inspect_job_id': p['inspect_job_id'],
            'inspect_sha256': p['inspect_sha256'], 'original_size': original_size,
            'image_size': image.size, 'summary': '已采集所选窗口图像。'}, [(path, 'image/png')]


def send(hwnd,msg,wp,lp):
    result=ctypes.c_size_t()
    fn=ctypes.windll.user32.SendMessageTimeoutW
    fn.argtypes=[wintypes.HWND,wintypes.UINT,wintypes.WPARAM,wintypes.LPARAM,wintypes.UINT,wintypes.UINT,ctypes.POINTER(ctypes.c_size_t)]
    fn.restype=wintypes.LPARAM
    if not fn(hwnd,msg,wp,lp,2,2500,ctypes.byref(result)):
        raise OutcomeUnknown('操作回执未知，先回看窗口再决定后续操作。')
    return result.value


def work_edit(target, control):
    ui, proc, _ = native()
    hwnd = validated(target)
    child = control['control_hwnd']
    if (not ui.IsWindow(child) or not ui.IsWindowVisible(child) or not ui.IsWindowEnabled(child)
            or ui.GetAncestor(child, 2) != hwnd or not ui.IsChild(hwnd, child)
            or proc.GetWindowThreadProcessId(child)[1] != target['pid']
            or ui.GetDlgCtrlID(child) != control['control_id'] or ui.GetClassName(child).lower() != 'edit'
            or ui.GetWindowLong(child, -16) & (0x20 | 0x800)):
        raise ValueError('指定编辑框已变化、只读或受保护。')
    if send(child, 0x00D2, 0, 0):  # EM_GETPASSWORDCHAR also covers a runtime mask.
        raise ValueError('密码编辑框不支持读取和写入。')
    return child


def read_edit(target, control):
    child = work_edit(target, control)
    length = send(child, 0x000E, 0, 0)  # WM_GETTEXTLENGTH counts UTF-16 units.
    if length > 8192:
        raise ValueError('编辑框原值超过单次核对上限。')
    # The extra unit lets us detect growth between the length and text calls.
    buf = ctypes.create_unicode_buffer(length + 2)
    copied = send(child, 0x000D, len(buf), ctypes.addressof(buf))
    value = buf.value
    if copied != length or len(value.encode('utf-16-le')) != 2 * copied or len(value) > 4096:
        raise ValueError('无法完整读取指定编辑框的当前值。')
    work_edit(target, control)
    return value


def button_state(target, control):
    ui, proc, _ = native()
    parent = validated(target)
    hwnd = control['control_hwnd']
    if (not ui.IsWindow(hwnd) or not ui.IsChild(parent, hwnd) or ui.GetAncestor(hwnd, 2) != parent
            or proc.GetWindowThreadProcessId(hwnd)[1] != target['pid']
            or ui.GetDlgCtrlID(hwnd) != control['control_id'] or ui.GetClassName(hwnd).lower() != 'button'
            or not ui.IsWindowVisible(hwnd)):
        raise ValueError('按钮已变化。')
    kind = BUTTON_KINDS.get(ui.GetWindowLong(hwnd, -16) & 15)
    if not kind:
        raise ValueError('控件已不再是支持的标准按钮。')
    # GetWindowText cannot read a control belonging to another process.
    length = send(hwnd, 0x000E, 0, 0)
    if length > 512:
        raise ValueError('按钮名称超过检查范围。')
    data = ctypes.create_unicode_buffer(length + 2)
    copied = send(hwnd, 0x000D, len(data), ctypes.addressof(data))
    if copied != length or len(data.value.encode('utf-16-le')) != 2 * copied:
        raise ValueError('按钮名称已变化。')
    checked = None if kind in ('push', 'default_push') else send(hwnd, 0x00F0, 0, 0)
    return {'name': data.value, 'kind': kind, 'checked': checked, 'enabled': bool(ui.IsWindowEnabled(hwnd))}


def operate_work_controls(p, target, controls):
    from .computer_office import document_window, operate_selection, selection_control
    action = p['action']
    receipt = {'work_surface': True, 'target': target}
    if action == 'desktop.inspect':
        discovered = []
        for item in controls:
            if item['class_name'].lower() == 'edit':
                if send(item['control_hwnd'], 0x00D2, 0, 0) == 0:
                    discovered.append({**item, 'actions': ['desktop.read', 'desktop.set']})
            else:
                state = button_state(target, item)
                if state['enabled']:
                    discovered.append({**item, **state, 'actions': ['desktop.click']})
        if document_window(target) is not None:
            discovered.append(selection_control(target))
        validated(target)
        return {**receipt, 'summary': '已核对目标窗口和可操作控件。', 'controls': discovered}, []
    if action not in ('desktop.read', 'desktop.set', 'desktop.click'):
        raise ValueError('不支持该窗口操作。')
    if p.get('control_id') == 0 and p.get('control_hwnd') == target['hwnd']:
        return operate_selection(p, target, validated)
    matches = [item for item in controls if item['control_hwnd'] == p.get('control_hwnd')
               and item['control_id'] == p.get('control_id')]
    if len(matches) != 1:
        raise ValueError('指定控件已不在原窗口中。')
    control = matches[0]
    receipt.update(control=control, inspect_job_id=p['inspect_job_id'], inspect_sha256=p['inspect_sha256'])
    if action == 'desktop.click':
        if control['class_name'].lower() != 'button':
            raise ValueError('所选控件不是标准按钮。')
        before = button_state(target, control)
        if not before['enabled'] or before['name'] != p.get('expected_name'):
            raise ValueError('按钮名称或可用状态已变化，请重新检查。')
        send(control['control_hwnd'], 0x00F5, 0, 0)  # BM_CLICK
        try:
            after = button_state(target, control)
        except Exception as error:
            raise OutcomeUnknown('已派发点击，原按钮状态未能读回。') from error
        receipt['control'] = {**control, 'name': before['name'], 'actions': ['desktop.click']}
        return {**receipt, 'before': before, 'after': after, 'dispatched': True, 'verified': True,
                'summary': '已派发点击并读回原按钮状态。'}, []
    try:
        before = read_edit(target, control)
    except OutcomeUnknown as error:
        raise ValueError('未能读取所选编辑框的当前值。') from error
    if action == 'desktop.read':
        return {**receipt, 'value': before, 'summary': '已读取所选编辑框的当前值。'}, []
    text = p.get('text')
    if not isinstance(text, str) or len(text) > 4096 or '\x00' in text:
        raise ValueError('请输入最多 4096 字的普通文本。')
    if before != p.get('expected'):
        raise ValueError('编辑框原值已变化，需要重新检查并确认。')
    child = work_edit(target, control)
    data = ctypes.create_unicode_buffer(text)
    try:
        if not send(child, 0x000C, 0, ctypes.addressof(data)):
            raise OutcomeUnknown('窗口未返回写入成功回执。')
        after = read_edit(target, control)
        if after != text:
            raise OutcomeUnknown('编辑框写入后的回读与确认值不符。')
    except Exception as error:
        raise OutcomeUnknown('写入已派发，结果尚未核对。' + str(error)) from error
    return {**receipt, 'read_job_id': p['read_job_id'], 'read_sha256': p['read_sha256'],
            'before': before, 'requested': text, 'after': after, 'verified': True,
            'summary': '已填写选定编辑框，回读值与确认值一致。'}, []


def operate(p,root):
    ui,proc,_=native()
    act=p['action']
    files=[]
    if act=='desktop.inspect' and p.get('work_surface') is True and 'target' in p:
        target = p['target']
        validated(target)
        if 'window_title' in p and p['window_title'] != target['title']:
            raise ValueError('选定窗口与检查标题不符。')
    elif act=='desktop.inspect':
        title=p.get('window_title')
        if not isinstance(title,str) or not 1<=len(title)<=512:raise ValueError('请输入准确窗口标题。')
        found=[]
        def match(w,_):
            if ui.IsWindowVisible(w) and ui.GetWindowText(w)==title:found.append(w)
            return True
        ui.EnumWindows(match,None)
        if len(found)!=1:raise ValueError('没有找到标题唯一匹配的可见窗口。')
        target=identity(found[0])
    else:target=p.get('target')
    hwnd=validated(target)
    controls,sensitive=elements(hwnd)
    if p.get('work_surface') is True:
        if act == 'desktop.view':
            if sensitive:
                raise ValueError('目标包含可见密码框，不采集图像。')
            return work_view(p, target, root)
        return operate_work_controls(p, target, controls)
    if act=='desktop.inspect':
        return {'summary':'已检查准确窗口和可操作的标准控件。','target':target,'controls':controls},[]
    if act=='desktop.screenshot':
        if sensitive:raise ValueError('目标包含可见密码框，不采集图像。')
        validated(target)
        path=root/'window.png'
        capture(hwnd).save(path)
        validated(target)
        return {'summary':'已保存指定窗口的图像。','target':target},[(path,'image/png')]
    if act not in ('desktop.set','desktop.invoke'):raise ValueError('桌面操作无效。')
    matched=[x for x in controls if x['control_id']==p.get('control_id') and x['control_hwnd']==p.get('control_hwnd') and act in x['actions']]
    if len(matched)!=1:raise ValueError('指定控件已变化，或不支持本次动作。')
    control=matched[0]
    child=control['control_hwnd']
    if not ui.IsChild(validated(target),child) or proc.GetWindowThreadProcessId(child)[1]!=target['pid'] or ui.GetClassName(child)!=control['class_name']:
        raise ValueError('目标控件不再属于已授权窗口。')
    if act=='desktop.set':
        text=p.get('text')
        if not isinstance(text,str) or len(text)>4096 or '\x00' in text:raise ValueError('请输入最多 4096 字的普通文本。')
        if ui.GetWindowLong(child,-16)&(0x20|0x800):raise ValueError('控件只读或受保护。')
        data=ctypes.create_unicode_buffer(text)
        if not send(child,0x000c,0,ctypes.addressof(data)):raise ValueError('窗口未接受文本。')
        returned=ctypes.create_unicode_buffer(len(data)+2)
        send(child,0x000d,len(returned),ctypes.addressof(returned))
        if returned.value!=text:raise OutcomeUnknown('控件回读与提交内容不符，先核对目标窗口。')
        summary='已向指定编辑框写入文本并回读核对。'
    else:
        send(child,0x00f5,0,0)
        summary='指定按钮已处理本次点击消息；业务结果由原应用提供。'
    return {'summary':summary,'target':target,'control':control},files
