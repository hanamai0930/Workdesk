"""Bridge an explicit extension check/call to the MCP SDK in our own runtime."""
import asyncio
import json
import sys


def reply(identity, **fields):
    print(json.dumps(dict(jsonrpc='2.0', id=identity, **fields), ensure_ascii=False), flush=True)


async def run(url):
    # Keep the parent's time, process, output and one-call limits. Never inherit
    # a provider's credentials, redirect to a different service or replay a call.
    try:
        import httpx
        from mcp import ClientSession
        from mcp.client.streamable_http import streamable_http_client
    except ImportError:
        reply(1, error={'code': -32603, 'message': '缺少 MCP 运行组件，请修复 Workdesk 安装。'})
        return
    async with httpx.AsyncClient(trust_env=False, follow_redirects=False, timeout=14) as http:
        async with streamable_http_client(url, http_client=http) as (reader, writer, _):
            async with ClientSession(reader, writer) as session:
                while line := await asyncio.to_thread(sys.stdin.readline):
                    message = json.loads(line)
                    if 'id' not in message:  # initialize() already sent the SDK notification.
                        continue
                    method, params = message['method'], message['params']
                    try:
                        if method == 'initialize':
                            result = await session.initialize()
                        elif method == 'tools/list':
                            result = await session.list_tools(cursor=params.get('cursor'))
                        elif method == 'tools/call':
                            result = await session.call_tool(params['name'], params['arguments'])
                        else:
                            raise ValueError('不支持此扩展操作。')
                        reply(message['id'], result=result.model_dump(mode='json', by_alias=True, exclude_none=True))
                    except Exception as exc:
                        reply(message['id'], error={'code': -32000, 'message': str(exc)[:1000]})
                        return


if __name__ == '__main__':
    asyncio.run(run(sys.argv[1]))
