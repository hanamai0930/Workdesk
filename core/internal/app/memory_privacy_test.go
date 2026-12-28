package app

import (
	"encoding/json"
	"strings"
	"testing"

	"workdesk/core/internal/storage"
)

func TestMemoryDirectiveFallback(t *testing.T) {
	for _, text := range []string{
		"这件事只有你和我知道，代号月帆。",
		"代号月帆，不要告诉其他伙伴。",
		"代号月帆，不对外公开。",
		"仅限我们两人可读：代号月帆。",
	} {
		parts, limited := sourceSegments(nil, text, "kimi")
		if !limited || len(parts) != 1 || parts["pair:kimi"] != text {
			t.Fatalf("unexpected pair fallback for %q: %v", text, parts)
		}
		if parts, _ := sourceSegments(nil, text, "group"); len(parts) != 0 {
			t.Fatalf("group cannot claim private source: %v", parts)
		}
	}
	for _, text := range []string{"代号雪原，不要把这段写进记忆。", "不要存到记忆里。", "上一条不准记。"} {
		if parts, limited := sourceSegments(nil, text, "kimi"); !limited || len(parts) != 0 {
			t.Fatalf("forbidden source escaped: %v", parts)
		}
	}
	if _, limited := sourceSegments(nil, "分别记录两份保密协议的页数。", "group"); limited {
		t.Fatal("ordinary discussion of documents should remain available")
	}
}

func TestMemoryDirectiveLegacyBlockAndManualScope(t *testing.T) {
	text := "仅两人可读：\n小白。\n代号月帆。"
	header := map[string]any{"start": 0, "end": 6, "mode": "private"}
	old := map[string]any{"partner_id": "kimi", "spans": []any{header}}
	if parts, limited := sourceSegments(map[string]any{"memory_privacy": old}, text, "kimi"); !limited || len(parts) != 0 {
		t.Fatalf("old partial offset exposed the following lines: %v", parts)
	}
	msg := map[string]any{"memory_privacy": map[string]any{"partner_id": "kimi"}}
	if parts, _ := sourceSegments(msg, "月帆", "kimi"); len(parts) != 1 || parts["pair:kimi"] != "月帆" {
		t.Fatalf("manual scope lost: %v", parts)
	}
	if parts, _ := sourceSegments(msg, "月帆", "claude"); len(parts) != 0 {
		t.Fatalf("wrong recipient: %v", parts)
	}
	if parts, _ := sourceSegments(msg, "不要把这段写进记忆。", "kimi"); len(parts) != 0 {
		t.Fatalf("manual scope cannot override a ban: %v", parts)
	}
}

func TestMemoryPartnerDecisionAndHandoff(t *testing.T) {
	const text = "这次不要加入新功能。"
	for _, row := range []map[string]any{
		{"privacy_review": "pending"},
		{"privacy_review": "interrupted"},
		{"privacy_review": nil},
		{"privacy_review": "resolved", "privacy_floor": map[string]any{"partner_id": "codex"}},
		{"privacy_review": "resolved", "privacy_floor": map[string]any{"forbidden": true}, "memory_privacy": map[string]any{"partner_id": "codex"}},
	} {
		if parts, limited := sourceSegments(row, "青柠", "codex"); !limited || len(parts) != 0 {
			t.Fatalf("unsettled or downgraded record exposed: %v", row)
		}
	}
	approved := map[string]any{"privacy_review": "resolved", "role": "human", "content": text, "id": "ok"}
	if parts, limited := sourceSegments(approved, text, "codex"); limited || parts[""] != text {
		t.Fatalf("public decision was overridden: %v", parts)
	}
	if !explicitlyKept(text + "请记一下本次范围。") {
		t.Fatal("a reviewed work constraint suppressed an explicit keep request")
	}
	chat := map[string]any{"provider": "openai", "title": "青柠", "messages": []map[string]any{
		{"role": "human", "id": "q", "privacy_review": "pending", "content": "青柠", "attachment_ids": []any{"file"}},
		{"role": "assistant", "id": "a", "content": "青柠", "source": map[string]any{"in_reply_to": "q"}},
		approved,
	}}
	for _, id := range []string{"q", "a", "ok"} {
		_, err := selectedChatCopies(nil, chat, map[string]any{"message_ids": []any{id}, "attachment_ids": []any{}})
		if id == "ok" && err != nil || id != "ok" && err != errRestricted || chat["title"] == "青柠" {
			t.Fatalf("unexpected handoff %s: %v %v", id, err, chat["title"])
		}
	}
}

func TestMemoryPartnerPrivacyBeforeIdleOrClosing(t *testing.T) {
	a := reviewFixture(t)
	id, room := ID(), ID()
	q := map[string]any{"id": id, "role": "user", "revision": 1, "at": now(), "text": "这次不要加入新功能。", "privacy_review": "pending", "privacy_partner": "codex"}
	prior := map[string]any{"id": "prior", "role": "user", "text": "周五交稿。", "at": now() - 5, "revision": 1}
	data := map[string]any{"id": room, "location": map[string]any{"chat_id": ID(), "channel": "codex"}, "messages": []any{prior, q}}
	policy := memoryPolicy{Revision: 1, Automatic: true, IdleAllowed: true, IdlePartner: "claude"}
	write := func(turn, raw string) {
		t.Helper()
		if err := a.write(func(s *storage.Session) error {
			if err := putMemoryObject(s, "memory_policy", "memory-policy", policy); err != nil {
				return err
			}
			if err := putMemoryObject(s, "discussion_room", room, data); err != nil {
				return err
			}
			return putMemoryObject(s, "ui_chat_turn", turn, map[string]any{"state": "COMPLETED", "provider": "openai", "workspace_reply": true, "chat_id": room, "memory_message_id": id, "memory_review_hash": textMemoryHash(raw)})
		}); err != nil {
			t.Fatal(err)
		}
	}
	checkIdle := func(want int) {
		t.Helper()
		if err := a.write(func(s *storage.Session) error {
			rows, e := s.Execute("SELECT data FROM collaboration WHERE kind='memory_pending'", nil)
			if e != nil {
				return e
			}
			count := 0
			for _, r := range rows.Rows {
				if _, ok := pendingSource(s, str(r[0]), policy); ok {
					count++
				}
			}
			if count != want {
				t.Errorf("%d eligible idle sources, want %d", count, want)
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
	}
	turn, raw := ID(), `{"privacy":"shared","items":[]}`
	write(turn, raw)
	if _, err := a.memoryCallback("memory.ingest", map[string]any{"room_id": room, "message_id": id}); err != nil {
		t.Fatal(err)
	}
	review := map[string]any{"api_turn_id": turn, "review": raw}
	if _, err := a.memoryCallback("memory.review", review); err != errRestricted {
		t.Fatalf("pending review %v", err)
	}
	checkIdle(0)
	q["privacy_review"] = "resolved"
	write(turn, raw)
	for i := 0; i < 2; i++ {
		if _, err := a.memoryCallback("memory.review", review); err != nil {
			t.Fatal(err)
		}
	}
	checkIdle(1)
	// Tightening the source must also invalidate an already queued pointer.
	q["memory_privacy"] = map[string]any{"partner_id": "codex"}
	turn, raw = ID(), `{"privacy":"shared","closing":true,"items":[{"category":"recent","source_id":"prior","title":"泄漏","body":"私密摘要"},{"category":"recent","title":"不要加入","body":"不要加入新功能","private":true}]}`
	write(turn, raw)
	checkIdle(0)
	if _, err := a.memoryCallback("memory.review", map[string]any{"api_turn_id": turn, "review": raw}); err != nil {
		t.Fatal(err)
	}
	got := reviewed(t, a, "personal")
	if len(got) != 1 || got[0].PrivatePartner != "codex" || got[0].Title != "不要加入" {
		t.Fatalf("wrong audience %+v", got)
	}
}

func TestMemoryPartnerWorkPendingAndResolved(t *testing.T) {
	a := reviewFixture(t)
	task, attempt := ID(), ID()
	const text = "这次不要加入新功能。"
	raw := `{"privacy":"shared","items":[{"category":"recent","title":"工作范围","body":"按本轮约定复核。"}]}`
	result, _ := json.Marshal(map[string]any{"owner": "local", "answer": text, "task_id": task, "attempt_id": attempt, "memory_review_hash": textMemoryHash(raw)})
	if err := a.write(func(s *storage.Session) error {
		if _, err := s.Execute("INSERT INTO tasks VALUES (?,?,?,?,?)", []any{task, memoryTestProject, "工作", `{"goal":"这次不要加入新功能。","provider":"codex"}`, now()}); err != nil {
			return err
		}
		if _, err := s.Execute("INSERT INTO attempts VALUES (?,?,?,?,?,?,?,0)", []any{attempt, task, "COMPLETED", "local", string(result), "{}", now()}); err != nil {
			return err
		}
		for _, states := range [][2]string{{"pending", "resolved"}, {"resolved", "pending"}, {"resolved", "resolved"}} {
			work := map[string]any{"privacy_review": states[0], "instructions": []any{map[string]any{"privacy_review": states[1], "text": text}}}
			if err := putMemoryObject(s, "workspace_work", "workspace-work:"+task, work); err != nil {
				return err
			}
			pending := states[0] == "pending" || states[1] == "pending"
			if restrictedMaterialTask(s, task) != pending {
				t.Fatalf("work material scope %v", states)
			}
			for kind, id := range map[string]string{"task_prompt": task, "task_reply": attempt} {
				_, err := resolveLocalMemorySource(s, memoryTestProject, memorySource{Kind: kind, Room: task, ID: id, Hash: textMemoryHash(text), Revision: 1})
				if pending && err != errRestricted || !pending && err != nil {
					t.Fatalf("%s %v: %v", kind, states, err)
				}
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := a.memoryCallback("memory.review", map[string]any{"attempt_id": attempt, "review": raw}); err != nil {
		t.Fatal(err)
	}
	if n := len(reviewed(t, a, "project")); n != 1 {
		t.Fatalf("expected verified Work memory, got %d", n)
	}
}

func TestMemoryPartnerDiscussionMaterialFollowsSource(t *testing.T) {
	a := reviewFixture(t)
	task, room, id, artifact := ID(), ID(), ID(), ID()
	spec, _ := json.Marshal(map[string]any{"cooperative": map[string]any{"room_id": room, "source_message_ids": []string{id}}})
	ref := memorySource{Kind: "material", Version: &projectVersion{Kind: "reply", Source: artifact, Entry: "answer", SHA256: textMemoryHash("清泉")}}
	row := memoryRecord{Project: memoryTestProject, Category: "recent", Sources: []memorySource{ref}}
	if err := a.write(func(s *storage.Session) error {
		if _, err := s.Execute("INSERT INTO tasks VALUES (?,?,?,?,?)", []any{task, memoryTestProject, "测试", string(spec), now()}); err != nil {
			return err
		}
		if err := putMemoryObject(s, "work_result", artifact, map[string]any{"task_id": task, "snapshot": map[string]any{"answer": "清泉"}}); err != nil {
			return err
		}
		for _, state := range []string{"pending", "resolved", "tightened"} {
			m := map[string]any{"id": id, "role": "user", "text": "清泉", "privacy_review": state}
			if state == "tightened" {
				m["privacy_review"] = "resolved"
				m["memory_privacy"] = map[string]any{"forbidden": true}
			}
			if err := putMemoryObject(s, "discussion_room", room, map[string]any{"id": room, "messages": []any{m}}); err != nil {
				return err
			}
			_, err := validateMemorySources(s, memoryTestProject, row.Sources)
			public := state == "resolved"
			if (err == nil) != public || liveMemory(s, row, 0) != public {
				t.Fatalf("unexpected material visibility in %s: %v", state, err)
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func TestMemoryDirectiveLongSource(t *testing.T) {
	for _, p := range []directivePattern{noRecord, pairOnly, newDirectivePattern("a?b")} {
		for _, s := range []string{"只是讨论保密协议", "分别保存", "不要把这段话写入长期记忆", "别跟其他伙伴说出去", "请勿共享", "KEEP THIS PRIVATE", "NEVER SHARE", "Only words", "DON’T RECORD", "b"} {
			source := strings.Repeat("旧记录 Some text. ", 400) + s
			want := p.pattern.MatchString(neutralTerms.ReplaceAllString(source, "·"))
			if p.MatchString(source) != want {
				t.Fatalf("long text mismatch %q", s)
			}
		}
	}
}
