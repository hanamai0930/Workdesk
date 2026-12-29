package app

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestStandaloneChatAccessBoundToReservedMessage(t *testing.T) {
	a := partnerFixture(t)
	task, attempt := ID(), ID()
	dir := filepath.Join(a.Profile.DataRoot, "tasks", task, "chat-work")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	parent := map[string]any{"id": task, "attempt_id": attempt, "workspace": dir}
	link := map[string]any{"parent_task_id": task, "parent_attempt_id": attempt, "workspace": dir}
	room := map[string]any{"discussion": "room", "room_operation": "message", "room_id": ID()}
	spec := map[string]any{"provider": "codex", "execution": "partner_native", "work_mode": "cooperative",
		"cooperative": room, "materials": map[string]any{}, "attachments": []any{}}
	scope := map[string]any{"kind": "standalone", "workspace": dir}
	reserve := func(access string) {
		t.Helper()
		spec["access"], room["standalone_access"], scope["permission"] = access, access, access
		raw, err := json.Marshal(map[string]any{"room_boundary": scope})
		if err != nil {
			t.Fatal(err)
		}
		parent["baseline"] = string(raw)
	}
	for _, project := range []string{"", ID()} {
		parent["project_id"], spec["project_id"] = project, project
		for _, mode := range []string{"workspace", "auto", "full"} {
			reserve(mode)
			if a.projectlessChatTask(spec, link, mode) != (project == "") || a.workspaceControlWork(parent, spec, mode) {
				t.Fatalf("wrong project or management admission for %s, project %q", mode, project)
			}
			got, err := a.roomReading(parent, spec, link, mode)
			if err != nil || got != mode || link["discussion_read_root"] != nil {
				t.Fatalf("standalone %s, project %q: %q, %v", mode, project, got, err)
			}
			grant, source, err := a.freezePartnerPermission("codex", nil, map[string]any{
				"work_access": got, "confirm_full_access": got == "full"})
			if err != nil || grant["value"] != mode || source != "COMMAND" {
				t.Fatalf("native permission %s: %v", mode, err)
			}
			if mode == "full" {
				thread := grant["native"].(map[string]any)["thread"].(map[string]any)
				if thread["approvalPolicy"] != "never" || thread["sandbox"] != "danger-full-access" {
					t.Fatal("full access did not reach the official no-prompt mode")
				}
			}
		}
	}
	parent["project_id"], spec["project_id"] = "", ""
	for _, mode := range []string{"inherit", "computer_only", "coordination_readonly", ""} {
		reserve(mode)
		if _, err := a.roomReading(parent, spec, link, mode); err == nil || a.projectlessChatTask(spec, link, mode) {
			t.Errorf("accepted an invalid standalone permission %q", mode)
		}
	}
	reserve("full")
	for _, change := range []struct {
		row map[string]any
		key string
		bad any
	}{
		{room, "standalone_access", "workspace"}, {room, "room_reading", "chat"},
		{room, "room_delegation", map[string]any{}}, {room, "room_operation", "organize"}, {room, "room_id", "bad"},
		{spec, "access", "workspace"}, {spec, "execution", "other"}, {spec, "plan_only", true},
		{spec, "materials", map[string]any{"borrowed": true}}, {spec, "attachments", []any{"borrowed"}},
		{link, "scene_mcp", true}, {link, "workspace_collaboration", true}, {link, "control_mcp", true},
		{link, "resume_session", "other"}, {link, "discussion_read_root", a.Profile.ProgramRoot},
		{link, "workspace", a.Profile.ProgramRoot}, {parent, "workspace", a.Profile.ProgramRoot},
		{parent, "attempt_id", ID()}, {parent, "id", ID()}, {parent, "project_id", ID()},
		{parent, "baseline", "{}"}, {parent, "baseline", "invalid"},
	} {
		old, exists := change.row[change.key]
		change.row[change.key] = change.bad
		if _, err := a.roomReading(parent, spec, link, "full"); err == nil {
			t.Errorf("accepted conflicting %s", change.key)
		}
		if exists {
			change.row[change.key] = old
		} else {
			delete(change.row, change.key)
		}
	}
	reserve("workspace")
	spec["access"], room["standalone_access"] = "full", "full"
	if _, err := a.roomReading(parent, spec, link, "full"); err == nil {
		t.Fatal("expanded the permission after reservation")
	}
	reserve("full")
	delete(room, "standalone_access")
	if _, err := a.roomReading(parent, spec, link, "full"); err == nil || a.projectlessChatTask(spec, link, "full") {
		t.Fatal("used the standalone reservation without a selection")
	}
	room["room_reading"], scope["kind"] = "chat", "chat"
	reserve("coordination_readonly")
	delete(room, "standalone_access")
	spec["access"] = "workspace"
	if got, err := a.roomReading(parent, spec, link, "workspace"); err != nil || got != "coordination_readonly" {
		t.Fatalf("legacy Codex chat lost its read-only mode: %s, %v", got, err)
	}
}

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
