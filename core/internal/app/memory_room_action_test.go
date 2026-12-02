package app

import (
	"encoding/json"
	"net/url"
	"strings"
	"testing"

	"workdesk/core/internal/storage"
)

func roomMemoryFixture(t *testing.T) *App {
	a := memoryFixture(t)
	if e := a.write(func(s *storage.Session) error {
		for _, q := range []string{"CREATE TABLE tasks(id TEXT PRIMARY KEY,spec TEXT)", "CREATE TABLE attempts(id TEXT PRIMARY KEY,task_id TEXT,state TEXT,owner TEXT,result TEXT)"} {
			if _, e := s.Execute(q, nil); e != nil {
				return e
			}
		}
		return nil
	}); e != nil {
		t.Fatal(e)
	}
	return a
}
func queueRoomMemory(t *testing.T, a *App, room, actionID, text string, action map[string]any) {
	t.Helper()
	user := map[string]any{"id": "user-" + actionID, "revision": 1, "text_sha256": textMemoryHash(text), "quote": text}
	protocol, _ := json.Marshal(map[string]any{"protocol": "WORKDESK_ROOM_ACTION_V1", "user_source": user, "actions": []any{action}})
	spec, _ := json.Marshal(map[string]any{"cooperative": map[string]any{"room_id": room, "source_message_ids": []any{user["id"]}}})
	result, _ := json.Marshal(map[string]any{"task_id": "task-" + actionID, "attempt_id": "attempt-" + actionID, "owner": "owner", "answer": "已理解。<workdesk-actions>" + string(protocol) + "</workdesk-actions>"})
	if e := a.write(func(s *storage.Session) error {
		if _, e := s.Execute("INSERT INTO tasks VALUES(?,?)", []any{"task-" + actionID, string(spec)}); e != nil {
			return e
		}
		if _, e := s.Execute("INSERT INTO attempts VALUES(?,?,?,?,?)", []any{"attempt-" + actionID, "task-" + actionID, "COMPLETED", "owner", string(result)}); e != nil {
			return e
		}
		return putMemoryObject(s, "discussion_room", room, map[string]any{"id": room, "title": "普通聊天", "project_id": "", "revision": 3, "messages": []any{map[string]any{"id": user["id"], "revision": 1, "role": "user", "text": text, "at": 1.0}}, "deferred_actions": []any{map[string]any{"id": actionID, "source_attempt_id": "attempt-" + actionID, "user_source": user, "action": action, "state": "PENDING"}}})
	}); e != nil {
		t.Fatal(e)
	}
}
func TestMemoryRoomActionNaturalRememberAppendAndReplay(t *testing.T) {
	a := roomMemoryFixture(t)
	actionID := ID()
	queueRoomMemory(t, a, "room-one", actionID, "以后做文档都用中文，这一点替我留着。", map[string]any{"type": "remember", "parameters": map[string]any{"title": "文档语言", "body": "文档使用中文。", "record_type": "user_instruction"}})
	first, e := a.memoryCallback("memory.room-action", map[string]any{"room_id": "room-one", "action_id": actionID})
	if e != nil {
		t.Fatal(e)
	}
	receipt := first.(map[string]any)
	if receipt["state"] != "SAVED" {
		t.Fatal(receipt)
	}
	saved := receipt["receipt"].(map[string]any)
	if _, e = a.memoryCallback("memory.room-action", map[string]any{"room_id": "room-one", "action_id": actionID, "parameters": map[string]any{"type": "delete_memory"}}); e != nil {
		t.Fatal("identity-only replay should ignore caller-supplied action data", e)
	}
	values := memoryContextTest(t, a, url.Values{"room_id": {"room-one"}})
	if len(values) != 1 || values[0].RecordType != "user_instruction" || values[0].Formation != "explicit" {
		t.Fatal(values)
	}
	detail, e := a.readProjectMemory("/api/v2/memories", url.Values{"scope": {"personal"}, "id": {str(saved["memory_id"])}})
	if e != nil {
		t.Fatal(e)
	}
	if detail.(map[string]any)["memory"].(memoryRecord).SourceQuote != "以后做文档都用中文，这一点替我留着。" {
		t.Fatal(detail)
	}
	appendID := ID()
	queueRoomMemory(t, a, "room-two", appendID, "刚才那条再补充：公式保留英文符号。", map[string]any{"type": "append_memory", "parameters": map[string]any{"id": saved["memory_id"], "revision": saved["revision"], "body": "公式保留英文符号。"}})
	if _, e = a.memoryCallback("memory.room-action", map[string]any{"room_id": "room-two", "action_id": appendID}); e != nil {
		t.Fatal(e)
	}
	all, e := a.readProjectMemory("/api/v2/memories", url.Values{"scope": {"personal"}})
	if e != nil {
		t.Fatal(e)
	}
	if len(all.(map[string]any)["memories"].([]json.RawMessage)) != 2 {
		t.Fatal(all)
	}
}
func TestMemoryRoomActionDestructiveRequestOnlyPreparesLibraryConfirmation(t *testing.T) {
	a := roomMemoryFixture(t)
	note := memoryNote(t, a, "原有记忆保持，等待用户界面确认")
	id := ID()
	queueRoomMemory(t, a, "delete-room", id, "那条旧约定不用了，替我删掉。", map[string]any{"type": "delete_memory", "parameters": map[string]any{"id": note["memory_id"], "revision": note["revision"], "confirm": true}})
	value, e := a.memoryCallback("memory.room-action", map[string]any{"room_id": "delete-room", "action_id": id})
	if e != nil {
		t.Fatal(e)
	}
	receipt := value.(map[string]any)
	if receipt["state"] != "PREPARED" {
		t.Fatal(receipt)
	}
	links := receipt["links"].([]map[string]any)
	if len(links) != 1 || !strings.Contains(str(links[0]["href"]), "change_id=") {
		t.Fatal(links)
	}
	if _, e = a.readProjectMemory("/api/v2/memories", url.Values{"scope": {"personal"}, "id": {str(note["memory_id"])}}); e != nil {
		t.Fatal("spoken deletion changed existing memory", e)
	}
	prepared := receipt["receipt"].(map[string]any)
	if _, e = a.toolCommand(map[string]any{"id": ID(), "kind": "memory.change-confirm", "payload": map[string]any{"proposal_id": prepared["proposal_id"], "proposal_hash": prepared["proposal_hash"], "confirm": true}}); e == nil {
		t.Fatal("room action bypassed UI confirmation")
	}
}
func TestMemoryRoomActionRejectsStaleUserAndUnmatchedNativeProtocol(t *testing.T) {
	for _, change := range []string{"user_changed", "assistant_role", "native_action_changed", "other_room"} {
		t.Run(change, func(t *testing.T) {
			a := roomMemoryFixture(t)
			id := ID()
			queueRoomMemory(t, a, "room", id, "帮我存一下这个偏好。", map[string]any{"type": "remember", "parameters": map[string]any{"body": "简洁回答"}})
			if e := a.write(func(s *storage.Session) error {
				switch change {
				case "user_changed":
					_, e := s.Execute("UPDATE collaboration SET data=json_set(data,'$.messages[0].text','这是一条后改的消息') WHERE kind='discussion_room'", nil)
					return e
				case "assistant_role":
					_, e := s.Execute("UPDATE collaboration SET data=json_set(data,'$.messages[0].role','assistant') WHERE kind='discussion_room'", nil)
					return e
				case "native_action_changed":
					_, e := s.Execute("UPDATE attempts SET result=json_set(result,'$.answer','普通回复，没有动作协议')", nil)
					return e
				case "other_room":
					_, e := s.Execute("UPDATE tasks SET spec=json_set(spec,'$.cooperative.room_id','another-room')", nil)
					return e
				}
				return nil
			}); e != nil {
				t.Fatal(e)
			}
			if _, e := a.memoryCallback("memory.room-action", map[string]any{"room_id": "room", "action_id": id}); e == nil {
				t.Fatal("unverified room memory action accepted", change)
			}
			all, e := a.readProjectMemory("/api/v2/memories", url.Values{"scope": {"personal"}})
			if e != nil {
				t.Fatal(e)
			}
			if len(all.(map[string]any)["memories"].([]json.RawMessage)) != 0 {
				t.Fatal(all)
			}
		})
	}
}
