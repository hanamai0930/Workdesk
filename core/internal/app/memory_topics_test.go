package app

import (
	"encoding/json"
	"net/url"
	"strings"
	"testing"

	"workdesk/core/internal/storage"
)

// Exercise the same read as the UI, including the original records needed
// for source lookup and editing. Every current ID must occur exactly once.
func readMemoryTopics(t *testing.T, a *App, q url.Values) ([]memoryTopic, []string) {
	t.Helper()
	response, err := a.readProjectMemory("/api/v2/memories", q)
	if err != nil {
		t.Fatal(err)
	}
	result := response.(map[string]any)
	topics := result["topics"].([]memoryTopic)
	materials := result["materials"].([]string)
	got := map[string]int{}
	for _, topic := range topics {
		if len(topic.IDs) == 0 || topic.Title == "" || topic.Summary == "" || topic.When == "" || topic.Details == nil || topic.Updated <= 0 {
			t.Fatal(topic)
		}
		for _, id := range topic.IDs {
			got[id]++
		}
		for _, line := range topic.Details {
			if line == topic.Summary {
				t.Fatal("summary repeated in details", topic)
			}
		}
	}
	for _, id := range materials {
		got[id]++
	}
	for _, b := range result["memories"].([]json.RawMessage) {
		var row memoryRecord
		if json.Unmarshal(b, &row) != nil || got[row.ID] != 1 {
			t.Fatal(row, got)
		}
		delete(got, row.ID)
	}
	if len(got) != 0 {
		t.Fatal("out of scope", got)
	}
	return topics, materials
}

func TestMemoryTopicsFromSelfDescriptionsAndReusableSubjects(t *testing.T) {
	a := memoryFixture(t)
	messages := []map[string]any{
		semanticMessage("p1", "user", "我是一名水利工程师。", 10),
		semanticMessage("w1", "user", "我正在创作小说《潮线》。主角是一名领航员。故事发生在冬天。主题是团聚吗？背景是另一个大陆。", 20),
		semanticMessage("q", "user", "如果我是一名作家，怎么写简介？", 21),
		semanticMessage("r", "user", "我是一个医生吗？", 22),
		semanticMessage("e", "user", "帮我扮演对话角色。\n我是一位记者。", 23),
		semanticMessage("a", "assistant", "我是一名画家。我的小说《伪造》关于海洋。", 24),
		semanticMessage("b", "user", "请模仿一段助教的自述。\n我长期研究测量技术。", 25),
		semanticMessage("c", "user", "我是一名学生，请生成一封推荐信。", 26),
	}
	semanticRoom(t, a, messages)
	refresh := func() { memoryCmd(t, a, "memory.refresh", map[string]any{"room_id": "semantic-room"}, 0) }
	refresh()
	messages = append(messages, semanticMessage("p2", "user", "我的研究方向是沿海堤防。", 30),
		semanticMessage("w2", "user", "我的小说《潮线》发生在一座海岛。", 40),
		semanticMessage("pref", "user", "我更喜欢先列结论，再解释原因。", 50))
	semanticRoom(t, a, messages)
	refresh()
	refresh()
	topics, materials := readMemoryTopics(t, a, url.Values{"scope": {"personal"}})
	if len(topics) != 3 || len(materials) != 0 {
		t.Fatal(topics, materials)
	}
	wants := map[string][]string{"profile": {"水利工程师", "沿海堤防"}, "topic": {"领航员", "海岛", "冬天"}, "preference": {"先列结论，再解释原因"}}
	sources := map[string]int{"profile": 2, "topic": 2, "preference": 1}
	for _, v := range topics {
		content := v.Summary + strings.Join(v.Details, " ")
		if len(v.IDs) != sources[v.Kind] || strings.Contains(content, "来源") {
			t.Fatal(v)
		}
		for _, want := range wants[v.Kind] {
			if !strings.Contains(content, want) {
				t.Fatal(v)
			}
		}
		if v.Kind == "profile" && v.Summary != "我是一名水利工程师。我的研究方向是沿海堤防。" {
			t.Fatal(v)
		}
		if v.Kind == "topic" && (v.Title != "《潮线》" || memoryContains(content, "团聚", "大陆", "要点：")) {
			t.Fatal(v)
		}
	}
	if rows := memoryContextTest(t, a, url.Values{"topic": {"潮线"}}); len(rows) != 2 {
		t.Fatal(rows)
	}
	for _, kind := range []string{"task_prompt", "task_reply", "work_item_snapshot"} {
		if memorySelfStatement(memorySource{Kind: kind, Role: "user"}, "我是一名司机") {
			t.Fatal(kind)
		}
	}
}

func TestMemoryTopicsLongTermSubjectsAndManualLimits(t *testing.T) {
	a := memoryFixture(t)
	semanticRoom(t, a, []map[string]any{
		semanticMessage("l1", "user", "我长期研究城市水文，主要关注旱季径流。研究对象是上游流域。实验条件可能是常温。研究目标是无关内容。", 1),
		semanticMessage("l2", "user", "我的研究课题是城市水文，目前使用观测站数据。", 2),
	})
	memoryCmd(t, a, "memory.refresh", map[string]any{"room_id": "semantic-room"}, 0)
	topics, _ := readMemoryTopics(t, a, url.Values{"scope": {"personal"}})
	if len(topics) != 1 || topics[0].Title != "城市水文" || len(topics[0].IDs) != 2 || !strings.Contains(topics[0].Summary+strings.Join(topics[0].Details, " "), "旱季径流") {
		t.Fatal(topics)
	}
	if points := strings.Join(topics[0].Details, " "); !strings.Contains(points, "上游流域") || memoryContains(points, "常温", "无关内容") {
		t.Fatal(topics)
	}
	base := memoryRecord{ID: "a", Formation: "explicit", RecordType: "user_note", Title: "写作偏好", Body: "先给结论。", Area: "note", Lifecycle: "active"}
	second, paused, decision := base, base, base
	second.ID, second.Body = "b", "附带测量单位。"
	paused.ID, paused.Lifecycle = "c", "deferred"
	decision.ID, decision.Area = "d", "decision"
	topics, _ = memoryTopics([]memoryRecord{base, second, paused, decision})
	if len(topics) != 3 || len(topics[0].IDs) != 2 || topics[0].Kind != "preference" {
		t.Fatal(topics)
	}
}

func TestMemoryTopicsLegacyMaterialsAndScope(t *testing.T) {
	a := memoryFixture(t)
	for _, body := range []string{"记录状态：OPEN", "来源：用户，2026-12-10 10:30", "2026-12-10 10:30", "日志：执行成功", "状态：PENDING", "下一步：运行导出任务", "目标：打印报表", "任务列表：校对\n- [ ] 打印\n- [ ] 邮寄"} {
		if _, ok := memoryReading(memoryRecord{Formation: "automatic", RecordType: "project_short_term", Title: "测试", Body: body}); ok {
			t.Error("material treated as memory", body)
		}
	}
	if _, ok := memoryReading(memoryRecord{Formation: "automatic", RecordType: "observation", Title: "附件 · 对话记忆", Body: "原因：此文件尚未生成\n来源：伙伴，昨天"}); ok {
		t.Error("unsubstantiated reason")
	}
	if _, ok := memoryReading(memoryRecord{Formation: "automatic", RecordType: "historical_fact", Title: "文档 · 对话记忆", Body: "原因：文档暂未上传\n来源：伙伴，昨天"}); ok {
		t.Error("legacy assistant record")
	}
	memoryCmd(t, a, "memory.save", map[string]any{"scope": "personal", "area": "note", "title": "潮位测算", "body": "记录状态：OPEN"}, memoryUIAccess)
	note := map[string]any{"scope": "personal", "area": "note", "title": "潮位测算", "body": "先说明潮位测量基准。\n图例需要单位。", "condition": "编写季度测绘报告时"}
	memoryCmd(t, a, "memory.save", note, memoryUIAccess)
	note["links"] = []memoryLinkRef{{"room", "private"}}
	note["body"] = "潮位测算采用独立的临时基准。"
	memoryCmd(t, a, "memory.save", note, memoryUIAccess)
	topics, materials := readMemoryTopics(t, a, url.Values{"scope": {"personal"}})
	if len(topics) != 2 || len(materials) != 1 {
		t.Fatal(topics, materials)
	}
	for _, v := range topics {
		if v.When != "编写季度测绘报告时" || v.Title != "潮位测算" {
			t.Fatal(v)
		}
	}
	rows := memoryContextTest(t, a, url.Values{"topic": {"潮位测算"}, "room_id": {"elsewhere"}})
	if len(rows) != 1 || !strings.Contains(rows[0].Body, "图例") {
		t.Fatal(rows)
	}
}

func TestMemoryTopicsCurrentOnlyAndCorrections(t *testing.T) {
	a := memoryFixture(t)
	q := url.Values{"scope": {"project"}, "project_id": {memoryTestProject}}
	ingestRuleMessages(t, a, "first", semanticMessage("x", "user", "请记住：本项目采样周期设为 35 ms。", 10))
	ingestRuleMessages(t, a, "second", semanticMessage("y", "user", "把采样周期从 35 ms 调整为 15 ms，旧值作废。", 20))
	topics, _ := readMemoryTopics(t, a, q)
	if len(topics) != 1 || !strings.Contains(topics[0].Summary, "15 ms") || strings.Contains(topics[0].Summary, "35 ms") || len(topics[0].IDs) != 1 {
		t.Fatal(topics)
	}
	if personal, _ := readMemoryTopics(t, a, url.Values{"scope": {"personal"}}); len(personal) > 0 {
		t.Fatal("project leaked", personal)
	}
	row := briefList(t, a, q)[0]
	memoryConfirmed(t, a, memoryPrepared(t, a, "memory.delete", map[string]any{"scope": "project", "project_id": memoryTestProject, "id": row.ID, "revision": row.Revision}))
	if topics, materials := readMemoryTopics(t, a, q); len(topics)+len(materials) > 0 {
		t.Fatal("withdrawn setting returned", topics, materials)
	}
	q.Set("history", "true")
	v, err := a.readProjectMemory("/api/v2/memories", q)
	if err != nil || v.(map[string]any)["topics"] != nil || len(briefList(t, a, q)) != 1 {
		t.Fatal(err, v)
	}
}

func TestMemoryTopicsProjectEvidenceAndPartnerClaims(t *testing.T) {
	a := memoryFixture(t)
	if err := a.write(func(s *storage.Session) error {
		_, e := s.Execute("INSERT INTO work_items VALUES(?,?,?,?,?,?,?,?,?,?)", []any{"project-evidence", "航线设计", 1, memoryTestProject, "完成水深标注", "有测量记录后再试", "决定采用海图，因为没有潮汐表", "暂缓水位修正", "WAITING", 100})
		return e
	}); err != nil {
		t.Fatal(err)
	}
	memoryCmd(t, a, "memory.refresh", map[string]any{"project_id": memoryTestProject}, 0)
	topics, _ := readMemoryTopics(t, a, url.Values{"scope": {"project"}, "project_id": {memoryTestProject}})
	if len(topics) != 1 || len(topics[0].IDs) != 2 || topics[0].Title != "航线设计" || topics[0].Kind != "progress" || strings.Contains(topics[0].When, "修订") {
		t.Fatal(topics)
	}
	content := topics[0].Summary + strings.Join(topics[0].Details, " ")
	for _, want := range []string{"采用海图", "没有潮汐表", "暂缓水位修正"} {
		if !strings.Contains(content, want) {
			t.Fatal(content)
		}
	}
	claims, _ := memoryTopics([]memoryRecord{
		{ID: "a", Title: "工具选择", Formation: "automatic", RecordType: "observation", Body: "依赖：缺少或尚不可用\n原因：缺少绘图插件\n来源：伙伴"},
		{ID: "b", Title: "工具选择", Formation: "automatic", RecordType: "historical_fact", Body: "决定：改用绘图软件\n来源：用户"},
	})
	if len(claims) != 2 || !strings.Contains(claims[0].Summary, "待核实") || strings.Contains(claims[1].Summary, "待核实") {
		t.Fatal(claims)
	}
}
