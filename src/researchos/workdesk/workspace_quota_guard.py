"""Use only current, exact connection observations. Unknown never means exhausted."""
from datetime import datetime

def quota_issue(service, db, identity, revision):
    from .partner_quota import lookup
    q = lookup(service, db, identity, revision)
    if not q or q['state'] != 'exhausted':
        return None
    at = q.get('reset_at')
    when = datetime.fromtimestamp(at).strftime('%m-%d %H:%M') if at else None
    return '伙伴额度已用尽' + ('，预计 ' + when + ' 恢复' if when else '，恢复时间未知')

def require_available(service, db, identity, revision):
    issue = quota_issue(service, db, identity, revision)
    if issue:
        raise ValueError(issue + '。请等待额度恢复或选择其他连接。')
