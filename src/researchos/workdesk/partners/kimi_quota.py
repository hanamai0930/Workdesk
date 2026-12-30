"""Read Kimi Code account quota through its authenticated local Web API."""
from datetime import datetime
import json
from queue import Empty, Queue
import re
import socket
import subprocess
from tempfile import TemporaryDirectory
from threading import Thread
from urllib.request import ProxyHandler, Request, build_opener

from ..profiles import NoRedirect
from ..quota_observations import number
from .launch import _environment


def normalize_subscription(value):
    data = value.get('data') if isinstance(value, dict) and value.get('code') == 0 else None
    if not isinstance(data, dict) or data.get('kind') != 'ok':
        raise ValueError('Kimi Code 未返回官方账号额度。')
    quota = data.get('quota')
    usages = quota.get('usages') if isinstance(quota, dict) else None
    if not isinstance(usages, dict):
        raise ValueError('Kimi Code 未返回额度窗口。')

    def window(key, minutes):
        item = usages.get(key)
        if item is None:
            return None
        if not isinstance(item, dict) or item.get('usedRatio') is None:
            raise ValueError('Kimi Code 额度窗口格式无效。')
        used = number(item['usedRatio'], 1) * 100
        reset = item.get('resetAt')
        if reset is not None:
            if not isinstance(reset, str) or len(reset) > 40:
                raise ValueError('Kimi Code 额度重置时间无效。')
            instant = datetime.fromisoformat(reset)
            if instant.tzinfo is None:
                raise ValueError('Kimi Code 额度重置时间缺少时区。')
            reset = instant.timestamp()
        return {'used_percent':used, 'remaining_percent':100-used,
                'duration_minutes':minutes,'resets_at':reset}

    buckets = []
    five_hour = window('limit5h', 300)
    weekly = window('limit7d', 10080)
    if five_hour or weekly:
        buckets.append({'limit_id':'kimi-code','name':'Kimi Code','primary':five_hour,'secondary':weekly})
    for key, name in (('monthTotal','每月总额度'), ('monthCode','每月编程额度')):
        monthly = window(key, None)
        if monthly:
            buckets.append({'limit_id':key,'name':name,'primary':monthly,'secondary':None})
    return {'source':'OFFICIAL_KIMI_CODE','buckets':buckets,'balances':[],
            'enforcement':'INFORMATION_ONLY','raw_identity_saved':False}


def read_subscription(entry, home):
    # Request an ephemeral bearer token from this process, separate from the
    # subscription's credential. The official client handles account auth.
    with socket.socket() as port_probe:
        port_probe.bind(('127.0.0.1', 0))
        port = port_probe.getsockname()[1]
    origin = f'http://127.0.0.1:{port}'
    opener = build_opener(ProxyHandler({}), NoRedirect())
    with TemporaryDirectory(prefix='workdesk-kimi-quota-') as cwd, subprocess.Popen(
            [*entry, 'web', '--json', '--no-open', '--host', '127.0.0.1', '--port', str(port)],
            cwd=cwd, env=_environment(home, entry, account_partner="kimi"), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0)) as process:
        ready = Queue(maxsize=1)

        def read_ready():
            try:
                ready.put(process.stdout.readline(8193))
            except (OSError, ValueError):
                ready.put(b'')

        reader = Thread(target=read_ready, daemon=True)
        reader.start()
        token = None
        try:
            try:
                line = ready.get(timeout=8)
            except Empty:
                raise ValueError('等待 Kimi Code 官方额度服务超时。') from None
            startup = json.loads(line) if 0 < len(line) <= 8192 else {}
            candidate = startup.get('token')
            if startup.get('origin') != origin or not isinstance(candidate, str) or not re.fullmatch(r'[A-Za-z0-9_\-]{12,256}',candidate):
                raise ValueError('无法确认 Kimi Code 本机服务。')
            token = candidate
            headers = {'Authorization':'Bearer '+token,'Accept':'application/json'}
            with opener.open(Request(origin+'/api/v1/oauth/usage',headers=headers),timeout=12) as response:
                raw = response.read(65537)
            if len(raw) > 65536:
                raise ValueError('Kimi Code 额度响应超出限额。')
            return normalize_subscription(json.loads(raw))
        finally:
            if token is not None and process.poll() is None:
                try:
                    with opener.open(Request(origin+'/api/v1/shutdown', data=b'', headers=headers),timeout=1):
                        pass
                    process.wait(timeout=2)
                except (OSError, subprocess.TimeoutExpired):
                    pass
            if process.poll() is None:
                process.kill()
                process.wait()
            reader.join(timeout=1)
