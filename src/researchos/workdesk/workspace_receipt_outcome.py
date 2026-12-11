"""Extract short public result statements for delivery receipts, preserving the partner's wording."""
import re


_FENCE = re.compile(r"^\s*(?:>\s*)?(`{3,}|~{3,})")
_LIST = re.compile(r"^(?:[-*+] |\d+[.)] )")
_BULLET_TITLE = re.compile(r"^[-*+] \*\*(.{2,45}?[。.!！])\*\*")
_PLAN = re.compile(r"^(?:(?:我(?:们)?|接下来|下一步|后续)(?:会|将|先|打算|准备)|计划|稍后|如需|如果|请|先核对|(?:I|we)(?:'ll| will| plan to)\b)", re.I)
_LIMIT = re.compile(r"未(?:完成|通过|覆盖|验证|检测|解决)|尚未|仍(?:低|高|有|缺|需|会|然)|失败|无法|仅(?:支持|限于)|限于|不适用|not (?:tested|verified|supported)|\bfailed\b", re.I)
_RESULT = re.compile(r"已|完成|实现|支持|交付|修复|新增|修正|更新|写入|生成|输出|拒绝|防止|保留|仅限|读取|\b(?:implemented|added|fixed|updated|delivered)\b", re.I)
_CHECK = re.compile(r"实测|自测|通过|逐字节|相对误差|最大.*残差|\b(?:passed|verified|error was)\b", re.I)
# Code can also appear as unfenced console output, quoted commands, or HTML.
_CODE = re.compile(
    r"^(?:#|//|/\*|\* |\*/|[{}]|[&>$]|[.]{1,2}[/\\]|[A-Z]:[/\\]|/(?:usr|bin)/|\\\(|"
    r"(?:sudo|git|go|npm|npx|node|rm|cp|mv|cd|curl|wget|echo|make|dotnet|rustc|python\d*|pip\d*|cargo|cmake|bash|pwsh|g\+\+|zig)\s|"
    r"(?:import|from|def|class|struct|return|if|for|while|include|using|const|let|var|void|int|double|float|bool|auto|"
    r"async|function|raise|print|printf|select|insert|create)\b)|"
    r"^[\w.\[\]\x27\"-]+\s*=(?!=)|[{};]|</?[a-zA-Z][^>]*>|(?:\w|[)\]])\s*(?:=>|::|:=)|\b\w+(?:\.\w+)*\([^()]*\)|"
    r"(?:^|\s)[\w./\\-]+\s+(?:--[\w-]+|-[A-Za-z](?:\s|$))|\s=\s", re.I)
_RELATIVE = re.compile(r"仍(?:偏|低|高|少|多)|较(?:高|低)|still (?:lower|higher)|(?:above|below) by", re.I)
_REFERENCE = re.compile(r"参考|对照|相比|基准|参照|解析值|预测值|baseline|reference", re.I)
_LINK = re.compile(r"\[([^\]\n]+)\]\([^()\n]*\)")
_SENTENCE = re.compile(r"(?<=[。！？])|(?<=[.!?])\s+(?=[A-Z])")


def outcome(answer, *, has_files):
    """Use complete sentences, with space reserved for a check and a material limitation."""
    sentences = []
    seen = set()
    titles = []
    fence = ''
    comment_end = ''
    relative_context = {}
    for raw in answer.splitlines():
        line = raw.strip()
        if comment_end:
            if comment_end in line:
                comment_end = ''
            continue
        if not fence and line.startswith(('/*', '<!--')):
            comment_end = '*/' if line.startswith('/*') else '-->'
            if comment_end in line:
                comment_end = ''
            continue
        marker = _FENCE.match(line)
        if marker:
            token = marker[1]
            if not fence:
                fence = token
            elif token.startswith(fence):
                fence = ''
            continue
        if fence or raw.startswith(('    ', '\t')) or not line or line.startswith(('#', '>', '|')):
            continue
        if _CODE.match(_LIST.sub('', line)):
            continue
        title = _BULLET_TITLE.match(line)
        if title and _RESULT.search(title[1]) and not _CODE.search(title[1]):
            titles.append(title[1])
        line = _LINK.sub(r'\1', _LIST.sub('', line)).replace('**', '').replace('`', '')
        previous = ''
        for segment in _SENTENCE.split(line):
            sentence = segment.strip()
            if (not sentence or len(sentence) > 200 or _PLAN.search(sentence) or _CODE.search(sentence)
                    or sentence.endswith(('：', ':', '如下。')) or sentence in seen):
                continue
            if not re.search(r"[\u3400-\u9fff]|[a-z]{2,}\s+[a-z]{2,}", sentence, re.I):
                continue
            if (_RELATIVE.search(sentence) and not _REFERENCE.search(sentence)
                    and _REFERENCE.search(previous) and len(previous) + len(sentence) <= 230):
                relative_context[sentence] = previous + sentence
            previous = sentence
            seen.add(sentence)
            sentences.append(sentence)
    if not sentences:
        return []

    def strongest(candidates, quality):
        return max(candidates, key=quality, default=None)

    # Lists of specific fixes often provide a better description than "delivered file.cpp".
    fixes = ''.join(titles[:4]) if len(titles) >= 2 and sum(map(len,titles[:4])) <= 140 else None
    checks = [s for s in sentences if _CHECK.search(s) and not _LIMIT.search(s)]
    limitations = [s for s in sentences if _LIMIT.search(s)]
    main = fixes or strongest([s for s in sentences if _RESULT.search(s) and s not in checks and s not in limitations],
                              lambda s: (bool(re.search(r'实现|支持|修复|新增|写入|生成|implemented|fixed',s,re.I)),len(s)>14))
    check = strongest(checks,lambda s:(bool(re.search(r'\d',s)),bool(re.search(r'相对误差|逐字节|残差',s))))
    limit = strongest(limitations,lambda s:(bool(re.search(r'\d',s)),bool(re.search(r'未验证|failed|失败',s,re.I))))
    picks = list(dict.fromkeys(relative_context.get(s, s) for s in (main, check, limit) if s))
    if not picks and not has_files:
        # A short text answer can itself be the deliverable.
        picks = sentences[:1]
    return picks
