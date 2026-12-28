"""Count model responses and tool executions independently of token billing."""

from collections import Counter, defaultdict
from datetime import datetime
import json
import re

from .deepseek_pricing import LOCAL
from .partner_usage import count
from .usage_sources import receipt_key


def classify_gateway(db, runs, end):
    """Index the gateway exceptions. A transport receipt alone does not imply inference."""
    if not runs or not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='core_partner_events'").fetchone():
        return {}
    kinds = {}
    for run_id, request, kind, protocol, operation, exempt, status, binding, provider in db.execute("""
        SELECT e.run_id,json_extract(data,'$.request_id'),json_extract(data,'$.kind'),
               json_extract(data,'$.protocol'),json_extract(data,'$.operation'),json_extract(data,'$.credit_free'),
               json_extract(data,'$.status'),json_extract(data,'$.binding'),json_extract(data,'$.api_provider')
        FROM json_each(?) ids JOIN core_partner_events e ON ids.value=e.run_id
        WHERE json_valid(e.data) AND e.at<? AND (
          json_extract(data,'$.kind')='model_request_rejected'
          OR (json_extract(data,'$.kind')='model_usage' AND (
              json_extract(data,'$.protocol') IN ('models','search','fetch')
              OR (json_extract(data,'$.protocol')='generate_content'
                  AND json_extract(data,'$.operation') IS NULL AND json_extract(data,'$.response_id') IS NULL
                  AND json_extract(data,'$.actual_model') IS NULL AND json_extract(data,'$.usage') IS NULL)
              OR json_extract(data,'$.operation')='countTokens' OR json_extract(data,'$.credit_free')=1)))
        ORDER BY e.seq
    """, (json.dumps(list(runs)),end)):
        run = runs[run_id]
        snapshot = run.get('connection_snapshot') or {}
        issuer = snapshot.get('api_provider') or snapshot.get('driver_provider') or run.get('api_provider')
        expected = dict(run_id=run_id,api_provider=issuer,account_id=run.get('account_id'),
                        secret_version=run.get('secret_version'),connection_id=run.get('connection_id'))
        saved = json.loads(binding) if isinstance(binding,str) and binding.startswith('{') else {}
        if not request or provider and issuer and provider!=issuer or any(saved.get(k,v)!=v for k,v in expected.items()):
            continue
        identity = run_id+':'+str(request)
        if protocol=='models' or operation=='countTokens' or exempt and protocol=='generate_content':
            kinds[identity]='metadata'
        elif protocol=='generate_content' and not operation:
            # An older Gemini receipt without generation evidence may just be countTokens.
            kinds[identity]='unresolved'
        elif protocol in ('search','fetch'):
            kinds[identity]=protocol
        elif kind=='model_request_rejected' and isinstance(status,int) and 400<=status<600:
            kinds[identity]='rejected'
    return kinds


class Series:
    def __init__(self):
        self.buckets = Counter()
        self.items = Counter()
        self.missing = set()

    def observe(self, at, item):
        day = datetime.fromtimestamp(at, LOCAL).date().isoformat()
        if item is None:  # Coverage unknown, never infer zero from missing telemetry.
            self.missing.add(day)
        else:
            self.buckets[day] += int(bool(item))
            if item:
                self.items[item] += 1

    def view(self):
        return dict(total=sum(self.buckets.values()) if self.buckets else None,
                    partial=bool(self.missing), daily={**dict.fromkeys(self.missing), **self.buckets},
                    items=[dict(name=key, count=count) for key,count in self.items.most_common()])


# Extract only protocol identifiers, lifecycle states and tool names. In particular
# do not bring command lines, message content, tool inputs or output into settings.
def _events(db, runs, end):
    if not runs or not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='core_partner_events'").fetchone():
        return
    for row in db.execute("""
        SELECT e.run_id,e.at,
          json_extract(e.data,'$.partner_id') AS partner,
          json_extract(e.data,'$.run_id') AS owner,
          json_extract(e.data,'$.session_id') AS session,
          json_extract(e.data,'$.kind') AS kind,
          json_extract(e.data,'$.native.method') AS method,
          json_extract(e.data,'$.native.type') AS typ,
          coalesce(json_extract(e.data,'$.native.params.threadId'),json_extract(e.data,'$.native.params.sessionId'),
                   json_extract(e.data,'$.native.session_id')) AS native_session,
          coalesce(json_extract(e.data,'$.turn_id'),json_extract(e.data,'$.native.params.turnId'),
                   json_extract(e.data,'$.native.params.turn.id')) AS turn,
          coalesce(json_extract(e.data,'$.native.params.event.type'),json_extract(e.data,'$.native.params.update.sessionUpdate'),
                   json_extract(e.data,'$.native.params.type')) AS action,
          coalesce(json_extract(e.data,'$.native.params.item.id'),json_extract(e.data,'$.native.params.itemId'),
                   json_extract(e.data,'$.native.params.event.data.call.callId'),json_extract(e.data,'$.native.params.event.data.call.toolCallId'),
                   json_extract(e.data,'$.native.params.event.data.call.id'),json_extract(e.data,'$.native.params.event.data.message.toolCallId'),
                   json_extract(e.data,'$.native.params.event.data.message.callId'),json_extract(e.data,'$.native.params.event.data.toolCallId'),
                   json_extract(e.data,'$.native.params.event.data.callId'),json_extract(e.data,'$.native.params.event.data.id'),
                   json_extract(e.data,'$.native.params.update.toolCallId'),json_extract(e.data,'$.native.params.payload.toolCallId')) AS call_id,
          json_extract(e.data,'$.native.params.item.type') AS item,
          coalesce(json_extract(e.data,'$.native.params.item.tool'),json_extract(e.data,'$.native.params.event.data.call.name'),
                   json_extract(e.data,'$.native.params.event.data.call.toolName'),json_extract(e.data,'$.native.params.event.data.name'),
                   json_extract(e.data,'$.native.params.event.data.toolName'),json_extract(e.data,'$.native.params.update._meta.toolName'),
                   json_extract(e.data,'$.native.params.update.kind'),json_extract(e.data,'$.native.params.payload.toolName')) AS tool,
          coalesce(json_extract(e.data,'$.native.params.item.status'),json_extract(e.data,'$.native.params.update.status'),
                   json_extract(e.data,'$.native.params.payload.kind'),json_extract(e.data,'$.native.params.turn.status'),
                   json_extract(e.data,'$.native.params.event.data.reason.kind'),json_extract(e.data,'$.native.subtype')) AS status,
          coalesce(json_extract(e.data,'$.native.params.event.data.message.id'),json_extract(e.data,'$.native.message.id'),
                   json_extract(e.data,'$.native.params.update._meta.message_id'),json_extract(e.data,'$.native.params.update.messageId')) AS message,
          coalesce(json_extract(e.data,'$.native.params.event.data.message.source.model'),json_extract(e.data,'$.native.message.model'),
                   json_extract(e.data,'$.native.params.update._meta.model')) AS model,
          coalesce(json_extract(e.data,'$.native.params.event.data.usage'),json_extract(e.data,'$.native.message.usage'),
                   json_extract(e.data,'$.native.params.update._meta.usage')) AS meter,
          CASE WHEN json_extract(e.data,'$.native.type') IN ('assistant','user') THEN
            (SELECT json_group_array(json_object('type',json_extract(b.value,'$.type'),
                    'id',coalesce(json_extract(b.value,'$.tool_use_id'),json_extract(b.value,'$.id')),
                    'name',json_extract(b.value,'$.name')))
               FROM json_each(e.data,'$.native.message.content') b
               WHERE b.type='object' AND json_extract(b.value,'$.type') IN ('tool_use','tool_result'))
          END AS blocks
        FROM json_each(?) ids JOIN core_partner_events e ON e.run_id=ids.value
        WHERE e.at<? AND json_valid(e.data) AND (
          json_extract(e.data,'$.kind')='native_turn_bound'
          OR (json_extract(e.data,'$.kind')='model_usage' AND json_extract(e.data,'$.request_id') IS NOT NULL
            AND coalesce(json_extract(e.data,'$.protocol'),'') NOT IN ('search','models','fetch')
            AND NOT (coalesce(json_extract(e.data,'$.protocol'),'')='generate_content'
                  AND json_extract(data,'$.operation') IS NULL AND json_extract(data,'$.response_id') IS NULL
                  AND json_extract(data,'$.actual_model') IS NULL AND json_extract(data,'$.usage') IS NULL)
            AND coalesce(json_extract(e.data,'$.operation'),'')!='countTokens' AND coalesce(json_extract(e.data,'$.credit_free'),0)=0)
          OR (json_extract(e.data,'$.kind')='native_event' AND (
            json_extract(e.data,'$.native.method') IN ('item/started','item/completed','turn/completed')
            OR json_extract(e.data,'$.native.params.event.type') IN ('tool/call','tool/result','assistant/message','turn/end')
            OR json_extract(e.data,'$.native.params.update.sessionUpdate') IN ('tool_call','tool_call_update','agent_message_chunk')
            OR json_extract(e.data,'$.native.params.type') IN ('tool.updated','turn.completed')
            OR json_extract(e.data,'$.native.type') IN ('assistant','user','result'))))
        ORDER BY e.seq
    """, (json.dumps(list(runs)),end)):
        run = runs[row['run_id']]
        if row['partner'] and row['partner'] != run.get('partner_id') or row['owner'] and row['owner'] != row['run_id']:
            continue
        if row['session'] and row['native_session'] and row['session'] != row['native_session']:
            continue
        yield row


def _run_selection(runs, sources, brands, vendor, start):
    for run in runs:
        if run.get('updated') and run['updated'] < start and run.get('state') == 'COMPLETED':
            continue
        snapshot = run.get('connection_snapshot') or {}
        api = snapshot.get('route') == 'api'
        issuer = (snapshot.get('api_provider') or snapshot.get('driver_provider') or run.get('api_provider')) if api else None
        brand = issuer if api else brands.get(run.get('partner_id')) if snapshot.get('route') == 'account' else None
        owner = dict(api_provider=issuer or ('unknown' if api else None),
                     api_key_id=receipt_key(issuer, None, run.get('secret_version')) if api else None)
        if vendor in ('all',brand if brand in sources.providers else 'unknown') and sources.include(owner):
            yield run['id'], run


_CODEX_TOOLS = {'commandExecution','fileChange','mcpToolCall','webSearch','collabAgentToolCall',
                'dynamicToolCall','imageView','imageGeneration','exec_command','read_file','write_file','edit_file'}


def _tool_name(value):
    # A title may contain command arguments or file names. Only accept a tool identifier.
    return value if isinstance(value,str) and re.fullmatch(r'[\w.:-]{1,100}',value) else '名称未记录'


def _native(db, runs, start, end, observe):
    tools, replies, turns, terminal = {}, {}, {}, {}
    gateway, unresolved = set(), defaultdict(set)

    def tool(row, ident, name, state):
        run = row['run_id']
        if not isinstance(ident,str) or not ident:
            unresolved[run].add(row['at'])
            return
        key = (run,ident)
        if key not in tools:
            tools[key] = [row['at'],None,'pending']
        item = tools[key]
        if name and not item[1]:
            item[1] = _tool_name(name)
        if state in ('declined','cancelled','canceled','denied','rejected'):
            item[2] = 'discard'
        elif item[2] != 'discard' and state in ('started','running','in_progress','completed','result','failed'):
            item[2] = 'observed'

    for e in _events(db, runs, end):
        run = e['run_id']
        if e['kind']=='model_usage':
            # A native stream and its API gateway represent the same model requests.
            gateway.add(run)
            continue
        if e['kind']=='native_turn_bound':
            turns[run] = e['turn']
            continue
        if e['turn'] and turns.get(run) and turns[run] != e['turn']:
            continue
        method, typ, action, state = e['method'], e['typ'], e['action'], e['status']
        if ((method=='turn/completed' or action=='turn/end') and state=='completed'
                or action=='turn.completed' or typ=='result' and state=='success'):
            terminal[run] = e['at']
        if e['message'] and isinstance(e['meter'],str) and e['meter'].startswith('{') and (
                typ=='assistant' or action in ('assistant/message','agent_message_chunk')):
            meter=json.loads(e['meter'])
            # A response can identify the request even if omitted cache fields
            # prevent us from establishing the total number of billed tokens.
            if any(count(meter.get(k)) is not None for k in ('input_tokens','output_tokens','total_tokens',
                     'inputTokens','outputTokens','totalTokens','prompt_tokens','completion_tokens',
                     'promptTokenCount','candidatesTokenCount','totalTokenCount')):
                replies.setdefault((run,e['message']),(e['at'],e['model']))
        if method in ('item/started','item/completed') and e['item'] in _CODEX_TOOLS:
            tool(e,e['call_id'],e['tool'] or e['item'],state or method.split('/')[1])
        elif action in ('tool/call','tool/result'):
            tool(e,e['call_id'],e['tool'],'pending' if action=='tool/call' else 'result')
        elif action in ('tool_call','tool_call_update','tool.updated'):
            tool(e,e['call_id'],e['tool'],state)
        for block in json.loads(e['blocks'] or '[]'):
            tool(e,block['id'],block['name'],'pending' if block['type']=='tool_use' else 'result')

    confirmed, measured, transport = set(), set(), set()
    for (run,_),(at,model) in replies.items():
        if run not in gateway and at >= start:
            owner = runs[run]
            resolved = model or owner.get('resolved_model') or owner['connection_snapshot'].get('model')
            observe(owner['partner_id'],'requests',at,resolved or '型号未记录')
            confirmed.add(run)
    for (run,_),(at,name,state) in tools.items():
        if state=='pending':
            unresolved[run].add(at)
        if at>=start and state=='observed':
            observe(runs[run]['partner_id'],'tools',at,name or '名称未记录')
            if name and name.lower().replace('_','') in ('websearch','search','webfetch','fetch'):
                transport.add((run,name.lower().replace('_','').removeprefix('web')))
            measured.add(run)
    for run,at in terminal.items():
        if run not in measured and run not in unresolved and at>=start:
            observe(runs[run]['partner_id'],'tools',at,'')
            measured.add(run)
    for run, times in unresolved.items():
        for at in times:
            if at >= start:
                observe(runs[run]['partner_id'],'tools',at,None)
    return confirmed,measured,transport


def _legacy_tools(db, rows, start, end, observe):
    if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tool_calls'").fetchone():
        return
    owners = defaultdict(set)
    for row in rows:
        if row.get('attempt_id') and not row.get('run_id'):
            owners[row['attempt_id']].add(row.get('partner_id'))
    attempts = {key:next(iter(value)) for key,value in owners.items() if len(value)==1}
    if not attempts:
        return
    for row in db.execute("""
       SELECT t.id,t.attempt_id,min(e.at) AS at,coalesce(json_extract(e.payload,'$.name'),
             json_extract(e.payload,'$.item.name'),json_extract(e.payload,'$.item.tool'),json_extract(e.payload,'$.item.type')) AS name
       FROM tool_calls t JOIN events e ON e.attempt_id=t.attempt_id AND json_extract(e.payload,'$.call_id')=t.id
       WHERE e.kind IN ('native_tool_started','tool_started') AND t.state IN ('COMPLETED','FAILED')
          AND t.attempt_id IN (SELECT value FROM json_each(?))
       GROUP BY t.id HAVING min(e.at)>=? AND min(e.at)<?
    """, (json.dumps(list(attempts)),start,end)):
        observe(attempts[row['attempt_id']],'tools',row['at'],_tool_name(row['name']))


def trends(db, runs, rows, sources, brands, vendor, start, end, partners):
    """The issuer limits eligible records, then each execution belongs to its actual partner."""
    data = defaultdict(lambda: {'requests':Series(),'tools':Series()})

    def observe(partner, category, at, item):
        for identity in ('all',partner or 'unknown'):
            data[identity][category].observe(at,item)

    scoped = dict(_run_selection(runs,sources,brands,vendor,start))
    confirmed, measured, transport = _native(db,scoped,start,end,observe)
    _legacy_tools(db,rows,start,end,observe)
    for row in rows:
        partner, run, at = row.get('partner_id'),row.get('run_id'),row['at']
        protocol=row.get('transport')
        if protocol=='metadata':
            continue
        if protocol in ('search','fetch'):
            if (run,protocol) not in transport:
                observe(partner,'tools',at,'联网搜索' if protocol=='search' else '网页读取')
            continue
        if row['source']=='search':
            observe(partner,'tools',at,'联网搜索' if row['status']=='COMPLETED' else None)
            continue
        if row['verified']:
            observe(partner,'requests',at,row['model'])
        elif run not in confirmed:
            observe(partner,'requests',at,None)
        if run and run not in measured:
            observe(partner,'tools',at,None)
    names = {p['id']:p['name'] for p in partners}
    names['all'] = '全部伙伴'
    return [dict(id=key,name=names.get(key,'历史伙伴'),requests=data[key]['requests'].view(),tools=data[key]['tools'].view())
            for key in dict.fromkeys(['all',*names,*data]) if key=='all' or key in data]
