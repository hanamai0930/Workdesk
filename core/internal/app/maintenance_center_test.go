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

func TestWorkspaceMaintenanceSource(t *testing.T) {
	a := toolFixture(t)
	link := "#workspace/" + ID()
	for _, route := range []string{"#workspace", link + "/group/chat", link + "/group/work"} {
		id := ID()
		_, err := a.toolCommand(map[string]any{"id": id, "kind": "maintenance.report",
			"payload": map[string]any{"request": "预览按钮未响应", "source_route": route, "source_label": "工作台"}})
		if err != nil {
			t.Fatal(err)
		}
		view, err := a.maintenanceView(id)
		if err != nil {
			t.Fatal(err)
		}
		row := view.(maintenanceRequest)
		if row.SourceRoute != route || row.TaskID != "" || row.State != "REPORTED" {
			t.Fatal("report should save only the validated source and wait for explicit start")
		}
	}
	for _, route := range []string{link + "/kimi/chat", link + "/group/chat/message/" + ID(),
		link + "/group/work/task/" + ID(), "#workspace//group/chat", link + "/group/chat?text=hidden"} {
		_, err := a.toolCommand(map[string]any{"id": ID(), "kind": "maintenance.propose",
			"payload": map[string]any{"request": "预览快捷键", "source_route": route}})
		if err == nil {
			t.Fatal("invalid workspace route accepted", route)
		}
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

func TestMaintenancePendingRequestsBelongToCurrentTurn(t *testing.T) {
	a := toolFixture(t)
	if err := a.DB.MigratePartners(); err != nil {
		t.Fatal(err)
	}
	err := a.write(func(s *storage.Session) error {
		for _, sql := range []string{
			"CREATE TABLE tasks(id TEXT PRIMARY KEY,state TEXT)",
			"CREATE TABLE attempts(id TEXT PRIMARY KEY,task_id TEXT,started REAL,result TEXT)",
			"INSERT INTO tasks VALUES('ticket-task','WAITING_APPROVAL')",
			"INSERT INTO attempts VALUES('first','ticket-task',1,'{}'),('second','ticket-task',1,'{}')",
		} {
			if _, err := s.Execute(sql, nil); err != nil {
				return err
			}
		}
		for _, attempt := range []string{"first", "second"} {
			run := map[string]any{"id": "run-" + attempt, "state": "WAITING_APPROVAL", "parent_task_id": "ticket-task", "parent_attempt_id": attempt,
				"resolved_permission": map[string]any{"value": "workspace"},
				"pending_requests":    []any{map[string]any{"id": "request-" + attempt, "kind": "approval"}}}
			if err := putPartner(s, "run", run); err != nil {
				return err
			}
		}
		current := maintenanceRequest{TaskID: "ticket-task", AttemptID: "second"}
		if err := populateMaintenanceTask(s, &current); err != nil {
			return err
		}
		if current.RunAccess != "workspace" || current.PendingRun == nil || current.PendingRun.ID != "run-second" || !strings.Contains(string(current.PendingRun.Requests), "request-second") {
			t.Fatal(current)
		}
		for _, attempt := range []string{"first", ""} {
			stale := maintenanceRequest{TaskID: "ticket-task", AttemptID: attempt}
			if err := populateMaintenanceTask(s, &stale); err != nil {
				return err
			}
			if stale.PendingRun != nil || stale.RunAccess != "" {
				t.Fatalf("stale turn exposed request: %+v", stale)
			}
		}
		if _, err := s.Execute("UPDATE tasks SET state='COMPLETED'", nil); err != nil {
			return err
		}
		completed := maintenanceRequest{TaskID: "ticket-task", AttemptID: "second"}
		if err := populateMaintenanceTask(s, &completed); err != nil {
			return err
		}
		if completed.PendingRun != nil {
			t.Fatal("completed turn exposed a stale request")
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
