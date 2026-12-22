package app

import (
	"regexp"
	"sort"
	"strings"
	"unicode/utf8"
)

// A topic is a reading view of already-authorized, live records. It owns no
// facts: corrections, removal and source withdrawal take effect on the next read.
type memoryTopic struct {
	Title   string   `json:"title"`
	Kind    string   `json:"kind"`
	Summary string   `json:"summary"`
	When    string   `json:"when"`
	Details []string `json:"details"`
	IDs     []string `json:"ids"`
	Updated float64  `json:"updated"`
}

var (
	memoryProfileText = regexp.MustCompile(`^我(?:是一(?:名|位|个)|(?:目前|主要|长期)?从事|的(?:职业|专业|研究方向|工作领域|长期研究方向|创作方向|身份)是)\s*\S+`)
	memoryNamedWork   = regexp.MustCompile(`^(?:我(?:正在|一直在|长期|在)?(?:撰写|写作|写|创作|研究|开发)(?:的|了)?(?:小说|作品|项目)?|我的(?:小说|作品|项目|研究课题))\s*(《[^《》\n]{1,48}》)`)
	memoryStoryDetail = regexp.MustCompile(`^(?:故事(?:发生在|背景是|讲述|围绕)|(?:主角|主人公|叙述者|背景|主题|核心冲突|人物关系|世界观)(?:是|为|叫|设定在)|这部(?:小说|作品)(?:采用|讲述|主要讲|描写|围绕))\S+`)
	memoryStudyDetail = regexp.MustCompile(`^(?:研究对象|研究目标|数据来源|主要方法|主要方向|实验条件)(?:是|为|包括|来自)\S+`)
	memoryLongSubject = regexp.MustCompile(`^(?:我(?:一直|长期|常年)在?(?:研究|开发|维护|创作|关注)|我的(?:研究课题|长期项目|创作主题)(?:是|叫|为))\s*([^，,。；;？?!！\n《》]{2,42})(?:[，,。]|$)`)
	memoryBareStatus  = regexp.MustCompile(`(?i)^(?:OPEN|ACTIVE|PENDING|IN[_ ]PROGRESS|RUNNING|BLOCKED|DONE|FINISHED|COMPLETED|WAITING|DRAFT|FAILED|CANCELLED|CANCELED|CLOSED|ARCHIVED|待处理|已提交|已完成|已交付|执行成功|执行失败|进行中|待执行|暂无|无|未填写|[0-9]{4}[-/.][0-9]{1,2}[-/.][0-9]{1,2}([T ][0-9:.+Z-]+)?)$`)
)

func memorySelfTitle(text string) string {
	if match := memoryNamedWork.FindStringSubmatch(text); len(match) > 1 {
		return match[1]
	}
	if match := memoryLongSubject.FindStringSubmatch(text); len(match) > 1 {
		return strings.TrimSpace(match[1])
	}
	if memoryProfileText.MatchString(text) {
		return "个人背景"
	}
	return ""
}

// Only direct, bounded self-descriptions in human messages qualify. Do not
// turn an example, a task prompt or an assistant's profile into a personal fact.
func memorySelfStatement(ref memorySource, text string) bool {
	if ref.Role != "user" || utf8.RuneCountInString(text) > 130 {
		return false
	}
	switch ref.Kind {
	case "discussion_message", "dialogue_message", "chat_message", "user_input":
	default:
		return false
	}
	if !memorySentenceIsFactual(text, memoryContains(text, "？", "?")) ||
		memoryContains(text, "扮演", "模仿", "假装", "举例", "帮我", "请", "替我", "给我", "能否", "可否", "想要", "对吗", "是不是", "你觉得", "你认为", "怎么", "如何", "吗", "呢", "能不能", "应该", "需要你", "猜猜", "能帮") ||
		memoryContains(ref.Quote, "示例", "举例", "假设", "角色扮演", "扮演", "模仿", "以下是", "例如", "比如", "参考资料", "引用", "摘录", "原文如下") {
		return false
	}
	return true
}

// Keep short, adjacent, declarative details from the same human message.
// A question, a change of subject or a new message breaks this association.
func memorySelfDetail(ref memorySource, p *memoryProposition, text string) bool {
	if len(p.Details) >= 3 || !memorySelfStatement(ref, text) ||
		memoryContains(text, "《", "另一", "猜测", "计划", "可以", "不一定", "也许", "暂时", "建议") {
		return false
	}
	if !(memoryNamedWork.MatchString(p.Description) && memoryStoryDetail.MatchString(text)) &&
		!(memoryLongSubject.MatchString(p.Description) && memoryStudyDetail.MatchString(text)) {
		return false
	}
	return utf8.RuneCountInString(p.Description+strings.Join(p.Details, "")+text) <= 225
}

func memoryTopicTitle(row memoryRecord) string {
	title := strings.TrimSpace(row.Title)
	if row.Formation == "automatic" || row.Formation == "observed" {
		for _, suffix := range []string{" · 当前进展", " · 决定与约定", " · 对话记忆"} {
			title = strings.TrimSuffix(title, suffix)
		}
	}
	if title == "" || title == "未指明对象" {
		return "协作约定"
	}
	return title
}

// Keep the meaningful sentence intact. Structured labels added by older
// extractors are decoded here, never stripped from the underlying record.
func memoryReading(row memoryRecord) (memoryTopic, bool) {
	t := memoryTopic{Title: memoryTopicTitle(row), Kind: "topic", When: strings.TrimSpace(row.Condition)}
	if row.Category != "" {
		t.Title = row.Title
		t.Summary = row.Body
		t.Kind = row.Category
		return t, true
	}
	automatic := row.Formation == "automatic" || row.Formation == "observed"
	snapshot := row.RecordType == "project_short_term" || row.RecordType == "project_long_term"
	observed := row.RecordType == "observation" || row.Formation == "observed" || row.RecordType == "inference" ||
		(automatic && (strings.HasPrefix(t.When, "伙伴陈述的本地整理") || strings.HasPrefix(t.When, "伙伴观察") || strings.HasPrefix(memorySemanticField(row.Body, "来源"), "伙伴"))) ||
		(len(row.Sources) > 0 && row.Sources[0].Role == "assistant")
	if automatic && (strings.HasPrefix(t.When, "依据项目记录的准确修订整理") || strings.HasPrefix(t.When, "伙伴陈述的本地整理") || t.When == "伙伴观察，待核实。") {
		t.When = ""
	}
	if snapshot || row.Area == "blocker" || row.Area == "next_step" {
		t.Kind = "progress"
	}
	priority := 0
	add := func(text string, rank int) {
		if rank > priority {
			if t.Summary != "" {
				t.Details = append(t.Details, t.Summary)
			}
			t.Summary = text
			priority = rank
		} else {
			t.Details = append(t.Details, text)
		}
	}
	taskList := false
	var state, reopen string
	for _, line := range strings.Split(memoryMainText(row.Body), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || memoryBareStatus.MatchString(strings.TrimRight(line, "。.")) {
			continue
		}
		label, value, ok := strings.Cut(line, "：")
		if !ok {
			label, value, ok = strings.Cut(line, ":")
		}
		if !ok {
			label, value = "", line
		}
		label, value = strings.TrimSpace(label), strings.TrimSpace(value)
		if label == "任务列表" || label == "执行记录" || label == "任务回执" {
			taskList = true
			continue
		}
		if (taskList && !ok) || value == "" || ((automatic || label == "状态") && memoryBareStatus.MatchString(strings.TrimRight(value, "。."))) {
			continue
		}
		switch label {
		case "来源", "来源时间", "时间", "日期", "记录时点", "更新时间", "记录状态", "任务状态", "任务编号", "日志", "运行日志":
			continue
		}
		if automatic {
			switch label {
			case "自述", "决定", "已记录决定", "交代事项", "偏好自述", "手头进展", "进展":
				add(value, 4)
				continue
			case "要点":
				add(value, 0)
				continue
			case "适用约束":
				// The written constraint often already contains the extracted
				// decision and its reason. Prefer that complete sentence.
				add(value, 5)
				continue
			case "状态", "依赖":
				// A deferred decision or a missing dependency matters even when
				// there is no other explanation. A queue state alone does not.
				if label == "状态" {
					if !memoryContains(value, "暂缓", "恢复", "放弃", "暂停") {
						continue
					}
					state = value
				} else if state != "" {
					continue
				}
				t.Kind = "progress"
				add(t.Title+" "+value, 2)
				continue
			case "原因", "阻碍及原因", "决定理由", "待决定":
				// Older assistant records included incidental explanations
				// without a concrete dependency, decision or current state.
				if observed && label == "原因" && priority == 0 {
					add(value, 0)
					continue
				}
				add(value, 3)
				continue
			case "重开条件":
				reopen = value
				add("继续条件："+value, 0)
				continue
			case "下一步", "目标", "已尝试", "前后变化", "此前原因", "来源差异":
				if label == "下一步" && value == reopen {
					continue
				}
				add(line, 0)
				continue
			}
		}
		add(line, 4)
	}
	if priority == 0 {
		return t, false
	}
	if state != "" && priority == 3 {
		t.Summary = t.Title + " " + state + "。" + t.Summary
	}
	if observed {
		if row.RecordType == "inference" {
			t.Summary = "有待核实的推断 · " + t.Summary
		} else {
			t.Summary = "伙伴观察，待核实 · " + t.Summary
		}
	} else if t.Kind == "topic" {
		if memoryFirstPersonPreference.MatchString(t.Summary) || memoryContains(t.Title, "偏好", "习惯") {
			t.Kind = "preference"
			if t.Title == "表达偏好" && !memoryContains(t.Summary, "措辞", "表达", "回答", "写", "回复", "解释", "简洁", "详", "结论", "语言", "格式", "用词") {
				t.Title = "个人偏好"
			}
		}
		if row.Project == "" && (t.Title == "个人背景" || t.Title == "基本信息" || memoryProfileText.MatchString(t.Summary)) {
			t.Kind = "profile"
		}
		if row.RecordType == "user_instruction" && len(row.Sources) > 0 {
			if title := memorySelfTitle(t.Summary); title != "" && memorySelfStatement(row.Sources[0], t.Summary) {
				t.Title = title
			}
		}
	}
	return t, true
}

// Automatic links normally record provenance. Match memoryApplies for room
// restrictions, and keep independent work items and unverified speakers apart.
func memoryTopicKey(row memoryRecord, t memoryTopic) string {
	var limits []string
	origin, area, lifecycle := row.RecordType, row.Area, row.Lifecycle
	if row.Formation == "automatic" && row.RecordType != "user_instruction" {
		if room := memoryRoomBoundary(row); room != "" {
			limits = append(limits, "room="+room)
		}
	} else {
		for _, link := range row.Links {
			limits = append(limits, link.Kind+"="+link.ID)
		}
	}
	if len(row.Sources) > 0 {
		ref := row.Sources[0]
		// The two views of a single work-item revision share a subject.
		// The progress view alone carries its deferred or abandoned flag.
		if ref.Kind == "work_item_snapshot" && row.Formation == "automatic" && (origin == "project_short_term" || origin == "project_long_term") {
			limits = append(limits, memorySnapshotKey(ref))
			origin, area, lifecycle = "project_snapshot", "", ""
		}
		if ref.Role == "assistant" {
			limits = append(limits, "partner="+ref.Partner, "room="+ref.Room)
		}
	}
	sort.Strings(limits)
	return memoryHash([]any{row.Category, row.PrivatePartner, row.Subject, row.Status, row.Project, limits, origin, area, lifecycle, row.Formation, t.Title, t.Kind, t.When})
}

func memoryTopicWhen(t memoryTopic) string {
	if t.When != "" {
		return t.When
	}
	if utf8.RuneCountInString(t.Title) > 30 {
		if t.Kind == "progress" {
			return "接续这项工作或核对前置条件时"
		}
		return "再次讨论这一话题时"
	}
	switch t.Kind {
	case "profile":
		return "需要了解个人经历、专业或工作背景时"
	case "preference":
		if t.Title == "表达偏好" {
			return "安排回复的措辞、顺序或详略时"
		}
		if t.Title == "个人偏好" {
			return "讨论个人习惯或需要给出建议时"
		}
		return "需要按「" + t.Title + "」调整做法时"
	case "progress":
		return "继续「" + t.Title + "」或检查前置条件时"
	}
	if strings.HasPrefix(t.Title, "《") {
		return "讨论" + t.Title + "的内容或后续安排时"
	}
	return "讨论或修改「" + t.Title + "」相关内容时"
}

// A short occupation and research focus can introduce the same person
// together. Keep separate assertions about the same attribute distinct.
func memoryProfileOverview(a, b string) string {
	if strings.HasPrefix(b, "我是一") {
		a, b = b, a
	}
	if strings.HasPrefix(a, "我是一") && strings.HasPrefix(b, "我的") &&
		memoryProfileText.MatchString(b) && !strings.ContainsAny(a+b, "\n！？?") &&
		!memoryContains(a, "。", "研究方向", "工作领域", "专业是", "创作方向") &&
		utf8.RuneCountInString(a+b) <= 88 {
		for _, prefix := range []string{"我的研究方向是", "我的长期研究方向是", "我的专业是", "我的工作领域是", "我的创作方向是"} {
			if strings.HasPrefix(b, prefix) {
				return a + "。" + strings.TrimRight(b, "。") + "。"
			}
		}
	}
	return ""
}

func memoryTopics(rows []memoryRecord) ([]memoryTopic, []string) {
	topics, materials := []memoryTopic{}, []string{}
	group := make(map[string]int)
	for _, row := range rows {
		t, ok := memoryReading(row)
		if !ok {
			materials = append(materials, row.ID)
			continue
		}
		key := memoryTopicKey(row, t)
		index, exists := group[key]
		if !exists {
			index = len(topics)
			group[key] = index
			t.When = memoryTopicWhen(t)
			topics = append(topics, t)
		} else {
			overview := ""
			if t.Kind == "profile" && row.Formation == "automatic" {
				overview = memoryProfileOverview(topics[index].Summary, t.Summary)
			}
			if overview != "" {
				topics[index].Summary = overview
			} else {
				topics[index].Details = append(topics[index].Details, t.Summary)
			}
			topics[index].Details = append(topics[index].Details, t.Details...)
		}
		entry := &topics[index]
		entry.IDs = append(entry.IDs, row.ID)
		if row.Updated > entry.Updated {
			entry.Updated = row.Updated
		}
	}
	for i := range topics {
		t := &topics[i]
		// An exact clause may already occur in the summary. A substring
		// alone is insufficient: “采用” and “未采用” must remain distinct.
		seen := map[string]bool{t.Summary: true}
		for _, clause := range strings.FieldsFunc(t.Summary, func(r rune) bool { return strings.ContainsRune("。；！？", r) }) {
			seen[strings.TrimSpace(clause)] = true
		}
		details := t.Details
		t.Details = make([]string, 0, len(details))
		for _, point := range details {
			if !seen[point] {
				t.Details = append(t.Details, point)
				seen[point] = true
			}
		}
	}
	return topics, materials
}
