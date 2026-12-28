package app

import (
	"strings"
	"testing"
	"workdesk/core/internal/storage"
)

func TestMemoryKnowledgeLibraryScopeAndRevocation(t *testing.T) {
	a := memoryFixture(t)
	write := func(sql string, args ...any) {
		t.Helper()
		if err := a.write(func(s *storage.Session) error { _, err := s.Execute(sql, args); return err }); err != nil {
			t.Fatal(err)
		}
	}
	grant := func(rev int64, ids ...string) {
		if err := a.write(func(s *storage.Session) error {
			return putMemoryObject(s, "knowledge_scope_v1", "knowledge_scope_v1:"+memoryTestProject, map[string]any{
				"collection_ids": ids, "revision": rev, "authorization_id": ID(), "project_id": memoryTestProject,
			})
		}); err != nil {
			t.Fatal(err)
		}
	}
	write("CREATE TABLE resource_space_collections(id TEXT PRIMARY KEY)")
	write("CREATE TABLE resource_space_items(id TEXT PRIMARY KEY,revision INTEGER,collection_id TEXT,title TEXT,body TEXT,kind TEXT,tags TEXT,trashed_at REAL)")
	write("INSERT INTO resource_space_collections VALUES ('permitted'), ('other')")
	for _, id := range []string{"disabled", "trashed", "wrong-tag", "not-page", "live1", "live2", "live3", "other-topic"} {
		write(`INSERT INTO resource_space_items VALUES (?,1,'permitted',?,?,'page','["专业知识"]',NULL)`, id, id, strings.Repeat("示例", 400)+"可重复性检验 "+id)
	}
	write("UPDATE resource_space_items SET trashed_at=1 WHERE id='trashed'")
	write("UPDATE resource_space_items SET collection_id='missing' WHERE id='disabled'")
	write("UPDATE resource_space_items SET tags='[]' WHERE id='wrong-tag'")
	write("UPDATE resource_space_items SET kind='file' WHERE id='not-page'")
	write("UPDATE resource_space_items SET body='天气记录' WHERE id='other-topic'")
	write(`UPDATE resource_space_items SET tags='["长期共识"]' WHERE id='live2'`)
	get := func(project, topic string, refs []map[string]any) []map[string]any {
		t.Helper()
		value, err := a.memoryCallback("memory.context", map[string]any{"project_id": project, "topic": topic, "include_knowledge": true, "check_knowledge": refs})
		if err != nil {
			t.Fatal(err)
		}
		result := value.(map[string]any)
		if len(anyRows(result["memories"])) != 0 {
			t.Fatal("knowledge stored as ordinary memory")
		}
		if len(refs) > 0 && len(result["valid_knowledge"].([]string)) > 0 {
			t.Fatal("invalidated history remains available")
		}
		return anyRows(result["knowledge"])
	}
	topic := "帮我看一下可重复性检验怎么做"
	if len(get(memoryTestProject, topic, nil)) != 2 || len(get("", topic, nil)) != 2 {
		t.Fatal("knowledge unavailable in the current library without a grant or project")
	}
	memoryCmd(t, a, "memory.policy-save", map[string]any{"revision": 0, "automatic": false, "recall": false}, memoryUIAccess)
	if len(get("", topic, nil)) != 2 {
		t.Fatal("private memory settings blocked the public knowledge library")
	}
	grant(1, "permitted")
	if len(get(ID(), topic, nil))+len(get(memoryTestProject, "帮我看看这个问题", nil)) != 0 {
		t.Fatal("unexpected context")
	}
	hits := get(memoryTestProject, topic, nil)
	if len(hits) != 2 {
		t.Fatalf("expected exactly two relevant pages: %v", hits)
	}
	for _, h := range hits {
		body := str(h["body"])
		if !strings.HasPrefix(str(h["source_id"]), "live") || !strings.Contains(body, "可重复性检验") || len([]rune(body)) > 300 || str(h["collection_id"]) != "permitted" {
			t.Fatalf("unexpected excerpt: %v", h)
		}
		delete(h, "body")
		delete(h, "title")
	}
	check := func(refs []map[string]any, want bool) {
		t.Helper()
		err := a.write(func(s *storage.Session) error { return memoryReferencesAvailable(s, refs, 0) })
		if (err == nil) != want {
			t.Fatalf("reference check %v: %v", want, err)
		}
	}
	check(hits, true)
	// A restriction on the source may change while page, grant and text stay
	// identical. The transcript and the user's copy must remain intact.
	const chat = "41000000-eaa3-4000-8000-000000000042"
	const room = "ebfc703e-6cc8-5a73-9f30-c3117f26997a" // Python uuid5(NAMESPACE_URL, ...)
	source := str(hits[0]["source_id"])
	text := "公开🔎段落私密信息"
	message := map[string]any{"id": "original", "revision": 1, "role": "user", "text": text, "privacy_review": "resolved"}
	origin := map[string]any{"kind": "message", "href": "#workspace/" + chat + "/codex/chat/message/original", "revision": 1, "text_sha256": textMemoryHash(text)}
	store := func() {
		t.Helper()
		if err := a.write(func(s *storage.Session) error {
			if err := putMemoryObject(s, "discussion_room", room, map[string]any{
				"location": map[string]any{"chat_id": chat, "channel": "codex"}, "messages": []any{message},
			}); err != nil {
				return err
			}
			return putMemoryObject(s, "knowledge_origin_v1", "knowledge_origin_v1:"+source, origin)
		}); err != nil {
			t.Fatal(err)
		}
	}
	store()
	check(hits, true)
	for _, policy := range []map[string]any{{"forbidden": true}, {"partner_id": "codex"}, {"pending": true}} {
		message["memory_privacy"] = policy
		store()
		check(hits[:1], false)
		check(hits[1:], true)
		for _, page := range get(memoryTestProject, topic, hits[:1]) {
			if page["source_id"] == source {
				t.Fatal("restricted source in fresh recall")
			}
		}
	}
	message["memory_privacy"] = map[string]any{"partner_id": "codex", "version": 2, "spans": []map[string]any{{"mode": "private", "start": 5, "end": 9}}}
	origin["start"], origin["end"] = 0, 5
	store()
	check(hits, true)
	origin["end"] = 6
	store()
	check(hits[:1], false)
	delete(message, "memory_privacy")
	store()
	write("UPDATE resource_space_items SET revision=2 WHERE id=?", hits[0]["source_id"])
	check(hits[:1], false)
	check(hits[1:], true)
	legacy := knowledgePointer(memoryTestProject, []any{hits[1]["source_id"], int64(1), "permitted", str(hits[1]["source_id"]), strings.Repeat("示例", 400) + "可重复性检验 " + str(hits[1]["source_id"]), int64(1), ID()})
	grant(2)
	check([]map[string]any{legacy}, true)
	check(hits[1:], true)
	if len(get(memoryTestProject, topic, nil)) != 2 {
		t.Fatal("empty legacy grant blocked knowledge")
	}
	grant(3, "unrelated")
	check(hits[1:], true)
	write("UPDATE resource_space_items SET trashed_at=1 WHERE id=?", hits[1]["source_id"])
	check(hits[1:], false)
	check([]map[string]any{legacy}, false)
}
