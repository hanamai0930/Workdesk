"""Stage the document workers' installed distributions and their recorded dependencies."""
import base64
from hashlib import file_digest
from importlib import metadata
from pathlib import Path
import shutil

from packaging.requirements import Requirement
from packaging.utils import canonicalize_name


def stage(site, tex, runtime):
    catalog = {canonicalize_name(d.metadata['Name']): d for d in metadata.distributions(path=[str(site)])}
    needed = ['numpy', 'playwright', 'pywin32', 'mcp', 'openpyxl', 'python-docx', 'python-pptx', 'pypdf', 'Pillow', 'pybtex', 'reportlab', 'pypdfium2',
              'markdown-it-py', 'nh3', 'pylatexenc', 'mini-racer', 'winrt-Windows.Media.Ocr',
              'winrt-Windows.Globalization', 'winrt-Windows.Graphics.Imaging', 'winrt-Windows.Storage.Streams',
              'winrt-Windows.Foundation', 'winrt-Windows.Foundation.Collections']
    dest = runtime / 'python/Lib/site-packages'
    existing = [(canonicalize_name(d.metadata['Name']), d.version, list(d.files or ()))
                for d in metadata.distributions(path=[str(dest)]) if d.metadata.get('Name')]
    versions = {}
    while needed:
        key = canonicalize_name(needed.pop())
        if key in versions:
            continue
        dist = catalog.get(key) or metadata.distribution(key)
        distribution_root = Path(dist.locate_file('')).resolve()
        if distribution_root == dest.resolve():
            raise ValueError('Use a separate release staging directory.')
        versions[key] = dist.version
        # The base runtime can already carry an older edition of this wheel.
        # Remove only obsolete files owned by that edition inside the staged site.
        members = set(map(str, dist.files or ()))
        for name, version, old_files in existing:
            if name != key or version == dist.version:
                continue
            for rel in old_files:
                path = (dest / rel).resolve()
                if str(rel) not in members and path.is_relative_to(dest.resolve()) and path.is_file():
                    path.unlink()
                    parent = path.parent
                    while parent != dest.resolve() and not any(parent.iterdir()):
                        parent.rmdir()
                        parent = parent.parent
        for spec in dist.requires or ():
            req = Requirement(spec)
            if req.marker is None or req.marker.evaluate({'extra': ''}):
                dep = canonicalize_name(req.name)
                if not req.specifier.contains((catalog.get(dep) or metadata.distribution(dep)).version, prereleases=True):
                    raise ValueError(f'{key}: incompatible {req}')
                needed.append(dep)
        for rel in dist.files or ():
            if rel.is_absolute() or '..' in rel.parts or '__pycache__' in rel.parts or rel.suffix in ('.pyc', '.pyo'):
                continue
            source = (distribution_root / rel).resolve(strict=True)
            if not source.is_relative_to(distribution_root):
                raise ValueError(f'Package file outside site: {rel}')
            if rel.hash:
                with source.open('rb') as stream:
                    actual = base64.urlsafe_b64encode(file_digest(stream, rel.hash.mode).digest()).decode().rstrip('=')
                if actual != rel.hash.value:
                    raise ValueError(f'Installed file differs from its wheel: {rel}')
            out = dest / rel
            out.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source, out)
    from researchos.workdesk.professional_tools.tex_render import ASSETS, PACKAGE
    for name in [*ASSETS, 'package.json', 'LICENSE']:
        out = runtime / PACKAGE / name
        out.parent.mkdir(exist_ok=True)
        if name in ASSETS:
            with (tex / name).open('rb') as stream:
                if file_digest(stream, 'sha256').hexdigest() != ASSETS[name]:
                    raise ValueError(f'TeX distribution mismatch: {name}')
        shutil.copy2(tex / name, out)
    return versions
