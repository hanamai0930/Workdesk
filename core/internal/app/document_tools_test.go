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

func TestDocumentConversionRequiresPreviewedVersion(t *testing.T) {
	a := toolFixture(t)
	source := filepath.Join(a.Profile.ProgramRoot, "report.md")
	shown := []byte("# Preview\n")
	if err := os.WriteFile(source, shown, 0600); err != nil {
		t.Fatal(err)
	}
	params := map[string]any{"action": "convert", "format": "html", "source_format": "md",
		"name": "report.html", "expected_input_sha256": fmt.Sprintf("%x", sha256.Sum256(shown))}
	p := map[string]any{"project_id": "project", "confirm": true, "tool_version": documentVersion,
		"input_files": []any{"report.md"}, "parameters": params}
	if status, reply := postToolCommand(t, a, "tool.authorize", p); status != 200 {
		t.Fatalf("exact source rejected: %v", reply)
	}
	if err := os.WriteFile(source, []byte("later edit"), 0600); err != nil {
		t.Fatal(err)
	}
	if status, _ := postToolCommand(t, a, "tool.authorize", p); status == 200 {
		t.Fatal("conversion authorized against changed source")
	}
}

func TestResourceDocumentMergeKeepsExactOrderedVersions(t *testing.T) {
	a := toolFixture(t)
	first, second := ID(), ID()
	files := []any{}
	content := [][]byte{[]byte("%PDF-first"), []byte("%PDF-second")}
	err := a.write(func(s *storage.Session) error {
		for _, sql := range []string{
			"CREATE TABLE resource_space_items(id TEXT, revision INTEGER, kind TEXT, trashed_at REAL)",
			"CREATE TABLE resource_space_files(item_id TEXT, filename TEXT, mime TEXT, bytes INTEGER, sha256 TEXT, content BLOB)",
		} {
			if _, e := s.Execute(sql, nil); e != nil {
				return e
			}
		}
		for i, id := range []string{first, second} {
			raw := content[i]
			digest := fmt.Sprintf("%x", sha256.Sum256(raw))
			if _, e := s.Execute("INSERT INTO resource_space_items VALUES (?,1,'file',NULL)", []any{id}); e != nil {
				return e
			}
			if _, e := s.Execute("INSERT INTO resource_space_files VALUES (?,'source.pdf','application/pdf',?,?,?)", []any{id, len(raw), digest, raw}); e != nil {
				return e
			}
			files = append(files, map[string]any{"kind": "resource", "source": id, "revision": 1, "sha256": digest})
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	p := map[string]any{"project_id": "", "confirm": true, "tool_version": documentVersion,
		"input_files": files, "parameters": map[string]any{"action": "edit", "format": "pdf"}}
	status, reply := postToolCommand(t, a, "tool.authorize", p)
	if status != 200 {
		t.Fatalf("resource merge rejected: %v", reply)
	}
	auth := reply["receipt"].(map[string]any)["authorization_id"].(string)
	job := &Job{AuthorizationID: auth, OutputDir: filepath.Join(a.Profile.DataRoot, "results", "job")}
	req, release, err := a.documentRequest(job)
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	staged := req["input_files"].([]string)
	for i, f := range staged {
		raw, err := os.ReadFile(f)
		if err != nil || string(raw) != string(content[i]) {
			t.Fatalf("incorrect staged PDF at %d: %v", i, err)
		}
	}
	if err = a.write(func(s *storage.Session) error {
		_, e := s.Execute("UPDATE resource_space_items SET revision=2 WHERE id=?", []any{first})
		return e
	}); err != nil {
		t.Fatal(err)
	}
	if _, _, err = a.documentRequest(job); err == nil {
		t.Fatal("accepted an outdated resource revision")
	}
}

func TestDocumentGrantChecksOriginalInputAndParentBeforeDispatch(t *testing.T) {
	a := toolFixture(t)
	path := filepath.Join(a.Profile.ProgramRoot, "budget.xlsx")
	if err := os.WriteFile(path, []byte("template"), 0600); err != nil {
		t.Fatal(err)
	}
	err := a.write(func(s *storage.Session) error {
		for _, sql := range []string{"CREATE TABLE tasks(id TEXT,project_id TEXT,spec_hash TEXT,state TEXT,grant TEXT)", "CREATE TABLE attempts(id TEXT,task_id TEXT,started REAL,state TEXT,stop_requested INTEGER)", "INSERT INTO attempts VALUES('a','t',1,'RUNNING',0)"} {
			if _, err := s.Execute(sql, nil); err != nil {
				return err
			}
		}
		_, err := s.Execute("INSERT INTO tasks VALUES('t','project','h','RUNNING',?)", []any{fmt.Sprintf(`{"spec_hash":"h","expires_at":%f}`, now()+600)})
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	p := map[string]any{"task_id": "t", "attempt_id": "other", "spec_hash": "h", "project_id": "project", "confirm": true, "tool_version": documentVersion, "input_files": []any{"budget.xlsx"}, "parameters": map[string]any{"action": "edit", "format": "xlsx"}}
	if status, _ := postToolCommand(t, a, "tool.authorize", p); status == 200 {
		t.Fatal("accepted another attempt")
	}
	p["attempt_id"] = "a"
	status, r := postToolCommand(t, a, "tool.authorize", p)
	if status != 200 {
		t.Fatalf("authorize: %v", r)
	}
	id := r["receipt"].(map[string]any)["authorization_id"].(string)
	job := &Job{AuthorizationID: id, OutputDir: filepath.Join(a.Profile.DataRoot, "results", "job")}
	req, done, err := a.documentRequest(job)
	if err != nil {
		t.Fatal(err)
	}
	files := req["input_files"].([]string)
	data, err := os.ReadFile(files[0])
	done()
	if err != nil || string(data) != "template" || path == files[0] {
		t.Fatal("worker did not receive exact isolated template copy")
	}
	if err = os.WriteFile(path, []byte("drift"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, _, err = a.documentRequest(job); err == nil {
		t.Fatal("accepted modified template")
	}
	if status, _ = postToolCommand(t, a, "tool.revoke", map[string]any{"authorization_id": id}); status != 200 {
		t.Fatal("revoke failed")
	}
	if status, _ = postToolCommand(t, a, "tool.run", map[string]any{"authorization_id": id}); status == 200 {
		t.Fatal("revoked grant accepted")
	}
	status, r = postToolCommand(t, a, "tool.authorize", p)
	if status != 200 {
		t.Fatal(r)
	}
	id = r["receipt"].(map[string]any)["authorization_id"].(string)
	if err = a.write(func(s *storage.Session) error {
		_, e := s.Execute("UPDATE tasks SET grant=NULL WHERE id='t'", nil)
		return e
	}); err != nil {
		t.Fatal(err)
	}
	if status, _ = postToolCommand(t, a, "tool.run", map[string]any{"authorization_id": id}); status == 200 {
		t.Fatal("accepted revoked parent grant")
	}
}

func TestDocumentDeliveryRejectsDecisionsAndChangedBytes(t *testing.T) {
	a := toolFixture(t)
	j := Job{ID: ID(), ProjectID: "project", State: "COMPLETED", TaskID: "task", AttemptID: "attempt", DataRoot: a.Profile.DataRoot}
	j.OutputDir = filepath.Join(j.DataRoot, "results", j.ID)
	if err := os.MkdirAll(j.OutputDir, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(j.OutputDir, "report.md")
	f := Artifact{Path: path, SHA256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", RelativePath: "results/" + j.ID + "/report.md"}
	if err := os.WriteFile(path, nil, 0600); err != nil {
		t.Fatal(err)
	}
	j.Artifacts = []Artifact{f}
	raw, _ := json.Marshal(j)
	if err := a.write(func(s *storage.Session) error {
		_, e := s.Execute("INSERT INTO core_tool_jobs VALUES(?,?,?,?,?)", []any{j.ID, j.ProjectID, j.State, string(raw), now()})
		return e
	}); err != nil {
		t.Fatal(err)
	}
	payload := map[string]any{"confirm": true, "decision": "accept", "sha256": f.SHA256, "path": path, "invocation_id": j.ID}
	if err := verifyArtifact(j.OutputDir, f); err != nil {
		t.Fatal(err)
	}
	if status, _ := postToolCommand(t, a, "tool.decide", payload); status == 200 {
		t.Fatal("obsolete decision accepted")
	}
	if err := os.WriteFile(path, []byte("new version"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := verifyArtifact(j.OutputDir, f); err == nil {
		t.Fatal("changed delivery passed content verification")
	}
	if status, _ := postToolCommand(t, a, "tool.decide", payload); status == 200 {
		t.Fatal("accepted changed artifact")
	}
	rows, e := a.query("SELECT task_id,attempt_id FROM events WHERE kind='tool.decide'")
	if e != nil || len(rows) != 0 {
		t.Fatalf("unexpected decision: %v %v", rows, e)
	}
}
