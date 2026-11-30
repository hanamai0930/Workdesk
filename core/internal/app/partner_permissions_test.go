package app

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func installPartnerPermissionFixture(t *testing.T, a *App) {
	t.Helper()
	_, source, _, _ := runtime.Caller(0)
	raw, err := os.ReadFile(filepath.Join(filepath.Dir(source), "..", "..", "..", "src", "researchos", "workdesk", "partners", "permissions.json"))
	if err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(a.pythonSources(), "researchos", "workdesk", "partners", "permissions.json")
	if err = os.MkdirAll(filepath.Dir(target), 0700); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(target, raw, 0600); err != nil {
		t.Fatal(err)
	}
}

func TestPartnerPermissionFrozenDefaultOverrideAndFullConfirmation(t *testing.T) {
	a := partnerFixture(t)
	rows, hash, err := a.partnerPermissionCatalog()
	if err != nil || len(rows) != 8 || len(hash) != 64 {
		t.Fatalf("catalog: %v", err)
	}
	for _, row := range rows {
		permission, _, err := a.freezePartnerPermission(str(row["partner_id"]), map[string]any{}, map[string]any{})
		if err != nil || permission["value"] != "workspace" || permission["catalog_sha256"] != hash {
			t.Fatalf("safe default: %v", err)
		}
	}
	if _, _, err = a.freezePartnerPermission("grok", nil, map[string]any{"work_access": "auto"}); err == nil {
		t.Fatal("unsupported auto accepted")
	}
	if _, _, err = a.freezePartnerPermission("codex", nil, map[string]any{"work_access": "full"}); err == nil {
		t.Fatal("unconfirmed full access accepted")
	}
	permission, source, err := a.freezePartnerPermission("codex", nil, map[string]any{"work_access": "full", "confirm_full_access": true})
	if err != nil || source != "COMMAND" || permission["value"] != "full" {
		t.Fatalf("confirmed: %v", err)
	}
	path := filepath.Join(a.Profile.UserRoot, "config", "desktop", "preferences.json")
	if err = os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(path, []byte(`{"schema":1,"values":{"workAccess":{"codex":"auto"}}}`), 0600); err != nil {
		t.Fatal(err)
	}
	permission, source, err = a.freezePartnerPermission("codex", nil, nil)
	if err != nil || source != "DESKTOP_DEFAULT" || permission["value"] != "auto" {
		t.Fatalf("preference: %v", err)
	}
}

func TestOnlySelectedWindowMustMatchPriorReceipt(t *testing.T) {
	target := map[string]any{"hwnd": float64(1), "pid": float64(2), "process_start": "3", "class_name": "Fixture", "title": "Window"}
	old := map[string]any{"resolved_permission": map[string]any{"value": "computer_only"}, "computer_window": target}
	parent := map[string]any{"spec": `{"computer_window":{"hwnd":1,"pid":2,"process_start":"3","class_name":"Fixture","title":"Window"}}`}
	if !sameComputerPermission(old, parent, "computer_only") || sameComputerPermission(old, parent, "workspace") {
		t.Fatal("previous window permission did not bind the continuing task")
	}
	target["pid"] = float64(4)
	if sameComputerPermission(old, parent, "computer_only") || sameComputerPermission(nil, parent, "computer_only") {
		t.Fatal("a different window or an old general-purpose session was accepted")
	}
}
