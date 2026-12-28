package app

import (
	"encoding/json"
	"maps"
	"testing"
	"workdesk/core/internal/storage"
)

func connectionBridgeFixture(t *testing.T) *App {
	t.Helper()
	a := partnerFixture(t)
	if err := a.write(func(s *storage.Session) error {
		_, e := s.Execute("CREATE TABLE collaboration(kind TEXT,id TEXT PRIMARY KEY,data TEXT,updated REAL)", nil)
		return e
	}); err != nil {
		t.Fatal(err)
	}
	return a
}

func connectionDecision(a *App, kind string, payload map[string]any) map[string]any {
	return map[string]any{
		"id": "control:" + ID(), "revision": ID(), "instance": a.Process, "state": "committing",
		"action": "connection_change", "decided": now(), "native_id": ID(),
		"prepared": map[string]any{"native": map[string]any{"kind": kind, "payload": payload}},
	}
}

func storeConnectionDecision(t *testing.T, a *App, kind, id string, row map[string]any) {
	t.Helper()
	raw, err := json.Marshal(row)
	if err != nil {
		t.Fatal(err)
	}
	if err = a.write(func(s *storage.Session) error {
		_, e := s.Execute(`INSERT OR REPLACE INTO collaboration VALUES(?,?,?,?)`, []any{kind, id, string(raw), now()})
		return e
	}); err != nil {
		t.Fatal(err)
	}
}

func checkConnectionBridge(t *testing.T, a *App, row map[string]any, extra map[string]any, want bool) {
	t.Helper()
	p := map[string]any{"id": row["id"], "revision": row["revision"], "process_instance": a.Process, "owner_epoch": a.Epoch}
	maps.Copy(p, extra)
	raw, err := json.Marshal(p)
	if err != nil {
		t.Fatal(err)
	}
	value, err := a.callback("workspace.control.connection", raw)
	r, ok := value.(map[string]any)
	if err != nil || !ok || r["ok"] != want || (want && len(r) != 1) || (!want && (len(r) != 2 || str(r["error"]) == "")) {
		t.Fatalf("want ok=%t with minimal receipt, got %v, %v", want, value, err)
	}
}

func TestControlMCPConnectionUsesExistingBindingAndReplays(t *testing.T) {
	a := connectionBridgeFixture(t)
	first, next := localPartnerRelease(t, a, "qwen"), localPartnerReleaseVersion(t, a, "qwen", "1.1.0")
	account := newPartnerAccount(t, a, "qwen", "official_login", "First")
	other := newPartnerAccount(t, a, "qwen", "official_login", "Second")
	cfg := map[string]any{"partner_id": "qwen", "route": "account", "account_id": account, "release_id": first.ID,
		"model": "custom", "options": map[string]any{"reasoningEffort": "high"}}
	create := func(account string) string {
		p := maps.Clone(cfg)
		p["account_id"] = account
		return str(partnerCommandReceipt(t, a, ID(), "connection.save", p)["receipt"].(map[string]any)["connection_id"])
	}
	id, sibling := create(account), create(other)
	untouched := readPartnerObject(t, a, "connection", sibling)
	p := map[string]any{"connection_id": id, "revision": 1}
	disable := connectionDecision(a, "connection.disable", p)
	storeConnectionDecision(t, a, "workspace_control", str(disable["id"]), disable)
	checkConnectionBridge(t, a, disable, nil, true)
	checkConnectionBridge(t, a, disable, nil, true)
	if c := readPartnerObject(t, a, "connection", id); c["state"] != "DISABLED" || number(c["revision"]) != 2 {
		t.Fatal("duplicate disable changed the binding twice")
	}
	p["connection_id"] = sibling
	storeConnectionDecision(t, a, "workspace_control", str(disable["id"]), disable)
	checkConnectionBridge(t, a, disable, nil, false)
	cfg["id"], cfg["revision"] = id, 2
	enable := connectionDecision(a, "connection.save", cfg)
	storeConnectionDecision(t, a, "workspace_control", str(enable["id"]), enable)
	checkConnectionBridge(t, a, enable, nil, true)
	if c := readPartnerObject(t, a, "connection", id); c["state"] != "SAVED_UNVERIFIED" || number(c["revision"]) != 3 {
		t.Fatal("enable did not retain the existing connection or overstated verification")
	}
	cfg["revision"], cfg["release_id"] = 3, next.ID
	change := connectionDecision(a, "connection.save", cfg)
	storeConnectionDecision(t, a, "workspace_control", str(change["id"]), change)
	checkConnectionBridge(t, a, change, nil, true)
	checkConnectionBridge(t, a, change, nil, true)
	prior := readPartnerObject(t, a, "connection", id)
	active := readPartnerObject(t, a, "connection", str(prior["superseded_by"]))
	if active["previous_connection_id"] != id || active["account_id"] != account || active["release_id"] != next.ID ||
		active["route"] != "account" || !sameDocumentValue(active["options"], cfg["options"]) || prior["release_id"] != first.ID {
		t.Fatal("native replacement did not preserve history and selection")
	}
	if !sameDocumentValue(untouched, readPartnerObject(t, a, "connection", sibling)) {
		t.Fatal("another connection of this partner changed")
	}
	rows, err := a.query(`SELECT id FROM commands WHERE id IN (?,?,?)`, disable["native_id"], enable["native_id"], change["native_id"])
	if err != nil || len(rows) != 3 {
		t.Fatal("native command receipts missing", err)
	}
}

func TestControlMCPConnectionRejectsChangedOrUnconfirmedProposals(t *testing.T) {
	a := connectionBridgeFixture(t)
	id := ID()
	putPartnerFixture(t, a, "connection", map[string]any{"id": id, "state": "VERIFIED"})
	payload := map[string]any{"connection_id": id, "revision": 1}
	row := connectionDecision(a, "connection.disable", payload)
	identity := str(row["id"])
	storeConnectionDecision(t, a, "workspace_chat", identity, row)
	checkConnectionBridge(t, a, row, nil, false)
	storeConnectionDecision(t, a, "workspace_control", identity, row)
	checkConnectionBridge(t, a, row, map[string]any{"revision": ID()}, false)
	checkConnectionBridge(t, a, row, map[string]any{"payload": payload}, false)
	for key, value := range map[string]any{
		"id": ID(), "instance": ID(), "state": "pending", "action": "project_create", "decided": now() - 61,
		"revision": ID(), "native_id": "invalid", "prepared": map[string]any{"native": map[string]any{"kind": "account.disconnect", "payload": payload}},
	} {
		t.Run(key, func(t *testing.T) {
			bad := maps.Clone(row)
			bad[key] = value
			storeConnectionDecision(t, a, "workspace_control", identity, bad)
			checkConnectionBridge(t, a, row, nil, false)
		})
	}
	for _, invalid := range []any{nil, "1", 1.2, 0, 2} {
		payload["revision"] = invalid
		storeConnectionDecision(t, a, "workspace_control", identity, row)
		checkConnectionBridge(t, a, row, nil, false)
	}
	delete(payload, "revision")
	storeConnectionDecision(t, a, "workspace_control", identity, row)
	checkConnectionBridge(t, a, row, nil, false)
	payload["revision"], row["decided"] = 1, now()+60
	storeConnectionDecision(t, a, "workspace_control", identity, row)
	checkConnectionBridge(t, a, row, nil, false)
	if c := readPartnerObject(t, a, "connection", id); c["state"] != "VERIFIED" || number(c["revision"]) != 1 {
		t.Fatal("rejected control request changed the local connection")
	}
}

func TestControlMCPConnectionRejectsNewOrReboundAPI(t *testing.T) {
	a := connectionBridgeFixture(t)
	rel := localPartnerRelease(t, a, "kimi")
	account := newGenericPartnerAPIAccount(t, a, "kimi", "deepseek")
	other := newGenericPartnerAPIAccount(t, a, "kimi", "deepseek")
	cfg := map[string]any{"partner_id": "kimi", "route": "api", "account_id": account, "release_id": rel.ID,
		"model": "deepseek-flash", "options": map[string]any{}, "api_provider": "deepseek", "driver_provider": "deepseek"}
	created := ID()
	id := str(partnerCommandReceipt(t, a, created, "connection.save", cfg)["receipt"].(map[string]any)["connection_id"])
	mismatched := connectionDecision(a, "connection.save", cfg)
	mismatched["native_id"] = created
	storeConnectionDecision(t, a, "workspace_control", str(mismatched["id"]), mismatched)
	checkConnectionBridge(t, a, mismatched, nil, false)
	partnerCommandReceipt(t, a, ID(), "connection.disable", map[string]any{"connection_id": id, "revision": 1})
	cfg["id"], cfg["revision"] = id, 2
	for key, value := range map[string]any{
		"id": "", "revision": nil, "account_id": other, "route": "account", "api_provider": "openai",
		"driver_provider": "qwen", "model": "changed", "options": map[string]any{"reasoningEffort": "high"}, "extra": true,
	} {
		t.Run(key, func(t *testing.T) {
			bad := maps.Clone(cfg)
			bad[key] = value
			decision := connectionDecision(a, "connection.save", bad)
			storeConnectionDecision(t, a, "workspace_control", str(decision["id"]), decision)
			checkConnectionBridge(t, a, decision, nil, false)
		})
	}
	valid := connectionDecision(a, "connection.save", cfg)
	storeConnectionDecision(t, a, "workspace_control", str(valid["id"]), valid)
	checkConnectionBridge(t, a, valid, nil, true)
	links, err := a.partnerObjects("connection")
	if err != nil || len(links) != 1 || links[0]["id"] != id || links[0]["account_id"] != account || links[0]["api_provider"] != "deepseek" {
		t.Fatal("API activation added or rebound a connection", err)
	}
}
