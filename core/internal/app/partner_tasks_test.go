package app

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"workdesk/core/internal/storage"
)

func TestProjectlessChatTaskUsesOnlyItsOwnRuntimeDirectory(t *testing.T) {
	a := toolFixture(t)
	id := ID()
	spec := map[string]any{"work_mode": "cooperative", "project_id": "", "materials": map[string]any{},
		"cooperative": map[string]any{"room_id": ID(), "discussion": "room"}}
	link := map[string]any{"parent_task_id": id, "workspace": filepath.Join(a.Profile.DataRoot, "tasks", id, "chat-work")}
	if !a.projectlessChatTask(spec, link, "workspace") || a.projectlessChatTask(spec, link, "full") {
		t.Fatal("projectless discussion must use the frozen workspace permission")
	}
	link["scene_mcp"] = []any{"tools"}
	if a.projectlessChatTask(spec, link, "workspace") {
		t.Fatal("projectless chat bound a scene tool")
	}
	delete(link, "scene_mcp")
	link["workspace"] = a.Profile.ProgramRoot
	if a.projectlessChatTask(spec, link, "workspace") {
		t.Fatal("projectless chat borrowed another directory")
	}
}

func installPartnerNativeFeaturesFixture(t *testing.T, a *App) {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("..", "..", "..", "src", "researchos", "workdesk", "partners", "native_features.json"))
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(a.pythonSources(), "researchos", "workdesk", "partners", "native_features.json")
	if err = os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
}

func taskPartnerFixture(t *testing.T) (*App, map[string]any, string) {
	t.Helper()
	a := partnerFixture(t)
	installPartnerNativeFeaturesFixture(t, a)
	p := map[string]any{"task_id": "parent-task", "attempt_id": "parent-attempt", "spec_hash": "parent-spec", "connection_id": "original-connection", "connection_revision": "7", "workspace": a.Profile.ProgramRoot, "prompt": "one exact original native turn"}
	spec, _ := json.Marshal(map[string]any{"execution": "partner_native", "provider": "codex", "partner_connection": map[string]any{"id": p["connection_id"], "revision": "7", "provider": "codex"}})
	if err := a.write(func(s *storage.Session) error {
		for _, sql := range []string{`CREATE TABLE tasks(id TEXT,spec TEXT,spec_hash TEXT,project_id TEXT,state TEXT)`, `CREATE TABLE attempts(id TEXT,task_id TEXT,state TEXT,workspace TEXT,stop_requested INTEGER,worker_instance TEXT,baseline TEXT,session_id TEXT,started REAL)`} {
			if _, err := s.Execute(sql, nil); err != nil {
				return err
			}
		}
		if _, err := s.Execute(`INSERT INTO tasks VALUES(?,?,?,?,?)`, []any{p["task_id"], string(spec), p["spec_hash"], "project", "RUNNING"}); err != nil {
			return err
		}
		_, err := s.Execute(`INSERT INTO attempts VALUES(?,?,?,?,?,?,?,?,?)`, []any{p["attempt_id"], p["task_id"], "RUNNING", p["workspace"], 0, a.Process, `{}`, "current-placeholder", 2})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	id := ID()
	hash := sha256.Sum256([]byte(str(p["prompt"])))
	putPartnerFixture(t, a, "run", map[string]any{"id": id, "mode": "run", "partner_id": "codex", "state": "STOP_UNKNOWN", "parent_task_id": p["task_id"], "parent_attempt_id": p["attempt_id"], "parent_spec_hash": p["spec_hash"], "parent_prompt_sha256": hex.EncodeToString(hash[:]), "connection_id": p["connection_id"], "connection_revision": 7})
	return a, p, id
}

func TestPartnerAccountRejectionBeforeDispatchAndPrivateEventFailure(t *testing.T) {
	a, _, id := taskPartnerFixture(t)
	putPartnerFixture(t, a, "run", map[string]any{"id": ID(), "account_id": "busy", "state": "RUNNING"})
	if err := a.write(func(s *storage.Session) error {
		if err := a.protectAccount(s, "other"); err != nil {
			t.Fatal(err)
		}
		return a.protectAccount(s, "busy")
	}); err != errPartnerAccountBusy {
		t.Fatalf("ambiguous admission error %v", err)
	}
	if err := a.partnerEvent(id, map[string]any{"type": "diagnostic", "text": "one"}); err != nil {
		t.Fatal(err)
	}
	rows, err := a.query("SELECT seq FROM core_partner_events WHERE run_id=?", id)
	if err != nil || len(rows) != 1 {
		t.Fatal("expected exactly one event")
	}
	diagnostic := partnerEventFailure(&storage.DBError{Code: 5, Message: "sensitive"}).Error()
	if strings.Contains(diagnostic, "sensitive") || !strings.Contains(diagnostic, "5") {
		t.Fatal("must keep only the code")
	}
}

func TestPartnerTaskResumeRequiresExactCompletedOriginal(t *testing.T) {
	a, p, _ := taskPartnerFixture(t)
	exactRelease := "codex-0.172.0-windows-amd64-e80bd26204520581"
	prior := map[string]any{"id": ID(), "mode": "run", "partner_id": "codex", "state": "COMPLETED", "parent_task_id": p["task_id"], "parent_attempt_id": "old-attempt", "parent_spec_hash": "old-spec", "connection_id": p["connection_id"], "connection_revision": 7, "account_id": "old-account", "secret_version": "old-key", "release_id": exactRelease, "session_id": "original-session", "workspace": p["workspace"], "local_exit_confirmed": true, "connection_snapshot": map[string]any{"route": "api", "api_provider": "deepseek", "model": "fixture-model"}}
	prior["result"] = map[string]any{"type": "result", "completion_scope": "OFFICIAL_NATIVE_TURN", "run_id": prior["id"], "partner_id": prior["partner_id"], "session_id": prior["session_id"]}
	putPartnerFixture(t, a, "run", prior)
	if err := a.write(func(s *storage.Session) error {
		_, err := s.Execute(`INSERT INTO attempts VALUES(?,?,?,?,?,?,?,?,?)`, []any{prior["parent_attempt_id"], p["task_id"], "COMPLETED", p["workspace"], 0, a.Process, `{}`, prior["session_id"], 1})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	resume := map[string]any{"resume_attempt_id": prior["parent_attempt_id"], "resume_run_id": prior["id"], "resume_session": prior["session_id"]}
	baseline, _ := json.Marshal(map[string]any{"partner_resume": resume})
	for k, v := range resume {
		p[k] = v
	}
	parent := map[string]any{"baseline": string(baseline), "workspace": p["workspace"]}
	binding := map[string]any{"provider": "codex", "version": "0.172.0", "release_id": exactRelease, "route": "api", "api_provider": "deepseek"}
	connection := map[string]any{"id": p["connection_id"], "revision": 7, "release_id": prior["release_id"], "route": "api", "api_provider": "deepseek", "model": "fixture-model"}
	account := map[string]any{"id": prior["account_id"], "secret_version": prior["secret_version"]}
	if actual, err := a.partnerTaskResume(p, parent, binding, connection, account, "workspace"); err != nil || !samePartnerResume(actual, resume) {
		t.Fatalf("exact completed session: %v", err)
	}
	for _, change := range []struct {
		row map[string]any
		key string
		bad any
	}{{p, "resume_session", "another-session"}, {p, "resume_attempt_id", nil}, {parent, "workspace", "another-workspace"}, {binding, "version", "unreviewed-version"}, {binding, "release_id", "unreviewed-package"}, {account, "id", "another-account"}, {account, "secret_version", "rotated-key"}, {connection, "release_id", "changed-release"}, {connection, "revision", 8}, {connection, "route", "account"}, {connection, "api_provider", "changed-api"}, {connection, "model", "changed-model"}} {
		old := change.row[change.key]
		change.row[change.key] = change.bad
		if _, err := a.partnerTaskResume(p, parent, binding, connection, account, "workspace"); err == nil {
			t.Errorf("accepted mismatched %s", change.key)
		}
		change.row[change.key] = old
	}
	// A new model on the original connection starts a separate native session.
	for _, key := range partnerResumeKeys {
		delete(p, key)
	}
	handoff := map[string]any{"prior_attempt_id": prior["parent_attempt_id"], "prior_session_id": prior["session_id"], "prior_run_id": prior["id"], "connection_id": p["connection_id"], "connection_revision": "7"}
	baseline, _ = json.Marshal(map[string]any{"partner_handoff": handoff})
	parent["baseline"] = string(baseline)
	binding["id"], binding["revision"] = p["connection_id"], "7"
	// Same-model fallback must retain the permission, account, route and completed session.
	handoff["reason"] = "workspace_context"
	baseline, _ = json.Marshal(map[string]any{"partner_handoff": handoff})
	parent["baseline"] = string(baseline)
	prior["resolved_permission"] = map[string]any{"value": "full"}
	putPartnerFixture(t, a, "run", prior)
	if _, e := a.partnerTaskResume(p, parent, binding, connection, account, "full"); e == nil {
		t.Fatal("bypassed verified native resume")
	}
	limited := "codex-0.174.0-windows-amd64-347f30bf0aec023d"
	prior["release_id"], connection["release_id"], binding["release_id"], binding["version"] = limited, limited, limited, "0.174.0"
	putPartnerFixture(t, a, "run", prior)
	if r, e := a.partnerTaskResume(p, parent, binding, connection, account, "full"); e != nil || len(r) != 0 {
		t.Fatalf("same-model context handoff: %v", e)
	}
	if _, e := a.partnerTaskResume(p, parent, binding, connection, account, "workspace"); e == nil {
		t.Fatal("changed access on context handoff")
	}
	connection["model"] = "new-model"
	if _, e := a.partnerTaskResume(p, parent, binding, connection, account, "full"); e == nil {
		t.Fatal("changed model on context handoff")
	}
	prior["release_id"], connection["release_id"], binding["release_id"], binding["version"] = exactRelease, exactRelease, exactRelease, "0.172.0"
	putPartnerFixture(t, a, "run", prior)
	delete(handoff, "reason")
	baseline, _ = json.Marshal(map[string]any{"partner_handoff": handoff})
	parent["baseline"] = string(baseline)
	connection["model"] = "new-model"
	if r, e := a.partnerTaskResume(p, parent, binding, connection, account, "workspace"); e != nil || len(r) != 0 {
		t.Fatalf("fresh session handoff: %v", e)
	}
	for _, change := range []struct {
		row   map[string]any
		field string
	}{{binding, "provider"}, {binding, "id"}, {binding, "revision"}, {account, "id"}, {account, "secret_version"}, {connection, "api_provider"}, {connection, "route"}, {connection, "release_id"}} {
		saved := change.row[change.field]
		change.row[change.field] = "wrong"
		if _, err := a.partnerTaskResume(p, parent, binding, connection, account, "workspace"); err == nil {
			t.Fatalf("changed %s during model switch", change.field)
		}
		change.row[change.field] = saved
	}
	handoff["prior_run_id"] = "wrong"
	baseline, _ = json.Marshal(map[string]any{"partner_handoff": handoff})
	parent["baseline"] = string(baseline)
	if _, e := a.partnerTaskResume(p, parent, binding, connection, account, "workspace"); e == nil {
		t.Fatal("accepted wrong handoff run")
	}
	baseline, _ = json.Marshal(map[string]any{"partner_resume": resume})
	parent["baseline"] = string(baseline)
	for k, v := range resume {
		p[k] = v
	}
	prior["state"], prior["local_exit_confirmed"] = "STOP_UNKNOWN", false
	putPartnerFixture(t, a, "run", prior)
	if _, err := a.partnerTaskResume(p, parent, binding, connection, account, "workspace"); err == nil {
		t.Fatal("resumed ambiguous turn")
	}
}

func TestPartnerTaskIdempotentOriginalRunAndExactParentPolling(t *testing.T) {
	a, p, id := taskPartnerFixture(t)
	for i := 0; i < 2; i++ {
		value, err := a.partnerTask("partner.task.start", p)
		if err != nil || value.(map[string]any)["run"].(map[string]any)["id"] != id {
			t.Fatalf("original run: %v", err)
		}
	}
	rows, err := a.partnerObjects("run")
	if err != nil || len(rows) != 1 || len(a.partnerProcesses) != 0 {
		t.Fatal("ambiguous parent dispatch was repeated")
	}
	p["run_id"] = id
	if _, err = a.partnerTask("partner.task.poll", p); err != nil {
		t.Fatal(err)
	}
	p["run_id"] = ID()
	if _, err = a.partnerTask("partner.task.poll", p); err == nil {
		t.Fatal("foreign run was accepted")
	}
	p["run_id"] = id
	p["prompt"] = "changed prompt"
	if _, err = a.partnerTask("partner.task.start", p); err == nil {
		t.Fatal("changed message reused original dispatch")
	}
	p["spec_hash"] = "different spec"
	if _, err = a.partnerTask("partner.task.poll", p); err == nil {
		t.Fatal("stale parent spec accepted")
	}
	if !uuidPattern.MatchString(taskPartnerCommandID("start", "parent-task", "parent-attempt")) {
		t.Fatal("invalid exact command identity")
	}
}

func TestPartnerTaskStoppedBeforeStartNeverCreatesReplacement(t *testing.T) {
	a, p, id := taskPartnerFixture(t)
	if err := a.write(func(s *storage.Session) error {
		if _, err := s.Execute(`DELETE FROM core_partner_objects WHERE kind='run' AND id=?`, []any{id}); err != nil {
			return err
		}
		_, err := s.Execute(`UPDATE attempts SET stop_requested=1,state='STOP_REQUESTED'`, nil)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := a.partnerTask("partner.task.start", p); err == nil {
		t.Fatal("stopped parent admitted work")
	}
	rows, _ := a.partnerObjects("run")
	if len(rows) != 0 || len(a.partnerProcesses) != 0 {
		t.Fatal("replacement was created")
	}
}

func TestPartnerTaskMCPRequiresExactTransportAndProjectScope(t *testing.T) {
	a, p, _ := taskPartnerFixture(t)
	binding := map[string]any{"provider": "grok", "version": "1.0.92", "release_id": "grok-1.0.92-windows-amd64-366e4ad2078f11e9", "route": "api", "api_provider": "deepseek"}
	config := map[string]any{"transport": "stdio", "cwd": p["workspace"]}
	servers := []any{map[string]any{"name": "local_test", "config": config}}
	if err := a.checkPartnerTaskMCP(servers, binding, "workspace", p["workspace"]); err != nil {
		t.Fatalf("recorded stdio MCP with exact parent scope: %v", err)
	}
	config["cwd"] = "another-cwd"
	if err := a.checkPartnerTaskMCP(servers, binding, "workspace", p["workspace"]); err == nil {
		t.Fatal("unrepresentable stdio scope accepted")
	}
	config["transport"] = "unreviewed"
	if err := a.checkPartnerTaskMCP(servers, binding, "workspace", p["workspace"]); err == nil {
		t.Fatal("unreviewed transport accepted")
	}
	config["transport"] = "http"
	binding["release_id"] = "grok-1.0.92-windows-amd64-unreviewed"
	if err := a.checkPartnerTaskMCP(servers, binding, "workspace", p["workspace"]); err == nil {
		t.Fatal("same version without exact release evidence was accepted")
	}
}

func TestMigratedWorkEndpointsKeepProvenDeepSeekCapabilities(t *testing.T) {
	a, p, _ := taskPartnerFixture(t)
	servers := []any{map[string]any{"name": "task_fixture", "config": map[string]any{"transport": "http"}}}
	for _, tt := range []struct{ partner, version, release string }{
		{"gemini", "1.5.25", "gemini-1.5.25-windows-amd64-78b68aa31b0ad7f5"},
		{"grok", "2.0.9", "grok-2.0.9-windows-amd64-06e305fc890b800c"},
	} {
		t.Run(tt.partner, func(t *testing.T) {
			binding := map[string]any{"provider": tt.partner, "version": tt.version, "release_id": tt.release,
				"route": "api", "api_provider": "deepseek"}
			release, err := a.partnerNativeRelease(binding)
			if err != nil || release.Resume.Method != "session/load" || !release.Resume.Automatic || !release.Resume.supports(binding, "workspace") {
				t.Fatalf("recorded session/load lacks an exact DeepSeek binding: %+v (%v)", release, err)
			}
			if err := a.checkPartnerTaskMCP(servers, binding, "workspace", p["workspace"]); err != nil {
				t.Fatalf("verified DeepSeek route could not attach task HTTP MCP: %v", err)
			}
			local := []any{map[string]any{"name": "task_local_fixture", "config": map[string]any{
				"transport": "stdio", "cwd": p["workspace"],
			}}}
			if err := a.checkPartnerTaskMCP(local, binding, "workspace", p["workspace"]); err != nil {
				t.Fatalf("verified DeepSeek route could not attach project-local MCP: %v", err)
			}
			if a.checkPartnerTaskMCP(local, binding, "workspace", "different-project") == nil {
				t.Fatal("stdio process admitted outside the verified project scope")
			}
			binding["route"] = "account"
			if release.Resume.supports(binding, "workspace") || a.checkPartnerTaskMCP(servers, binding, "workspace", p["workspace"]) == nil {
				t.Fatal("the DeepSeek receipt must not certify the official account route")
			}
		})
	}
}

func TestPartnerTaskModelRecoveryValidatesOldRunBeforeHandoff(t *testing.T) {
	a, p, _ := taskPartnerFixture(t)
	old := map[string]any{"id": ID(), "mode": "run", "state": "FAILED", "partner_id": "codex", "parent_task_id": p["task_id"], "parent_attempt_id": "failed",
		"session_id": "placeholder", "workspace": p["workspace"], "local_exit_confirmed": true, "release_id": "release", "account_id": "account", "secret_version": "secret-ref",
		"connection_id": p["connection_id"], "connection_revision": 7, "error": legacyCodexModelRejection}
	putPartnerFixture(t, a, "run", old)
	if err := a.write(func(s *storage.Session) error {
		if _, err := s.Execute("INSERT INTO attempts VALUES(?,?,?,?,?,?,?,?,?)", []any{"failed", p["task_id"], "FAILED", p["workspace"], 0, a.Process, "{}", "placeholder", 1}); err != nil {
			return err
		}
		event, _ := json.Marshal(map[string]any{"type": "error", "error_class": "NativeRejected", "receipt_unknown": false, "error": legacyCodexModelRejection})
		_, err := s.Execute("INSERT INTO core_partner_events(run_id,at,data) VALUES(?,?,?)", []any{old["id"], now(), string(event)})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	ref, _ := json.Marshal(map[string]any{"partner_model_recovery": map[string]any{"prior_attempt_id": "failed", "prior_run_id": old["id"], "prior_session_id": "placeholder"}})
	parent := map[string]any{"workspace": p["workspace"], "baseline": string(ref)}
	binding := map[string]any{"provider": "codex", "model": "chosen"}
	connection := map[string]any{"id": p["connection_id"], "revision": 7, "release_id": "release"}
	account := map[string]any{"id": "account", "secret_version": "secret-ref"}
	check := func() error {
		_, err := a.partnerTaskResume(p, parent, binding, connection, account, "workspace")
		return err
	}
	if err := check(); err != nil {
		t.Fatal(err)
	}
	if err := a.write(func(s *storage.Session) error {
		_, err := s.Execute("INSERT INTO core_partner_events(run_id,at,data) VALUES(?,?,?)", []any{old["id"], now(), `{"kind":"native_turn_bound","type":"event"}`})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if check() == nil {
		t.Fatal("a turn-bound failure was accepted as a model preflight")
	}
}
