"""Public final replies from DeepSeek SDK session.event notifications."""


class DeepSeekTurnReply:
    def __init__(self, session_id):
        self.session_id = session_id
        self.turn = None
        self.user_messages = set()
        self.text = ''
        self.completed = {}
        self.supplements = set()

    def observe(self, native):
        if not isinstance(native, dict) or native.get('method') != 'session.event':
            return
        params = native.get('params')
        if not isinstance(params, dict) or params.get('sessionId') != self.session_id:
            return
        event = params.get('event')
        if not isinstance(event, dict) or not isinstance(event.get('data'), dict):
            return
        kind, data = event.get('type'), event['data']
        if kind == 'turn/start' and type(data.get('turn')) is int:
            self.turn = data['turn']
            self.user_messages.clear()
            self.text = ''
            return
        if self.turn is None:
            return
        if kind == 'user/message':
            source = data.get('source')
            if (data.get('role') == 'user' and isinstance(source, dict) and source.get('kind') == 'user'
                    and isinstance(data.get('id'), str) and data['id'] and data['id'] not in self.supplements):
                self.user_messages.add(data['id'])
            return
        if type(data.get('turn')) is not int or data['turn'] != self.turn:
            return
        if kind == 'assistant/message':
            # Each step carries its complete assistant message. Replace progress
            # from an earlier tool step, and never read reasoning or stream data.
            self.text = ''
            message = data.get('message')
            if not isinstance(message, dict) or message.get('role') != 'assistant':
                return
            blocks = message.get('content')
            if isinstance(blocks, list) and all(isinstance(b, dict) and b.get('type') != 'tool-call' for b in blocks):
                self.text = ''.join(b['text'] for b in blocks if b.get('type') == 'text' and isinstance(b.get('text'), str))
        elif kind == 'turn/end':
            reason = data.get('reason')
            if isinstance(reason, dict) and reason.get('kind') == 'completed' and len(self.user_messages) == 1:
                self.completed[next(iter(self.user_messages))] = self.text
            self.turn = None

    def completed_text(self, message_id):
        """None means the successful end of this exact query was not observed."""
        return self.completed.get(message_id) if isinstance(message_id, str) else None
