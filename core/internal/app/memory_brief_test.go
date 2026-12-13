package app

import (
	"encoding/json"
	"net/url"
	"strings"
	"testing"

	"workdesk/core/internal/storage"
)

func briefList(t *testing.T, a *App, q url.Values) []memoryRecord {
	t.Helper()
	v, err := a.readProjectMemory("/api/v2/memories", q)
	if err != nil {
		t.Fatal(err)
	}
	raw := v.(map[string]any)["memories"].([]json.RawMessage)
	rows := make([]memoryRecord, len(raw))
	for i, data := range raw {
		if err = json.Unmarshal(data, &rows[i]); err != nil {
			t.Fatal(err)
		}
	}
	return rows
}

func TestMemoryBriefTranscriptIsNotAMemory(t *testing.T) {
	a := memoryFixture(t)
	raw := strings.Repeat("这是原始运行日志，不属于以后协作的要求。", 100)
	semanticRoom(t, a, []map[string]any{
		semanticMessage("one", "user", "请按模板画三张图。", 1),
		semanticMessage("two", "assistant", "已收到，任务执行成功。", 2),
		semanticMessage("three", "user", "如果要暂缓 Origin 测试是否可以？", 3),
		semanticMessage("four", "assistant", "我决定统一采用 Python。", 4),
		semanticMessage("five", "user", "不要记住：我喜欢粉红色。", 5),
		semanticMessage("six", "user", "请记住："+raw, 6),
	})
	q := url.Values{"scope": {"personal"}}
	result := memoryCmd(t, a, "memory.refresh", map[string]any{"room_id": "semantic-room"}, 0)
	if number(result["created"]) != 0 || number(result["skipped"]) != 1 || len(briefList(t, a, q)) != 0 {
		t.Fatal(result)
	}
	if e := a.write(func(s *storage.Session) error {
		old := memoryRecord{ID: "old-index", Title: "旧原文", Body: raw, State: "ACTIVE", Formation: "automatic", RecordType: "conversation", Revision: 1}
		return putMemoryObject(s, memoryKind, old.ID, old)
	}); e != nil {
		t.Fatal(e)
	}
	if len(briefList(t, a, q)) != 0 || len(memoryContextTest(t, a, url.Values{"topic": {"原始运行日志"}})) != 0 {
		t.Fatal("legacy transcript leaked")
	}
	q.Set("history", "true")
	if rows := briefList(t, a, q); len(rows) != 1 || len([]rune(rows[0].Body)) > 141 {
		t.Fatal("missing bounded history preview")
	}
	q.Set("id", "old-index")
	detail, err := a.readProjectMemory("/api/v2/memories", q)
	if err != nil || detail.(map[string]any)["memory"].(memoryRecord).Body != raw {
		t.Fatal("original history changed", err)
	}
}

func TestMemoryBriefScopePointersAndDuplicates(t *testing.T) {
	a := memoryFixture(t)
	prompt := "请记住：本项目报告采用双盲编号。\n参考材料：" + strings.Repeat("原文只从会话读取", 300)
	messages := []map[string]any{
		semanticMessage("one", "user", prompt, 1),
		semanticMessage("two", "user", "请记住：本项目报告采用双盲编号。", 2),
		semanticMessage("three", "user", "请记住：跨项目我喜欢先看结论。", 3),
	}
	if e := a.write(func(s *storage.Session) error {
		return putMemoryObject(s, "discussion_room", "project-room", map[string]any{"id": "project-room", "title": "项目报告", "project_id": memoryTestProject, "messages": messages, "location": map[string]any{"chat_id": "workspace-one", "channel": "group"}})
	}); e != nil {
		t.Fatal(e)
	}
	p := map[string]any{"room_id": "project-room", "project_id": memoryTestProject}
	if result := memoryCmd(t, a, "memory.refresh", p, 0); number(result["created"]) != 2 {
		t.Fatal(result)
	}
	if result := memoryCmd(t, a, "memory.refresh", p, 0); number(result["created"]) != 0 {
		t.Fatal(result)
	}
	projectQ := url.Values{"scope": {"project"}, "project_id": {memoryTestProject}}
	rows := briefList(t, a, projectQ)
	if len(rows) != 1 || rows[0].Body != "本项目报告采用双盲编号。" || len(rows[0].Sources) != 1 || rows[0].Sources[0].Quote != "" || !strings.HasSuffix(rows[0].Sources[0].Href, "/group/chat/message/one") {
		t.Fatal(rows)
	}
	for _, scope := range []string{"", "another-project"} {
		hits := memoryContextTest(t, a, url.Values{"project_id": {scope}, "topic": {"双盲编号"}})
		if len(hits) != 1 || hits[0].Project != "" || !strings.Contains(hits[0].Body, "先看结论") {
			t.Fatal(hits)
		}
	}
	projectQ.Set("id", rows[0].ID)
	detail, err := a.readProjectMemory("/api/v2/memories", projectQ)
	if err != nil || detail.(map[string]any)["memory"].(memoryRecord).Sources[0].Quote != prompt {
		t.Fatal("missing source", err)
	}
	s, err := a.DB.OpenSession(false)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Rollback()
	stored, err := s.Execute("SELECT data FROM collaboration WHERE kind IN (?,?)", []any{memoryKind, memoryHistory})
	if err != nil {
		t.Fatal(err)
	}
	for _, raw := range stored.Rows {
		if strings.Contains(str(raw[0]), "原文只从会话读取") {
			t.Fatal("raw material copied into memory")
		}
	}
}

func TestMemoryBriefScopeIsStricterThanTopic(t *testing.T) {
	a := memoryFixture(t)
	p := map[string]any{"scope": "personal", "area": "note", "record_type": "user_instruction", "title": "报告约定", "body": "报告按三栏输出", "links": []memoryLinkRef{{"partner", "kimi"}, {"room", "r1"}}}
	first := memoryCmd(t, a, "memory.save", p, memoryUIAccess)
	second := memoryCmd(t, a, "memory.save", p, memoryUIAccess)
	if second["duplicate"] != true || first["memory_id"] != second["memory_id"] {
		t.Fatal(second)
	}
	for _, tc := range []struct {
		partner, room string
		want          int
	}{{"kimi", "r1", 1}, {"kimi", "r2", 0}, {"codex", "r1", 0}, {"", "", 0}} {
		rows := memoryContextTest(t, a, url.Values{"topic": {"报告按三栏输出"}, "partner_id": {tc.partner}, "room_id": {tc.room}})
		if len(rows) != tc.want {
			t.Fatal(tc, rows)
		}
	}
}

func TestMemoryBriefAutomaticIdentityAndInstructionScope(t *testing.T) {
	origin := memoryRecord{Title: "Origin", Body: "状态：暂缓\n来源：用户，昨晚", Formation: "automatic"}
	other := origin
	other.Title = "论文定稿"
	if memoryIdentity(origin) == memoryIdentity(other) {
		t.Fatal("distinct subjects merged by state")
	}
	a := roomMemoryFixture(t)
	id := ID()
	queueRoomMemory(t, a, "private-room", id, "当前会话我喜欢用公制单位，记一下。", map[string]any{"type": "remember", "parameters": map[string]any{"title": "单位", "body": "用公制单位", "record_type": "user_instruction", "scope": "personal"}})
	if _, e := a.memoryCallback("memory.room-action", map[string]any{"room_id": "private-room", "action_id": id}); e != nil {
		t.Fatal(e)
	}
	for name, want := range map[string]int{"private-room": 1, "unrelated": 0} {
		if len(memoryContextTest(t, a, url.Values{"room_id": {name}, "topic": {"公制单位"}})) != want {
			t.Fatal(name)
		}
	}
}
