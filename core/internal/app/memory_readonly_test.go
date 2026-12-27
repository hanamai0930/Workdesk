package app

import (
	"net/url"
	"testing"

	"workdesk/core/internal/storage"
)

func TestMemoryOriginalReadOnlyAndPrivateAnnotations(t *testing.T) {
	a := reviewFixture(t)
	save := memoryCmd(t, a, "memory.save", map[string]any{
		"scope": "project", "project_id": memoryTestProject, "category": "project", "private_partner": "claude",
		"title": "访谈", "body": "周一提交", "detail": "保留字词原样", "area": "note",
	}, memoryUIAccess)
	id := str(save["memory_id"])
	detail := func(id string) memoryRecord {
		t.Helper()
		result, e := a.readProjectMemory("/api/v2/memories", url.Values{"scope": {"project"}, "project_id": {memoryTestProject}, "id": {id}})
		if e != nil {
			t.Fatal(e)
		}
		return result.(map[string]any)["memory"].(memoryRecord)
	}
	deny := func(kind string, p map[string]any, access int) {
		t.Helper()
		if _, e := a.toolCommandMemoryAccess(map[string]any{"id": ID(), "kind": kind, "payload": p}, access); e == nil {
			t.Fatalf("%s allowed", kind)
		}
	}
	before := detail(id)
	params := map[string]any{"scope": "project", "project_id": memoryTestProject, "id": id, "revision": 1, "body": "替换", "title": "任意修改", "area": "note"}
	deny("memory.save", params, memoryUIAccess)
	deny("memory.change-prepare", map[string]any{"operation": "memory.save", "parameters": params}, memoryUIAccess)
	deny("memory.append-correction", params, 0)
	legacy := memoryChange{ID: "memory-change:" + ID(), State: "PREPARED", Operation: "memory.save", Parameters: params, Hash: ID(), Targets: []map[string]any{{"id": id, "revision": 1}}}
	if e := a.write(func(s *storage.Session) error { return putMemoryObject(s, "memory_change", legacy.ID, legacy) }); e != nil {
		t.Fatal(e)
	}
	deny("memory.change-confirm", map[string]any{"proposal_id": legacy.ID, "proposal_hash": legacy.Hash, "confirm": true}, memoryConfirmAccess)
	note := func(mode, body string) memoryRecord {
		t.Helper()
		p := map[string]any{"scope": "project", "project_id": memoryTestProject, "id": id, "revision": 1, "body": body, "mode": mode, "private_partner": "", "title": "伪标题"}
		r := memoryCmd(t, a, "memory.append-correction", p, memoryUIAccess)
		got := detail(str(r["memory_id"]))
		if got.ID == id || got.Annotation != mode || got.Title != before.Title || got.PrivatePartner != "claude" || got.Body != body || got.Revision != 1 || len(got.Sources) != 2 || got.Sources[0].ID != id || got.Sources[0].Revision != 1 || got.Sources[0].Href == "" || got.Sources[1].Quote != body {
			t.Fatalf("unexpected %s: %#v", mode, got)
		}
		return got
	}
	extra := note("supplement", "周一下午")
	if len(reviewed(t, a, "project")) != 2 {
		t.Fatal("supplement replaced original")
	}
	memoryConfirmed(t, a, memoryCmd(t, a, "memory.change-prepare", map[string]any{
		"operation": "memory.delete", "parameters": map[string]any{"scope": "project", "project_id": memoryTestProject, "id": extra.ID, "revision": 1},
	}, memoryUIAccess))
	newer := note("correction", "改为周二")
	if newer.Supersedes != id || len(reviewed(t, a, "project")) != 1 || len(reviewed(t, a, "project", "shared_only", "1")) != 0 {
		t.Fatal("incorrect audience or correction")
	}
	if after := detail(id); memoryHash(after) != memoryHash(before) {
		t.Fatalf("original changed: %#v", after)
	}
	deny("memory.append-correction", params, memoryUIAccess)
}
