package app

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"net/http"
	"strings"
	"testing"
	"time"
	"workdesk/core/internal/storage"
)

func TestControlMCPWorkspaceAndRelease(t *testing.T) {
	a, p, _ := taskPartnerFixture(t)
	parent, spec, err := a.partnerTaskParent(p)
	if err != nil {
		t.Fatal(err)
	}
	spec["work_mode"], spec["project_id"] = "independent", parent["project_id"]
	if err := a.write(func(s *storage.Session) error {
		for _, q := range []string{
			`CREATE TABLE collaboration(kind TEXT,id TEXT,data TEXT,PRIMARY KEY(kind,id))`,
			`INSERT INTO collaboration VALUES('workspace_chat','next','{"project_id":"project"}')`,
			`INSERT INTO collaboration VALUES('workspace_work','workspace-work:parent-task',
				'{"task_id":"parent-task","project_id":"project","partner_id":"codex","instructions":[
				{"attempt_id":"prior","origin":{"chat_id":"first"}},{"attempt_id":"parent-attempt","origin":{"chat_id":"next"}}]}')`,
		} {
			if _, err := s.Execute(q, nil); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	for _, access := range []string{"workspace", "auto", "full", "coordination_readonly", "computer_only", ""} {
		want := access == "workspace" || access == "auto" || access == "full"
		if a.workspaceControlWork(parent, spec, access) != want {
			t.Fatalf("wrong admission for %q", access)
		}
	}
	for key, value := range map[string]any{"work_mode": "cooperative", "interaction": "chat", "plan_only": true,
		"cooperative": map[string]any{"room_reading": "plan"}, "provider": "kimi", "execution": "other", "project_id": ""} {
		changed := maps.Clone(spec)
		changed[key] = value
		if a.workspaceControlWork(parent, changed, "workspace") {
			t.Fatalf("allowed unrelated %s", key)
		}
	}
	for key, value := range map[string]any{"id": "other", "attempt_id": "prior", "project_id": ""} {
		changed := maps.Clone(parent)
		changed[key] = value
		if a.workspaceControlWork(changed, spec, "workspace") {
			t.Fatalf("accepted stale %s", key)
		}
	}
	for _, field := range []string{"source_collaboration", "privacy_floor"} {
		if err := a.write(func(s *storage.Session) error {
			path := "$.instructions[#-1]." + field
			_, err := s.Execute(`UPDATE collaboration SET data=json_set(data,?,1) WHERE kind='workspace_work'`, []any{path})
			return err
		}); err != nil || a.workspaceControlWork(parent, spec, "workspace") {
			t.Fatal("restricted instruction admission", field, err)
		}
		if err := a.write(func(s *storage.Session) error {
			_, err := s.Execute(`UPDATE collaboration SET data=json_remove(data,?) WHERE kind='workspace_work'`, []any{"$.instructions[#-1]." + field})
			return err
		}); err != nil {
			t.Fatal(err)
		}
	}
	// A new memory preference limits recall, not the native transport.
	if err := a.write(func(s *storage.Session) error {
		_, err := s.Execute(`UPDATE collaboration SET data=json_set(data,
			'$.instructions[#-1].memory_policy_version',3,
			'$.instructions[#-1].privacy_floor',json('{"forbidden":true}'),
			'$.privacy_floor',json('{"forbidden":true}')) WHERE kind='workspace_work'`, nil)
		return err
	}); err != nil || !a.workspaceControlWork(parent, spec, "workspace") {
		t.Fatal("memory preference changed the tool grant", err)
	}
	if err := a.write(func(s *storage.Session) error {
		_, err := s.Execute(`INSERT INTO collaboration VALUES('work_project','work-project:project','{"workspace_kind":"pure"}')`, nil)
		return err
	}); err != nil || a.workspaceControlWork(parent, spec, "workspace") {
		t.Fatal("pure chat admission", err)
	}
	servers := []any{map[string]any{"config": map[string]any{"transport": "http"}}}
	for _, test := range []struct {
		partner, version, release string
		allowed                   bool
	}{
		{"kimi", "2.8.0", "kimi-2.8.0-windows-amd64-94a3c94be41b0d78", true},
		{"deepseek", "0.2.2-rc.5", "deepseek-0.2.2-rc.5-windows-amd64-c4b343ff0602332a", true},
		{"codex", "0.172.0", "codex-0.172.0-windows-amd64-e80bd26204520581", true},
		{"codex", "0.180.0", "codex-0.180.0-windows-amd64-a821cdf7a2df4874", false},
	} {
		binding := map[string]any{"provider": test.partner, "version": test.version, "route": "account", "release_id": test.release}
		if (a.checkPartnerTaskMCP(servers, binding, "workspace", p["workspace"]) == nil) != test.allowed {
			t.Errorf("unexpected HTTP eligibility for %s", test.release)
		}
		if a.supportsControlOnly(binding, "workspace") != (test.partner == "codex" && test.version == "0.180.0") ||
			a.supportsControlOnly(binding, "auto") || a.supportsControlOnly(binding, "coordination_readonly") {
			t.Errorf("unexpected control-only eligibility for %s", test.release)
		}
		binding["route"] = "api"
		if a.supportsControlOnly(binding, "workspace") {
			t.Errorf("unexpected API admission for %s", test.release)
		}
	}
}

func controlMCPFixture(t *testing.T) (*App, map[string]any) {
	t.Helper()
	a, p, rid := taskPartnerFixture(t)
	run := map[string]any{"id": rid, "mode": "run", "state": "RUNNING", "project_id": "project",
		"parent_task_id": p["task_id"], "parent_attempt_id": p["attempt_id"], "parent_spec_hash": p["spec_hash"],
		"process_instance": a.Process, "control_mcp": true, "resolved_permission": map[string]any{"value": "workspace"}}
	putPartnerFixture(t, a, "run", run)
	return a, run
}

func controlMCPPost(t *testing.T, url, request string) map[string]any {
	t.Helper()
	client := &http.Client{Timeout: 3 * time.Second}
	response, err := client.Post(url, "application/json", strings.NewReader(request))
	if err != nil {
		t.Fatal("local MCP did not respond")
	}
	defer response.Body.Close()
	var msg struct{ Result map[string]any }
	if response.StatusCode != http.StatusOK || json.NewDecoder(response.Body).Decode(&msg) != nil || msg.Result == nil {
		t.Fatal("invalid MCP response", response.StatusCode)
	}
	return msg.Result
}

func TestControlMCPOnlyBoundOperationsAndReceipts(t *testing.T) {
	a, run := controlMCPFixture(t)
	control := a.controlForRun(run)
	calls := make(chan map[string]any, 12)
	control.call = func(ctx context.Context, method string, params, out any) error {
		request := params.(map[string]any)
		if method != "workspace.control" || len(request) != 9 {
			t.Error("unexpected control method or fields")
		}
		if _, ok := ctx.Deadline(); !ok {
			t.Error("missing timeout")
		}
		calls <- request
		switch request["arguments"].(map[string]any)["action"] {
		case "project_find":
			*out.(*map[string]any) = map[string]any{"projects": []any{map[string]any{"title": "河道", "task_id": request["task_id"]}}}
		case "credit_change":
			*out.(*map[string]any) = map[string]any{"error": "本次未开放"}
		case "usage_status":
			return errors.New("private bridge detail")
		default:
			*out.(*map[string]any) = map[string]any{"state": "pending", "call_id": request["call_id"], "run_id": request["run_id"]}
		}
		return nil
	}
	config := map[string]any{}
	closeServer, err := a.taskMCP(context.Background(), run, config, &partnerProcess{}, control)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(closeServer)
	definition := config["scene_mcp"].([]any)[0].(map[string]any)
	url := str(definition["config"].(map[string]any)["url"])
	list := controlMCPPost(t, url, `{"jsonrpc":"2.0","id":0,"method":"tools/list"}`)["tools"].([]any)
	if definition["name"] != "workdesk_control" || len(list) != 2 {
		t.Fatal("unexpected implicit document or window tool")
	}
	for i, size := range []int{12, 25} {
		tool := list[i].(map[string]any)
		schema := tool["inputSchema"].(map[string]any)
		properties := schema["properties"].(map[string]any)
		action := properties["action"].(map[string]any)
		if tool["name"] != controlTools[i].name || schema["additionalProperties"] != false || len(action["enum"].([]any)) != size {
			t.Fatal("tool schema changed", i)
		}
	}
	invoke := func(id, name, args string, failure bool) string {
		t.Helper()
		result := controlMCPPost(t, url, `{"jsonrpc":"2.0","id":`+id+`,"method":"tools/call","params":{"name":"`+name+`","arguments":`+args+`}}`)
		body := str(result["content"].([]any)[0].(map[string]any)["text"])
		raw, _ := json.Marshal(result["structuredContent"])
		if result["isError"] != failure || string(raw) != body || strings.Contains(body, "private bridge") ||
			strings.Contains(body, "task_id") || strings.Contains(body, "run_id") || strings.Contains(body, "call_id") {
			t.Fatalf("bad result %s", body)
		}
		return body
	}
	for _, invalid := range []string{
		`{"action":"chat_create","project_id":"forged"}`, `{"action":"chat_create","confirm":true}`,
		`{"action":"project_find"}`, `{"action":"chat_create","partner":[]}`, `{"action":"unknown"}`, `{}`,
		`{"action":"chat_create","title":"` + strings.Repeat("稿", 161) + `"}`,
	} {
		invoke("1", "workdesk_request", invalid, true)
	}
	if len(calls) != 0 {
		t.Fatal("invalid arguments crossed the bridge")
	}
	if got := invoke("2", "workdesk_inspect", `{"action":"project_find","query":"河道"}`, false); !strings.Contains(got, "河道") {
		t.Fatal(got)
	}
	first := <-calls
	if first["tool"] != "workdesk_inspect" || first["task_id"] != run["parent_task_id"] || first["attempt_id"] != run["parent_attempt_id"] ||
		first["project_id"] != "project" || first["process_instance"] != a.Process || first["spec_hash"] != run["parent_spec_hash"] || first["run_id"] != run["id"] {
		t.Fatal("incorrect caller binding")
	}
	args := `{"action":"chat_create","title":"审稿","partner":"kimi"}`
	if got := invoke("3", "workdesk_request", args, false); got != `{"state":"pending"}` {
		t.Fatal(got)
	}
	invoke("4", "workdesk_request", `{"partner":"kimi","title":"审稿","action":"chat_create"}`, false)
	r1, r2 := <-calls, <-calls
	if !uuidPattern.MatchString(str(r1["call_id"])) || r1["call_id"] != r2["call_id"] || r1["call_id"] == first["call_id"] {
		t.Fatal("JSON-RPC reconnect changed proposal identity")
	}
	if !strings.Contains(invoke("5", "workdesk_request", `{"action":"credit_change"}`, true), "未开放") {
		t.Fatal("lost explicit refusal")
	}
	invoke("6", "workdesk_inspect", `{"action":"usage_status"}`, true)
	if len(calls) != 2 {
		t.Fatal("unexpected RPC retry")
	}
	events, err := a.query(`SELECT data FROM core_partner_events WHERE run_id=? AND json_extract(data,'$.kind')='workspace_control_mcp'`, run["id"])
	if err != nil || len(events) != 11 {
		t.Fatal("missing discovery/call/receipt events", len(events), err)
	}
	for _, event := range events {
		if strings.Contains(str(event["data"]), "审稿") || strings.Contains(str(event["data"]), "河道") {
			t.Fatal("stored private text in event")
		}
	}
	run["control_mcp"] = false
	putPartnerFixture(t, a, "run", run)
	invoke("7", "workdesk_request", args, true)
	run["control_mcp"], run["stop_requested"] = true, true
	putPartnerFixture(t, a, "run", run)
	invoke("8", "workdesk_request", args, true)
	if len(calls) != 2 {
		t.Fatal("stopped run still had access")
	}
	closeServer()
	client := &http.Client{Timeout: time.Second}
	if response, err := client.Post(url, "application/json", strings.NewReader("{}")); err == nil {
		response.Body.Close()
		t.Fatal("endpoint still reachable after closing the run")
	}
}

func TestControlMCPCancelInFlight(t *testing.T) {
	a, run := controlMCPFixture(t)
	control := a.controlForRun(run)
	started := make(chan struct{})
	control.call = func(ctx context.Context, method string, params, out any) error {
		close(started)
		<-ctx.Done()
		return ctx.Err()
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan map[string]any, 1)
	go func() {
		done <- control.invoke(ctx, "workdesk_request", map[string]any{"action": "project_create", "title": "测试", "target": "审稿", "partner": "kimi"})
	}()
	select {
	case <-started:
		cancel()
	case <-time.After(2 * time.Second):
		t.Fatal("control call was not started")
	}
	select {
	case result := <-done:
		if result["isError"] != true || !strings.Contains(str(result["structuredContent"].(map[string]any)["error"]), "待核对") {
			t.Fatal("cancellation did not preserve the uncertain outcome")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("cancelled bridge call remained blocked")
	}
}

func TestControlMCPExplicitGrantAndExistingTools(t *testing.T) {
	a, run := controlMCPFixture(t)
	for key, value := range map[string]any{
		"control_mcp": false, "mode": "probe", "project_id": "", "parent_attempt_id": "", "process_instance": "stale",
		"workspace_collaboration": map[string]any{"parallel_expert": true}, "discussion_read_root": "project",
		"resolved_permission": map[string]any{"value": "computer_only"},
	} {
		changed := maps.Clone(run)
		changed[key] = value
		if a.controlForRun(changed) != nil {
			t.Fatal("incorrect grant", key)
		}
	}
	run["resolved_permission"] = map[string]any{"value": "coordination_readonly"}
	if closeServer, err := a.documentMCP(context.Background(), run, map[string]any{}, &partnerProcess{}); err == nil {
		closeServer()
		t.Fatal("empty tool selection exposed a server")
	}
	run["resolved_permission"] = map[string]any{"value": "workspace"}
	run["computer_mcp"], run["document_mcp"] = true, true
	config := map[string]any{}
	closeServer, err := a.documentMCP(context.Background(), run, config, &partnerProcess{})
	if err != nil {
		t.Fatal(err)
	}
	defer closeServer()
	server := config["scene_mcp"].([]any)[0].(map[string]any)
	url := str(server["config"].(map[string]any)["url"])
	list := controlMCPPost(t, url, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)["tools"].([]any)
	if server["name"] != "workdesk_documents" || len(list) != 4 ||
		list[2].(map[string]any)["name"] != "workdesk_document" || list[3].(map[string]any)["name"] != "workdesk_computer" {
		t.Fatal("lost pre-existing document or window tool")
	}
}

func TestControlMCPLocalExitRequiresExplicitClosure(t *testing.T) {
	a, run := controlMCPFixture(t)
	run["state"], run["account_id"] = "ORPHANED_UNKNOWN", "test-actor"
	run["pending_requests"] = []any{map[string]any{"id": "approval", "kind": "approval"}}
	putPartnerFixture(t, a, "run", run)
	closeTracking := func() error {
		_, err := a.partnerCommand(map[string]any{"id": ID(), "kind": "partner.reconcile",
			"payload": map[string]any{"run_id": run["id"], "resolution": "close_local_tracking"}})
		return err
	}
	busy := func() error {
		return a.write(func(s *storage.Session) error { return a.protectAccount(s, "test-actor") })
	}
	if closeTracking() == nil || busy() != errPartnerAccountBusy {
		t.Fatal("released an account without local exit evidence")
	}
	run["owned_process"] = map[string]any{"exit_confirmed": true}
	putPartnerFixture(t, a, "run", run)
	partnerCommandReceipt(t, a, ID(), "partner.reconcile", map[string]any{"run_id": run["id"]})
	run = readPartnerObject(t, a, "run", str(run["id"]))
	if run["state"] != "ORPHANED_UNKNOWN" || run["local_exit_confirmed"] != true || busy() != errPartnerAccountBusy {
		t.Fatal("inspection alone must not close local tracking")
	}
	a.partnerProcesses[str(run["id"])] = &partnerProcess{}
	if closeTracking() == nil || busy() != errPartnerAccountBusy {
		t.Fatal("released an account while the owner was still active")
	}
	delete(a.partnerProcesses, str(run["id"]))
	if err := closeTracking(); err != nil || busy() != nil {
		t.Fatal("explicit closure did not release the local account", err)
	}
	run = readPartnerObject(t, a, "run", str(run["id"]))
	if run["state"] != "STOPPED_RUNTIME" || run["remote_state"] != "UNKNOWN" || run["remote_cancel"] != "UNKNOWN" ||
		run["explicit_local_tracking_closed"] != true || run["result_acceptance"] != "NOT_INFERRED" ||
		len(run["pending_requests"].([]any)) != 0 || len(run["unresolved_requests"].([]any)) != 1 {
		t.Fatal("local closure changed the remote outcome or lost approval evidence")
	}
}

func TestControlMCPStoppedRunRetiresPendingApproval(t *testing.T) {
	a, run := controlMCPFixture(t)
	run["state"], run["stop_requested"], run["remote_cancel"] = "STOPPED_RUNTIME", true, "UNKNOWN"
	run["pending_requests"] = []any{map[string]any{"id": "approval", "kind": "approval"}}
	putPartnerFixture(t, a, "run", run)
	if len(run["pending_requests"].([]any)) != 1 {
		t.Fatal("lost the request before confirming local exit")
	}
	run["local_exit_confirmed"] = true
	putPartnerFixture(t, a, "run", run)
	putPartnerFixture(t, a, "run", run)
	saved := readPartnerObject(t, a, "run", str(run["id"]))
	if len(saved["pending_requests"].([]any)) != 0 || len(saved["unresolved_requests"].([]any)) != 1 ||
		saved["remote_cancel"] != "UNKNOWN" || saved["state"] != "STOPPED_RUNTIME" {
		t.Fatal("stopped run left an active prompt or changed its outcome")
	}
}
