package app

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"workdesk/core/internal/storage"
)

func TestWorkSurfaceBindsReadToInspectAndConsumesOneWrite(t *testing.T) {
	a := toolFixture(t)
	project := t.TempDir()
	if err := a.write(func(s *storage.Session) error {
		for _, sql := range []string{
			`CREATE TABLE tasks(id TEXT,project_id TEXT,spec_hash TEXT,spec TEXT,state TEXT)`,
			`CREATE TABLE attempts(id TEXT,task_id TEXT,state TEXT,stop_requested INT,started REAL,baseline TEXT)`,
			`CREATE TABLE collaboration(kind TEXT,id TEXT,data TEXT)`,
			`INSERT INTO tasks VALUES('t','project','spec','{"runtime_mode":"official","work_mode":"independent","work_scene":"computer"}','COMPLETED')`,
			`INSERT INTO attempts VALUES('a','t','COMPLETED',0,1,NULL)`,
		} {
			if _, err := s.Execute(sql, nil); err != nil {
				return err
			}
		}
		_, err := s.Execute("UPDATE projects SET root=? WHERE id='project'", []any{project})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	control := map[string]any{"control_id": 7, "control_hwnd": 456, "class_name": "Edit"}
	target := map[string]any{"hwnd": 123, "title": "fixture"}
	record := func(action string, receipt map[string]any) (string, string) {
		t.Helper()
		id := ID()
		receipt["action"], receipt["work_surface"], receipt["target"] = action, true, target
		raw, err := json.Marshal(receipt)
		if err != nil {
			t.Fatal(err)
		}
		digest := fmt.Sprintf("%x", sha256.Sum256(raw))
		rel := filepath.Join("results", id, "surface-receipt.json")
		path := filepath.Join(a.Profile.DataRoot, rel)
		if err = os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err = os.WriteFile(path, raw, 0600); err != nil {
			t.Fatal(err)
		}
		job := &Job{ID: id, ProjectID: "project", TaskID: "t", AttemptID: "a", SpecHash: "spec", State: "COMPLETED",
			WorkSurface: true, Action: action, ToolVersion: computerVersion, Artifacts: []Artifact{{RelativePath: filepath.ToSlash(rel), Bytes: int64(len(raw)), SHA256: digest}}}
		if err = a.write(func(s *storage.Session) error { return insertToolJob(s, job) }); err != nil {
			t.Fatal(err)
		}
		return id, digest
	}
	inspect, inspectHash := record("desktop.inspect", map[string]any{"controls": []any{control}})
	read, readHash := record("desktop.read", map[string]any{"control": control, "inspect_job_id": inspect, "inspect_sha256": inspectHash, "value": "before"})
	params := map[string]any{"work_surface": true, "action": "desktop.set", "inspect_job_id": inspect,
		"inspect_sha256": inspectHash, "read_job_id": read, "read_sha256": readHash, "text": "after"}
	payload := map[string]any{"project_id": "project", "task_id": "t", "attempt_id": "a", "spec_hash": "spec", "tool_version": computerVersion, "parameters": params, "confirm": true}
	authorize := func() string {
		t.Helper()
		status, response := postToolCommand(t, a, "tool.authorize", payload)
		if status != 200 {
			t.Fatal(response)
		}
		return str(response["receipt"].(map[string]any)["authorization_id"])
	}
	first := authorize()
	params["control_id"], params["control_hwnd"] = control["control_id"], control["control_hwnd"]
	second := authorize()
	params["control_id"] = -1
	if status, _ := postToolCommand(t, a, "tool.authorize", payload); status == 200 {
		t.Fatal("accepted a control other than the one bound to the read receipt")
	}
	params["control_id"] = control["control_id"]
	for key, bad := range map[string]any{"inspect_sha256": readHash, "read_job_id": inspect, "action": "desktop.invoke", "expected": "client value"} {
		old, had := params[key]
		params[key] = bad
		if status, _ := postToolCommand(t, a, "tool.authorize", payload); status == 200 {
			t.Fatalf("accepted invalid %s", key)
		}
		if had {
			params[key] = old
		} else {
			delete(params, key)
		}
	}
	if err := a.write(func(s *storage.Session) error {
		job, err := a.authorizedJob(s, ID(), map[string]any{"authorization_id": first})
		if err != nil {
			return err
		}
		if err = insertToolJob(s, job); err != nil {
			return err
		}
		if _, err = a.authorizedJob(s, ID(), map[string]any{"authorization_id": second}); err == nil {
			t.Error("duplicate set dispatched")
		}
		_, err = s.Execute(`INSERT INTO attempts VALUES('new','t','COMPLETED',0,2,NULL)`, nil)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if status, _ := postToolCommand(t, a, "tool.authorize", payload); status == 200 {
		t.Fatal("accepted a superseded turn")
	}
}

func TestWorkSurfaceUsesTurnWindowBeforeLegacySpec(t *testing.T) {
	a, p, _ := taskPartnerFixture(t)
	g := toolGrant{TaskID: str(p["task_id"]), AttemptID: str(p["attempt_id"]), ProjectID: "project", SpecHash: str(p["spec_hash"]), RequestID: "proposal",
		Parameters: map[string]any{"action": "desktop.inspect", "work_surface": true, "window_title": "Original"}}
	original := map[string]any{"hwnd": 1, "pid": 2, "process_start": "3", "class_name": "Fixture", "title": "Original"}
	selected := map[string]any{"hwnd": 4, "pid": 5, "process_start": "6", "class_name": "Fixture", "title": "Next"}
	spec, _ := json.Marshal(map[string]any{"runtime_mode": "official", "work_mode": "independent", "work_scene": "research", "computer_window": original})
	if err := a.write(func(s *storage.Session) error {
		if _, err := s.Execute("CREATE TABLE IF NOT EXISTS collaboration(kind TEXT,id TEXT,data TEXT)", nil); err != nil {
			return err
		}
		if _, err := s.Execute("UPDATE tasks SET spec=? WHERE id=?", []any{string(spec), g.TaskID}); err != nil {
			return err
		}
		if err := checkWorkSurfaceBinding(s, g); err != nil {
			return err
		}
		frozen, _ := json.Marshal(map[string]any{"computer_window": selected})
		if _, err := s.Execute("UPDATE attempts SET baseline=? WHERE id=?", []any{string(frozen), g.AttemptID}); err != nil {
			return err
		}
		if err := checkWorkSurfaceBinding(s, g); err == nil {
			t.Error("legacy grant still targets a superseded window")
		}
		g.Parameters["window_title"] = "Next"
		params, err := a.workSurfaceParameters(s, g)
		if err != nil || !sameDocumentValue(params["target"], selected) {
			t.Errorf("turn target %v, %v", params, err)
		}
		if _, err := s.Execute(`UPDATE attempts SET baseline='{"computer_window":null}' WHERE id=?`, []any{g.AttemptID}); err != nil {
			return err
		}
		if err := checkWorkSurfaceBinding(s, g); err == nil {
			t.Error("unselected turn bound a legacy window")
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}
