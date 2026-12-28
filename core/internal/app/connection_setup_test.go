package app

import (
	"os"
	"testing"
	"workdesk/core/internal/components"
	"workdesk/core/internal/storage"
)

func TestSetupRequiresLiveBindingAndRelease(t *testing.T) {
	a := partnerFixture(t)
	rel := localPartnerRelease(t, a, "qwen")
	account := newPartnerAccount(t, a, "qwen", "official_login", "Local")
	row := readPartnerObject(t, a, "account", account)
	row["auth_state"] = "AUTHENTICATED"
	putPartnerFixture(t, a, "account", row)
	check := func(stage string, want bool) {
		t.Helper()
		v, err := a.partnerSnapshot("/api/v2/partners", "setup")
		if err != nil {
			t.Fatal(err)
		}
		view := mergeConnectionSetup(nil, v.(map[string]any))
		if view["ready"] != want || view["work_accounts"].(map[string]bool)["qwen"] != want {
			t.Errorf("%s: expected usable official route=%v", stage, want)
		}
	}
	check("signed in without a connection", false)
	cfg := map[string]any{"partner_id": "qwen", "account_id": account, "route": "account", "release_id": rel.ID}
	receipt := partnerCommandReceipt(t, a, ID(), "connection.save", cfg)["receipt"].(map[string]any)
	check("bound", true)
	partnerCommandReceipt(t, a, ID(), "component.disable", map[string]any{"release_id": rel.ID})
	check("disabled", false)
	partnerCommandReceipt(t, a, ID(), "component.enable", map[string]any{"release_id": rel.ID})
	check("disabled route", false)
	cfg["id"], cfg["revision"] = receipt["connection_id"], 2
	partnerCommandReceipt(t, a, ID(), "connection.save", cfg)
	check("restored", true)
	if err := os.Rename(rel.Path, rel.Path+"-missing"); err != nil {
		t.Fatal(err)
	}
	check("missing", false)
}

func TestManualReleaseSwitchPreservesTaskBindingAndDefaults(t *testing.T) {
	a := partnerFixture(t)
	old := localPartnerRelease(t, a, "qwen")
	next := localPartnerReleaseVersion(t, a, "qwen", "1.1.0")
	account := newPartnerAccount(t, a, "qwen", "official_login", "Local")
	cfg := map[string]any{"partner_id": "qwen", "route": "account", "account_id": account, "release_id": old.ID, "model": "custom"}
	first := partnerCommandReceipt(t, a, ID(), "connection.save", cfg)["receipt"].(map[string]any)
	id := str(first["connection_id"])
	if err := a.write(func(s *storage.Session) error {
		if _, err := s.Execute("CREATE TABLE collaboration(kind TEXT,id TEXT PRIMARY KEY,data TEXT,updated REAL)", nil); err != nil {
			return err
		}
		for _, p := range []string{"model-defaults:", "model-defaults:chat:"} {
			if _, err := s.Execute(`INSERT INTO collaboration VALUES('partner_model_defaults',?,json_object('id',?,'connection_id',?,'revision','1','effort','high'),0)`, []any{p + id, p + id, id}); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	cfg["id"], cfg["revision"], cfg["release_id"] = id, 1, next.ID
	result := partnerCommandReceipt(t, a, ID(), "connection.save", cfg)["receipt"].(map[string]any)
	newID := str(result["connection_id"])
	prior := readPartnerObject(t, a, "connection", id)
	current := readPartnerObject(t, a, "connection", newID)
	if newID == id || prior["release_id"] != old.ID || number(prior["revision"]) != 1 || prior["superseded_by"] != newID || current["release_id"] != next.ID || current["account_id"] != account {
		t.Fatal("manual switch rewrote historical connection or lost selected account")
	}
	rows, err := a.query(`SELECT id FROM collaboration WHERE json_extract(data,'$.connection_id')=? AND json_extract(data,'$.effort')='high' AND json_extract(data,'$.revision')='1'`, newID)
	if err != nil || len(rows) != 2 {
		t.Fatal("lost defaults for Chat or Work", err)
	}
	if _, err := a.partnerCommand(map[string]any{"kind": "connection.save", "id": ID(), "payload": cfg}); err == nil {
		t.Fatal("stale page altered a historical connection")
	}
	partnerCommandReceipt(t, a, ID(), "connection.disable", map[string]any{"connection_id": newID, "revision": 1})
	cfg["id"], cfg["revision"] = newID, 2
	partnerCommandReceipt(t, a, ID(), "connection.save", cfg)
	rows, err = a.query(`SELECT id FROM collaboration WHERE json_extract(data,'$.connection_id')=? AND json_extract(data,'$.effort')='high' AND json_extract(data,'$.revision')='3'`, newID)
	if err != nil || len(rows) != 2 {
		t.Fatal("turning an unchanged connection off and on reset its Chat and Work defaults", err)
	}
}

func TestSetupReadyUsesInProcessCatalog(t *testing.T) {
	partners := components.Catalog()
	snapshot := map[string]any{
		"partners":    partners,
		"accounts":    []map[string]any{{"id": "auth", "kind": "official_login", "partner_id": partners[0].ID, "state": "AUTHENTICATED"}},
		"connections": []map[string]any{{"account_id": "auth", "partner_id": partners[0].ID, "route": "account", "state": "SAVED_UNVERIFIED"}},
	}
	got := mergeConnectionSetup(nil, snapshot)
	flags := got["connections"].(map[string]bool)
	if got["ready"] != true || !flags[partners[0].ID] || len(flags) != len(partners) {
		t.Fatal("current catalog missing from setup")
	}
}

func TestConnectionSetupSharesVersionedAccountsWithoutWebsiteAuthInference(t *testing.T) {
	legacy := map[string]any{"ready": false, "work_accounts": map[string]any{"codex": false, "qwen": true}, "chat_accounts": map[string]any{"codex": false}, "connections": map[string]any{}, "api_connections": map[string]any{}}
	partners := []map[string]any{}
	for _, id := range []string{"codex", "deepseek", "qwen", "claude", "grok", "gemini", "kimi", "glm"} {
		partners = append(partners, map[string]any{"id": id})
	}
	snapshot := map[string]any{"partners": partners, "api_providers": []map[string]any{{"id": "deepseek"}, {"id": "openai"}}, "accounts": []map[string]any{
		{"id": "codex-auth", "partner_id": "codex", "kind": "official_login", "state": "AUTHENTICATED", "auth_state": "AUTHENTICATED"},
		{"id": "kimi-auth", "partner_id": "kimi", "kind": "official_login", "state": "AUTHENTICATED", "auth_state": "AUTHENTICATED"},
		{"id": "qwen-out", "partner_id": "qwen", "kind": "official_login", "state": "LOGIN_REQUIRED", "auth_state": "UNAUTHENTICATED"},
		{"id": "claude-api", "partner_id": "claude", "kind": "deepseek_api", "key_ready": true},
		{"id": "grok-api", "partner_id": "grok", "kind": "api", "api_provider": "openai", "key_ready": true},
	}, "connections": []map[string]any{
		{"partner_id": "codex", "route": "account", "account_id": "codex-auth", "state": "VERIFIED"},
		{"partner_id": "kimi", "route": "account", "account_id": "kimi-auth", "state": "SAVED_UNVERIFIED"},
		{"partner_id": "claude", "route": "api", "account_id": "claude-api", "driver_provider": "deepseek", "state": "VERIFIED"},
		{"partner_id": "grok", "route": "api", "account_id": "grok-api", "api_provider": "openai", "state": "SAVED_UNVERIFIED"},
		{"partner_id": "glm", "route": "api", "account_id": "grok-api", "api_provider": "openai", "state": "VERIFIED"},
	}}
	value := mergeConnectionSetup(legacy, snapshot)
	if mergeConnectionSetup(nil, snapshot)["ready"] != true {
		t.Fatal("versioned accounts should be sufficient for a route-only readiness check")
	}
	work := value["work_accounts"].(map[string]bool)
	chat := value["chat_accounts"].(map[string]bool)
	api := value["api_connections"].(map[string]bool)
	if value["ready"] != true || len(work) != 8 || !work["codex"] || !work["kimi"] || work["qwen"] || chat["codex"] {
		t.Fatalf("launcher diverged from account facts: %+v", value)
	}
	if !api["deepseek"] || !api["openai"] || value["api_connections_by_partner"].(map[string]map[string]bool)["glm"] != nil {
		t.Fatal("API factory/partner binding was lost")
	}
}

func TestRouteReadinessFallsBackForLocalAccounts(t *testing.T) {
	snapshot := map[string]any{
		"partners": []map[string]any{{"id": "codex"}},
		"accounts": []map[string]any{{"kind": "official_login", "partner_id": "codex", "state": "DISCONNECTED", "auth_state": "AUTHENTICATED"}},
	}
	if mergeConnectionSetup(nil, snapshot)["ready"] != false {
		t.Fatal("disconnected account accepted")
	}
	legacy := map[string]any{"ready": true, "chat_accounts": map[string]bool{"codex": true}}
	if mergeConnectionSetup(legacy, snapshot)["ready"] != true {
		t.Fatal("lost local account")
	}
}
