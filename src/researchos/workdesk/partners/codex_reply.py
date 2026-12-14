"""Select Codex app-server answer items without changing the native event stream."""
from dataclasses import dataclass, field


@dataclass
class _Message:
    phase: str | None = None
    deltas: list[str] = field(default_factory=list)
    text: str | None = None


class CodexTurnReply:
    def __init__(self):
        # Notifications can precede the turn/start RPC response. Match them
        # to the completed turn, not just to the currently displayed thread.
        self.items: dict[tuple[str | None, str | None], _Message] = {}

    def observe(self, method, params):
        if method == 'item/agentMessage/delta':
            item_id = params.get('itemId')
            item = params
        elif method in ('item/started', 'item/completed'):
            item = params.get('item')
            if not isinstance(item, dict) or item.get('type') != 'agentMessage':
                return
            item_id = item.get('id')
        else:
            return
        key = (params.get('turnId'), item_id)
        msg = self.items.setdefault(key, _Message())
        if item.get('phase') is not None:
            msg.phase = item['phase']
        if method == 'item/completed' and isinstance(item.get('text'), str):
            # The completed item replaces the stream, including corrections.
            msg.text = item['text']
            msg.deltas.clear()
        elif method == 'item/agentMessage/delta' and msg.text is None and isinstance(item.get('delta'), str):
            msg.deltas.append(item['delta'])

    def completed_text(self, turn):
        turn_id = turn.get('id')
        for item in turn.get('items') or []:
            self.observe('item/completed', {'turnId': turn_id, 'item': item})
        current = {key: msg for (tid, key), msg in self.items.items() if tid in (None, turn_id)}
        # A legacy stream can omit the item ID. Prefer identified items when
        # a terminal snapshot is available so the same text is not used twice.
        if any(key is not None and (msg.text is not None or msg.deltas or msg.phase)
               for key, msg in current.items()):
            current.pop(None, None)
        finals = [msg for msg in current.values() if msg.phase == 'final_answer']
        answers = finals or [msg for msg in current.values() if msg.phase in (None, 'partial_answer')]
        return ''.join(msg.text if msg.text is not None else ''.join(msg.deltas) for msg in answers)
