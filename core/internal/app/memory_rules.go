package app

import (
	"encoding/json"
	"regexp"
	"strings"
	"unicode/utf8"
)

var (
	settledRule   = regexp.MustCompile(`^(?:那就|就|我们就|那我们就|那)?(?:这么定了|这样定了|说定了|定下来了|定好了|定了|这么说定了)[，,：:]\s*(.+)$`)
	numericChange = regexp.MustCompile(`(?:从|由)\s*[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?\s*(?:[a-zA-Zμ%°]+)?\s*(改为|改成|调整为|修订为|更新为|更改为|修改为)`)
	namedSetting  = regexp.MustCompile(`^([^，,；;：:。！？?!\n]{1,48}?)(?:重新设为|设置为|设定为|确定为|调整为|更改为|修改为|修订为|更新为|改为|改成|设为|定为|取值为|=|＝)\s*([^，,；;。！？?!\n]{1,64})$`)
	retireClause  = regexp.MustCompile(`[，,；;]\s*(?:上一版|旧版|原版|之前的|原来的|旧值|原值|旧设置|上一个)(?:参数|设置|数值|约定|规定|方案)?(?:全部|一律)?(?:作废|失效|不再使用|不再生效)$`)
)

func memoryIsInstruction(text string) bool {
	return memoryContains(text, "以后", "默认采用", "默认使用", "默认用", "之后都", "后面都", "统一使用", "统一采用", "不要再", "今后", "始终", "长期", "必须遵守")
}

// Only a single unconditional, named assignment has an unambiguous subject
// for replacement. Keep qualifiers such as frequency band and specimen in
// the name. Reject bare scope labels, proposals and multi-part instructions.
func memorySettingName(body string) string {
	text := strings.TrimRight(strings.TrimSpace(body), "。！!")
	if !memorySentenceIsFactual(text, false) || memoryContains(text, "请把", "请将", "帮我", "先把", "先将", "判定为", "鉴定为", "尚未决定", "未决定", "别把", "不把", "建议", "考虑", "不要", "别改", "不改", "不再改", "尚未", "未确定", "暂时", "仅当", "除非", "可以", "拟将", "计划", "不应", "不宜", "并非") {
		return ""
	}
	text = retireClause.ReplaceAllString(text, "")
	match := namedSetting.FindStringSubmatch(text)
	if len(match) == 0 || strings.TrimSpace(match[2]) == "" || memoryContains(match[2], "例外", "除外", "仅限", "仅在", "只在", "时使用", "时生效", "如果", "=", "＝") {
		return ""
	}
	name := strings.TrimSpace(match[1])
	for _, prefix := range []string{"本项目", "这个项目", "当前项目", "本对话", "当前会话", "本轮", "所有项目", "跨项目", "以后", "今后", "决定", "将", "把"} {
		if strings.HasPrefix(name, prefix) {
			name = strings.TrimSpace(strings.TrimPrefix(name, prefix))
			name = strings.TrimSpace(strings.TrimPrefix(name, "的"))
		}
	}
	switch name {
	case "", "它", "这", "这个", "那个", "这里", "上次", "原来", "我们", "我", "参数", "设置", "项目", "方案", "默认", "现", "现在", "值":
		return ""
	}
	return name
}

// "由 8 ms 调整为 4 ms" describes one current value. Preserve the
// complete sentence in the source and keep the old value out of a brief.
func memoryCurrentSetting(text string) string {
	if !numericChange.MatchString(text) || memorySettingName(text) == "" {
		return text
	}
	return numericChange.ReplaceAllString(text, "$1")
}

// Capture a short, connected statement as a whole. Do not bind another
// action or another person's observation to a personal preference.
func memoryRule(text string) (memoryProposition, bool) {
	var p memoryProposition
	if utf8.RuneCountInString(text) > 130 {
		return p, false
	}
	// Bare equations, measured values and log rows do not express a
	// decision. A trailing condition belongs to the decision; retaining
	// it also prevents replacing a different, unconditional setting.
	first, rest, ok := strings.Cut(strings.ReplaceAll(text, ",", "，"), "，")
	if memoryContains(first, "定为", "设为", "设置为", "调整为", "改为", "改成", "更改为", "修改为", "修订为", "更新为") {
		if name := memorySettingName(memoryCurrentSetting(first)); name != "" {
			p.Subject, p.Decisions = name, []string{memoryCurrentSetting(text)}
			return p, true
		}
	}
	if match := settledRule.FindStringSubmatch(text); len(match) > 0 && !memoryContains(text, "建议", "考虑", "再讨论", "再决定") {
		detail := strings.TrimSpace(match[1])
		p.Subject = memorySubject(detail, "")
		if p.Subject == "" {
			p.Subject = memoryRuleTitle(detail)
		}
		p.Decisions = []string{detail}
		return p, true
	}
	if !ok || rest == "" || memoryFutureCondition(first) || memoryContains(text, "暂缓", "暂停", "恢复", "决定", "放弃", "缺少", "安装", "下一步") {
		return p, false
	}
	p.Subject = memorySubject(first, "")
	switch {
	case memoryFirstPersonPreference.MatchString(first):
		if memoryIsInstruction(rest) || memoryFirstPersonPreference.MatchString(rest) ||
			memoryContains(rest, "项目", "本轮", "会话", "我还", "请帮", "帮我", "接下来", "顺便", "然后帮") {
			return p, false
		}
		p.Preferences = []string{text}
	case memoryIsInstruction(first):
		if memoryFirstPersonPreference.MatchString(rest) {
			return p, false
		}
		p.Instructions = []string{text}
	default:
		return p, false
	}
	if p.Subject == "" {
		p.Subject = "协作约定"
	}
	return p, true
}

// Scope is part of the identity. An exact setting can be corrected across
// rooms in the same project. A hand-edited note is never implicitly replaced.
func memorySettingKey(row memoryRecord) string {
	if len(row.Sources) != 1 || row.Sources[0].Role != "user" || row.Sources[0].At <= 0 || row.AutoKey == "" || row.Revision > 1 {
		return ""
	}
	var statement string
	switch {
	case row.Formation == "explicit" && row.RecordType == "user_instruction":
		statement = row.Body
	case row.Formation == "automatic" && row.RecordType == "historical_fact":
		content, _, _ := strings.Cut(row.Body, "\n来源：")
		if !strings.HasPrefix(content, "决定：") || strings.Contains(content, "\n") {
			return ""
		}
		statement = strings.TrimPrefix(content, "决定：")
	default:
		return ""
	}
	name := memorySettingName(memoryCurrentSetting(statement))
	if name == "" {
		return ""
	}
	return "memory-setting/1:" + memoryHash([]string{row.Project, memoryRoomBoundary(row), name})
}

func memoryRuleTitle(text string) string {
	if _, tail, ok := strings.Cut(text, "决定"); ok && tail != "" {
		text = tail
	}
	name := []rune(strings.TrimSpace(text))
	if len(name) > 22 {
		return string(name[:22]) + "…"
	}
	return string(name)
}

// Old releases stored explicit settings under a message ID. Apply the same
// chronology on read, without editing old records, even for frozen references.
// Equal or unknown source times never settle a conflict.
func memoryTimeline(raw [][]any) ([]memoryRecord, map[string]bool) {
	parsed := make([]memoryRecord, 0, len(raw))
	replaced := map[string]bool{}
	latest := map[string]float64{}
	settings := map[string]string{}
	for _, data := range raw {
		var row memoryRecord
		if json.Unmarshal([]byte(str(data[0])), &row) != nil {
			continue
		}
		parsed = append(parsed, row)
		if row.Supersedes != "" {
			replaced[row.Supersedes] = true
		}
		if key := memorySettingKey(row); key != "" {
			settings[row.ID] = key
			latest[key] = max(latest[key], semanticSourceTime(row))
		}
	}
	for _, row := range parsed {
		if key := settings[row.ID]; key != "" && semanticSourceTime(row) < latest[key] {
			replaced[row.ID] = true
		}
	}
	return parsed, replaced
}
