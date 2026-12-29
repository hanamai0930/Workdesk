"""Bound the scope of a suggested action using the current user's own words."""
import re

from .cooperation_followup_members import ALIASES

CHAT = re.compile(r'(?:另开|新开|新建|创建|开设|建|(?<!打)开|拉).{0,36}?(?:聊天|对话|群聊|私聊|新聊|个群|空聊)')
GROUP = re.compile(r'群聊|(?:建|开|拉)(?:一?个)?(?:新)?群|全员群')
NO_SEND = re.compile(r'(?:不(?!变)[要必用需]?|别|勿|禁止|无需|等我.{0,5}再).{0,6}?(?:发(?!布)|投递|派发|提交|交给|开工|启动|开始)|'
                     r'(?:只(?:要|需)?|仅)(?:选好|预选|(?:创建|新建|建|新开|开)(?:一?个)?(?:新的?)?空)|我自己.{0,4}(?:聊|发)')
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
    # The partner supplies the optional first turn. Check the authority to
    # deliver it, without classifying what the new conversation should answer.
    if not args.get('content'):
        return
    if NO_SEND.search(prompt):
        raise ValueError('本轮要求暂不发送，未创建聊天或发送消息。')
    if not (CHAT.search(prompt) or CONTINUE.search(prompt)):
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
