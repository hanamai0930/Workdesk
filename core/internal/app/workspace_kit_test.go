package app

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestMaintenanceReviewAppliesOnlyToCandidateAndReverts(t *testing.T) {
	a := toolFixture(t)
	a.Profile.Channel = "development"
	a.Profile.DevelopmentRoot = filepath.Dir(a.Profile.ProgramRoot)
	root := a.Profile.ProgramRoot
	file := "note.md"
	for _, arg := range [][]string{{"init", "-q"}, {"config", "user.name", "Fixture"}, {"config", "user.email", "local@example.invalid"}} {
		if _, e := maintenanceGit(root, "", arg...); e != nil {
			t.Fatal(e)
		}
	}
	if e := os.WriteFile(filepath.Join(root, file), []byte("before\n"), 0600); e != nil {
		t.Fatal(e)
	}
	for _, arg := range [][]string{{"add", file}, {"commit", "-qm", "seed"}} {
		if _, e := maintenanceGit(root, "", arg...); e != nil {
			t.Fatal(e)
		}
	}
	cmd := func(kind string, p map[string]any) (map[string]any, error) {
		r, e := a.toolCommand(map[string]any{"kind": kind, "id": ID(), "payload": p})
		if e != nil {
			return nil, e
		}
		return r.(map[string]any)["receipt"].(map[string]any), nil
	}
	v, e := cmd("maintenance.prepare", map[string]any{"request": "调整说明"})
	if e != nil {
		t.Fatal(e)
	}
	p := map[string]any{"request_id": v["request_id"]}
	draft := v["draft"].(string)
	candidate := v["candidate"].(string)
	if e = os.WriteFile(filepath.Join(draft, file), []byte("after\n"), 0600); e != nil {
		t.Fatal(e)
	}
	v, e = cmd("maintenance.review", p)
	if e != nil {
		t.Fatal(e)
	}
	if _, e = cmd("maintenance.apply", p); e == nil {
		t.Fatal("accepted missing digest")
	}
	p["digest"] = v["digest"]
	for _, step := range []struct{ kind, want string }{{"maintenance.apply", "after"}, {"maintenance.undo", "before"}} {
		if _, e = cmd(step.kind, p); e != nil {
			t.Fatal(e)
		}
		got, e := os.ReadFile(filepath.Join(candidate, file))
		if e != nil || strings.TrimSpace(string(got)) != step.want {
			t.Fatal(string(got), e)
		}
		orig, _ := os.ReadFile(filepath.Join(root, file))
		if strings.TrimSpace(string(orig)) != "before" {
			t.Fatal("source changed")
		}
	}
}
func TestWorkspaceKitRejectsConflictAndKeepsOldVersions(t *testing.T) {
	a := toolFixture(t)
	kit := defaultKit().Package
	kit.Panels = []kitPanel{{ID: "price", Title: "单价合计", Enabled: true, Operation: "formula", Fields: []kitField{{"qty", "数量"}, {"price", "单价"}}, Formula: []string{"qty", "price", "*"}}}
	apply := func(rev int, v workspaceKit) error {
		_, e := a.toolCommand(map[string]any{"kind": "workspace-kit.apply", "id": ID(), "payload": map[string]any{"revision": rev, "package": v}})
		return e
	}
	if e := apply(0, kit); e != nil {
		t.Fatal(e)
	}
	if e := apply(0, kit); e == nil {
		t.Fatal("accepted stale revision")
	}
	kit.Size = 22
	if e := apply(1, kit); e != nil {
		t.Fatal(e)
	}
	old, e := a.workspaceKitView("1")
	if e != nil || old.(kitRecord).Package.Size != 16 {
		t.Fatal(old, e)
	}
	if e := apply(2, old.(kitRecord).Package); e != nil {
		t.Fatal(e)
	}
	kit.Panels[0].Formula = []string{"qty", "missing", "*"}
	if e := apply(3, kit); e == nil {
		t.Fatal("accepted missing binding")
	}
}
