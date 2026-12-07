package app

import (
	"context"
	"fmt"
	"testing"

	"workdesk/core/internal/components"
	"workdesk/core/internal/storage"
)

func TestOfficialAgentUpdatePreservesFrozenRoundsAndNegotiates(t *testing.T) {
	a := partnerFixture(t)
	installPartnerNativeFeaturesFixture(t, a)
	candidate := localPartnerRelease(t, a, "qwen")
	// Model the exact adapter of the previous release in this isolated catalog.
	old := map[string]any{"id": "prior-connection", "partner_id": "qwen", "release_id": "prior-release", "state": "VERIFIED", "verified_run": "original", "account_id": "account", "route": "account", "model": "custom", "release_snapshot": map[string]any{"version": "0.28.4"}}
	putPartnerFixture(t, a, "connection", old)
	putPartnerFixture(t, a, "native-adapter", map[string]any{"id": "prior-release", "partner_id": "qwen", "version": "0.28.4", "resume": map[string]any{"method": "session/load", "automatic": true, "routes": []string{"account", "api"}}, "mcp": map[string]any{"routes": []string{"account", "api"}, "transports": []string{"stdio", "http"}, "stdio_cwd": "project"}})
	current := readPartnerObject(t, a, "connection", "prior-connection")
	row := officialAgentUpdate{PartnerID: "qwen", State: "AVAILABLE", LatestVersion: "1.0.0", Baseline: agentBaseline([]map[string]any{current})}
	// No publisher process runs: the candidate fails its version diagnostic.
	if _, err := a.applyOfficialAgent(context.Background(), row); err == nil {
		t.Fatal("failed candidate activated")
	}
	probe := &components.ACPProbe{Protocol: 1, LoadSession: true, HTTP: true, SessionExtensions: []string{"session/fork"}}
	pending := map[string]any{"id": "in-flight", "partner_id": "qwen", "state": "ORPHANED_UNKNOWN"}
	putPartnerFixture(t, a, "run", pending)
	if _, err := a.activateOfficialAgent(context.Background(), row, candidate, probe, nil); err == nil {
		t.Fatal("unknown previous send ignored")
	}
	pending["state"] = "COMPLETED"
	putPartnerFixture(t, a, "run", pending)
	missing := *probe
	missing.HTTP = false
	held, err := a.activateOfficialAgent(context.Background(), row, candidate, &missing, nil)
	if err != nil || held.State != "NEEDS_ADAPTATION" || held.UpgradeID == "" {
		t.Fatal(held, err)
	}
	held2, err := a.activateOfficialAgent(context.Background(), row, candidate, &missing, nil)
	if err != nil || held2.UpgradeID != held.UpgradeID {
		t.Fatal("duplicate upgrade", held2, err)
	}
	prior := readPartnerObject(t, a, "connection", "prior-connection")
	if prior["superseded_by"] != nil || prior["verified_run"] != "original" {
		t.Fatal(prior)
	}
	if err = a.write(func(s *storage.Session) error {
		_, e := s.Execute(`CREATE TABLE collaboration(kind TEXT,id TEXT PRIMARY KEY,data TEXT,updated REAL)`, nil)
		if e != nil {
			return e
		}
		_, e = s.Execute(`INSERT INTO collaboration VALUES('partner_model_defaults','model-defaults:prior-connection','{"id":"model-defaults:prior-connection","connection_id":"prior-connection","revision":"1","model":"custom","effort":"high"}',0)`, nil)
		return e
	}); err != nil {
		t.Fatal(err)
	}
	done, err := a.activateOfficialAgent(context.Background(), row, candidate, probe, nil)
	if err != nil || done.State != "INSTALLED" || done.UpgradeID == "" {
		t.Fatal(done, err)
	}
	prior = readPartnerObject(t, a, "connection", "prior-connection")
	if prior["revision"] != current["revision"] || prior["release_id"] != "prior-release" || prior["verified_run"] != "original" {
		t.Fatal(prior)
	}
	next := readPartnerObject(t, a, "connection", str(prior["superseded_by"]))
	if next["release_id"] != candidate.ID || next["state"] != "SAVED_UNVERIFIED" || next["verified_run"] != nil || next["model"] != "custom" || next["account_id"] != "account" {
		t.Fatal(next)
	}
	source, err := a.partnerNativeRelease(map[string]any{"release_id": candidate.ID, "version": candidate.Version, "provider": "qwen"})
	if err != nil || source.Resume.Method != "session/load" || len(source.MCP.Transports) != 2 {
		t.Fatal(source, err)
	}
	pref, err := a.query("SELECT json_extract(data,'$.effort') AS effort FROM collaboration WHERE id=?", fmt.Sprintf("model-defaults:%s", next["id"]))
	if err != nil || len(pref) != 1 || pref[0]["effort"] != "high" {
		t.Fatal(pref, err)
	}
	if _, err = a.activateOfficialAgent(context.Background(), row, candidate, probe, nil); err == nil {
		t.Fatal("stale snapshot replay accepted")
	}
}

func TestOfficialAgentReservedWorkBeforeNativeRun(t *testing.T) {
	a := partnerFixture(t)
	if err := a.write(func(s *storage.Session) error {
		for _, sql := range []string{
			"CREATE TABLE tasks(id TEXT PRIMARY KEY,spec TEXT)",
			"CREATE TABLE attempts(task_id TEXT,state TEXT)",
			`INSERT INTO tasks VALUES('t','{"provider":"qwen"}')`,
			"INSERT INTO attempts VALUES('t','SEND_INTENT')",
		} {
			if _, e := s.Execute(sql, nil); e != nil {
				return e
			}
		}
		_, e := a.agentUpdateConnections(s, officialAgentUpdate{PartnerID: "qwen", Baseline: agentBaseline(nil)})
		if e == nil {
			t.Fatal("reserved send went unnoticed")
		}
		_, e = a.agentUpdateConnections(s, officialAgentUpdate{PartnerID: "grok", Baseline: agentBaseline(nil)})
		return e
	}); err != nil {
		t.Fatal(err)
	}
}

func TestOfficialAgentEmptyInstallationCheck(t *testing.T) {
	a := partnerFixture(t)
	rows, err := a.checkOfficialAgents(context.Background())
	if err != nil || len(rows) != 8 {
		t.Fatal(rows, err)
	}
	for _, r := range rows {
		if r.State != "NOT_INSTALLED" || r.Source != "" || r.LatestVersion != "" {
			t.Fatal(r)
		}
	}
}

func TestMajorWorkEndpointMigrationKeepsOriginalConnections(t *testing.T) {
	a := partnerFixture(t)
	installPartnerAPICatalogFixture(t, a)
	old := localPartnerReleaseVersion(t, a, "grok", "1.0.92")
	candidate := localPartnerReleaseVersion(t, a, "grok", "2.0.9")
	account := newGenericPartnerAPIAccount(t, a, "grok", "deepseek")
	payload := map[string]any{"partner_id": "grok", "route": "api", "account_id": account, "release_id": old.ID}
	result := partnerCommandReceipt(t, a, ID(), "connection.save", payload)
	connection := readPartnerObject(t, a, "connection", str(result["receipt"].(map[string]any)["connection_id"]))
	s, err := a.DB.OpenSession(false)
	if err != nil {
		t.Fatal(err)
	}
	conns, err := agentConnections(s, "grok")
	s.Rollback()
	if err != nil {
		t.Fatal(err)
	}
	row := officialAgentUpdate{PartnerID: "grok", State: "AVAILABLE", LatestVersion: candidate.Version, Baseline: agentBaseline(conns)}
	done, err := a.activateOfficialAgent(context.Background(), row, candidate, &components.ACPProbe{Protocol: 1}, nil)
	if err != nil || done.State != "INSTALLED" || done.CurrentVersion != "1.0.92、2.0.9" {
		t.Fatal(done, err)
	}
	if original := readPartnerObject(t, a, "connection", str(connection["id"])); original["release_id"] != old.ID || original["superseded_by"] != nil {
		t.Fatal(original)
	}
	payload["release_id"] = candidate.ID
	newAPI := partnerCommandReceipt(t, a, ID(), "connection.save", payload)
	newAPIID := str(newAPI["receipt"].(map[string]any)["connection_id"])
	if newAPIID == str(connection["id"]) {
		t.Fatal("the replacement overwrote the original API connection")
	}
	unvalidated := localPartnerReleaseVersion(t, a, "grok", "2.0.13")
	if workEndpointAllowsUpgrade(unvalidated, readPartnerObject(t, a, "connection", newAPIID)) {
		t.Fatal("unvalidated Grok release can silently replace a DeepSeek connection")
	}
	payload["release_id"] = unvalidated.ID
	if _, err := a.partnerCommand(map[string]any{"id": ID(), "kind": "connection.save", "payload": payload}); err == nil {
		t.Fatal("unvalidated Grok release accepted the DeepSeek API connection")
	}
	payload["release_id"] = candidate.ID
	payload["route"] = "account"
	payload["account_id"] = newPartnerAccount(t, a, "grok", "official_login", "old account")
	if _, err := a.partnerCommand(map[string]any{"id": ID(), "kind": "connection.save", "payload": payload}); err == nil {
		t.Fatal("legacy login accepted by Grok Build 2")
	}
	newAccount := partnerCommandReceipt(t, a, ID(), "account.create", map[string]any{"partner_id": "grok", "kind": "official_login", "label": "Grok Build 2", "release_id": candidate.ID})
	payload["account_id"] = newAccount["receipt"].(map[string]any)["account_id"]
	partnerCommandReceipt(t, a, ID(), "connection.save", payload)
}

func TestWorkEndpointDeepSeekSupportIsReleaseSpecific(t *testing.T) {
	for _, row := range []struct {
		partner, version, provider string
		allowed                    bool
	}{
		{"gemini", "1.5.25", "deepseek", true},
		{"gemini", "1.5.25", "gemini", true},
		{"gemini", "1.5.25", "openai", false},
		{"gemini", "1.5.26", "deepseek", false},
		{"gemini", "1.5.26", "gemini", true},
		{"grok", "2.0.9", "deepseek", true},
		{"grok", "2.0.9", "openai", false},
		{"grok", "2.0.13", "deepseek", false},
	} {
		if got := workEndpointAllowsAPI(row.partner, row.version, row.provider); got != row.allowed {
			t.Errorf("%s %s %s allow = %t, want %t", row.partner, row.version, row.provider, got, row.allowed)
		}
	}
}
