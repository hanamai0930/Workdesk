package app

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestRoomReadingRequiresExactWorkspaceAndReducesOnlyPreparation(t *testing.T) {
	a := partnerFixture(t)
	task := ID()
	dir := filepath.Join(a.Profile.DataRoot, "tasks", task, "chat-work")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	parent := map[string]any{"id": task, "project_id": "project", "workspace": dir}
	room := map[string]any{"room_id": ID(), "discussion": "room", "room_reading": "plan"}
	spec := map[string]any{"work_mode": "cooperative", "project_id": "project", "cooperative": room}
	scope := map[string]any{"kind": "plan", "workspace": dir, "project": a.Profile.ProgramRoot}
	link := map[string]any{"parent_task_id": task, "workspace": dir}
	freeze := func() {
		raw, err := json.Marshal(map[string]any{"room_boundary": scope})
		if err != nil {
			t.Fatal(err)
		}
		parent["baseline"] = string(raw)
	}
	for _, provider := range []string{"codex", "deepseek", "gemini", "grok"} {
		want := "workspace"
		if provider == "codex" {
			want = "coordination_readonly"
		}
		spec["provider"], scope["permission"] = provider, want
		freeze()
		got, err := a.roomReading(parent, spec, link, "full")
		if err != nil || got != want || link["discussion_read_root"] != a.Profile.ProgramRoot {
			t.Fatalf("%s permission or project failed: %s, %v", provider, got, err)
		}
		release := map[string]any{"component_id": provider, "version": "2.0.0"}
		permission, _, err := a.freezePartnerPermission(provider, map[string]any{"release_snapshot": release},
			map[string]any{"work_access": got})
		if err != nil || permission["value"] != want {
			t.Fatalf("%s rejected preparation: %v", provider, err)
		}
	}
	for _, key := range []string{"scene_mcp", "resume_session", "workspace_collaboration"} {
		link[key] = "unexpected"
		if _, err := a.roomReading(parent, spec, link, "workspace"); err == nil {
			t.Fatal("unrelated capability accepted:", key)
		}
		delete(link, key)
	}
	parent["workspace"] = a.Profile.ProgramRoot
	if _, err := a.roomReading(parent, spec, link, "full"); err == nil {
		t.Fatal("preparation accepted the project root")
	}
	parent["workspace"], scope["permission"] = dir, "full"
	freeze()
	if _, err := a.roomReading(parent, spec, link, "full"); err == nil {
		t.Fatal("preparation accepted a mismatched permission")
	}
	delete(room, "room_reading")
	room["room_delegation"] = map[string]any{"stage": "work"}
	delete(link, "discussion_read_root")
	if got, err := a.roomReading(parent, spec, link, "full"); err != nil || got != "full" || link["discussion_read_root"] != nil {
		t.Fatalf("ordinary execution lost the selected grant: %s, %v", got, err)
	}
}
