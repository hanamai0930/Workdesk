package app

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"workdesk/core/internal/storage"
)

func TestWorkspaceCollaborationMCPExposesOnlyFrozenRole(t *testing.T) {
	a := &App{}
	config := map[string]any{}
	run := map[string]any{"workspace_collaboration": map[string]any{"role": "复核", "unit_key": "review", "internal": "never returned"}}
	closeServer, err := a.documentMCP(context.Background(), run, config, &partnerProcess{})
	if err != nil {
		t.Fatal(err)
	}
	defer closeServer()
	definition := config["scene_mcp"].([]any)[0].(map[string]any)
	if definition["name"] != "workdesk_collaboration" {
		t.Fatal(definition["name"])
	}
	endpoint := definition["config"].(map[string]any)["url"].(string)
	call := func(body string) map[string]any {
		t.Helper()
		res, err := http.Post(endpoint, "application/json", strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		var value struct{ Result map[string]any }
		if err = json.NewDecoder(res.Body).Decode(&value); err != nil || res.StatusCode != 200 || value.Result == nil {
			t.Fatal(res.StatusCode, value, err)
		}
		return value.Result
	}
	list := call(`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)["tools"].([]any)
	if len(list) != 1 || list[0].(map[string]any)["name"] != "workdesk_collaboration_role" {
		t.Fatal(list)
	}
	result := call(`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"workdesk_collaboration_role","arguments":{}}}`)
	contract := result["content"].([]any)[0].(map[string]any)["text"].(string)
	if !strings.Contains(contract, `"unit_key":"review"`) || strings.Contains(contract, "internal") {
		t.Fatal(contract)
	}
	result = call(`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"workdesk_collaboration_role","arguments":{"unit_key":"deliver"}}}`)
	if result["isError"] != true {
		t.Fatal(result)
	}
}

func TestNativeSurfaceReviewWindowMCPAndImage(t *testing.T) {
	a, p, rid := taskPartnerFixture(t)
	target := map[string]any{"hwnd": 123, "pid": 456, "process_start": "1334567", "class_name": "Fixture", "title": "Window"}
	spec, _ := json.Marshal(map[string]any{"work_scene": "computer", "work_mode": "independent", "runtime_mode": "official", "computer_window": target})
	if err := a.write(func(s *storage.Session) error {
		if _, err := s.Execute("CREATE TABLE IF NOT EXISTS collaboration(kind TEXT,id TEXT,data TEXT)", nil); err != nil {
			return err
		}
		_, err := s.Execute("UPDATE tasks SET spec=? WHERE id=?", []any{string(spec), p["task_id"]})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	run := map[string]any{"id": rid, "state": "RUNNING", "mode": "run", "parent_task_id": p["task_id"], "parent_attempt_id": p["attempt_id"],
		"parent_spec_hash": p["spec_hash"], "project_id": "project", "process_instance": a.Process, "computer_window": target}
	putPartnerFixture(t, a, "run", run)
	config := map[string]any{}
	closeServer, err := a.documentMCP(context.Background(), run, config, &partnerProcess{})
	if err != nil {
		t.Fatal(err)
	}
	defer closeServer()
	endpoint := config["scene_mcp"].([]any)[0].(map[string]any)["config"].(map[string]any)["url"].(string)
	res, err := http.Post(endpoint, "application/json", strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`))
	if err != nil {
		t.Fatal(err)
	}
	var list struct {
		Result struct{ Tools []struct{ Name string } }
	}
	err = json.NewDecoder(res.Body).Decode(&list)
	res.Body.Close()
	if err != nil || len(list.Result.Tools) != 1 || list.Result.Tools[0].Name != "workdesk_computer" {
		t.Fatal(list, err)
	}
	ask := map[string]any{"operation_id": "first", "action": "desktop.inspect"}
	q, err := a.proposeSurface(run, ask)
	if err != nil {
		t.Fatal(err)
	}
	retry, err := a.proposeSurface(run, ask)
	if err != nil || retry["id"] != q["id"] {
		t.Fatal(retry, err)
	}
	if _, err = a.proposeSurface(run, map[string]any{"operation_id": "first", "action": "desktop.inspect", "window_title": "another"}); err == nil {
		t.Fatal("accepted model target")
	}
	grant := map[string]any{"request_id": q["id"], "confirm": true, "project_id": q["project_id"], "task_id": q["task_id"],
		"attempt_id": q["attempt_id"], "spec_hash": q["spec_hash"], "tool_version": computerVersion, "input_files": []any{}, "parameters": q["parameters"]}
	authorize := func() error {
		_, e := a.toolCommand(map[string]any{"id": q["authorization_id"], "kind": "tool.authorize", "payload": grant})
		return e
	}
	grant["parameters"] = map[string]any{"work_surface": true, "action": "desktop.inspect", "window_title": "another"}
	if authorize() == nil {
		t.Fatal("approved changed window")
	}
	grant["parameters"] = q["parameters"]
	if err := authorize(); err != nil {
		t.Fatal(err)
	}
	if err := a.write(func(s *storage.Session) error {
		_, e := s.Execute("UPDATE attempts SET stop_requested=1", nil)
		return e
	}); err != nil {
		t.Fatal(err)
	}
	if _, err = a.toolCommand(map[string]any{"id": q["command_id"], "kind": "tool.run", "payload": map[string]any{"authorization_id": q["authorization_id"]}}); err == nil {
		t.Fatal("dispatched after stop")
	}

	// The completed job for this exact authorization is the only source of the MCP image.
	if err := a.write(func(s *storage.Session) error {
		_, e := s.Execute("UPDATE attempts SET stop_requested=0", nil)
		return e
	}); err != nil {
		t.Fatal(err)
	}
	imageQ := map[string]any{}
	for k, v := range q {
		imageQ[k] = v
	}
	imageQ["authorization_id"], imageQ["command_id"] = ID(), ID()
	imageQ["parameters"] = map[string]any{"action": "desktop.view"}
	png, _ := base64.StdEncoding.DecodeString("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aS3sAAAAASUVORK5CYII=")
	job := Job{ID: ID(), ProjectID: "project", TaskID: str(q["task_id"]), AttemptID: str(q["attempt_id"]), SpecHash: str(q["spec_hash"]),
		ToolVersion: computerVersion, WorkSurface: true, Action: "desktop.view", AuthorizationID: str(imageQ["authorization_id"]), CommandID: str(imageQ["command_id"]), State: "COMPLETED"}
	receipt, _ := json.Marshal(map[string]any{"work_surface": true, "action": "desktop.view", "target": target})
	for name, raw := range map[string][]byte{"surface-receipt.json": receipt, "window.png": png} {
		rel := filepath.Join("results", job.ID, name)
		path := filepath.Join(a.Profile.DataRoot, rel)
		if err = os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err = os.WriteFile(path, raw, 0600); err != nil {
			t.Fatal(err)
		}
		mime := "application/json"
		if name == "window.png" {
			mime = "image/png"
		}
		job.Artifacts = append(job.Artifacts, Artifact{RelativePath: filepath.ToSlash(rel), SHA256: fmt.Sprintf("%x", sha256.Sum256(raw)), Bytes: int64(len(raw)), Mime: mime})
	}
	if err = a.write(func(s *storage.Session) error { return insertToolJob(s, &job) }); err != nil {
		t.Fatal(err)
	}
	reply := map[string]any{"invocation_id": job.ID}
	content, err := a.surfaceMCPResult(imageQ, reply)
	if err != nil || len(content) != 2 || content[1].(map[string]any)["data"] != base64.StdEncoding.EncodeToString(png) {
		t.Fatal(content, err)
	}
	imageQ["attempt_id"] = "other"
	if _, err = a.surfaceMCPResult(imageQ, reply); err == nil {
		t.Fatal("returned image to another turn")
	}
}
