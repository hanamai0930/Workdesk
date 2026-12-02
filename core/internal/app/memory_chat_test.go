package app

import (
	"testing"

	"workdesk/core/internal/storage"
)

func TestSharedMemoryChatScopeFrozenSelectionAndWithdrawnReply(t *testing.T) {
	a := memoryFixture(t)
	note := memoryNote(t, a, "Origin is available on the second device")
	other := memoryNote(t, a, "Origin chart style")
	refs := []map[string]any{{"id": note["memory_id"], "revision": note["revision"]}}
	const chatID = "chat-fixture-shared-memory"
	const original = "以后在第二台设备上绘图，请记住这个偏好。"
	const reply = "Origin 可在第二台设备使用。"
	if err := a.write(func(s *storage.Session) error {
		if _, err := s.Execute("CREATE TABLE IF NOT EXISTS record_scopes (kind TEXT,record_id TEXT,project_id TEXT)", nil); err != nil {
			return err
		}
		if _, err := s.Execute("INSERT INTO record_scopes VALUES ('chat',?,?)", []any{chatID, memoryTestProject}); err != nil {
			return err
		}
		return putMemoryObject(s, "ui_chat", chatID, map[string]any{
			"id": chatID, "provider": "deepseek", "route": "api", "title": "绘图",
			"saved_openings": []map[string]any{{"role": "human", "id": "opening-one", "content": original, "created": 123.0}},
			"messages": []map[string]any{
				{"role": "assistant", "id": "assistant-one", "content": reply, "state": "COMPLETED", "memory_references": refs},
				{"role": "assistant", "id": "assistant-two", "content": "稍后再画。", "state": "COMPLETED"},
			},
		})
	}); err != nil {
		t.Fatal(err)
	}
	value, err := a.memoryCallback("memory.context", map[string]any{"topic": "Origin", "dialogue_id": chatID, "frozen_refs": refs})
	if err != nil {
		t.Fatal(err)
	}
	selected := value.(map[string]any)["memories"].([]memoryRecord)
	if len(selected) != 1 || selected[0].ID != note["memory_id"] || selected[0].ID == other["memory_id"] {
		t.Fatalf("wrong frozen records: %#v", selected)
	}
	checkSources := func(withdrawn bool) {
		t.Helper()
		s, err := a.DB.OpenSession(false)
		if err != nil {
			t.Fatal(err)
		}
		defer s.Rollback()
		opening, err := resolveLocalMemorySource(s, memoryTestProject, memorySource{Kind: "chat_message", Room: chatID, ID: "opening-one", Revision: 1, Hash: textMemoryHash(original)})
		if err != nil || opening.Role != "user" || opening.Quote != original || !explicitMemoryRequest(opening) {
			t.Fatalf("opening identity or scope lost: %#v %v", opening, err)
		}
		for _, option := range []struct{ id, text string }{{"assistant-one", reply}, {"assistant-two", "稍后再画。"}} {
			_, err := resolveLocalMemorySource(s, memoryTestProject, memorySource{Kind: "chat_message", Room: chatID, ID: option.id, Revision: 1, Hash: textMemoryHash(option.text)})
			if withdrawn != (err != nil) {
				t.Fatalf("incorrect ancestry for %s after withdrawal=%v: %v", option.id, withdrawn, err)
			}
		}
	}
	checkSources(false)
	proposal := memoryPrepared(t, a, "memory.delete", map[string]any{"scope": "personal", "project_id": "", "id": note["memory_id"], "revision": note["revision"]})
	memoryConfirmed(t, a, proposal)
	checkSources(true)
}
