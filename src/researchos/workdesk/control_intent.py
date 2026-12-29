"""Bound the scope of a suggested action using the current user's own words."""
import re

from .cooperation_followup_members import ALIASES

CHAT = re.compile(r'(?:另开|新开|新建|创建|开设|建|(?<!打)开|拉).{0,36}?(?:聊天|对话|群聊|私聊|新聊|个群|空聊)')
GROUP = re.compile(r'群聊|(?:建|开|拉)(?:一?个)?(?:新)?群|全员群')
MESSAGE_BODY = re.compile(r'[，,、\s]*(?:内容|首条消息|第一条消息)\s*(?:是|为|[：:])')
SEND = re.compile(r'内容(?:就|大概)?(?:是|为|[：:])|首条|第一[句条]|发(?:给|送|一[句条]|个|过去|到|消息|[：:]|\s|$)|'
                   r'让.{0,26}?(?:来做|处理|写|做|创作|回|说|画|答|分析|翻译|整理|总结|起草|检查|生成|看|出|帮)|'
                   r'(?:问问|问一下|问他|问她|问它|给.{1,20}发|[跟对和].{1,16}说|交给.{1,20}做)', re.I)
NO_SEND = re.compile(r'(?:不[要必用需]?|别|勿|禁止|无需|等我.{0,5}再).{0,6}?(?:发(?!布)|投递|派发|提交|交给|开工|启动|开始)|只(?:要|需)?(?:选好|预选|创建空|建空|开空)|我自己.{0,4}(?:聊|发)')
NO_WORK = re.compile(r'先别做|只讨论|先不做|别动手|只存草稿|(?:不[要必用需]?|别|禁止).{0,4}(?:开工|执行|启动|安排工作|转到工作)')
HYPOTHETICAL = re.compile(r'仅举例|举个例子|假如|假设|仅供讨论|例如[：:]|示例[：:]|引用[：:]')
CONTINUE = re.compile(r'续接|接手|交接|继续(?:做|处理|完成)|新(?:聊天|对话).{0,8}(?:处理|做|查|核对|接着)')
QUOTE = re.compile(r'(?ms)^\s*>[^\n]*|```.*?(?:```|\Z)|「[^」]*」|“[^”]*”|"[^"\n]*"')
NEGATED = re.compile(r'(?:不要|不用|不必|别|暂不|先不|禁止).{0,5}(?:开|建)|仅举例|假如|假设|举个例子|仅供讨论|怎么(?:新建|开)|如何(?:新建|开)')


def own(text):
    return QUOTE.sub(' ',text)


def validate_chat(args, text, partner):
    prompt = own(text)
    if NEGATED.search(prompt):
        raise ValueError('本轮未授权新建，未执行。')
    # A request in the source room is not a missing first message. Only protect
    # an explicitly supplied message body against being silently discarded.
    creation = CHAT.search(prompt)
    if not args.get('content'):
        if creation and MESSAGE_BODY.match(prompt,creation.end()) and not NO_SEND.search(prompt):
            raise ValueError('提议缺少指定的首条正文，未创建聊天或发送消息。')
        return
    if NO_SEND.search(prompt):
        raise ValueError('本轮要求暂不发送，未创建聊天或发送消息。')
    if not CONTINUE.search(prompt) and (not creation or
            (re.search('空聊|空白|先放|自己聊',prompt) and not SEND.search(prompt))):
        raise ValueError('没有核实要在新聊天发送的委托，未转发。')
    if bool(GROUP.search(prompt)) != (args.get('change')=='群聊'):
        raise ValueError('提议的私聊或群聊范围与原话不符，未发送。')
    # Never let a proposal silently choose a different recipient.
    name = args.get('partner',partner).lstrip('@＠').casefold()
    aliases = {**ALIASES, 'codex':(*ALIASES['codex'],'chatgpt','openai')}
    provider = next((key for key, values in aliases.items() if name in values),name)
    targets = {key for key, names in aliases.items() if any(alias in prompt.casefold() for alias in names)}
    if (targets and provider not in targets) or (provider != partner and provider not in targets):
        raise ValueError('请核对本轮点名的接收伙伴，未发送。')


def explicit_import(prompt):
    return bool(re.search(r'(?:导入|添加|装入|安装到).{0,60}(?:本库|共享库|Workdesk\s*库)|(?:本库|共享库).{0,30}(?:导入|添加|装入|安装)',prompt,re.I)
                and not re.search(r'(?:不[要必用需]?|别|禁止|勿|先不|如何|怎么).{0,6}(?:装|导入|添加)|只(?:查|问|看)',prompt))
