"""Fingerprint a release source tree for the installer and local repairs."""
from hashlib import sha256
import json
import sys
from .workspace import io_path


# Keep the partner's instructions and the local installer on the same file policy.
CHAT_CHECK = 'tools/check_workspace_chat.cjs'
UI_CONFIG = ('index.html', 'vite.config.ts', 'tsconfig.json', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml')
DELIVERY_SCOPE = (
    '本机维护仅交付与需求相关的文本差异，补丁合计最多 512 KiB。'
    '可修改 src/researchos/ 和 contracts/ 内的文件、core/ 下的 .go、.mod 和 .sum 文件，'
    '以及 workdesk-ui/ 下的 frontend/、static/、archive_sources/、顶层 Python 文件及配置文件（'
    + '、'.join(UI_CONFIG) + '）。'
    'tests/、docs/、Go 测试和 ' + CHAT_CHECK + ' 仅供核对，不随程序安装。'
    '交付前核对全部差异，保留原有改动。其他 tools/ 文件、启动器、安装程序、二进制文件和资料迁移'
    '不能通过本机维护更新，确需修改时说明原因。请勿自行安装或重启程序。'
)


def source_kind(name):
    if name.startswith(('tests/', 'docs/')) or name == CHAT_CHECK or (
            not name.startswith('tools/') and name.endswith('_test.go')):
        return 'auxiliary'
    if name.startswith('core/') and name.endswith(('.go', '.mod', '.sum')):
        return 'go'
    if name.startswith('workdesk-ui/frontend/') or (
            name.startswith('workdesk-ui/') and name.removeprefix('workdesk-ui/') in UI_CONFIG):
        return 'ui'
    if name.startswith(('src/researchos/', 'workdesk-ui/static/', 'contracts/', 'workdesk-ui/archive_sources/')) or (
            name.startswith('workdesk-ui/') and name.count('/') == 1 and name.endswith('.py')):
        return 'runtime'
    raise ValueError(f'本机维护无法更新 {name}。请返回编辑副本，移除此文件的改动后重新验证。'
                     '如程序运行需要该文件，请使用完整发行包更新。')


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
