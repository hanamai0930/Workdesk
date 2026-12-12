"""Native file and directory choosers launched by explicit UI actions."""
import json
import sys
import tkinter as tk
from tkinter import filedialog

arguments = sys.argv[1:]
if arguments not in ([], ['--partner-bundle'], ['--mcp-program']):
    raise SystemExit(2)
sys.stdout.reconfigure(encoding='utf-8')
root=tk.Tk();root.withdraw();root.attributes('-topmost',True)
try:
    if arguments == ['--mcp-program']:
        path = filedialog.askopenfilename(title='选择已安装的 MCP 程序', parent=root,
                                          filetypes=[('应用程序', '*.exe'), ('所有文件', '*')])
    elif arguments:
        path = filedialog.askopenfilename(title='导入本地补充包', parent=root,
                                          filetypes=[('Workdesk 伙伴补充包', ('*.wdpa', '*.wdpartner'))])
    else:
        path = filedialog.askdirectory(title='选择文件夹', parent=root, mustexist=True)
    print(json.dumps({'path':path or None},ensure_ascii=False))
finally:
    root.destroy()
