package app

import (
	"net/url"
	"strconv"
	"testing"

	"workdesk/core/internal/storage"
)

// The knowledge page is a fixture from the Python library. All memory changes
// use the same commands and confirmation path as project memory in the UI.
func TestKnowledgeBehaviourProjectMemoryLifecycle(t *testing.T) {
	a := reviewFixture(t)
	save := func(body string) string {
		saved := memoryCmd(t, a, "memory.save", map[string]any{
			"scope": "project", "project_id": memoryTestProject, "category": "project",
			"area": "note", "title": "电磁学算法", "body": body,
		}, memoryUIAccess)
		return str(saved["memory_id"])
	}
	id, sibling := save("PO 应按法向判断"), save("MOM 建立矩量方程")
	if id == sibling {
		t.Fatal("same title collapsed two independent memories")
	}
	if err := a.write(func(s *storage.Session) error {
		for _, sql := range []string{
			"CREATE TABLE resource_space_collections(id TEXT PRIMARY KEY)",
			"CREATE TABLE resource_space_items(id TEXT PRIMARY KEY,revision INTEGER,collection_id TEXT,title TEXT,body TEXT,kind TEXT,tags TEXT,trashed_at REAL)",
			"INSERT INTO resource_space_collections VALUES ('em')",
			"INSERT INTO resource_space_items VALUES ('optics',1,'em','PO','受照规则','page','[\"专业知识\"]',NULL)",
		} {
			if _, err := s.Execute(sql, nil); err != nil {
				return err
			}
		}
		return putMemoryObject(s, "knowledge_scope_v1", "knowledge_scope_v1:"+memoryTestProject, map[string]any{
			"project_id": memoryTestProject, "collection_ids": []string{"em"}, "revision": 1, "authorization_id": ID(),
		})
	}); err != nil {
		t.Fatal(err)
	}
	check := func(revision int, available bool) {
		t.Helper()
		if err := a.write(func(s *storage.Session) error {
			q := url.Values{"project_id": {memoryTestProject}, "id": {id}, "revision": {strconv.Itoa(revision)}}
			origin := map[string]any{"kind": "memory", "href": "#resources/memory?" + q.Encode()}
			if err := putMemoryObject(s, "knowledge_origin_v1", "knowledge_origin_v1:optics", origin); err != nil {
				return err
			}
			walk := newMemoryWalk(s)
			direct := walk.lookupKnowledge(memoryTestProject, "", map[string]any{"source_id": "optics"})
			automatic := walk.authorizedKnowledge(memoryTestProject, "PO")
			if (len(direct) == 1) != available || (len(automatic) == 1) != available {
				t.Errorf("memory revision %d: direct %v, automatic %v, want available %v", revision, direct, automatic, available)
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
	}
	change := func(kind string, revision int64, params map[string]any, want string) {
		t.Helper()
		params["scope"], params["project_id"] = "project", memoryTestProject
		params["id"], params["revision"] = id, revision
		result := memoryConfirmed(t, a, memoryPrepared(t, a, kind, params))
		if result["memory_id"] != id || result["state"] != want || number(result["revision"]) != revision+1 {
			t.Fatal(kind, result)
		}
	}
	check(1, true)
	change("memory.save", 1, map[string]any{"title": "PO 修正", "body": "同时判断遮挡", "area": "note"}, "ACTIVE")
	check(1, false)
	check(2, true)
	change("memory.archive", 2, map[string]any{"archived": true}, "ARCHIVED")
	check(3, false)
	change("memory.archive", 3, map[string]any{"archived": false}, "ACTIVE")
	check(2, false)
	check(4, true)
	change("memory.delete", 4, map[string]any{}, "DELETED")
	check(4, false)
	if rows := reviewed(t, a, "project"); len(rows) != 1 || rows[0].ID != sibling || rows[0].Body != "MOM 建立矩量方程" {
		t.Fatalf("deletion affected another memory: %v", rows)
	}
}
