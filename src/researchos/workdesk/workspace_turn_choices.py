"""A partner-authored question with options, kept with the original reply."""
import json
import re


CHOICE_SUFFIX = re.compile(r'(?:^|\n)\x60\x60\x60workdesk-choice\s*\n([^\x60]+)\n\x60\x60\x60\s*$')
PROMPT = ('\n可选的交互式选择题格式为回复末尾的 workdesk-choice 代码块。'
          'JSON 示例 {"question":"问题","options":[{"label":"选项","detail":"说明"}]}。'
          '用户也可自行填写。选择题不代替工作端审批。')


def split_answer(answer):
    match = CHOICE_SUFFIX.search(answer.rstrip())
    if not match or len(match[1]) > 2400:
        return answer, None
    try:
        value = json.loads(match[1])
    except ValueError:
        return answer, None
    if not isinstance(value, dict) or set(value) != {'question', 'options'}:
        return answer, None
    question, options = value['question'], value['options']
    if (not isinstance(question, str) or not 1 <= len(question.strip()) <= 250 or
            not isinstance(options, list) or not options):
        return answer, None
    result = []
    for entry in options:
        if (not isinstance(entry, dict) or set(entry) != {'label', 'detail'} or
                any(not isinstance(entry[key], str) or not 1 <= len(entry[key].strip()) <= limit
                    for key, limit in (('label', 80), ('detail', 250)))):
            return answer, None
        result.append({key: text.strip() for key, text in entry.items()})
    if len({entry['label'] for entry in result}) != len(result):
        return answer, None
    return answer[:match.start()].rstrip() or question.strip(), {'question': question.strip(), 'options': result}


def resolve(room, value):
    """Resolve visible choices to their saved text and exact original partner."""
    if not isinstance(value, dict) or set(value) not in ({'id', 'option'}, {'id', 'text'}):
        raise ValueError('请选择一个选项或填写自己的决定。')
    reply = next((row for row in room['messages'] if row['id'] == value['id'] and row['role'] == 'assistant'), None)
    if not reply or not reply.get('choice') or reply['choice'].get('answer_id'):
        raise ValueError('该选择已处理或不可用，请刷新聊天。')
    choice = reply['choice']
    if 'option' in value:
        index = value['option']
        if type(index) is not int or not 0 <= index < len(choice['options']):
            raise ValueError('所选选项已变化，请重新查看。')
        option = choice['options'][index]
        answer = option['label'] + '。' + option['detail']
    else:
        from .contracts import bounded_text
        answer = bounded_text(value['text'], '你的决定', 2000)
    return reply, answer
