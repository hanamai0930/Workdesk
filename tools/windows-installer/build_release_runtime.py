"""Assemble the relocatable Windows release from source and explicitly named runtimes."""
import argparse
from hashlib import sha256
import json
from pathlib import Path
import os
import shutil
import subprocess
import sys
import tempfile

BASE = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(BASE / 'src'))
from researchos.workdesk.core_runtime import freeze


def maintenance_source_hash(root, *, public=False):
    if public:
        sys.path.insert(0, str(root/'tools'))
        from sync_github import PublicFiles, public_content
        rules = PublicFiles(json.loads((root/'tools/github-public-files.json').read_text(encoding='utf-8')))
    roots = ('core', 'src/researchos', 'contracts', 'workdesk-ui/frontend', 'workdesk-ui/static')
    suffixes = {'.go', '.mod', '.sum', '.py', '.json', '.ts', '.tsx', '.css', '.js'}
    inputs = sorted((p.relative_to(root).as_posix(), p) for part in roots for p in (root/part).rglob('*')
                    if p.is_file() and p.suffix in suffixes and not p.name.endswith('_test.go') and '__pycache__' not in p.parts)
    result = sha256()
    for name, p in inputs:
        if public and not rules.manages(name):
            continue
        data = public_content(name,p.read_bytes()) if public else p.read_bytes()
        result.update(name.encode('utf-8') + b'\0' + sha256(data.replace(b'\r\n',b'\n')).digest())
    return result.hexdigest()

def tree(source, target):
    shutil.copytree(source, target, dirs_exist_ok=True, ignore=shutil.ignore_patterns(
        '__pycache__', '*.pyc', '*.pyo', '.git', '.pytest_cache'))


def copy_file(source, target):
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(source, target)


def write_json(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--runtime-source', type=Path, required=True)
    parser.add_argument('--core', type=Path, required=True)
    parser.add_argument('--version', default='1.2.1')
    parser.add_argument('--file-version', default='1.2.1.0')
    parser.add_argument('--document-site', type=Path)
    parser.add_argument('--tex', type=Path)
    args = parser.parse_args()
    if bool(args.document_site) != bool(args.tex):
        parser.error('--document-site and --tex must be supplied together')
    target = args.output.resolve()
    target.mkdir(parents=True, exist_ok=True)
    source = args.runtime_source.resolve()
    for name in ('python', 'python-site', 'poppler', 'deepseek-tokenizer'):
        tree(source / name, target / 'runtime' / name)
    if args.document_site:
        from document_runtime import stage
        versions = stage(args.document_site.resolve(), args.tex.resolve(), target / 'runtime')
        write_json(target / 'runtime/document-versions.json', versions)
    updater = target / 'tools/Update-Workdesk.ps1'
    updater.parent.mkdir(parents=True, exist_ok=True)
    # Windows PowerShell 5 reads non-ASCII scripts reliably with a UTF-8 BOM.
    updater.write_text((BASE / 'tools/windows-installer/Update-Workdesk.ps1').read_text(encoding='utf-8-sig'), encoding='utf-8-sig')
    pathfile = target / 'runtime/python/Lib/site-packages/workdesk-shared.pth'
    pathfile.write_text('../../../python-site\n', encoding='ascii')
    copy_file(BASE / 'docs/CANDIDATE_USAGE.md', target / 'docs/CANDIDATE_USAGE.md')
    copy_file(BASE / 'docs/PERSONAL_WORKSPACE.md', target / 'docs/PERSONAL_WORKSPACE.md')
    for name in ('src/researchos', 'contracts', 'workdesk-ui/static', 'workdesk-ui/dist', 'workdesk-ui/archive_sources'):
        tree(BASE / name, target / name)
    for script in (BASE / 'workdesk-ui').glob('*.py'):
        copy_file(script, target / 'workdesk-ui' / script.name)
    for name in ('dev_instance.py', 'release_instance.py', 'release_upgrade.py'):
        src = BASE / 'tools' / name
        if src.is_file() or name != 'release_upgrade.py':
            copy_file(src, target / 'tools' / name)
    helper = BASE / 'tools/windows-installer/partner-preview/partner_command.py'
    if helper.exists():
        copy_file(helper, target / 'tools/partner_command.py')
    pointer = Path('runtime/workdesk-desktop/current.json')
    desktop = json.loads((BASE / pointer).read_text(encoding='utf-8-sig'))['executable']
    binary = (BASE / pointer.parent / desktop).resolve()
    if not binary.is_relative_to(BASE / pointer.parent) or binary.name != 'Workdesk.Desktop.exe':
        raise ValueError('Desktop selection invalid.')
    copy_file(BASE / pointer, target / pointer)
    for name in ('Workdesk.Desktop.exe', 'Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll', 'WebView2Loader.dll'):
        copy_file(binary.parent / name, target / binary.parent.relative_to(BASE) / name)
    core = target / 'runtime/workdesk-core/workdesk-core.exe'
    copy_file(args.core, core)
    with tempfile.TemporaryDirectory(prefix='workdesk-build-') as temp:
        manifest = freeze(target, temp, core)
    manifest['executable'] = core.name
    write_json(core.parent / 'manifest.json', manifest)
    write_json(target / 'release.json', {'schema': 1, 'profile_layout': 1, 'product': 'Workdesk', 'channel': 'release',
               'version': args.version, 'source_revision': manifest['implementation_revision'], 'maintenance_source_sha256': maintenance_source_hash(BASE), 'maintenance_public_sha256': maintenance_source_hash(BASE, public=True)})
    compiler = Path(os.environ['WINDIR']) / 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
    with tempfile.TemporaryDirectory(prefix='workdesk-launcher-') as temp:
        launcher = Path(temp) / 'WorkdeskReleaseLauncher.cs'
        source_text = (BASE / 'tools/windows-installer/WorkdeskReleaseLauncher.cs').read_text(encoding='utf-8-sig')
        launcher.write_text(source_text.replace('1.2.1.0', args.file_version), encoding='utf-8-sig')
        subprocess.run([compiler, '/nologo', '/target:winexe', '/platform:x64', '/optimize+', '/reference:System.Windows.Forms.dll',
                    '/out:' + str(target / 'Workdesk.exe'), launcher], check=True)
    print(manifest['implementation_revision'])


if __name__ == '__main__':
    main()
