"""Launch the local WebView2 shell; never start an agent or copy login data."""
import os
import json
from pathlib import Path
import subprocess


class PendingWindow:
    """A fresh shell that cannot navigate before its owner validates the UI."""
    def __init__(self, process, record, identity):
        self.process = process
        self.record = record
        self.identity = identity

    def attach(self, ui):
        from researchos.workdesk.paths import atomic_json
        url = ui['origin'] + '/s/' + ui['state']['token'] + '/'
        if self.process.poll() is not None:
            raise ValueError('启动窗口已关闭。')
        atomic_json(self.record, {**self.identity, 'process_instance':ui['state']['instance']})
        # Only the inherited input handle carries the one-use handoff. Closing
        # it before sending a line tells an unbound host to exit without a tray.
        self.process.stdin.write((url + '\n').encode('ascii'))
        self.process.stdin.flush()

    def close_input(self):
        self.process.stdin.close()


def prepare(base, user_root, *, title, lifecycle_profile):
    return _start(None, base, user_root, None, title, lifecycle_profile, deferred=True)


def launch(url, base, user_root, report=None, title=None, *, lifecycle_profile=None):
    return _start(url, base, user_root, report, title, lifecycle_profile, deferred=False)


def _start(url, base, user_root, report, title, lifecycle_profile, *, deferred):
    if title not in (None, 'Workdesk · 工作台', 'Workdesk · 开发'):
        raise ValueError('桌面窗口标题不支持。')
    executable=Path(base)/'runtime/workdesk-desktop/Workdesk.Desktop.exe'
    pointer=executable.parent/'current.json'
    entry_pipe=False
    if pointer.is_file():
        try:
            build=json.loads(pointer.read_text(encoding='utf-8-sig'))
            relative=build['executable']
            entry_pipe=build.get('entry_pipe')==1
            candidate=(executable.parent/relative).resolve()
            if not candidate.is_relative_to(executable.parent.resolve()) or candidate.name!='Workdesk.Desktop.exe' or not candidate.is_file():return False
            executable=candidate
        except (ValueError,KeyError,TypeError,OSError):return False
    if os.name!='nt' or not executable.is_file():return False
    if deferred and (not entry_pipe or not lifecycle_profile):return None
    report=Path(report) if report else Path(user_root)/'runtime/desktop/native-status.json'
    command=[str(executable),*(['--entry-pipe','1'] if deferred else ['--url',url]),
             '--user-root',str(user_root),'--report',str(report)]
    if title is not None:command+=['--title',title]
    if lifecycle_profile is not None:
        channel = lifecycle_profile['channel']
        program = Path(lifecycle_profile['program_root']).resolve()
        python = Path(lifecycle_profile['python_executable'])
        if (channel not in ('development', 'release') or program != Path(base).resolve()
                or Path(lifecycle_profile['user_root']).resolve() != Path(user_root).resolve()
                or not python.is_absolute() or not python.is_file()):
            raise ValueError('桌面退出控制器与登记实例不符。')
        command += ['--lifecycle-channel', channel, '--program-root', str(program),
                    '--lifecycle-python', str(python)]
    process=subprocess.Popen(command,
                     cwd=executable.parent,stdin=subprocess.PIPE if deferred else subprocess.DEVNULL,
                     stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,
                     creationflags=subprocess.CREATE_NO_WINDOW)
    from researchos.workdesk.paths import atomic_json,process_identity
    record=Path(user_root)/'runtime/desktop/launch-identity.json'
    try:
        identity=process_identity(process.pid)
        saved={'pid':process.pid,'creation':identity['creation'],'executable':str(executable.resolve()),
               'user_root':str(Path(user_root).resolve()),'title':title or 'Workdesk · 工作台'}
        if deferred:
            return PendingWindow(process,record,saved)
        atomic_json(record,saved)
    except Exception:
        if deferred:process.stdin.close()
        raise
    return True
