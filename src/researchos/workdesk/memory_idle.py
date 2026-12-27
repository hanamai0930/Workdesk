"""One explicitly metered, cancellable memory review on the core's idle tick.

Only the core selects sources and applies the partner's writing. No prompt,
reply, credential or reasoning is persisted as a chat, task or usage receipt.
"""
from functools import partial
import json
import threading
import time

from . import bridge, chat_api_credentials, chat_api_transport, memory_runtime, workspace_chat_api
from .chat_api import API_MODELS
from .network_time import pricing_now
from .official_model_catalog import chat_model_ids
from .store import digest


def _idle_policy(service, db):
    raw = db.execute("""SELECT data,updated FROM collaboration
                       WHERE kind='memory_policy' AND id='memory-policy'""").fetchone()
    if not raw or service.retiring:
        return None
    policy = json.loads(raw[0])
    minutes = policy.get('idle_minutes')
    if (policy.get('automatic') is not True or policy.get('idle_allowed') is not True
            or policy.get('idle_partner') not in workspace_chat_api.ISSUERS
            or not policy.get('idle_connection_revision') or not policy.get('idle_model')
            or type(minutes) is not int or not 5 <= minutes <= 1440):
        return None
    policy['_changed'] = raw[1]
    # The owner checks again at planning and settlement. Check during streaming
    # too, including operations started directly through the Go interface.
    if (service.ui_features.chats.api.active() or service.native_controls.active()
            or service.extensions.active() or service.account_setup.active()
            or any(w['thread'].is_alive() for w in list(service.workers.values()))):
        return None
    busy = db.execute("""SELECT 1 WHERE
        EXISTS (SELECT 1 FROM attempts WHERE state IN ('RESERVED','SEND_INTENT','RUNNING',
                    'STOP_REQUESTED','WAITING_APPROVAL','WAITING_INPUT'))
        OR EXISTS (SELECT 1 FROM core_partner_objects WHERE kind IN ('operation','run')
                    AND data->>'$.state' NOT IN ('COMPLETED','FAILED','FAILED_NO_SEND','CANCELLED','STOPPED_RUNTIME'))
        OR EXISTS (SELECT 1 FROM core_tool_jobs WHERE state IN ('QUEUED','RUNNING','STOP_REQUESTED'))
        OR EXISTS (SELECT 1 FROM collaboration WHERE kind='discussion_room' AND
                    (json_array_length(data,'$.reply_active')>0 OR json_array_length(data,'$.reply_queue')>0))
        OR EXISTS (SELECT 1 FROM collaboration WHERE kind IN ('work_flow','work_driver','goal_job',
                     'extension_run','native_control','backup') AND data->>'$.state' IN
                    ('RUNNING','QUEUED','RESERVED','SEND_INTENT','STOP_REQUESTED','WAITING_INPUT','WAITING_APPROVAL'))
        OR EXISTS (SELECT 1 FROM collaboration WHERE kind='plan' AND data->>'$.queue_state'='RUNNING')
        """).fetchone()
    return None if busy else policy


def _credential(service, db, policy):
    issuer = workspace_chat_api.ISSUERS[policy['idle_partner']]
    key, binding = chat_api_credentials.resolve(service, issuer, db)
    model = policy['idle_model']
    # Match the one model offered by the current settings screen, even if
    # the former model is still somewhere in the provider's catalog.
    available = chat_model_ids(db, issuer, binding, API_MODELS[issuer], key)
    if (not available or available[0] != model
            or workspace_chat_api.connection_revision(issuer, binding, key, model) != policy['idle_connection_revision']):
        raise ValueError('空闲整理所选连接或型号已变化。')
    if binding.get('source') == 'work':
        from .partner_connections import projection
        from .partner_quota import snapshot
        for connection in projection(db, service.locations)['connections']:
            if (connection.get('route') == 'api' and connection.get('account_id') == binding['account_id']
                    and connection.get('secret_version') == binding['version']
                    and snapshot(service, db, connection)['state'] == 'exhausted'):
                raise ValueError('所选连接的额度已用尽。')
    return issuer, key, binding


class IdleReview:
    def __init__(self, service):
        self.service = service
        self.lock = threading.Lock()
        self.closed = False
        self.worker = None
        self.quiet_since = time.monotonic()
        self.next_check = 0

    def yield_to_work(self):
        with self.lock:
            self.quiet_since = time.monotonic()
            worker = self.worker
        if worker:
            worker.cancel()

    def close(self):
        with self.lock:
            self.closed = True
            worker = self.worker
        if worker:
            worker.cancel()
            worker.join(timeout=1)

    def tick(self):
        now = time.monotonic()
        with self.lock:
            if self.closed:
                return
            if self.worker and not self.worker.is_alive():
                self.worker = None
                self.quiet_since = now
            worker = self.worker
            if not worker:
                if now < max(self.next_check, self.quiet_since + 300):
                    return
                self.next_check = now + 30
        if worker:
            if worker.stop.is_set():
                return
            if now - worker.started > 180:
                worker.timed_out = True
                worker.cancel()
                return
        try:
            with self.service.store.read() as db:
                policy = _idle_policy(self.service, db)
                if policy and not worker:
                    # A lost receipt, a rejected key or a provider failure
                    # must not turn the timer into automatic paid retries.
                    last = db.execute("""SELECT data FROM collaboration WHERE kind='memory_idle_usage'
                                         ORDER BY updated DESC LIMIT 1""").fetchone()
                    if last:
                        previous = json.loads(last[0])
                        if (previous['revision'] == policy['revision']
                                and (previous['state'] in ('FAILED', 'SEND_UNKNOWN')
                                     or previous.get('outcome') == 'failed')):
                            return
        except Exception:
            # A failed read is never evidence of idleness or authorization.
            policy = None
        if not policy or worker and policy != worker.policy:
            self.yield_to_work()
            return
        with self.lock:
            if (not self.closed and not self.worker
                    and min(now - self.quiet_since, time.time() - policy['_changed']) >= policy['idle_minutes'] * 60):
                worker = _Review(self, policy, now)
                worker.start()
                self.worker = worker


class _Review(threading.Thread):
    def __init__(self, scheduler, policy, now):
        super().__init__(name='workdesk-memory-review', daemon=True)
        self.owner = scheduler
        self.s = scheduler.service
        self.policy = policy
        self.started = now
        self.stop = threading.Event()
        self.timed_out = False
        self.abort = None
        self.receipt = None

    def cancel(self):
        self.stop.set()
        abort = self.abort
        if abort:
            abort()

    def opened(self, abort):
        self.abort = abort
        if self.stop.is_set():
            abort()

    def run(self):
        params = {'partner_id': self.policy['idle_partner'], 'revision': self.policy['revision']}
        state, answer = 'failed', ''
        try:
            if self.stop.is_set():
                return
            plan = bridge.call('memory.idle-plan', params)
            if not plan or not plan.get('ticket') or not plan.get('entries'):
                return
            params = {**params, 'ticket': plan['ticket']}
            prompt = memory_runtime.review_prompt(plan)
            if not prompt or len(prompt.encode('utf-8')) > 48 * 1024:
                return
            answer = self.request(prompt, params)
            if answer:
                with self.s.store.read() as db:
                    if self.policy != _idle_policy(self.s, db):
                        self.cancel()
                    else:
                        state = 'completed'
        except Exception:
            # No provider error or prompt text goes to the scheduler log.
            state = 'failed'
        finally:
            self.abort = None
            if self.stop.is_set():
                state = 'failed' if self.timed_out else 'stopped'
            if 'ticket' in params and not self.owner.closed:
                try:
                    result = bridge.call('memory.idle-finish', {**params, 'state': state,
                                         'answer': answer if state == 'completed' else ''})
                    if state == 'completed':
                        state = result.get('state') if result.get('state') in ('completed','stopped') else 'failed'
                except Exception:
                    # Never replay an ambiguous settlement.
                    state = 'failed'
            if self.receipt:
                self.receipt['outcome'] = state
                try:
                    with self.s.store.write() as db:
                        from .api_credit import settle
                        settle(db, self.receipt['id'], self.receipt.get('usage'), self.receipt['model'],
                               sent='model_requested_at' in self.receipt)
                        self.s.collaboration.put(db, 'memory_idle_usage', self.receipt)
                except Exception:
                    # The pre-send receipt stays unresolved if the owner exited.
                    pass

    def request(self, prompt, params):
        if self.stop.is_set():
            return ''
        with self.s.store.read() as db:
            issuer, key, binding = _credential(self.s, db, self.policy)
        body = {'model': self.policy['idle_model'], 'messages': [{'role':'user', 'content':prompt}],
                'max_tokens': 2048}
        if issuer in ('deepseek', 'qwen'):
            api = self.s.ui_features.chats.api
            transport = api.transport if issuer == 'deepseek' else api.qwen_transport
            body.update(stream=True, stream_options={'include_usage':True})
        else:
            transport = partial(chat_api_transport.stream, issuer)
        # The receipt precedes transport. After a crash even an unresolved
        # request consumes the ticket. Keep every database lock off the wire.
        receipt = {'id': 'idle-usage:' + digest(params['ticket']), 'provider': issuer, 'model': body['model'],
                   'revision': self.policy['revision'], 'created': time.time(), 'state':'SEND_UNKNOWN'}
        if self.stop.is_set() or bridge.call('memory.idle-check', params).get('valid') is not True:
            self.cancel()
            return ''
        with self.s.store.write() as db:
            if self.stop.is_set() or self.policy != _idle_policy(self.s, db):
                self.cancel()
                return ''
            if db.execute('SELECT 1 FROM collaboration WHERE id=?', (receipt['id'],)).fetchone():
                return ''
            receipt['model_requested_at'] = pricing_now() if issuer == 'deepseek' else time.time()
            from .api_credit import binding_id, reserve
            receipt['api_key_id'] = binding_id(issuer, binding)
            reserve(db, issuer, binding, receipt['id'], 'idle')
            self.s.collaboration.put(db, 'memory_idle_usage', receipt)
        self.receipt = receipt
        text, finish = '', None
        try:
            if self.stop.is_set():
                receipt.pop('model_requested_at')
                return ''
            for chunk in transport(key, body, self.stop, self.opened):
                if isinstance(chunk.get('usage'), dict):
                    usage = chunk['usage']
                    receipt['usage'] = {k: usage[k] for k in ('prompt_tokens','completion_tokens','total_tokens',
                        'prompt_cache_hit_tokens','prompt_cache_miss_tokens') if type(usage.get(k)) is int and usage[k] >= 0}
                    cached = (usage.get('prompt_tokens_details') or {}).get('cached_tokens')
                    if type(cached) is int and cached >= 0:
                        receipt['usage']['prompt_tokens_details'] = {'cached_tokens':cached}
                if self.stop.is_set():
                    break
                if chunk.get('error'):
                    receipt['state'] = 'FAILED'
                    return ''
                if chunk.get('done'):
                    if finish == 'stop' and text.strip():
                        receipt['state'] = 'COMPLETED'
                        return text
                    receipt['state'] = 'FAILED'
                    return ''
                if issuer == 'deepseek' and type(chunk.get('created')) is int and 946684800 <= chunk['created'] < 4102444800:
                    receipt.setdefault('provider_requested_at', chunk['created'])
                for choice in chunk.get('choices', []):
                    delta = choice.get('delta') or {}
                    if delta.get('tool_calls') or delta.get('function_call'):
                        return ''
                    text += delta.get('content') or ''
                    if len(text) > 16384:
                        return ''
                    finish = choice.get('finish_reason') or finish
            return ''
        finally:
            self.abort = None
            if self.stop.is_set():
                receipt['state'] = 'INTERRUPTED'
