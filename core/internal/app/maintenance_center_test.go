package app

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"workdesk/core/internal/storage"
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

func TestOpenEndedUpgradeIntake(t *testing.T) {
	a := toolFixture(t)
	id := ID()
	propose := func(id string, p map[string]any) error {
		_, err := a.toolCommand(map[string]any{"id": id, "kind": "maintenance.propose", "payload": p})
		return err
	}
	payload := map[string]any{"request": "支持私有仪器数据", "acceptance": "从任务内打开曲线", "context": map[string]any{"custom.Format": "x-unknown", "units": []any{"V", "A"}}, "source_route": "#discussion/example"}
	if err := propose(id, payload); err != nil {
		t.Fatal(err)
	}
	if err := propose(id, payload); err != nil {
		t.Fatal(err)
	}
	v, err := a.maintenanceView(id)
	if err != nil {
		t.Fatal(err)
	}
	row := v.(maintenanceRequest)
	if row.RequestType != "upgrade" || row.Acceptance != payload["acceptance"] || row.Context["custom.Format"] != "x-unknown" || row.TaskID != "" {
		t.Fatal(row)
	}
	if err := propose(ID(), map[string]any{"request": "new", "context": []any{1}}); err == nil {
		t.Fatal("invalid context accepted")
	}
	if err := propose(ID(), map[string]any{"request": "new", "context": map[string]any{"large": strings.Repeat("a", 17000)}}); err == nil {
		t.Fatal("oversized context accepted")
	}
	var gapID string
	if err := a.write(func(s *storage.Session) error {
		var e error
		gapID, e = ensureCapabilityUpgrade(s, "sample", "release-2", "read-artifact", "roundtrip failed")
		return e
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := a.toolCommand(map[string]any{"id": ID(), "kind": "maintenance.resolve", "payload": map[string]any{"request_id": gapID, "resolution": "resolved"}}); err != nil {
		t.Fatal(err)
	}
	if err := a.write(func(s *storage.Session) error {
		again, e := ensureCapabilityUpgrade(s, "sample", "release-2", "read-artifact", "second read")
		if again != gapID {
			t.Errorf("duplicate gap: %s", again)
		}
		return e
	}); err != nil {
		t.Fatal(err)
	}
	saved, err := a.maintenanceView(gapID)
	if err != nil || saved.(maintenanceRequest).Resolution != "resolved" {
		t.Fatal(saved, err)
	}
}
