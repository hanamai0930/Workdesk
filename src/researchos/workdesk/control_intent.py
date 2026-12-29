"""Bound the scope of a suggested action using the current user's own words."""
import re

from .cooperation_followup_members import ALIASES

CHAT = re.compile(r'(?:另开|新开|新建|创建|开设|建|(?<!打)开|拉).{0,36}?(?:聊天|对话|群聊|私聊|新聊|个群|空聊)')
GROUP = re.compile(r'群聊|(?:建|开|拉)(?:一?个)?(?:新)?群|全员群')
FIRST = re.compile(r'内容(?:就|大概)?(?:是|为|[：:])|首条|第一[句条]|发(?:给|送|一[句条]|个|过去|到|消息|[：:]|\s|$)|'
                   r'让.{0,26}?(?:来做|处理|写|做|创作|回|说|画|答|分析|翻译|整理|总结|起草|检查|生成|看|出|帮)|'
                   r'(?:问问|问一下|问他|问她|问它|给.{1,20}发|[跟对和].{1,16}说|交给.{1,20}做|帮我(?:写|做|创作|画|起草|整理|生成|翻译|总结))', re.I)
EMPTY = re.compile(r'空(?:白)?(?:的)?(?:聊|对话|群|私聊)|(?:先|暂时)?(?:不[要必用需]?|别|勿|禁止|无需|不用再).{0,8}?(?:发|说话|派发|提交|交给|开始)|只(?:要|需)?(?:选|建|开|创建|新建|预选)|等我.{0,6}再发')
SKILL = re.compile(r'技能|skills?(?![a-z])', re.I)
INSTALL = re.compile(r'(?<![卸已封包])装|导入|添加|(?<![a-z])install(?![a-z])',re.I)
NO_INSTALL = re.compile(r'(?:不[用要必需]?|别|勿|禁止|无需|先不|暂缓).{0,6}(?:装|添加|导入)|卸载|移除|删除|只(?:查|看|问|核对)|怎么装|如何装|装过|装了没|装没装|有没有装|是否.{0,4}装|uninstall',re.I)
REPO = re.compile(r'(?<![\w./@])https://github\.com/([a-z0-9][a-z0-9-]{0,38})/([a-z0-9_.-]{1,100}?)(?:\.git)?/?(?=$|[\s，。！？、；,！)\]」”>])',re.I)
QUOTE = re.compile(r'(?ms)^\s*>[^\n]*|```.*?(?:```|\Z)|「[^」]*」|“[^”]*”|"[^"\n]*"')
NEGATED = re.compile(r'(?:不要|不用|不必|别|暂不|先不|禁止).{0,5}(?:开|建)|仅举例|假如|假设|举个例子|仅供讨论|怎么(?:新建|开)|如何(?:新建|开)')


def own(text):
    return QUOTE.sub(' ',text)


def wants_message(text):
    prompt = own(text)
    return bool(CHAT.search(prompt) and FIRST.search(prompt) and not (EMPTY.search(prompt) or NEGATED.search(prompt)))


def validate_chat(args, text, partner):
    prompt = own(text)
    if args.get('content'):
        if not wants_message(text):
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
    elif wants_message(text):
        raise ValueError('提议缺少首条正文，未创建空聊天或发送消息。')


def repository(text):
    matches = REPO.findall(text)
    if len(matches)==1 and matches[0][1] not in ('.','..'):
        return '/'.join(matches[0])


def install_request(text):
    prompt = own(text)
    return bool(SKILL.search(prompt) and INSTALL.search(prompt) and not NO_INSTALL.search(prompt)
                and not re.search(r'已(?:经)?安装|安装记录|安装过|安装了|怎么|如何|为什么|是否|如果|可以装吗|[？?]',prompt))


def normalize_component(action, args, text):
    if action not in ('extension_install','extension_status') or not SKILL.search(text):
        return args
    if action=='extension_install' and NO_INSTALL.search(own(text)):
        raise ValueError('本轮没有要求导入技能，未安装。')
    repo = repository(text)
    if not repo:
        return args
    name = repo.partition('/')[2]
    target = args.get('target','')
    if target and target.casefold() not in (name.casefold(),repo.casefold(),'skill','技能','这个skill','这个技能') and repository(target)!=repo:
        if action=='extension_status':
            return args
        raise ValueError('提议的技能名与所给仓库不符，未安装。')
    if action=='extension_install':
        return {**args,'target':name,'change':'技能'}
    return {**args,'target':name}
