package app

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"workdesk/core/internal/components"
	"workdesk/core/internal/storage"
)

// All partner fixtures are local records and inert program files. Their Python
// executable is toolFixture's intentionally missing path; no provider is used.
func partnerFixture(t *testing.T) *App {
	t.Helper()
	a := toolFixture(t)
	a.Profile.DevelopmentRoot = filepath.Join(a.Profile.UserRoot, "development")
	a.partnerProcesses = map[string]*partnerProcess{}
	if err := a.DB.MigratePartners(); err != nil {
		t.Fatal(err)
	}
	installPartnerAPICatalogFixture(t, a)
	installPartnerPermissionFixture(t, a)
	return a
}

func partnerCommandReceipt(t *testing.T, a *App, id, kind string, payload map[string]any) map[string]any {
	t.Helper()
	value, err := a.partnerCommand(map[string]any{"id": id, "kind": kind, "payload": payload})
	if err != nil {
		t.Fatalf("%s: %v", kind, err)
	}
	result, ok := value.(map[string]any)
	if !ok {
		t.Fatalf("%s result is not an object", kind)
	}
	return result
}

func newPartnerAccount(t *testing.T, a *App, partner, kind, label string) string {
	t.Helper()
	result := partnerCommandReceipt(t, a, ID(), "account.create", map[string]any{"partner_id": partner, "kind": kind, "label": label})
	receipt := result["receipt"].(map[string]any)
	id := str(receipt["account_id"])
	if id == "" {
		t.Fatal("account receipt lost its identity")
	}
	return id
}

func readPartnerObject(t *testing.T, a *App, kind, id string) map[string]any {
	t.Helper()
	s, err := a.DB.OpenSession(false)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Rollback()
	m, err := partnerObject(s, kind, id)
	if err != nil {
		t.Fatal(err)
	}
	return m
}

func putPartnerFixture(t *testing.T, a *App, kind string, row map[string]any) {
	t.Helper()
	if err := a.savePartner(kind, row); err != nil {
		t.Fatal(err)
	}
}

func localPartnerRelease(t *testing.T, a *App, partner string) components.Release {
	t.Helper()
	return localPartnerReleaseVersion(t, a, partner, "1.0.0")
}

func localPartnerReleaseVersion(t *testing.T, a *App, partner, version string) components.Release {
	t.Helper()
	body := []byte("Inert official-component fixture; never executed.\n")
	fileHash := sha256.Sum256(body)
	manifest, err := json.Marshal([]components.File{{Path: "fixture.txt", SHA256: hex.EncodeToString(fileHash[:]), Bytes: int64(len(body))}})
	if err != nil {
		t.Fatal(err)
	}
	treeHash := sha256.Sum256(manifest)
	digest := hex.EncodeToString(treeHash[:])
	platform := runtime.GOOS + "-" + runtime.GOARCH
	root := filepath.Join(a.Profile.DevelopmentRoot, "components")
	location := filepath.Join(root, partner, version+"-"+platform+"-"+digest[:16])
	release := components.Release{Schema: 1, ID: partner + "-" + version + "-" + platform + "-" + digest[:16], ComponentID: partner, Version: version, Platform: platform, Path: location, SHA256: digest, Entry: []string{filepath.Join(location, "must-not-run.exe")}, State: "AVAILABLE", Managed: true, Files: 1, Bytes: int64(len(body)), Source: "local-test-fixture"}
	if err = os.MkdirAll(location, 0700); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(location, "fixture.txt"), body, 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.MkdirAll(filepath.Join(root, ".records"), 0700); err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(release)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(root, ".records", release.ID+".json"), raw, 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(root, ".records", release.ID+".files.json"), manifest, 0600); err != nil {
		t.Fatal(err)
	}
	return release
}

func TestPartnerSchema2RefusesWriteWithoutImplicitMigration(t *testing.T) {
	a := toolFixture(t)
	_, err := a.partnerCommand(map[string]any{"id": ID(), "kind": "account.create", "payload": map[string]any{"partner_id": "codex", "kind": "official_login", "label": "must not create"}})
	if err == nil {
		t.Fatal("schema 2 accepted a partner command")
	}
	schema, err := a.DB.Schema()
	if err != nil || schema != "2" {
		t.Fatalf("rejected command changed the storage schema: %q %v", schema, err)
	}
	rows, err := a.query(`SELECT COUNT(*) AS total FROM commands`)
	if err != nil || number(rows[0]["total"]) != 0 {
		t.Fatalf("rejected command left a receipt: %+v %v", rows, err)
	}
}

func TestPartnerPolicyRecoveryReferencesAndExplicitReconciliation(t *testing.T) {
	a := partnerFixture(t)
	release := localPartnerRelease(t, a, "codex")
	account := newPartnerAccount(t, a, "codex", "deepseek_api", "dummy API reference")
	partnerCommandReceipt(t, a, ID(), "component.disable", map[string]any{"release_id": release.ID})
	payload := map[string]any{"partner_id": "codex", "release_id": release.ID, "route": "api", "account_id": account, "model": "deepseek-flash"}
	if _, e := a.partnerCommand(map[string]any{"id": ID(), "kind": "connection.save", "payload": payload}); e == nil {
		t.Fatal("disabled component accepted new connection")
	}
	partnerCommandReceipt(t, a, ID(), "component.enable", map[string]any{"release_id": release.ID})
	partnerCommandReceipt(t, a, ID(), "connection.save", payload)
	putPartnerFixture(t, a, "recovery", map[string]any{"id": ID(), "release_ids": []string{release.ID}, "state": "PROTECTED"})
	tx, _ := a.DB.OpenSession(false)
	if e := a.protectRelease(tx, map[string]any{"release_id": release.ID}, ""); e == nil {
		t.Fatal("recovery dependency was not protected")
	}
	_ = tx.Rollback()
	run := ID()
	putPartnerFixture(t, a, "run", map[string]any{"id": run, "state": "ORPHANED_UNKNOWN", "session_id": "exact-native-session", "secret_version": "unchanged-key-version", "owned_process": map[string]any{"exit_confirmed": true}})
	partnerCommandReceipt(t, a, ID(), "partner.reconcile", map[string]any{"run_id": run})
	current := readPartnerObject(t, a, "run", run)
	if current["state"] != "ORPHANED_UNKNOWN" || current["local_exit_confirmed"] != true {
		t.Fatal("inspection silently closed unknown state")
	}
	partnerCommandReceipt(t, a, ID(), "partner.reconcile", map[string]any{"run_id": run, "resolution": "close_local_tracking"})
	current = readPartnerObject(t, a, "run", run)
	if current["state"] != "STOPPED_RUNTIME" || current["remote_state"] != "UNKNOWN" || current["session_id"] != "exact-native-session" || current["secret_version"] != "unchanged-key-version" {
		t.Fatal("explicit local closure changed remote outcome or identity")
	}
}

func TestPartnerNativeReceiptDoesNotProveLocalTreeExit(t *testing.T) {
	a := partnerFixture(t)
	run := ID()
	putPartnerFixture(t, a, "run", map[string]any{"id": run, "state": "RUNNING", "mode": "run", "release_id": "active-release"})
	if e := a.partnerEvent(run, map[string]any{"type": "error", "error": "explicit native failure"}); e != nil {
		t.Fatal(e)
	}
	if current := readPartnerObject(t, a, "run", run); current["state"] != "ERROR_RECEIVED" || !a.partnerBusy() {
		t.Fatal("error receipt prematurely released local execution ownership")
	}
	if e := a.partnerEvent(run, map[string]any{"type": "result", "text": "native turn ended"}); e != nil {
		t.Fatal(e)
	}
	if current := readPartnerObject(t, a, "run", run); current["state"] != "RESULT_RECEIVED" {
		t.Fatal("native result was marked complete without exit proof")
	}
}

func TestPartnerRecoveryDependencyRemovalNeedsExplicitScope(t *testing.T) {
	a := partnerFixture(t)
	r := localPartnerRelease(t, a, "codex")
	putPartnerFixture(t, a, "recovery", map[string]any{"id": ID(), "state": "PROTECTED", "release_ids": []string{r.ID}})
	tx, _ := a.DB.OpenSession(false)
	defer tx.Rollback()
	if e := a.protectRelease(tx, map[string]any{"release_id": r.ID}, ""); e == nil {
		t.Fatal("unconfirmed removal bypassed recovery retention")
	}
	if e := a.protectRelease(tx, map[string]any{"release_id": r.ID, "allow_restore_download": true}, ""); e != nil {
		t.Fatal("explicit program-only uninstall could not retain recovery metadata:", e)
	}
}

func TestPartnerAccountCommandIdentityAndTypeIsolation(t *testing.T) {
	a := partnerFixture(t)
	commandID := ID()
	payload := map[string]any{"partner_id": "codex", "kind": "official_login", "label": "first official account"}
	first := partnerCommandReceipt(t, a, commandID, "account.create", payload)
	replayed := partnerCommandReceipt(t, a, commandID, "account.create", payload)
	if first["replayed"] != false || replayed["replayed"] != true {
		t.Fatalf("receipt replay status: first=%+v replay=%+v", first, replayed)
	}
	officialID := str(first["receipt"].(map[string]any)["account_id"])
	if replayed["receipt"].(map[string]any)["account_id"] != officialID {
		t.Fatal("a replay created a different account")
	}
	if _, err := a.partnerCommand(map[string]any{"id": commandID, "kind": "account.create", "payload": map[string]any{"partner_id": "codex", "kind": "deepseek_api", "label": "different content"}}); err == nil {
		t.Fatal("same command identity accepted different content")
	}
	apiID := newPartnerAccount(t, a, "codex", "deepseek_api", "API account")
	otherID := newPartnerAccount(t, a, "kimi", "official_login", "another partner")
	secondOfficialID := newPartnerAccount(t, a, "codex", "official_login", "second official account")
	if officialID == apiID || officialID == secondOfficialID {
		t.Fatal("different accounts collapsed into one identity")
	}
	rows, err := a.partnerObjects("account")
	if err != nil || len(rows) != 4 {
		t.Fatalf("multi-account records: %+v %v", rows, err)
	}
	release := localPartnerRelease(t, a, "codex")
	for _, tc := range []struct{ name, account, route string }{
		{"official account used as API", officialID, "api"},
		{"API key used as official login", apiID, "account"},
		{"other partner account", otherID, "account"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := a.partnerCommand(map[string]any{"id": ID(), "kind": "connection.save", "payload": map[string]any{"partner_id": "codex", "release_id": release.ID, "route": tc.route, "account_id": tc.account, "model": "deepseek-flash"}})
			if err == nil {
				t.Fatal("connection accepted a mismatched account identity/type")
			}
		})
	}
	connections, err := a.partnerObjects("connection")
	if err != nil || len(connections) != 0 {
		t.Fatalf("rejected account combination persisted a connection: %+v %v", connections, err)
	}
}

func TestPartnerActiveAndUnknownRunProtectAccountAndRelease(t *testing.T) {
	for _, state := range []string{"RUNNING", "STOP_REQUESTED", "ORPHANED_UNKNOWN"} {
		t.Run(state, func(t *testing.T) {
			a := partnerFixture(t)
			accountID := newPartnerAccount(t, a, "codex", "official_login", "protected account")
			runID := ID()
			putPartnerFixture(t, a, "run", map[string]any{"id": runID, "account_id": accountID, "release_id": "protected-release", "state": state})
			if !a.partnerBusy() {
				t.Fatal("active/unknown partner run did not block unsafe lifecycle changes")
			}
			if _, err := a.partnerCommand(map[string]any{"id": ID(), "kind": "account.disconnect", "payload": map[string]any{"account_id": accountID}}); err == nil {
				t.Fatal("active/unknown account was disconnected")
			}
			if err := a.write(func(s *storage.Session) error {
				return a.protectRelease(s, map[string]any{"release_id": "protected-release"}, "")
			}); err == nil {
				t.Fatal("active/unknown component reference was removable")
			}
			row := readPartnerObject(t, a, "account", accountID)
			if str(row["state"]) == "DISCONNECTED" {
				t.Fatal("rejected disconnect mutated account state")
			}
		})
	}
}

func TestPartnerQueuedStopConfirmsNoLaunch(t *testing.T) {
	a := partnerFixture(t)
	rid := ID()
	putPartnerFixture(t, a, "run", map[string]any{"id": rid, "mode": "run", "state": "QUEUED"})
	stop := func(id string) error {
		_, err := a.partnerCommand(map[string]any{"id": ID(), "kind": "partner.stop", "payload": map[string]any{"run_id": id}})
		return err
	}
	if err := stop(rid); err != nil {
		t.Fatal(err)
	}
	run := readPartnerObject(t, a, "run", rid)
	if run["state"] != "CANCELLED" || run["cancelled_before_start"] != true || run["local_exit_confirmed"] != true || run["remote_state"] != "NOT_SENT" {
		t.Fatalf("missing queued cancellation evidence: %+v", run)
	}
	conflict := ID()
	putPartnerFixture(t, a, "run", map[string]any{"id": conflict, "mode": "run", "state": "QUEUED", "pid": 47})
	if err := stop(conflict); err == nil || readPartnerObject(t, a, "run", conflict)["local_exit_confirmed"] == true {
		t.Fatal("a run with launch evidence was acknowledged as never started")
	}
}

func TestPartnerRecoveryRetainsUnknownIdentityAndDoesNotReplay(t *testing.T) {
	a := partnerFixture(t)
	runID, operationID, commandID := ID(), ID(), ID()
	payload := map[string]any{"connection_id": "old-connection", "prompt": "already submitted once"}
	putPartnerFixture(t, a, "run", map[string]any{"id": runID, "state": "WAITING_APPROVAL", "account_id": "account-before-restart", "secret_version": "credential-version", "release_id": "old-release", "session_id": "native-session-before-restart", "process_instance": "previous-owner", "owner_epoch": 4})
	putPartnerFixture(t, a, "operation", map[string]any{"id": operationID, "state": "QUEUED", "release_id": "old-release", "command_id": commandID})
	putPartnerFixture(t, a, "run", map[string]any{"id": "finished-run", "state": "COMPLETED"})
	raw, _ := json.Marshal(payload)
	hash := sha256.Sum256(raw)
	receipt, _ := json.Marshal(map[string]any{"run_id": runID, "state": "QUEUED"})
	if err := a.write(func(s *storage.Session) error {
		_, err := s.Execute(`INSERT INTO commands VALUES(?,?,?,?,?)`, []any{commandID, "partner.run", hex.EncodeToString(hash[:]), string(receipt), now()})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if err := a.recoverPartners(); err != nil {
		t.Fatal(err)
	}
	recovered := readPartnerObject(t, a, "run", runID)
	if str(recovered["state"]) != "ORPHANED_UNKNOWN" || recovered["session_id"] != "native-session-before-restart" || recovered["secret_version"] != "credential-version" || number(recovered["owner_epoch"]) != 4 {
		t.Fatalf("recovery lost original run identity: %+v", recovered)
	}
	if str(readPartnerObject(t, a, "operation", operationID)["state"]) != "ORPHANED_UNKNOWN" || str(readPartnerObject(t, a, "run", "finished-run")["state"]) != "COMPLETED" {
		t.Fatal("recovery did not distinguish unknown and completed work")
	}
	result := partnerCommandReceipt(t, a, commandID, "partner.run", payload)
	if result["replayed"] != true || len(a.partnerProcesses) != 0 {
		t.Fatal("recovered command started a new worker")
	}
	if str(readPartnerObject(t, a, "run", runID)["state"]) != "ORPHANED_UNKNOWN" {
		t.Fatal("replayed receipt reset unknown run state")
	}
	if _, err := a.partnerCommand(map[string]any{"id": ID(), "kind": "partner.input", "payload": map[string]any{"run_id": runID, "request_id": "old-request", "text": "do not send"}}); err == nil {
		t.Fatal("input was sent toward an orphaned old session")
	}
}

func TestPartnerApprovalHistoryAndWaitingState(t *testing.T) {
	a := partnerFixture(t)
	rid := ID()
	putPartnerFixture(t, a, "run", map[string]any{"id": rid, "mode": "run", "state": "RUNNING"})
	input := &loginInputBuffer{}
	a.partnerProcesses[rid] = &partnerProcess{input: input}
	defer delete(a.partnerProcesses, rid)
	for _, ref := range []string{"first", "second"} {
		if err := a.partnerEvent(rid, map[string]any{"type": "approval", "request_id": ref}); err != nil {
			t.Fatal(err)
		}
	}
	for i, decision := range []string{"deny", "allow"} {
		id, ref := ID(), []string{"second", "first"}[i]
		payload := map[string]any{"run_id": rid, "request_id": ref, "decision": decision}
		partnerCommandReceipt(t, a, id, "partner.approve", payload)
		n := input.Len()
		if r := partnerCommandReceipt(t, a, id, "partner.approve", payload); r["replayed"] != true || input.Len() != n || n == 0 {
			t.Fatal("replayed approval sent another native frame")
		}
		run := readPartnerObject(t, a, "run", rid)
		if i == 0 && (run["state"] != "WAITING_APPROVAL" || run["request_id"] != "first") ||
			i == 1 && (run["state"] != "RUNNING" || run["request_id"] != nil) {
			t.Fatalf("stale request after decision: %v", run)
		}
		page, err := a.partnerRunEvents(rid, 0)
		if err != nil {
			t.Fatal(err)
		}
		events := page.(map[string]any)["events"].([]any)
		last := events[len(events)-1].(map[string]any)["event"].(map[string]any)
		if len(events) != i+3 || last["kind"] != "workspace_approval_recorded" || last["decision"] != decision || last["request_id"] != ref || last["command_id"] != id {
			t.Fatalf("wrong decision history: %v", events)
		}
	}
}

func TestPartnerApprovalRejectsSessionOnlyGrant(t *testing.T) {
	a := partnerFixture(t)
	rid := ID()
	putPartnerFixture(t, a, "run", map[string]any{"id": rid, "partner_id": "codex", "mode": "run", "state": "RUNNING"})
	input := &loginInputBuffer{}
	a.partnerProcesses[rid] = &partnerProcess{input: input}
	defer delete(a.partnerProcesses, rid)
	event := map[string]any{"type": "approval", "request_id": "0", "native": map[string]any{
		"availableDecisions": []any{"acceptForSession", map[string]any{"acceptWithExecpolicyAmendment": map[string]any{}}, "cancel"},
	}}
	if err := a.partnerEvent(rid, event); err != nil {
		t.Fatal(err)
	}
	payload := map[string]any{"run_id": rid, "request_id": "0", "decision": "allow"}
	_, err := a.partnerCommand(map[string]any{"id": ID(), "kind": "partner.approve", "payload": payload})
	if err == nil || input.Len() != 0 || readPartnerObject(t, a, "run", rid)["request_id"] != "0" {
		t.Fatalf("unsupported decision must preserve request 0: %v", err)
	}
	payload["decision"] = "deny"
	partnerCommandReceipt(t, a, ID(), "partner.approve", payload)
	if input.Len() == 0 || readPartnerObject(t, a, "run", rid)["state"] != "RUNNING" {
		t.Fatal("could not use the remaining cancellation choice")
	}
}

func TestPartnerApprovalRejectsStoppedOrTerminalRun(t *testing.T) {
	a := partnerFixture(t)
	for _, test := range []struct {
		state   string
		stopped bool
	}{
		{state: "WAITING_APPROVAL", stopped: true},
		{state: "STOP_REQUESTED"},
		{state: "COMPLETED"},
	} {
		t.Run(test.state, func(t *testing.T) {
			runID, commandID := ID(), ID()
			putPartnerFixture(t, a, "run", map[string]any{"id": runID, "state": test.state, "stop_requested": test.stopped,
				"pending_requests": []any{map[string]any{"id": "exact-request", "kind": "approval"}}})
			input := &loginInputBuffer{}
			a.partnerProcesses[runID] = &partnerProcess{input: input}
			t.Cleanup(func() { delete(a.partnerProcesses, runID) })
			_, err := a.partnerCommand(map[string]any{"id": commandID, "kind": "partner.approve", "payload": map[string]any{
				"run_id": runID, "request_id": "exact-request", "decision": "allow",
			}})
			if err == nil || err.Error() != "本次运行已请求停止或已结束，审批不再有效" {
				t.Fatalf("expected inactive approval rejection, got %v", err)
			}
			run := readPartnerObject(t, a, "run", runID)
			if input.Len() != 0 || len(run["pending_requests"].([]any)) != 1 {
				t.Fatal("inactive approval sent a native frame or changed the original request")
			}
		})
	}
}

func TestPartnerComponentRemovalDoesNotProtectItsOwnOperation(t *testing.T) {
	a := partnerFixture(t)
	release := localPartnerRelease(t, a, "codex")
	removeTestRelease(t, a, map[string]any{"release_id": release.ID})
	if _, err := os.Stat(release.Path); !os.IsNotExist(err) {
		t.Fatalf("component program remained after removal: %v", err)
	}
	recorded, err := a.componentManager().Get(release.ID)
	if err != nil || recorded.State != "REMOVED" {
		t.Fatalf("removal discarded provenance or failed to mark release: %+v %v", recorded, err)
	}
}

func removeTestRelease(t *testing.T, a *App, payload map[string]any) {
	t.Helper()
	result := partnerCommandReceipt(t, a, ID(), "component.remove", payload)
	opID := str(result["receipt"].(map[string]any)["operation_id"])
	deadline := time.Now().Add(5 * time.Second)
	for {
		op := readPartnerObject(t, a, "operation", opID)
		if op["state"] == "COMPLETED" {
			return
		}
		if terminalPartner(str(op["state"])) || time.Now().After(deadline) {
			t.Fatalf("component removal did not complete: %+v", op)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestPartnerRemovalAfterVersionRollback(t *testing.T) {
	// Both account and API have a superseded record for the newer version.
	a, r, _ := versionFixture(t)
	switchFixture(t, a, historyCommand(t, a, r[0].ID), nil)
	snapshot := func() string {
		rows, err := a.partnerObjects("connection")
		if err != nil {
			t.Fatal(err)
		}
		b, _ := json.Marshal(rows)
		return string(b)
	}
	before := snapshot()
	removeTestRelease(t, a, map[string]any{"release_id": r[2].ID})
	if _, err := os.Stat(r[2].Path); !os.IsNotExist(err) {
		t.Fatal("did not remove exact version")
	}
	if _, err := os.Stat(r[0].Path); err != nil || snapshot() != before {
		t.Fatal("changed a current or historical connection")
	}
	// Reinstall identical bytes: history still works and remains opt-in.
	reinstalled := localPartnerReleaseVersion(t, a, "qwen", r[2].Version)
	switchFixture(t, a, historyCommand(t, a, reinstalled.ID), nil)
	for _, kind := range []string{"account", "api"} {
		c := readPartnerObject(t, a, "connection", kind)
		if c["superseded_by"] == nil {
			t.Fatalf("%s did not switch back", kind)
		}
	}
}

func TestPartnerRemovalConfirmsExactConnections(t *testing.T) {
	a := partnerFixture(t)
	r := localPartnerRelease(t, a, "qwen")
	account := newPartnerAccount(t, a, "qwen", "official_login", "Local")
	config := map[string]any{"account_id": account, "partner_id": "qwen", "release_id": r.ID, "route": "account"}
	c := partnerCommandReceipt(t, a, ID(), "connection.save", config)["receipt"].(map[string]any)
	id := str(c["connection_id"])
	payload := map[string]any{"release_id": r.ID}
	deny := func() {
		t.Helper()
		if _, err := a.partnerCommand(map[string]any{"kind": "component.remove", "id": ID(), "payload": payload}); err == nil {
			t.Fatal("unexpected removal")
		}
		if current := readPartnerObject(t, a, "connection", id); current["state"] == "DISABLED" || number(current["revision"]) != 1 {
			t.Fatal("rejected removal disabled a connection")
		}
	}
	deny()
	payload["disable_connections"] = map[string]any{id: 2}
	deny()
	payload["disable_connections"] = map[string]any{id: 1}
	run := map[string]any{"id": ID(), "partner_id": "qwen", "release_id": r.ID, "state": "ORPHANED_UNKNOWN", "mode": "run"}
	putPartnerFixture(t, a, "run", run)
	deny()
	run["state"] = "COMPLETED"
	putPartnerFixture(t, a, "run", run)
	a.partnerProcesses[str(run["id"])] = &partnerProcess{}
	deny()
	delete(a.partnerProcesses, str(run["id"]))
	run["state"] = "RUNNING"
	run["release_id"] = "different-version"
	putPartnerFixture(t, a, "run", run)
	removeTestRelease(t, a, payload)
	current := readPartnerObject(t, a, "connection", id)
	if current["state"] != "DISABLED" || current["account_id"] != account {
		t.Fatal("confirmed connection was lost or still enabled")
	}
	// Reinstalling a partner never authorizes its login or API use on its own.
	localPartnerRelease(t, a, "qwen")
	if readPartnerObject(t, a, "connection", id)["state"] != "DISABLED" {
		t.Fatal("reinstall silently re-enabled the account")
	}
	config["id"], config["revision"] = id, current["revision"]
	partnerCommandReceipt(t, a, ID(), "connection.save", config)
	if readPartnerObject(t, a, "connection", id)["state"] != "SAVED_UNVERIFIED" {
		t.Fatal("cannot explicitly restore connection")
	}
}

func TestPartnerReinstallAfterDisablingVersion(t *testing.T) {
	a := partnerFixture(t)
	r := localPartnerRelease(t, a, "qwen")
	partnerCommandReceipt(t, a, ID(), "component.disable", map[string]any{"release_id": r.ID})
	removeTestRelease(t, a, map[string]any{"release_id": r.ID})
	installed := localPartnerRelease(t, a, "qwen")
	if err := a.write(func(s *storage.Session) error { return releaseEnabled(s, installed.ID) }); err != nil {
		t.Fatal("removed installation left its disable flag behind:", err)
	}
}
