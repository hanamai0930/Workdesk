"""Permission checks on an authenticated operation. No natural-language input here."""


def automatic(source, action, prepared):
    """A full turn covers routine actions, never a new paid route or a sensitive change."""
    if source.get('access') != 'full' or prepared.get('manual'):
        return False
    if action in ('chat_create','project_create','work_request'):
        if action == 'chat_create' and prepared.get('location') != source.get('project_id'):
            return False
        if prepared.get('first_message') or prepared.get('work_request'):
            return prepared['connection'].get('route') == 'account'
        return True
    if action in ('chat_organize','project_organize'):
        return bool(prepared.get('changes')) and set(prepared['changes']) <= {'title','pinned'}
    return action in ('draft_save','chat_continue')


def check_delivery(scope, source, action, prepared):
    """A memory preference does not revoke tool access. Pair-only material stays in its channel."""
    if not scope:
        return
    if action in ('knowledge_create', 'knowledge_edit'):
        raise ValueError('本轮未开放记忆共享，不能写入共享知识。')
    if scope in ('pair', 'pair_forbidden'):
        if action == 'work_request' and prepared.get('channel') == source['partner'] == source['channel']:
            return
        if action != 'work_stop':
            raise ValueError('仅两人可读的内容不能发布到其他位置。')
