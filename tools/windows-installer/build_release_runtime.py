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
sys.path.insert(0, str(BASE / 'tools'))
from researchos.workdesk.core_runtime import freeze
from researchos.workdesk.maintenance_source import maintenance_source_hash
from sync_github import PublicFiles


def write_maintenance_bundle(source, output):
    """Start a single-commit repository from the same bytes allowed for publication."""
    policy = PublicFiles(json.loads((source/'tools/github-public-files.json').read_text(encoding='utf-8')))
    files = policy.collect(source)
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith('GIT_')}
    env.update(GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL=os.devnull, GIT_ATTR_NOSYSTEM='1',
               GIT_AUTHOR_NAME='Workdesk', GIT_COMMITTER_NAME='Workdesk',
               GIT_AUTHOR_EMAIL='release@workdesk.invalid', GIT_COMMITTER_EMAIL='release@workdesk.invalid',
               GIT_AUTHOR_DATE='2000-01-01T00:00:00Z', GIT_COMMITTER_DATE='2000-01-01T00:00:00Z')
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='workdesk-public-source-') as temp:
        repo = Path(temp)
        for name, data in files.items():
            path = repo / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)

        def git(*args):
            return subprocess.run(['git', '-c', 'core.hooksPath=' + os.devnull, '-c', 'core.autocrlf=false',
                                   '-c', 'core.attributesFile=' + os.devnull, '-C', str(repo), *args],
                                  env=env, check=True, stdout=subprocess.PIPE).stdout

        git('init', '--quiet', '--template=', '--initial-branch=workdesk-source')
        git('add', '--force', '--all', '--', '.')
        git('commit', '--quiet', '-m', 'Workdesk public maintenance source')
        head = git('rev-parse', 'HEAD').decode('ascii').strip()
        digest = maintenance_source_hash(repo)
        # Only the new public commit can enter this bundle. Keep writes atomic.
        with tempfile.TemporaryDirectory(prefix='.source-', dir=output.parent) as stage:
            bundle = Path(stage) / 'source.bundle'
            git('bundle', 'create', str(bundle), 'HEAD', 'refs/heads/workdesk-source')
            bundle_hash = sha256(bundle.read_bytes()).hexdigest()
            os.replace(bundle, output)
        return {'maintenance_public_sha256': digest, 'maintenance_bundle_sha256': bundle_hash,
                'maintenance_bundle_head': head}


def tree(source, target):
    shutil.copytree(source, target, dirs_exist_ok=True, ignore=shutil.ignore_patterns(
        '__pycache__', '*.pyc', '*.pyo', '.git', '.pytest_cache'))


def copy_file(source, target):
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(source, target)


def copy_handbook(source, target):
    docs = source / 'docs'
    pages = ['USER_GUIDE.md', 'Workdesk使用指南.html']
    pages.extend(f'handbook/{volume}.{suffix}' for volume in ('about', 'use', 'inside')
                 for suffix in ('md', 'html'))
    policy = PublicFiles(json.loads((source / 'tools/github-public-files.json').read_text(encoding='utf-8')))
    images = sorted(Path(name).relative_to('docs') for name in policy.files
                    if name.startswith('docs/assets/handbook/') and name.endswith('.png'))
    for name in [*pages, *images]:
        copy_file(docs / name, target / name)


def write_json(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--runtime-source', type=Path, required=True)
    parser.add_argument('--desktop-root', type=Path, default=BASE, help='Isolated build root containing runtime/workdesk-desktop')
    parser.add_argument('--core', type=Path, required=True)
    parser.add_argument('--ui-dist', type=Path, default=BASE / 'workdesk-ui/dist',
                        help='Production UI build to include, including its Vite manifest.')
    parser.add_argument('--version', default='2.1.4')
    parser.add_argument('--file-version', default='2.1.4.0')
    parser.add_argument('--document-site', type=Path)
    parser.add_argument('--tex', type=Path)
    args = parser.parse_args()
    if bool(args.document_site) != bool(args.tex):
        parser.error('--document-site and --tex must be supplied together')
    target = args.output.resolve()
    if target.exists() and any(target.iterdir()):
        parser.error('Use an empty program directory. Old files must not enter a new release.')
    ui_dist = args.ui_dist.resolve()
    if not (ui_dist / 'index.html').is_file() or not (ui_dist / '.vite/manifest.json').is_file():
        parser.error('--ui-dist must contain the production index and Vite manifest')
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
    copy_handbook(BASE, target / '指南')
    copy_file(BASE / 'docs/CANDIDATE_USAGE.md', target / 'docs/CANDIDATE_USAGE.md')
    copy_file(BASE / 'docs/PERSONAL_WORKSPACE.md', target / 'docs/PERSONAL_WORKSPACE.md')
    for name in ('src/researchos', 'contracts', 'workdesk-ui/static', 'workdesk-ui/archive_sources'):
        tree(BASE / name, target / name)
    tree(ui_dist, target / 'workdesk-ui/dist')
    for script in (BASE / 'workdesk-ui').glob('*.py'):
        copy_file(script, target / 'workdesk-ui' / script.name)
    for name in ('dev_instance.py', 'release_instance.py', 'release_relocate.py', 'release_reset.py', 'release_upgrade.py'):
        src = BASE / 'tools' / name
        if src.is_file() or name != 'release_upgrade.py':
            copy_file(src, target / 'tools' / name)
    helper = BASE / 'tools/windows-installer/partner-preview/partner_command.py'
    if helper.exists():
        copy_file(helper, target / 'tools/partner_command.py')
    pointer = Path('runtime/workdesk-desktop/current.json')
    host = args.desktop_root.resolve()
    desktop = json.loads((host / pointer).read_text(encoding='utf-8-sig'))['executable']
    binary = (host / pointer.parent / desktop).resolve()
    if not binary.is_relative_to(host / pointer.parent) or binary.name != 'Workdesk.Desktop.exe':
        raise ValueError('Desktop selection invalid.')
    copy_file(host / pointer, target / pointer)
    for name in ('Workdesk.Desktop.exe', 'Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll', 'WebView2Loader.dll'):
        copy_file(binary.parent / name, target / binary.parent.relative_to(host) / name)
    core = target / 'runtime/workdesk-core/workdesk-core.exe'
    copy_file(args.core, core)
    with tempfile.TemporaryDirectory(prefix='workdesk-build-') as temp:
        manifest = freeze(target, temp, core)
    manifest['executable'] = core.name
    write_json(core.parent / 'manifest.json', manifest)
    write_json(target / 'release.json', {'schema': 1, 'profile_layout': 1, 'product': 'Workdesk', 'channel': 'release',
               'version': args.version, 'source_revision': manifest['implementation_revision'], 'maintenance_source_sha256': maintenance_source_hash(BASE),
               **write_maintenance_bundle(BASE, target / 'runtime/maintenance-source.bundle')})
    compiler = Path(os.environ['WINDIR']) / 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
    with tempfile.TemporaryDirectory(prefix='workdesk-launcher-') as temp:
        launcher = Path(temp) / 'WorkdeskReleaseLauncher.cs'
        source_text = (BASE / 'tools/windows-installer/WorkdeskReleaseLauncher.cs').read_text(encoding='utf-8-sig')
        launcher.write_text(source_text.replace('2.1.4.0', args.file_version), encoding='utf-8-sig')
        subprocess.run([compiler, '/nologo', '/target:winexe', '/platform:x64', '/optimize+', '/reference:System.Windows.Forms.dll',
                    '/win32icon:' + str(BASE / 'workdesk-ui/desktop/workdesk.ico'), '/out:' + str(target / 'Workdesk.exe'), launcher], check=True)
    print(manifest['implementation_revision'])


if __name__ == '__main__':
    main()
