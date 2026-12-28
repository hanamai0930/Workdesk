package app

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"workdesk/core/internal/components"
	"workdesk/core/internal/storage"
)

func versionFixture(t *testing.T) (*App, []components.Release, string) {
	t.Helper()
	a := officialScheduleFixture(t)
	r := []components.Release{}
	for _, v := range []string{"1.0.0", "1.1.0", "1.2.0"} {
		r = append(r, localPartnerReleaseVersion(t, a, "qwen", v))
	}
	account := newPartnerAccount(t, a, "qwen", "official_login", "Local")
	api := newGenericPartnerAPIAccount(t, a, "qwen", "deepseek")
	for _, route := range []string{"account", "api"} {
		c := map[string]any{"id": route, "partner_id": "qwen", "state": "VERIFIED", "verified_run": "frozen", "release_id": r[0].ID, "release_snapshot": partnerReleaseView(r[0]), "route": route, "account_id": account}
		if route == "api" {
			c["account_id"] = api
			c["driver_provider"] = "deepseek"
			c["api_provider"] = "deepseek"
		}
		putPartnerFixture(t, a, "connection", c)
		for _, v := range r[1:] {
			if err := a.write(func(s *storage.Session) error { return replaceAgentConnection(s, c, v) }); err != nil {
				t.Fatal(err)
			}
			c = readPartnerObject(t, a, "connection", str(readPartnerObject(t, a, "connection", str(c["id"]))["superseded_by"]))
		}
	}
	other := localPartnerReleaseVersion(t, a, "codex", "1.0.0")
	putPartnerFixture(t, a, "connection", map[string]any{"id": "separate", "partner_id": "codex", "state": "VERIFIED", "release_id": other.ID, "release_snapshot": partnerReleaseView(other)})
	var job officialUpdateRecord
	start := func(j officialUpdateRecord) { job = j }
	if _, err := a.reserveOfficialCommand(map[string]any{"action": "check", "id": ID()}, 100, start); err != nil {
		t.Fatal(err)
	}
	if err := a.finishOfficialCheck(job, []officialAgentUpdate{{PartnerID: "qwen", Name: "Qwen", CurrentVersion: "1.2.0", State: "CURRENT"}, {PartnerID: "codex", State: "FAILED"}}, nil, nil, nil, 101, start); err != nil {
		t.Fatal(err)
	}
	return a, r, account
}

func historyCommand(t *testing.T, a *App, id string) map[string]any {
	t.Helper()
	v, err := a.officialVersionHistory("qwen")
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range v {
		if item.Release == id && item.Accounts == 1 && item.APIs == 1 && item.Snapshot != "" {
			return map[string]any{"action": "switch", "id": ID(), "partner_id": "qwen", "release_id": id, "snapshot": item.Snapshot}
		}
	}
	t.Fatal("missing exact history entry", id)
	return nil
}

func switchFixture(t *testing.T, a *App, cmd map[string]any, between func()) officialUpdateView {
	t.Helper()
	var job officialUpdateRecord
	start := func(j officialUpdateRecord) { job = j }
	if _, err := a.reserveOfficialCommand(cmd, 102, start); err != nil {
		t.Fatal(err)
	}
	if between != nil {
		between()
	}
	if err := a.executeVersionSwitch(context.Background(), job); err != nil {
		t.Fatal(err)
	}
	view, err := a.reserveOfficialCommand(cmd, 103, func(officialUpdateRecord) { t.Fatal("replayed switch") })
	if err != nil || view.State != "READY" {
		t.Fatal(err, view)
	}
	return view
}

func TestOfficialHistoryRoundTrip(t *testing.T) {
	a, r, _ := versionFixture(t)
	for _, n := range []int{1, 0, 2, 0} {
		v := switchFixture(t, a, historyCommand(t, a, r[n].ID), nil)
		if v.Agents[0].CurrentVersion != r[n].Version || v.Agents[0].State != "RESTORED" || v.Agents[1].State != "FAILED" {
			t.Fatal(v)
		}
		if err := a.write(func(s *storage.Session) error {
			conns, err := agentConnections(s, "qwen")
			if err != nil {
				return err
			}
			if len(conns) != 2 {
				t.Fatal("duplicate or lost connections", len(conns))
			}
			for _, c := range conns {
				if c["release_id"] != r[n].ID || number(c["revision"]) != 1 || (n == 0 && (c["verified_run"] != "frozen" || c["id"] != c["route"])) {
					t.Fatal(c)
				}
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
	}
	if ref := readPartnerObject(t, a, "connection", "separate"); str(ref["release_id"]) != str(ref["release_snapshot"].(map[string]any)["id"]) {
		t.Fatal("changed another partner")
	}
	// Scheduled installation must not undo the user's rollback.
	start := func(officialUpdateRecord) { t.Fatal("unexpected automatic installation") }
	_, err := a.reserveOfficialCommand(map[string]any{"action": "policy", "revision": 1, "mode": "auto", "enabled": true, "interval_minutes": 1}, 200, start)
	if err != nil {
		t.Fatal(err)
	}
	var next officialUpdateRecord
	if err = a.tickOfficialUpdates(262, func(j officialUpdateRecord) { next = j }); err != nil {
		t.Fatal(err)
	}
	if next.State != "CHECKING" {
		t.Fatal(next.State)
	}
	if err = a.finishOfficialCheck(next, []officialAgentUpdate{{PartnerID: "qwen", State: "AVAILABLE"}}, nil, nil, nil, 264, start); err != nil {
		t.Fatal(err)
	}
	view, err := a.officialUpdatesView()
	if err != nil || view.State != "READY" || !view.Agents[0].ManualOnly {
		t.Fatal(view, err)
	}
}

func TestOfficialHistoryBeforeFirstCheck(t *testing.T) {
	a, r, _ := versionFixture(t)
	if err := a.write(func(s *storage.Session) error {
		row, _, err := a.readOfficialSchedule(s, 101)
		if err != nil {
			return err
		}
		row.Agents, row.LastCheckID, row.LastChecked = nil, "", 0
		row.Message = historyVerification
		return putBudgetRow(s, a.officialScheduleKey(), row)
	}); err != nil {
		t.Fatal(err)
	}
	if view, err := a.officialUpdatesView(); err != nil || view.Message == historyVerification {
		t.Fatal(view, err)
	}
	view := switchFixture(t, a, historyCommand(t, a, r[0].ID), nil)
	if view.LastChecked != 0 || len(view.Agents) != 1 || !view.Agents[0].ManualOnly ||
		view.Agents[0].State != "RESTORED" || !strings.Contains(view.Message, "已切换到 1.0.0") {
		t.Fatal(view)
	}
	var job officialUpdateRecord
	start := func(j officialUpdateRecord) { job = j }
	if _, err := a.reserveOfficialCommand(map[string]any{"action": "check", "id": ID()}, 200, start); err != nil {
		t.Fatal(err)
	}
	if err := a.finishOfficialCheck(job, []officialAgentUpdate{{PartnerID: "qwen", State: "AVAILABLE"}}, nil, nil, nil, 201, start); err != nil {
		t.Fatal(err)
	}
	if v, err := a.officialUpdatesView(); err != nil || len(v.Agents) != 1 || !v.Agents[0].ManualOnly {
		t.Fatal(v, err)
	}
}

func TestOfficialHistoryRejectsChangedSelection(t *testing.T) {
	for _, cause := range []string{"stale", "foreign", "disabled", "busy", "after-reservation", "tampered", "missing", "account-changed"} {
		t.Run(cause, func(t *testing.T) {
			a, r, id := versionFixture(t)
			cmd := historyCommand(t, a, r[0].ID)
			busy := func() {
				putPartnerFixture(t, a, "run", map[string]any{"id": ID(), "partner_id": "qwen", "state": "RUNNING"})
			}
			var between func()
			switch cause {
			case "stale":
				cmd["snapshot"] = strings.Repeat("0", 64)
			case "foreign":
				cmd["partner_id"] = "codex"
			case "disabled":
				putPartnerFixture(t, a, "release-policy", map[string]any{"id": r[0].ID, "state": "DISABLED"})
			case "busy":
				busy()
			case "after-reservation":
				between = busy
			case "account-changed":
				between = func() {
					account := readPartnerObject(t, a, "account", id)
					account["auth_generation"] = ID()
					putPartnerFixture(t, a, "account", account)
				}
			case "tampered", "missing":
				between = func() {
					file := filepath.Join(r[0].Path, "fixture.txt")
					if err := os.WriteFile(file, []byte("changed"), 0600); err != nil {
						t.Fatal(err)
					}
					if cause == "missing" {
						if err := os.Remove(file); err != nil {
							t.Fatal(err)
						}
					}
				}
			}
			if between != nil {
				v := switchFixture(t, a, cmd, between)
				if !strings.Contains(v.Message, "版本切换失败") {
					t.Fatal(v)
				}
			} else if _, err := a.reserveOfficialCommand(cmd, 102, func(officialUpdateRecord) { t.Fatal("unsafe switch reserved") }); err == nil {
				t.Fatal("invalid choice accepted")
			}
			v, err := a.officialVersionHistory("qwen")
			if err != nil || v[0].Current != 2 || v[0].Release != r[2].ID {
				t.Fatal("partial switch", err, v)
			}
		})
	}
}

// Older connection.save calls could overwrite the only pointer to the old
// release. Selecting an audited version must work even without a prior ID.
func TestOfficialHistoryManualSelection(t *testing.T) {
	a, r, _ := versionFixture(t)
	installPartnerNativeFeaturesFixture(t, a)
	target := localPartnerReleaseVersion(t, a, "qwen", "1.1.1")
	if entries, err := a.officialVersionHistory("qwen"); err != nil {
		t.Fatal(err)
	} else {
		for _, v := range entries {
			if v.Release == target.ID && v.Snapshot != "" {
				t.Fatal("unverified version selectable")
			}
		}
	}
	putPartnerFixture(t, a, "native-adapter", map[string]any{"id": target.ID, "partner_id": "qwen", "version": target.Version})
	cmd := historyCommand(t, a, target.ID)
	for _, id := range []string{target.ID, r[2].ID, target.ID} {
		view := switchFixture(t, a, cmd, nil)
		if view.Agents[0].State != "RESTORED" {
			t.Fatal(view)
		}
		if err := a.write(func(s *storage.Session) error {
			active, err := agentConnections(s, "qwen")
			if err != nil {
				return err
			}
			if len(active) != 2 {
				t.Fatal(len(active))
			}
			for _, c := range active {
				if c["release_id"] != id || c["release_snapshot"].(map[string]any)["id"] != id {
					t.Fatal(c)
				}
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
		next := r[2].ID
		if id == next {
			next = target.ID
		}
		cmd = historyCommand(t, a, next)
	}
}
