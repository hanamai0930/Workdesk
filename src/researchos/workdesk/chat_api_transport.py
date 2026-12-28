"""Text-only chat on the providers' official Chat Completions endpoints."""

from .partners.providers import provider_for


PROVIDERS = ('openai', 'anthropic', 'xai', 'gemini', 'kimi', 'glm')


def _request(provider, body):
    if provider not in PROVIDERS:
        raise ValueError('未接入所选厂商的直接 API 聊天。')
    api = provider_for(provider)
    wire = 'chat_completions'
    auth = api.get('auth_by_wire', {}).get(wire, api['auth']['type'])
    endpoint = api['endpoints'].get(wire, '')
    if wire not in api['supported_wires'] or auth != 'bearer' or not endpoint.startswith('https://'):
        raise ValueError('官方对话接口或认证方式已变化，未发送请求。')

    # Do not forward agent options, sampling overrides, or another provider's
    # thinking flags. Keep the same messages across all direct text routes.
    messages = []
    for item in body['messages']:
        if item['role'] not in ('system', 'user', 'assistant') or not isinstance(item['content'], str):
            raise ValueError('此 API 聊天仅支持文本消息和已提取的附件文字。')
        messages.append({'role': item['role'], 'content': item['content']})
    payload = {'model': body['model'], 'messages': messages, 'stream': True}
    if 'max_tokens' in body:
        field = 'max_completion_tokens' if provider in ('openai', 'xai', 'kimi') else 'max_tokens'
        payload[field] = body['max_tokens']
    # GLM already sends final usage. Its only documented option requests
    # cumulative statistics on every chunk instead.
    if provider != 'glm':
        payload['stream_options'] = {'include_usage': True}
    return endpoint, payload


def stream(provider, secret, body, stop, opened):
    # Share the no-redirect SSE reader and its stop/timeout handling with
    # DeepSeek and Qwen. Never retry with a second endpoint or credential.
    from .chat_api import _stream

    endpoint, payload = _request(provider, body)
    if stop.is_set():
        return
    try:
        for chunk in _stream(endpoint, secret, payload, stop, opened):
            if stop.is_set():
                # A final usage frame may have been read just before stop.
                # Pass only accounting fields to the caller, never late text.
                if isinstance(chunk, dict) and isinstance(chunk.get('usage'), dict):
                    yield {'usage':chunk['usage'], 'choices':[
                        {'finish_reason':c.get('finish_reason')} for c in chunk.get('choices', [])]}
                return
            if not isinstance(chunk, dict):
                raise ValueError
            if chunk.get('error') or chunk.get('type') == 'error':
                # Provider errors can contain raw request data.
                yield {'error': True}
                return
            for choice in chunk.get('choices', []):
                delta = choice.get('delta') or {}
                if delta.get('refusal') and not delta.get('content'):
                    delta['content'] = delta['refusal']
            yield chunk
    except (ValueError, TypeError, AttributeError):
        raise ValueError('API 流式消息格式异常，已保留收到的文字，未自动重试。') from None
