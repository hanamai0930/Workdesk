"""Fingerprint a release source tree for the installer and local repairs."""
from hashlib import sha256
import json
import sys
from .workspace import io_path


def maintenance_source_hash(root, *, public=False):
    if public:
        sys.path.insert(0, str(root/'tools'))
        from sync_github import PublicFiles, public_content
        rules = PublicFiles(json.loads((root/'tools/github-public-files.json').read_text(encoding='utf-8')))
    roots = ('core', 'src/researchos', 'contracts', 'workdesk-ui/frontend', 'workdesk-ui/static')
    suffixes = {'.go', '.mod', '.sum', '.py', '.json', '.ts', '.tsx', '.css', '.js'}
    physical = io_path(root)
    inputs = sorted((p.relative_to(physical).as_posix(), p) for part in roots for p in (physical/part).rglob('*')
                    if p.is_file() and p.suffix in suffixes and not p.name.endswith('_test.go') and '__pycache__' not in p.parts)
    result = sha256()
    for name, p in inputs:
        if public and not rules.manages(name):
            continue
        data = public_content(name,p.read_bytes()) if public else p.read_bytes()
        result.update(name.encode('utf-8') + b'\0' + sha256(data.replace(b'\r\n',b'\n')).digest())
    return result.hexdigest()
