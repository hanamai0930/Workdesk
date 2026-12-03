package app

import (
	"os"
	"path/filepath"
	"testing"
)

func TestMaintenanceIntakeAndPreparedIdentity(t *testing.T) {
	a := toolFixture(t)
	call := func(id, kind string, p map[string]any) error {
		_, err := a.toolCommand(map[string]any{"id": id, "kind": "maintenance." + kind, "payload": p})
		return err
	}
	id := ID()
	p := map[string]any{"request": "预览页打不开", "source_route": "#discussion/example", "source_label": "讨论室"}
	if err := call(id, "report", p); err != nil {
		t.Fatal(err)
	}
	if err := call(id, "report", p); err != nil {
		t.Fatal(err)
	}
	if err := call(ID(), "report", map[string]any{"request": "test", "source_route": "https://example.invalid"}); err == nil {
		t.Fatal("external route accepted")
	}
	if list, err := a.maintenanceRequests(); err != nil || len(list.(map[string]any)["requests"].([]map[string]any)) != 1 {
		t.Fatal(list, err)
	}
	ref := map[string]any{"request_id": id}
	if err := call(ID(), "prepare", ref); err == nil {
		t.Fatal("unavailable source accepted")
	}
	if err := call(ID(), "resolve", map[string]any{"request_id": id, "resolution": "unresolved"}); err != nil {
		t.Fatal(err)
	}
	if _, err := a.maintenanceIssueView(id); err != nil {
		t.Fatal(err)
	}
	if err := call(ID(), "resolve", map[string]any{"request_id": id, "resolution": "open"}); err != nil {
		t.Fatal(err)
	}
	if _, err := a.maintenanceIssueView(id); err == nil {
		t.Fatal("open record exposed public issue")
	}
	root := a.Profile.ProgramRoot
	git := func(args ...string) {
		if _, err := maintenanceGit(root, "", args...); err != nil {
			t.Fatal(err)
		}
	}
	git("init", "-q")
	if err := os.WriteFile(filepath.Join(root, "sample.txt"), []byte("before\n"), 0600); err != nil {
		t.Fatal(err)
	}
	git("add", "sample.txt")
	git("-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "-c", "commit.gpgsign=false", "commit", "-qm", "base")
	if err := call(ID(), "prepare", ref); err != nil {
		t.Fatal(err)
	}
	view, err := a.maintenanceView(id)
	if err != nil {
		t.Fatal(err)
	}
	row := view.(maintenanceRequest)
	if row.State != "DRAFT" || row.SourceRoute != "#discussion/example" || row.ID != id {
		t.Fatal(row)
	}
	if err := os.WriteFile(filepath.Join(row.Draft, "sample.txt"), []byte("after\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := call(ID(), "prepare", ref); err != nil {
		t.Fatal(err)
	}
	if err := call(ID(), "review", ref); err != nil {
		t.Fatal(err)
	}
	body, err := os.ReadFile(filepath.Join(root, "sample.txt"))
	if err != nil || string(body) != "before\n" {
		t.Fatal(string(body), err)
	}
}
