"""Summarize native catalogs without persisting skill text, server URLs, paths, or configuration."""
import re


def names(items):
    return sorted({item for item in items if isinstance(item, str)
                   and re.fullmatch(r'[\w. @:+-]{1,160}', item)})


def objects(value):
    return [item for item in value if isinstance(item, dict)] if isinstance(value, list) else []


def codex_inventory(rpc, cwd, thread_id=None):
    result = {'source': 'CODEX_APP_SERVER', 'skills': [], 'mcp': [], 'plugins': [],
              'unavailable': [], 'partial': False}

    def rows(section, method, params, field):
        try:
            reply = rpc.request(method, params, timeout=3)
        except (RuntimeError, TimeoutError, OSError):
            reply = None
        if not isinstance(reply, dict) or not isinstance(reply.get(field), list):
            result['unavailable'].append(section)
            return []
        if reply.get('nextCursor') or reply.get('marketplaceLoadErrors'):
            result['partial'] = True
        return objects(reply[field])

    batches = rows('skills', 'skills/list', {'cwds': [cwd]}, 'data')
    result['skills'] = names(skill.get('name') for batch in batches for skill in objects(batch.get('skills'))
                             if skill.get('enabled') is True)
    if any(batch.get('errors') for batch in batches):
        result['partial'] = True
    params = {'detail': 'toolsAndAuthOnly', 'limit': 100}
    if thread_id:
        params['threadId'] = thread_id
    servers = rows('mcp', 'mcpServerStatus/list', params, 'data')
    result['mcp'] = names(server.get('name') for server in servers)
    markets = rows('plugins', 'plugin/list', {'cwds': [cwd], 'marketplaceKinds': ['local'], 'forceRefetch': False},
                   'marketplaces')
    result['plugins'] = names(plugin.get('name') for market in markets for plugin in objects(market.get('plugins'))
                              if plugin.get('installed') and plugin.get('enabled'))
    return result


def claude_inventory(message):
    result = {'source': 'CLAUDE_SYSTEM_INIT', 'unavailable': [], 'partial': False}
    for key, field in [('skills', 'skills'), ('mcp_servers', 'mcp'), ('plugins', 'plugins')]:
        data = message.get(key)
        if isinstance(data, list):
            result[field] = names(item.get('name') if isinstance(item, dict) else item for item in data)
        else:
            result['unavailable'].append(field)
            result[field] = []
    return result
