"""Bind a Work partner's privacy decision to the completed instruction and its Chat source."""
from hashlib import sha256

from . import memory_privacy as privacy
from .privacy_trigger import decision


def _previous(service, db, work, room, message, instruction):
    """The partner can tighten the preceding turn, never nominate another record."""
    if message:
        prior = privacy.restrict_previous(room, message, confirmed=True)
        if not prior:
            return
        service.workspace_chats.protect_title(db, room, prior)
        if not prior.get('work_id'):
            return
        previous = work if prior['work_id'] == work['id'] else service.collaboration.get(
            db, 'workspace_work', prior['work_id'])
        source = next((i for i in previous['instructions'] if i.get('source_message_id') == prior['id']), None)
        if source:
            privacy.inherit(source, prior['memory_privacy'])
        privacy.inherit(previous, prior['memory_privacy'])
        if previous is not work:
            service.collaboration.put(db, 'workspace_work', previous)
        return
    if len(work['instructions']) < 2:
        return
    prior = work['instructions'][-2]
    if prior['origin'] != instruction['origin']:
        return
    privacy.inherit(prior, instruction['memory_privacy'])
    service.workspace_chats.protect_title(db, room, {'command_id':prior['id'], 'id':prior.get('source_message_id') or prior['id'],
                                                    'work_id':work['id']})
    if prior.get('source_message_id'):
        # A direct Work follow-up need not have a new Chat message, but
        # an older Chat-to-Work instruction still has its own source copy.
        origin = prior['origin']
        original = service.workspace_chats.room(db, origin['chat_id'], origin['channel'])
        for source in original['messages']:
            if (source['id'] == prior['source_message_id'] and source.get('command_id') == prior['id']
                    and source.get('work_id') == work['id'] and source['role'] == 'user'):
                privacy.inherit(source, instruction['memory_privacy'])
                service.collaboration.put(db, 'discussion_room', original)
                break


def complete(service, db, task, attempt_id, review):
    """Finalize visibility inside the result transaction, before optional memory writing."""
    if not review:
        return False
    work, instruction = service.workspace_work.linked(db, task, {'id': attempt_id})
    if not instruction or work['instructions'][-1] is not instruction or work.get('privacy_review') != 'pending':
        return False
    attempt = service.store.attempt(attempt_id, db)
    result = attempt.get('result') or {}
    partner = task['spec']['provider']
    if (attempt['state'] != 'COMPLETED' or attempt.get('stop_requested') or result.get('stop_requested')
            or attempt['task_id'] != task['id'] or work['task_id'] != task['id'] or work['partner_id'] != partner
            or attempt['worker_instance'] != service.instance or result.get('owner') != attempt['owner']
            or result.get('attempt_id') != attempt_id or result.get('task_id') != task['id']
            or result.get('memory_review_hash') != sha256(review.encode()).hexdigest()):
        return False

    origin = instruction['origin']
    channel = origin['channel']
    room = {'location': origin}
    message = None
    # Closing a task must not recreate a deleted source chat.
    if not db.execute("SELECT 1 FROM collaboration WHERE kind='workspace_chat' AND id=?",
                      (origin['chat_id'],)).fetchone():
        return False
    if instruction.get('source_message_id'):
        room = service.workspace_chats.room(db, origin['chat_id'], channel)
        message = next((m for m in room['messages'] if m['id'] == instruction['source_message_id']), None)
        if (not message or message['role'] != 'user' or message.get('work_id') != work['id']
                or message.get('command_id') != instruction['id'] or message['text'] != instruction['text']
                or message.get('privacy_partner') != partner or message.get('privacy_review') != 'pending'):
            return False
        privacy.inherit(instruction, message.get('privacy_floor'))
    privacy.inherit(instruction, work.get('privacy_floor'))
    if not privacy.resolve_review(instruction, channel, partner, review):
        return False
    if message:
        privacy.inherit(message, instruction.get('privacy_floor'))
        if not privacy.resolve_review(message, channel, partner, review):
            return False
    if decision(review).get('previous_privacy'):
        _previous(service, db, work, room, message, instruction)
    service.workspace_chats.resolve_title(db, room, message or {**instruction, 'command_id': instruction['id']})
    if message:
        service.collaboration.put(db, 'discussion_room', room)

    # All rounds can contribute to one artifact. Never let a later shared
    # instruction publish an earlier private or unanswered one.
    if not any(row.get('privacy_review') == 'pending' for row in work['instructions']):
        work['privacy_review'] = 'resolved'
        work.pop('memory_privacy', None)
        privacy.inherit(work, work.pop('privacy_floor', None))
        for row in work['instructions']:
            privacy.inherit(work, privacy.rules(row, row['origin']['channel']))
        if work.get('automatic_title'):
            work['title'] = '工作任务' if work.get('memory_privacy') else work['instructions'][0]['text'][:100]
    service.collaboration.put(db, 'workspace_work', work)
    return True
