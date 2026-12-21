package app

import (
	"encoding/json"
	"regexp"
	"sort"
	"strings"
	"time"

	"workdesk/core/internal/storage"
)

const localMemorySemantics = "local-source-clauses/4"

// This parser extracts bounded propositions and their causal/temporal links
// from saved local text. It neither calls a model nor treats suggestions,
// questions, quoted text or an assistant's claims as user instructions.
type memoryProposition struct {
	Subject      string
	State        string
	Availability string
	Reasons      []string
	Reopen       []string
	Next         []string
	Decisions    []string
	Preferences  []string
	Instructions []string
	Attempts     []string
	Progress     []string
	Description  string
	Details      []string
}

var memoryEntity = regexp.MustCompile(`[A-Za-z][A-Za-z0-9_.+-]{1,50}`)
var memoryCause = regexp.MustCompile(`^(?:因为|由于|原因是|原因在于|考虑到|为了|因)[：:]?(.+)$`)
var memoryMissingObject = regexp.MustCompile(`(?:没有|缺少|缺失|缺乏)\s*(?:可用的)?(?:[A-Za-z][A-Za-z0-9_.+-]*|软件|工具|环境|依赖|权限|设备|数据|网络)`)
var memoryFirstPersonPreference = regexp.MustCompile(`(?:^|，|,)我(?:更)?(?:喜欢|偏好|习惯|倾向)(.+)`)
var memorySubjectBeforePredicate = regexp.MustCompile(`^([^，,。；;：:]{1,24}?)(?:目前|现在|已经|已安装|未安装|没有安装|缺少|暂缓|暂停|放弃|决定|恢复)`)

func memoryContains(text string, patterns ...string) bool {
	for _, p := range patterns {
		if strings.Contains(text, p) {
			return true
		}
	}
	return false
}
func memoryUnique(lines []string, limit int) []string {
	result := []string{}
	seen := map[string]bool{}
	for _, line := range lines {
		line = strings.TrimSpace(line)
		if line == "" || seen[line] {
			continue
		}
		seen[line] = true
		result = append(result, line)
		if len(result) >= limit {
			break
		}
	}
	return result
}
func memoryClock(at float64) string {
	if at <= 0 {
		return "时间未记录"
	}
	return time.UnixMilli(int64(at * 1000)).In(time.FixedZone("Asia/Shanghai", 8*3600)).Format("2006-01-02 15:04")
}
func memorySpeaker(ref memorySource) string {
	switch ref.Role {
	case "user":
		return "用户"
	case "assistant":
		if ref.Partner != "" {
			return ref.Partner + "伙伴"
		}
		return "伙伴"
	default:
		return "本机记录"
	}
}
func memorySubject(text, title string) string {
	if memoryFirstPersonPreference.MatchString(text) && memoryEntity.FindString(text) == "" {
		return "表达偏好"
	}
	for _, s := range []string{text, title} {
		for _, entity := range memoryEntity.FindAllString(s, -1) {
			if !strings.EqualFold(entity, "API") && !strings.EqualFold(entity, "the") && !strings.EqualFold(entity, "and") {
				return entity
			}
		}
	}
	for _, subject := range []string{"绘图", "文档", "报告", "公式", "代码", "科研", "测试", "预算", "账号", "设备", "数据", "排版", "回复", "回答"} {
		if strings.Contains(text, subject) {
			return subject
		}
	}
	if matches := memorySubjectBeforePredicate.FindStringSubmatch(text); len(matches) > 1 {
		v := strings.TrimSpace(matches[1])
		if !memoryContains(v, "因为", "由于", "如果", "假设", "我想", "我建议", "本机", "目前", "现在") {
			return v
		}
	}
	return ""
}
func memorySentenceIsFactual(text string, question bool) bool {
	if question || memoryContains(text, "比如说", "我建议", "不妨", "还在讨论", "尚未确认", "我反对", "先讨论", "不记住", "不要记住", "不要保存", "不记录", "不要记录", "这次", "这一次", "此次", "本次任务", "仅本次", "按模板", "按默认", "日志：", "任务回执", "假定", "设想", "尚未决定", "没决定", "我不确定", "暂定", "我想", "暂时考虑", "也可以", "如果", "假如", "假设", "例如", "比如", "据说", "他说", "她说", "引文", "引用", "“", "”", "\"", "是否", "要不要", "可能", "也许", "或许", "似乎") {
		return false
	}
	return true
}
func memoryFutureCondition(text string) bool {
	return memoryContains(text, "后再", "之后再", "换设备", "换台设备", "换电脑", "换机器", "装好后", "安装后", "下次再", "以后再", "完成后", "等到", "待到", "条件满足", "有空再") || (strings.HasPrefix(text, "等") || strings.HasPrefix(text, "待")) && memoryContains(text, "后", "再", "恢复", "继续")
}
func memoryExtractPropositions(ref memorySource) []memoryProposition {
	if ref.Role == "system" {
		return nil
	}
	groups := map[string]*memoryProposition{}
	order := []string{}
	carry := ""
	var described *memoryProposition
	sentence := strings.Builder{}
	process := func(text string, question bool) {
		text = strings.TrimSpace(text)
		if text == "" {
			return
		}
		previous := described
		described = nil
		if !memorySentenceIsFactual(text, question) {
			return
		}
		// A committed rule and its qualifiers form one fact. Splitting every
		// comma loses exceptions and ordering ("先…，再…"). Keep these short
		// statements intact but still split independent facts and causal links.
		if ref.Role == "user" {
			if subject := memorySelfTitle(text); subject != "" {
				// Don't fall through as an instruction via “长期” when a
				// statement was actually a quote, a prompt or a question.
				if !memorySelfStatement(ref, text) {
					return
				}
				key := "description:" + text
				if groups[key] == nil {
					groups[key] = &memoryProposition{Subject: subject, Description: text}
					order = append(order, key)
				}
				described = groups[key]
				carry = ""
				return
			}
			if previous != nil && memorySelfDetail(ref, previous, text) {
				previous.Details = append(previous.Details, text)
				described = previous
				return
			}
			if p, ok := memoryRule(text); ok {
				carry = p.Subject
				key := "rule:" + text
				if groups[key] == nil {
					groups[key] = &p
					order = append(order, key)
				}
				return
			}
		}
		sentenceSubject := memorySubject(text, ref.Title)
		if sentenceSubject == "" || (carry != "" && memoryEntity.FindString(text) == "" && memoryClauseContinuesSubject(text)) {
			sentenceSubject = carry
		}
		clauses := strings.FieldsFunc(text, func(r rune) bool { return r == '，' || r == ',' || r == '；' || r == ';' })
		for i, part := range clauses {
			part = strings.TrimSpace(part)
			if part == "" || len([]rune(part)) > 130 {
				continue
			}
			if cause := memoryCause.FindStringSubmatch(part); len(cause) > 1 && carry != "" {
				if prior := groups[strings.ToLower(carry)]; prior != nil && (len(prior.Decisions) > 0 || prior.State != "" || len(prior.Attempts) > 0 || len(prior.Progress) > 0) {
					prior.Reasons = append(prior.Reasons, strings.TrimSpace(cause[1]))
					continue
				}
			}
			if i > 0 && strings.HasPrefix(part, "先") && !strings.HasPrefix(part, "先不") {
				if prior := groups[strings.ToLower(carry)]; prior != nil && prior.State == "active" {
					prior.Next = append(prior.Next, part)
					continue
				}
			}
			subject := memorySubject(part, "")
			if memoryEntity.FindString(part) == "" && sentenceSubject != "" && memoryClauseContinuesSubject(part) {
				subject = sentenceSubject
			}
			if subject == "" {
				subject = sentenceSubject
			}
			if subject == "" {
				subject = "未指明对象"
			}
			carry = subject
			groupKey := strings.ToLower(subject)
			p := groups[groupKey]
			if p == nil {
				p = &memoryProposition{Subject: subject}
				groups[groupKey] = p
				order = append(order, groupKey)
			}
			future := memoryFutureCondition(part) || strings.HasPrefix(part, "下一步") || strings.HasPrefix(part, "接下来") || strings.HasPrefix(part, "准备")
			if future && memoryContains(part, "再", "恢复", "继续", "重开", "重试", "尝试") {
				p.Reopen = append(p.Reopen, part)
				p.Next = append(p.Next, part)
			}
			missing := memoryContains(part, "未安装", "没有安装", "没安装", "没装", "尚未安装", "缺少", "缺失", "未配置", "没有配置", "权限不足", "缺乏依赖", "不支持", "尚不具备") || memoryMissingObject.MatchString(part)
			available := memoryContains(part, "已安装", "已经安装", "装好了", "安装好了", "已装好", "已配置", "配置好了", "依赖已齐", "权限已开通") && !missing
			if missing {
				p.Availability = "missing"
				p.Reasons = append(p.Reasons, part)
			} else if available {
				p.Availability = "available"
				p.Progress = append(p.Progress, part)
			}
			if cause := memoryCause.FindStringSubmatch(part); len(cause) > 1 {
				p.Reasons = append(p.Reasons, strings.TrimSpace(cause[1]))
			}
			if memoryContains(part, "暂缓", "暂停", "搁置", "先不做", "先不画", "暂不继续", "还没恢复", "尚未恢复") && !memoryContains(part, "不要暂停", "不暂停", "不用暂停", "无需暂停", "没有暂停") {
				p.State = "deferred"
			}
			if memoryContains(part, "放弃", "不再继续", "取消这个", "取消该") && !memoryContains(part, "不要放弃", "没有放弃", "未放弃", "不放弃", "暂不放弃") {
				p.State = "abandoned"
			}
			if !future && memoryContains(part, "已恢复", "恢复了", "现在恢复", "决定恢复", "确定恢复", "重新开始", "现已继续", "继续绘图", "恢复绘图", "重新绘图", "已重开") && !memoryContains(part, "未恢复", "没有恢复", "还没恢复", "尚未恢复", "不要恢复", "不恢复", "未决定恢复", "没有决定恢复", "没决定恢复", "再决定恢复") {
				p.State = "active"
				if !memoryContains(part, "决定恢复") {
					p.Progress = append(p.Progress, part)
				}
			}
			if memoryContains(part, "下一步", "接下来", "随后要", "准备先", "后续将") {
				p.Next = append(p.Next, part)
			}
			if memoryContains(part, "决定", "约定", "确定采用", "选定", "定为", "改用", "统一采用") && !memoryContains(part, "建议", "考虑", "打算决定", "再决定", "未决定", "没有决定") {
				p.Decisions = append(p.Decisions, part)
			}
			if memoryFirstPersonPreference.MatchString(part) {
				p.Preferences = append(p.Preferences, part)
			}
			if ref.Role == "user" && memoryIsInstruction(part) && !future {
				p.Instructions = append(p.Instructions, part)
			}
			if memoryContains(part, "尝试过", "试过", "试了一", "试了", "测试过", "已尝试", "已经尝试", "跑过", "测过") && !memoryContains(part, "未尝试", "没尝试", "没有尝试", "没试过", "没有试过") {
				p.Attempts = append(p.Attempts, part)
			}
			if memoryContains(part, "已经完成", "已完成", "完成了", "目前正在", "正在处理", "已验证", "测试通过", "测试失败", "未成功", "没有成功", "没成功", "未通过", "失败了") {
				p.Progress = append(p.Progress, part)
			}
		}
	}
	for _, r := range memoryMainText(ref.Quote) {
		if strings.ContainsRune("。！？!?\n；;", r) {
			process(sentence.String(), r == '?' || r == '？')
			sentence.Reset()
		} else {
			sentence.WriteRune(r)
		}
	}
	process(sentence.String(), false)
	result := []memoryProposition{}
	for _, subject := range order {
		p := *groups[subject]
		p.Reasons = memoryUnique(p.Reasons, 3)
		p.Reopen = memoryUnique(p.Reopen, 2)
		p.Next = memoryUnique(p.Next, 3)
		p.Decisions = memoryUnique(p.Decisions, 3)
		p.Preferences = memoryUnique(p.Preferences, 2)
		p.Instructions = memoryUnique(p.Instructions, 2)
		p.Attempts = memoryUnique(p.Attempts, 3)
		p.Progress = memoryUnique(p.Progress, 3)
		if p.Description != "" || p.State != "" || p.Availability != "" || len(p.Reasons)+len(p.Reopen)+len(p.Next)+len(p.Decisions)+len(p.Preferences)+len(p.Instructions)+len(p.Attempts)+len(p.Progress) > 0 {
			result = append(result, p)
		}
	}
	if len(result) > 4 {
		result = result[:4]
	}
	return result
}
func memoryStateLabel(state string) string {
	return map[string]string{"deferred": "暂缓", "abandoned": "已放弃", "active": "恢复"}[state]
}
func memoryAddLine(lines []string, label, value string) []string {
	value = strings.TrimSpace(value)
	if value != "" && len([]rune(value)) <= 140 {
		lines = append(lines, label+"："+value)
	}
	return lines
}
func memoryAddFacts(lines []string, label string, values []string) []string {
	for _, v := range values {
		lines = memoryAddLine(lines, label, v)
	}
	return lines
}
func memorySemanticBody(p memoryProposition, ref memorySource) string {
	lines := []string{}
	lines = memoryAddLine(lines, "自述", p.Description)
	lines = memoryAddFacts(lines, "要点", p.Details)
	if p.State != "" {
		lines = memoryAddLine(lines, "状态", memoryStateLabel(p.State))
	}
	if p.Availability != "" {
		lines = memoryAddLine(lines, "依赖", map[string]string{"missing": "缺少或尚不可用", "available": "原文确认已具备"}[p.Availability])
	}
	lines = memoryAddFacts(lines, "原因", p.Reasons)
	lines = memoryAddFacts(lines, "重开条件", p.Reopen)
	lines = memoryAddFacts(lines, "下一步", p.Next)
	lines = memoryAddFacts(lines, "决定", p.Decisions)
	lines = memoryAddFacts(lines, "偏好自述", p.Preferences)
	lines = memoryAddFacts(lines, "交代事项", p.Instructions)
	lines = memoryAddFacts(lines, "已尝试", p.Attempts)
	lines = memoryAddFacts(lines, "进展", p.Progress)
	lines = memoryAddLine(lines, "来源", memorySpeaker(ref)+"，"+memoryClock(ref.At))
	return strings.Join(lines, "\n")
}
func memorySemanticField(body, label string) string {
	for _, line := range strings.Split(body, "\n") {
		if strings.HasPrefix(line, label+"：") {
			return strings.TrimPrefix(line, label+"：")
		}
	}
	return ""
}
func semanticTopicPrefix(project, subject string) string {
	return "semantic-conversation/1:" + memoryHash([]string{project, strings.ToLower(subject)}) + ":"
}
func rememberConversationSemantics(s *storage.Session, command, project string, ref memorySource, links []memoryLinkRef) (int, error) {
	propositions := memoryExtractPropositions(ref)
	if len(propositions) == 0 {
		return 0, nil
	}
	created := 0
	for _, p := range propositions {
		if !durableMemory(p, ref) {
			continue
		}
		if ref.Role != "user" {
			p.Decisions = nil
			p.Preferences = nil
			p.Instructions = nil
		}
		if ref.Role == "user" && memoryPersonalIntent(ref.Quote) && len(p.Preferences) > 0 {
			p.Reasons = nil
			p.Next = nil
			p.Reopen = nil
			p.Progress = nil
			p.Attempts = nil
			p.Decisions = nil
			p.Instructions = nil
			p.State = ""
			p.Availability = ""
		}
		owner := project
		scopeLinks := links
		if len(p.Preferences) > 0 && memoryPersonalIntent(ref.Quote) {
			owner = ""
			scopeLinks = nil
		}

		// Retain the original topic prefix to find older summaries of the
		// same source, even when its display title is now more specific.
		prefix := semanticTopicPrefix(owner, p.Subject)
		if p.Subject == "本项目" || p.Subject == "这个项目" || p.Subject == "当前项目" || p.Subject == "未指明对象" {
			if len(p.Decisions) != 0 {
				p.Subject = memoryRuleTitle(p.Decisions[0])
			}
		}
		track := ref.Room
		if owner != "" && ref.Role == "user" {
			track = owner
		}
		if owner == "" && len(scopeLinks) == 0 {
			track = "personal"
		}
		actor := ref.Role + ":" + ref.Partner
		originalKey := prefix + memoryHash([]string{track, actor})
		if ref.Role == "user" && memoryRoomOnly(ref.Quote) {
			track = ref.Room
		}
		key := prefix + memoryHash([]string{track, actor})
		// "本项目", "报告", "表达偏好" etc. are search hints, not
		// evidence that the user is replacing a previous decision.
		if p.Description != "" {
			key += ":" + memoryHash(p.Description)
			if len(p.Details) > 0 {
				key += ":" + memoryHash(p.Details)
			}
		} else if p.State == "" && p.Availability == "" {
			key += ":" + memoryHash([]any{p.Decisions, p.Preferences, p.Instructions, p.Next, p.Reasons})
		} else if p.Subject == "未指明对象" || ref.At <= 0 {
			key += ":" + memoryHash([]string{ref.Kind, ref.ID})
		}
		rows, e := s.Execute("SELECT data FROM collaboration WHERE kind=? AND json_extract(data,'$.auto_key') LIKE ? ORDER BY updated DESC LIMIT 100", []any{memoryKind, prefix + "%"})
		if e != nil {
			return created, e
		}
		previous := []memoryRecord{}
		already := false
		body := memorySemanticBody(p, ref)
		priorID := ""
		for _, raw := range rows.Rows {
			var old memoryRecord
			if json.Unmarshal([]byte(str(raw[0])), &old) != nil || len(old.Sources) == 0 {
				continue
			}
			// Re-extraction may improve a previously truncated statement or
			// separate facts which used to share a generic key. Only replace
			// this exact automated source, never a manual edit or archive.
			source := old.Sources[0]
			if (old.AutoKey == key || old.AutoKey == originalKey) &&
				source.Kind == ref.Kind && source.ID == ref.ID && source.Room == ref.Room && source.Hash == ref.Hash {
				if old.Formation != "automatic" || old.State != "ACTIVE" || old.Revision != 1 ||
					(old.AutoKey == key && (old.Body == body || strings.HasPrefix(old.Body, body+"\n"))) {
					already = true
					break
				}
				priorID = old.ID
			}
			if old.Formation != "automatic" {
				continue
			}
			if old.State == "ACTIVE" && liveMemory(s, old, 0) {
				previous = append(previous, old)
			}
		}
		if already {
			continue
		}
		sort.SliceStable(previous, func(i, j int) bool { return semanticSourceTime(previous[i]) > semanticSourceTime(previous[j]) })
		row := memoryRecord{Project: owner, RecordType: "historical_fact", Area: "note", Title: p.Subject, Body: body, AutoKey: key, Supersedes: priorID, Sources: []memorySource{ref}, Links: scopeLinks, Lifecycle: p.State}
		if ref.Role != "user" {
			row.RecordType = "observation"
			row.Condition = "伙伴观察，待核实。"
		}
		if len(p.Decisions) > 0 {
			row.Area = "decision"
		}
		if p.State == "deferred" {
			row.Area = "blocker"
		}
		if len(p.Next) > 0 && row.Area == "note" {
			row.Area = "next_step"
		}
		for _, old := range previous {
			if len(old.Sources) == 0 {
				continue
			}
			oldSource := old.Sources[0]
			sameTrack := old.AutoKey == key
			if sameTrack && oldSource.At > ref.At && ref.At > 0 {
				already = true
				break
			}
			oldState := memorySemanticField(old.Body, "状态")
			newState := memoryStateLabel(p.State)
			oldAvailability := memorySemanticField(old.Body, "依赖")
			newAvailability := memorySemanticField(row.Body, "依赖")
			contradictory := oldState != "" && newState != "" && oldState != newState || oldAvailability != "" && newAvailability != "" && oldAvailability != newAvailability
			if sameTrack && ref.At > oldSource.At && oldSource.At > 0 {
				if memorySemanticBody(p, oldSource) == old.Body {
					already = true
					break
				}
				if contradictory {
					row.Body += "\n前后变化：" + memorySpeaker(oldSource) + "于" + memoryClock(oldSource.At) + "记录" + stateOrAvailability(oldState, oldAvailability) + "；本条记录" + stateOrAvailability(newState, newAvailability) + "。"
					if reason := memorySemanticField(old.Body, "原因"); reason != "" {
						row.Body += "\n此前原因：" + reason
					}
					row.Sources = append(row.Sources, oldSource)
				}
				if p.State == "" && p.Availability == "available" && oldState == "暂缓" {
					row.Lifecycle = "deferred"
					row.Body += "\n待决定：此前工作暂缓；本条只确认依赖已具备，没有确认恢复执行。"
					row.Sources = append(row.Sources, oldSource)
				}
				break
			}
			if contradictory {
				row.Body += "\n来源差异：" + memorySpeaker(oldSource) + "于" + memoryClock(oldSource.At) + "记录" + stateOrAvailability(oldState, oldAvailability) + "；本条" + memorySpeaker(ref) + "记录" + stateOrAvailability(newState, newAvailability) + "。两份来源并列，适用环境或结论尚待核对。"
				row.Sources = append(row.Sources, oldSource)
				break
			}
		}
		if already {
			continue
		}
		made, e := autoMemory(s, command, row)
		if e != nil {
			return created, e
		}
		if made {
			created++
		}
	}
	return created, nil
}
func stateOrAvailability(state, availability string) string {
	if state != "" && availability != "" {
		return state + "、" + availability
	}
	return state + availability
}
func semanticSourceTime(row memoryRecord) float64 {
	if len(row.Sources) == 0 {
		return 0
	}
	return row.Sources[0].At
}

func projectSemanticRecords(project string, r []any, ref memorySource) []memoryRecord {
	progress, next := memoryMainText(str(r[6])), memoryMainText(str(r[4]))
	constraints, goal := memoryMainText(str(r[5])), memoryMainText(str(r[3]))
	factRef := ref
	factRef.Role = "user"
	factRef.Quote = progress + "。" + constraints + "。下一步：" + next
	extracted := memoryExtractPropositions(factRef)

	short := []string{}
	if !memoryContains(progress, "日志", "执行成功", "已收到", "已完成任务") {
		short = memoryAddLine(short, "手头进展", progress)
	}
	long := memoryAddLine(nil, "目标", goal)
	lifecycle := "active"
	for _, p := range extracted {
		short = memoryAddFacts(short, "阻碍及原因", p.Reasons)
		short = memoryAddFacts(short, "重开条件", p.Reopen)
		long = memoryAddFacts(long, "已记录决定", p.Decisions)
		if len(p.Decisions) > 0 {
			long = memoryAddFacts(long, "决定理由", p.Reasons)
		}
		if p.State != "" {
			lifecycle = p.State
		}
	}
	short = memoryAddLine(short, "下一步", next)
	long = memoryAddLine(long, "适用约束", constraints)
	for _, p := range extracted {
		long = memoryAddFacts(long, "重开条件", p.Reopen)
	}

	condition := "依据项目记录的准确修订整理，记录时点 " + memoryClock(ref.At) + "；项目字段的陈述与实际验证分别保留。"
	return []memoryRecord{
		{Project: project, RecordType: "project_short_term", Area: "next_step", Title: str(r[1]) + " · 当前进展", Body: strings.Join(memoryUnique(short, 12), "\n"), AutoKey: project + ":" + str(r[0]) + ":project_short_term", Sources: []memorySource{ref}, Links: []memoryLinkRef{{"project", project}}, Lifecycle: lifecycle, Condition: condition},
		{Project: project, RecordType: "project_long_term", Area: "decision", Title: str(r[1]) + " · 决定与约定", Body: strings.Join(memoryUnique(long, 12), "\n"), AutoKey: project + ":" + str(r[0]) + ":project_long_term", Sources: []memorySource{ref}, Links: []memoryLinkRef{{"project", project}}, Condition: condition},
	}
}

func memorySemanticLimits() map[string]any {
	return map[string]any{"method": localMemorySemantics, "external_requests": 0, "external_transfer": false, "limits": "本地结构提取覆盖明确的陈述、因果和时间关系；未识别、含混、引述和假设留在原会话；不推断未指明对象，不裁定冲突来源，不将伙伴观察升级为用户指令。"}
}

func memoryClauseContinuesSubject(text string) bool {
	for _, prefix := range []string{"现在", "目前", "因此", "所以", "随后", "然后", "再", "暂缓", "暂停", "恢复", "继续", "换设备", "等", "待", "下一步", "接下来"} {
		if strings.HasPrefix(text, prefix) {
			return true
		}
	}
	return false
}
