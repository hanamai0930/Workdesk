package app

import (
	"encoding/json"
	"net/url"
	"strings"
	"testing"

	"workdesk/core/internal/storage"
)

func semanticRoom(t *testing.T, a *App, messages []map[string]any) {
	t.Helper()
	if e := a.write(func(s *storage.Session) error {
		return putMemoryObject(s, "discussion_room", "semantic-room", map[string]any{"id": "semantic-room", "title": "Origin 绘图", "project_id": "", "messages": messages})
	}); e != nil {
		t.Fatal(e)
	}
}
func semanticMessage(id, role, text string, at float64) map[string]any {
	return map[string]any{"id": id, "revision": 1, "role": role, "text": text, "at": at}
}
func semanticUserMemory(t *testing.T, a *App) []memoryRecord {
	return memoryContextTest(t, a, url.Values{"topic": {"Origin 绘图"}, "room_id": {"semantic-room"}, "limit": {"12"}})
}

func TestMemorySemanticsOriginBlockerReasonAndReopenCondition(t *testing.T) {
	a := memoryFixture(t)
	original := "本机没有安装 Origin，暂缓绘图；换设备后再试。"
	semanticRoom(t, a, []map[string]any{semanticMessage("origin-1", "user", original, 100)})
	result := memoryCmd(t, a, "memory.refresh", map[string]any{"room_id": "semantic-room"}, 0)
	rows := semanticUserMemory(t, a)
	if len(rows) != 1 {
		t.Fatal(rows)
	}
	row := rows[0]
	if row.RecordType != "historical_fact" || row.Formation != "automatic" || row.Lifecycle != "deferred" || row.SourceQuote != "" {
		t.Fatal(row)
	}
	for _, want := range []string{"状态：暂缓", "原因：本机没有安装 Origin", "重开条件：换设备后再试", "下一步：换设备后再试", "来源：用户"} {
		if !strings.Contains(row.Body, want) {
			t.Fatalf("missing %s in %s", want, row.Body)
		}
	}
	if row.Body == original || row.Body == "原文："+original {
		t.Fatal("raw paragraph mislabeled as semantic summary")
	}
	if result["semantics"].(map[string]any)["external_requests"] != 0 {
		t.Fatal(result)
	}
	repeat := memoryCmd(t, a, "memory.refresh", map[string]any{"room_id": "semantic-room"}, 0)
	if number(repeat["created"]) != 0 {
		t.Fatal("duplicate semantic extraction", repeat)
	}
	proposal := memoryPrepared(t, a, "memory.delete", map[string]any{"scope": "personal", "id": row.ID, "revision": row.Revision})
	memoryConfirmed(t, a, proposal)
	memoryCmd(t, a, "memory.refresh", map[string]any{"room_id": "semantic-room"}, 0)
	if rows := semanticUserMemory(t, a); len(rows) != 0 {
		t.Fatal("deleted summary revived", rows)
	}
	raw, e := a.memoryRead("/api/v2/memory-sources", url.Values{"room_id": {"semantic-room"}})
	if e != nil {
		t.Fatal(e)
	}
	if len(raw.(map[string]any)["sources"].([]memorySource)) != 0 {
		t.Fatal(raw)
	}
	s, _ := a.DB.OpenSession(false)
	room, e := memoryJSON(s, "discussion_room", "semantic-room")
	_ = s.Rollback()
	if e != nil || str(anyRows(room["messages"])[0]["text"]) != original {
		t.Fatal("original statement was changed", e)
	}
}
func TestMemorySemanticsChronologyAndConflictingSpeakersRemainDistinct(t *testing.T) {
	a := memoryFixture(t)
	messages := []map[string]any{semanticMessage("u1", "user", "Origin 尚未安装，暂缓绘图，换设备后再试。", 100)}
	semanticRoom(t, a, messages)
	memoryCmd(t, a, "memory.refresh", map[string]any{"room_id": "semantic-room"}, 0)
	messages = append(messages, semanticMessage("a1", "assistant", "Origin 已经安装，现在恢复绘图。", 200))
	semanticRoom(t, a, messages)
	memoryCmd(t, a, "memory.refresh", map[string]any{"room_id": "semantic-room"}, 0)
	rows := semanticUserMemory(t, a)
	if len(rows) != 2 {
		t.Fatal("conflicting sources silently merged", rows)
	}
	observed := false
	for _, row := range rows {
		if row.RecordType == "observation" {
			observed = true
			if !strings.Contains(row.Body, "来源差异：") || row.Formation == "explicit" {
				t.Fatal(row)
			}
		}
	}
	if !observed {
		t.Fatal(rows)
	}
	messages = append(messages, semanticMessage("u2", "user", "Origin 已经安装，现在恢复绘图。", 300))
	semanticRoom(t, a, messages)
	memoryCmd(t, a, "memory.refresh", map[string]any{"room_id": "semantic-room"}, 0)
	rows = semanticUserMemory(t, a)
	latest := memoryRecord{}
	for _, row := range rows {
		if row.RecordType == "historical_fact" {
			latest = row
		}
	}
	if latest.Lifecycle != "active" || !strings.Contains(latest.Body, "前后变化：") || !strings.Contains(latest.Body, "此前原因：") || len(latest.Sources) < 2 {
		t.Fatal("causal history lost on resumption", latest)
	}
	before := len(rows)
	memoryCmd(t, a, "memory.refresh", map[string]any{"room_id": "semantic-room"}, 0)
	if len(semanticUserMemory(t, a)) != before {
		t.Fatal("replaying older messages changed timeline")
	}
}
func TestMemorySemanticsDependencyAvailabilityDoesNotAuthorizeResumption(t *testing.T) {
	a := memoryFixture(t)
	messages := []map[string]any{semanticMessage("u1", "user", "Origin 没装，暂缓绘图，换设备后再试。", 100)}
	semanticRoom(t, a, messages)
	memoryCmd(t, a, "memory.refresh", map[string]any{"room_id": "semantic-room"}, 0)
	messages = append(messages, semanticMessage("u2", "user", "Origin 已安装。", 200))
	semanticRoom(t, a, messages)
	memoryCmd(t, a, "memory.refresh", map[string]any{"room_id": "semantic-room"}, 0)
	rows := semanticUserMemory(t, a)
	if len(rows) != 1 || rows[0].Lifecycle != "deferred" || !strings.Contains(rows[0].Body, "没有确认恢复执行") {
		t.Fatal(rows)
	}
	for _, text := range []string{"如果没有 Origin，要不要暂停绘图？", "他说“Origin 未安装，暂停绘图”。", "Origin 不用暂停，也不要放弃。"} {
		ref := memorySource{Role: "user", Title: "Origin", Quote: text}
		for _, p := range memoryExtractPropositions(ref) {
			if p.State != "" {
				t.Fatal("hypothesis or negated event became fact", text, p)
			}
		}
	}
}
func TestMemorySemanticsProjectDecisionReasonAndShortTermBlockers(t *testing.T) {
	a := memoryFixture(t)
	if e := a.write(func(s *storage.Session) error {
		_, e := s.Execute("INSERT INTO work_items VALUES(?,?,?,?,?,?,?,?,?,?)", []any{"semantic-project", "绘图方案", 1, memoryTestProject, "交付可编辑图表", "换设备后再试 Origin", "决定采用 Python，因为本机没有安装 Origin", "暂缓 Origin 绘图", "WAITING", 100})
		return e
	}); e != nil {
		t.Fatal(e)
	}
	memoryCmd(t, a, "memory.refresh", map[string]any{"project_id": memoryTestProject}, 0)
	rows := memoryContextTest(t, a, url.Values{"project_id": {memoryTestProject}, "limit": {"12"}})
	if len(rows) != 2 {
		t.Fatal(rows)
	}
	for _, row := range rows {
		switch row.RecordType {
		case "project_short_term":
			if !strings.Contains(row.Body, "阻碍及原因：本机没有安装 Origin") || !strings.Contains(row.Body, "下一步：换设备后再试 Origin") {
				t.Fatal(row)
			}
		case "project_long_term":
			if !strings.Contains(row.Body, "已记录决定：决定采用 Python") || !strings.Contains(row.Body, "决定理由：本机没有安装 Origin") || !strings.Contains(row.Body, "重开条件：") {
				t.Fatal(row)
			}
		}
	}
	s, _ := a.DB.OpenSession(false)
	records, e := s.Execute("SELECT data FROM collaboration WHERE kind='memory_source_snapshot'", nil)
	_ = s.Rollback()
	if e != nil || len(records.Rows) != 1 {
		t.Fatal(e, records)
	}
	var snapshot map[string]any
	_ = json.Unmarshal([]byte(str(records.Rows[0][0])), &snapshot)
	if !strings.Contains(str(snapshot["text"]), "决定采用 Python") {
		t.Fatal(snapshot)
	}
}
func TestMemorySemanticsPreferenceAttemptAndAbandonmentRemainSourceBoundFacts(t *testing.T) {
	ref := memorySource{Role: "user", Title: "普通对话", Quote: "我喜欢简洁回答，文档以后默认中文。尝试过 Origin 绘图，但没有成功。后来决定放弃 Origin，因为许可证费用过高。", At: 100}
	facts := memoryExtractPropositions(ref)
	body := ""
	hasPreference, hasAbandonment := false, false
	for _, fact := range facts {
		body += memorySemanticBody(fact, ref) + "\n"
		if len(fact.Preferences) > 0 {
			hasPreference = true
		}
		if fact.State == "abandoned" {
			hasAbandonment = true
		}
	}
	if !hasPreference || !hasAbandonment {
		t.Fatal(facts)
	}
	for _, text := range []string{"偏好自述：我喜欢简洁回答", "交代事项：文档以后默认中文", "已尝试：尝试过 Origin 绘图", "进展：但没有成功", "原因：许可证费用过高"} {
		if !strings.Contains(body, text) {
			t.Fatal("lost source qualifier", text, body)
		}
	}
	a := memoryFixture(t)
	semanticRoom(t, a, []map[string]any{semanticMessage("preferences", "user", ref.Quote, 100)})
	memoryCmd(t, a, "memory.refresh", map[string]any{"room_id": "semantic-room"}, 0)
	rows := memoryContextTest(t, a, url.Values{"room_id": {"semantic-room"}, "limit": {"12"}})
	for _, row := range rows {
		if row.RecordType == "user_instruction" || row.Formation == "explicit" {
			t.Fatal("automatic inference promoted itself to user authority", row)
		}
	}
}
func TestMemorySemanticsChatUsesLocalSavedScopeAndOnlyCompleteAssistantReplies(t *testing.T) {
	a := memoryFixture(t)
	if e := a.write(func(s *storage.Session) error {
		if _, e := s.Execute("CREATE TABLE record_scopes(kind TEXT,record_id TEXT,project_id TEXT)", nil); e != nil {
			return e
		}
		if _, e := s.Execute("INSERT INTO record_scopes VALUES('chat','api-chat',?)", []any{memoryTestProject}); e != nil {
			return e
		}
		chat := map[string]any{"id": "api-chat", "title": "Origin 使用", "route": "api", "provider": "deepseek", "messages": []any{
			map[string]any{"id": "u", "role": "human", "content": "Origin 未安装，暂缓绘图，换设备后再试。", "created": 100, "state": "FAILED"},
			map[string]any{"id": "running", "role": "assistant", "content": "Origin 已恢复。", "created": 110, "state": "RUNNING"},
			map[string]any{"id": "failed", "role": "assistant", "content": "Origin 已恢复。", "created": 120, "state": "FAILED"},
			map[string]any{"id": "complete", "role": "assistant", "content": "Origin 尚未安装。", "created": 130, "state": "COMPLETED"},
			map[string]any{"id": "legacy", "role": "assistant", "content": "Origin 已经安装。", "created": 80},
		}}
		if e := putMemoryObject(s, "ui_chat", "api-chat", chat); e != nil {
			return e
		}
		return putMemoryObject(s, "ui_chat", "web-chat", map[string]any{"id": "web-chat", "title": "官网开场", "route": "web", "saved_openings": []any{map[string]any{"id": "opening", "revision": 1, "role": "human", "content": "我喜欢简洁回答。", "created": 90}}})
	}); e != nil {
		t.Fatal(e)
	}
	s, _ := a.DB.OpenSession(false)
	refs, e := localMemorySources(s, memoryTestProject, "api-chat")
	_ = s.Rollback()
	if e != nil {
		t.Fatal(e)
	}
	ids := map[string]bool{}
	for _, ref := range refs {
		ids[ref.ID] = true
		if memorySourceOwnerFromTest(t, a, ref) != memoryTestProject {
			t.Fatal("chat source lost saved project scope", ref)
		}
	}
	if len(refs) != 3 || !ids["u"] || !ids["complete"] || !ids["legacy"] || ids["running"] || ids["failed"] {
		t.Fatal(refs)
	}
	s, _ = a.DB.OpenSession(false)
	refs, e = localMemorySources(s, "", "web-chat")
	_ = s.Rollback()
	if e != nil || len(refs) != 1 || refs[0].ID != "opening" {
		t.Fatal("only the local website opening should be indexed", refs, e)
	}
}
func memorySourceOwnerFromTest(t *testing.T, a *App, ref memorySource) string {
	t.Helper()
	s, e := a.DB.OpenSession(false)
	if e != nil {
		t.Fatal(e)
	}
	defer s.Rollback()
	return memorySourceOwner(s, ref)
}
