package app

import (
	"encoding/json"
	"testing"

	"workdesk/core/internal/storage"
)

func TestUnsettledControlCannotPublishItsOwnSuccess(t *testing.T) {
	a := reviewFixture(t)
	room, id, turn := ID(), ID(), ID()
	raw, err := json.Marshal(memoryReview{Closing: true, Items: []memoryDraft{
		{Category: "recent", Title: "核对完成", Body: "已采纳补充并记入执行记录。", Status: "done", SourceID: id},
		{Category: "project", Title: "新时间", Body: "已改为十点。", Status: "pending", SourceID: id},
		{Category: "preference", Title: "单位", Body: "你喜欢用米。", Status: "reference", SourceID: id},
		{Category: "preference", Title: "控制段", Body: "WDPLAN/example", Status: "reference", SourceID: id},
	}})
	if err != nil {
		t.Fatal(err)
	}
	err = a.write(func(s *storage.Session) error {
		message := map[string]any{"id": id, "role": "user", "at": now(), "revision": 1, "privacy_review": "resolved",
			"text": "我喜欢用米。请执行原计划并记下这次结果。"}
		if e := putMemoryObject(s, "discussion_room", room, map[string]any{"id": room, "project_id": memoryTestProject,
			"location": map[string]any{"channel": "group", "chat_id": ID()}, "messages": []any{message}}); e != nil {
			return e
		}
		return putMemoryObject(s, "ui_chat_turn", turn, map[string]any{"id": turn, "state": "COMPLETED", "chat_id": room,
			"workspace_reply": true, "memory_message_id": id, "provider": "deepseek",
			"text": "已记入。\nWDPLAN/bad {}", "memory_review_hash": textMemoryHash(string(raw))})
	})
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		result, err := a.memoryCallback("memory.review", map[string]any{"api_turn_id": turn, "review": string(raw)})
		if err != nil || number(result.(map[string]any)["count"]) != 1 {
			t.Fatalf("unverified control or missing preference: %v %v", result, err)
		}
	}
	if got := reviewed(t, a, "project"); len(got) != 0 {
		t.Fatalf("premature plan memory: %v", got)
	}
}

func TestPlainClaimIsNotAnInvitationReceipt(t *testing.T) {
	a := reviewFixture(t)
	d := memoryDraft{Category: "recent", Title: "已邀请复核", Body: "已请另一伙伴核对。", Status: "done"}
	result := reviewMessage(t, a, "group", "kimi", memoryTestProject, "请邀请伙伴复核", now(), d)
	if number(result["count"]) != 0 {
		t.Fatal(result)
	}
	result = reviewMessage(t, a, "group", "kimi", memoryTestProject, "请记住我的原话，已邀请复核，已请另一伙伴核对。", now(), d)
	if number(result["count"]) != 1 {
		t.Fatal("user's own statement missing", result)
	}
}
