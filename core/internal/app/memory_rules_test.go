package app

import (
	"encoding/json"
	"net/url"
	"strings"
	"testing"

	"workdesk/core/internal/storage"
)

func ingestRuleMessages(t *testing.T, a *App, room string, messages ...map[string]any) int64 {
	t.Helper()
	if err := a.write(func(s *storage.Session) error {
		return putMemoryObject(s, "discussion_room", room, map[string]any{
			"id": room, "title": "设计记录", "project_id": memoryTestProject, "messages": messages,
		})
	}); err != nil {
		t.Fatal(err)
	}
	return number(memoryCmd(t, a, "memory.refresh", map[string]any{"room_id": room, "project_id": memoryTestProject}, 0)["created"])
}

func TestMemoryRuleRevisionChronologyAndWithdrawal(t *testing.T) {
	a := memoryFixture(t)
	q := url.Values{"scope": {"project"}, "project_id": {memoryTestProject}}
	first := semanticMessage("a", "user", "请记住：本项目采样周期设为 40 ms。", 10)
	change := semanticMessage("b", "user", "把采样周期从 40 ms 调整为 12 ms，旧值作废。", 30)
	ingestRuleMessages(t, a, "a", first)
	original := briefList(t, a, q)[0]
	ingestRuleMessages(t, a, "b", change)
	// Reopen an older room after another room has changed the decision.
	if ingestRuleMessages(t, a, "a", first, semanticMessage("late", "user", "请记住：采样周期定为 20 ms。", 20)) != 0 {
		t.Fatal("an older source overwrote the correction")
	}
	if ingestRuleMessages(t, a, "b", change) != 0 {
		t.Fatal("replaying the current room created another revision")
	}
	latest := briefList(t, a, q)
	if len(latest) != 1 || latest[0].Supersedes != original.ID || !strings.Contains(latest[0].Body, "12 ms") || strings.Contains(latest[0].Body, "40 ms") {
		t.Fatal(latest)
	}
	q.Set("history", "true")
	history := briefList(t, a, q)
	if len(history) != 1 || history[0].ID != original.ID {
		t.Fatal(history)
	}
	q.Del("history")
	q.Set("topic", "采样周期")
	q.Set("frozen_ref", memoryKey(original.ID, original.Revision))
	if rows := memoryContextTest(t, a, q); len(rows) != 0 {
		t.Fatal("a reserved reference should not bypass replacement", rows)
	}
	q.Del("frozen_ref")
	// A change back to an older value must be a new decision.
	ingestRuleMessages(t, a, "c", semanticMessage("c", "user", "请记住：本项目采样周期设为 40 ms。", 40))
	again := briefList(t, a, q)
	if len(again) != 1 || again[0].ID == original.ID || again[0].Supersedes != latest[0].ID {
		t.Fatal(again)
	}
	memoryConfirmed(t, a, memoryPrepared(t, a, "memory.delete", map[string]any{"scope": "project", "project_id": memoryTestProject, "id": again[0].ID, "revision": again[0].Revision}))
	memoryCmd(t, a, "memory.refresh", map[string]any{"project_id": memoryTestProject}, 0)
	if rows := memoryContextTest(t, a, q); len(rows) != 0 {
		t.Fatal("deleting a correction revived an outdated value", rows)
	}
}

func TestMemoryRuleBoundariesAndIndependentDecisions(t *testing.T) {
	a := memoryFixture(t)
	messages := []map[string]any{
		semanticMessage("a", "user", "请记住：本项目窗口宽度设为 10。", 1),
		semanticMessage("b", "user", "请记住：本对话窗口宽度改为 18。", 2),
		semanticMessage("c", "user", "窗口宽度设为 7，仅限缩略图。", 3),
		semanticMessage("d", "user", "本项目决定先校准设备。", 4),
		semanticMessage("e", "user", "本项目决定保留备份。", 5),
		semanticMessage("f", "user", "本项目报告决定保留目录。", 6),
		semanticMessage("g", "user", "本项目报告决定附上数据表。", 7),
		semanticMessage("h", "user", "这个对话的暗号定为红豆。", 8),
		semanticMessage("i", "assistant", "窗口宽度改为 33。", 9),
		semanticMessage("j", "user", "如果把窗口宽度改为 42，可以吗？", 10),
	}
	if ingestRuleMessages(t, a, "design", messages...) != 8 {
		t.Fatal(briefList(t, a, url.Values{"scope": {"project"}, "project_id": {memoryTestProject}}))
	}
	for _, room := range []string{"design", "other"} {
		records := memoryContextTest(t, a, url.Values{"room_id": {room}, "limit": {"12"}, "project_id": {memoryTestProject}})
		var text string
		for _, row := range records {
			text += row.Body + "\n"
		}
		for _, want := range []string{"10", "仅限缩略图", "校准设备", "保留备份", "目录", "数据表"} {
			if !strings.Contains(text, want) {
				t.Fatal(room, want, text)
			}
		}
		if strings.Contains(text, "红豆") != (room == "design") || strings.Contains(text, "18") != (room == "design") {
			t.Fatal(room, text)
		}
	}
}

func TestMemoryRuleUnrelatedPreferencesAndAttachments(t *testing.T) {
	a := memoryFixture(t)
	semanticRoom(t, a, []map[string]any{
		semanticMessage("u1", "user", "我喜欢简洁说明，保留原始单位。", 1),
		semanticMessage("u2", "user", "我更偏好用浅色背景。", 2),
		semanticMessage("u3", "user", "模拟值=32。\nx＝1。\n测量结果等于 5。", 3),
		semanticMessage("u4", "user", "那就这样定了，后续沿用双栏格式，注释放右侧。\n  附件: 我决定不再校对。", 4),
		semanticMessage("u5", "user", "请把表头改成橙色。", 5),
		semanticMessage("u6", "user", "请记住：默认语言设为英文。\n日志：不要记住。", 6),
	})
	memoryCmd(t, a, "memory.refresh", map[string]any{"room_id": "semantic-room"}, 0)
	rows := briefList(t, a, url.Values{"scope": {"personal"}})
	raw, _ := json.Marshal(rows)
	text := string(raw)
	if len(rows) != 3 || !strings.Contains(text, "保留原始单位") || !strings.Contains(text, "浅色背景") || !strings.Contains(text, "注释放右侧") || memoryContains(text, "校对", "橙色", "模拟值", "英文") {
		t.Fatal(text)
	}
}

func TestMemoryRuleLegacySettingsUseSourceChronology(t *testing.T) {
	a := memoryFixture(t)
	one := semanticMessage("one", "user", "请记住：本项目步长定为 5。", 10)
	two := semanticMessage("two", "user", "请记住：本项目步长改为 9，上一版作废。", 20)
	ingestRuleMessages(t, a, "design", one, two)
	// Simulate releases which only keyed each explicit row by message.
	if err := a.write(func(s *storage.Session) error {
		_, err := s.Execute(`UPDATE collaboration SET data=json_set(json_remove(data,'$.supersedes'),'$.auto_key','discussion_message:design:'||json_extract(data,'$.sources[0].id')) WHERE kind=?`, []any{memoryKind})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	q := url.Values{"scope": {"project"}, "project_id": {memoryTestProject}}
	if rows := memoryContextTest(t, a, q); len(rows) != 1 || !strings.Contains(rows[0].Body, "9") {
		t.Fatal(rows)
	}
	q.Set("history", "true")
	rows := briefList(t, a, q)
	if len(rows) != 1 || !strings.Contains(rows[0].Body, "5") {
		t.Fatal(rows)
	}
	q.Set("id", rows[0].ID)
	detail, err := a.readProjectMemory("/api/v2/memories", q)
	if err != nil || detail.(map[string]any)["history_only"] != true {
		t.Fatal(detail, err)
	}
}

func TestMemoryDerivedKnowledgeUsesActualDelivery(t *testing.T) {
	a := memoryFixture(t)
	if err := a.write(func(s *storage.Session) error {
		for _, query := range []string{
			"CREATE TABLE tasks(id TEXT PRIMARY KEY,spec TEXT)",
			"CREATE TABLE attempts(id TEXT PRIMARY KEY,task_id TEXT,result TEXT,baseline TEXT)",
			"INSERT INTO tasks VALUES('t','{}')",
			"INSERT INTO attempts VALUES('a','t','{}','{}')",
		} {
			if _, err := s.Execute(query, nil); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	withdrawn := `[{"id":"knowledge:gone","record_type":"knowledge","revision":1}]`
	for _, tc := range []struct {
		baseline, result string
		want             bool
	}{
		{`{"memory_context":{"knowledge":` + withdrawn + `}}`, `{"knowledge_used":[]}`, true},
		{`{"memory_context":{"knowledge":` + withdrawn + `}}`, `{}`, false},
		{`{}`, `{"knowledge_used":` + withdrawn + `}`, false},
		{`{}`, `{"knowledge_used":null}`, false},
		{`{}`, `{"knowledge_used":[{}]}`, false},
		{`{"memory_context":{"memories":[{"id":"gone","revision":1}]}}`, `{"knowledge_used":[]}`, false},
	} {
		err := a.write(func(s *storage.Session) error {
			if _, err := s.Execute("UPDATE attempts SET baseline=?,result=?", []any{tc.baseline, tc.result}); err != nil {
				t.Fatal(err)
			}
			return memoryDerivedAncestry(s, "t", "a", 0)
		})
		if (err == nil) != tc.want {
			t.Fatal(tc, err)
		}
	}
}

func TestMemoryRuleLegacyBriefReprocessedOnce(t *testing.T) {
	a := memoryFixture(t)
	message := semanticMessage("one", "user", "我喜欢用中文沟通，保留原始单位。", 10)
	semanticRoom(t, a, []map[string]any{message})
	q := url.Values{"scope": {"personal"}}
	if err := a.write(func(s *storage.Session) error {
		ref, err := resolveLocalMemorySource(s, "", memorySource{Kind: "discussion_message", ID: "one", Room: "semantic-room", Revision: 1, Hash: textMemoryHash(str(message["text"]))})
		if err != nil {
			return err
		}
		old := memoryRecord{ID: "old", State: "ACTIVE", RecordType: "historical_fact", Formation: "automatic", Area: "note", Lifecycle: "active", Title: "表达偏好", Body: "偏好自述：我喜欢用中文沟通", Sources: []memorySource{ref},
			AutoKey: semanticTopicPrefix("", "表达偏好") + memoryHash([]string{"personal", "user:"})}
		return writeMemory(s, &old, "legacy")
	}); err != nil {
		t.Fatal(err)
	}
	for i, want := range []int64{1, 0} {
		r := memoryCmd(t, a, "memory.refresh", map[string]any{"room_id": "semantic-room"}, 0)
		rows := briefList(t, a, q)
		if number(r["created"]) != want || len(rows) != 1 || rows[0].Supersedes != "old" || !strings.Contains(rows[0].Body, "保留原始单位") {
			t.Fatal(i, r, rows)
		}
	}
	q.Set("history", "true")
	if rows := briefList(t, a, q); len(rows) != 1 || rows[0].ID != "old" {
		t.Fatal(rows)
	}
}
