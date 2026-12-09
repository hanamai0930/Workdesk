"""A partner-authored question with options, kept with the original reply."""
import json
import re


CHOICE_SUFFIX = re.compile(r'\n```workdesk-choice\s*\n([^`]+)\n```\s*$')
PROMPT = ('\n只有下一步确实取决于用户判断时，才在回复末尾加一个 workdesk-choice 围栏代码块。'
          '内容为 JSON 对象：{"question":"具体决定","options":[{"label":"选项名","detail":"下一步或取舍"},'
          '{"label":"另一个选项","detail":"下一步或取舍"}]}。给两个或三个真实可选项。界面会提供自行填写。'
          '只给出问题和选项；实际审批仍使用工作端的原生审批。能按当前要求、约定或依赖推进时直接继续。')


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
            not isinstance(options, list) or not 2 <= len(options) <= 3):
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
