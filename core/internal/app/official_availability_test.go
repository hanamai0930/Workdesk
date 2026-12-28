package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"testing"
	"time"

	"workdesk/core/internal/storage"
)

func updateInboxFixture(t *testing.T) *App {
	t.Helper()
	a := officialScheduleFixture(t)
	localPartnerReleaseVersion(t, a, "claude", "1.0.0")
	localPartnerReleaseVersion(t, a, "qwen", "1.0.0")
	runScheduleSQL(t, a,
		"ALTER TABLE projects ADD COLUMN name TEXT", "ALTER TABLE tasks ADD COLUMN title TEXT", "ALTER TABLE tasks ADD COLUMN project_id TEXT",
		"ALTER TABLE attempts ADD COLUMN started REAL", "ALTER TABLE attempts ADD COLUMN stop_requested INTEGER DEFAULT 0",
		"CREATE TABLE approvals(id TEXT,state TEXT,task_id TEXT,attempt_id TEXT,created REAL)",
		"CREATE TABLE native_requests(id TEXT,state TEXT,task_id TEXT,attempt_id TEXT,created REAL)")
	return a
}

func checkedAgent(partner, version string) officialAgentUpdate {
	return officialAgentUpdate{PartnerID: partner, Name: strings.ToUpper(partner[:1]) + partner[1:], State: "AVAILABLE",
		CurrentVersion: "1.0.0", LatestVersion: version, Baseline: agentBaseline(nil),
		Targets: []officialAgentTarget{{Version: version}, {Version: "1.1.0"}}}
}

func finishOfflineCheck(t *testing.T, a *App, candidates []officialAgentUpdate, at int64) string {
	t.Helper()
	var job officialUpdateRecord
	_, err := a.reserveOfficialCommand(map[string]any{"id": ID(), "action": "check"}, at, func(j officialUpdateRecord) { job = j })
	if err != nil {
		t.Fatal(err)
	}
	if err = a.finishOfficialCheck(job, candidates, nil, nil, errors.New("fixture model failure"), at, func(officialUpdateRecord) { t.Fatal("manual check unexpectedly installed") }); err != nil {
		t.Fatal(err)
	}
	return job.Operation
}

func TestOfficialInboxCurrentBeforePagination(t *testing.T) {
	a := updateInboxFixture(t)
	at := time.Now().Unix()
	claude, qwen := checkedAgent("claude", "2.0.26"), checkedAgent("qwen", "1.2.0")
	if e := a.write(func(s *storage.Session) error {
		for i := 1; i <= 26; i++ {
			older := checkedAgent("claude", fmt.Sprintf("2.0.%d", i))
			if err := recordOfficialUpdateNotices(s, []officialAgentUpdate{older}, ID(), at-60+int64(i)); err != nil {
				return err
			}
		}
		return putMemoryObject(s, "inbox_notice_v1", "ordinary", map[string]any{"id": "ordinary", "at": at - 400, "category": "reminder", "source_kind": "manual", "title": "周五检查月报"})
	}); e != nil {
		t.Fatal(e)
	}
	finishOfflineCheck(t, a, []officialAgentUpdate{claude}, at)
	open := func(limit, cursor string, wantMore bool) []map[string]any {
		t.Helper()
		result, e := a.inbox(url.Values{"state": {"OPEN"}, "completion": {"exclude"}, "limit": {limit}, "cursor": {cursor}})
		if e != nil {
			t.Fatal(e)
		}
		page := result.(map[string]any)
		if page["has_more"] != wantMore {
			t.Fatal("wrong page boundary", page)
		}
		return page["notifications"].([]map[string]any)
	}
	rows := open("25", "0", false)
	if len(rows) != 2 || rows[0]["id"] != claude.noticeID() || rows[0]["href"] != "#maintenance/updates/claude" || rows[1]["id"] != "ordinary" {
		t.Fatal(rows)
	}
	finishOfflineCheck(t, a, []officialAgentUpdate{claude, qwen}, at)
	if page := open("1", "0", true); len(page) != 1 || page[0]["id"] != qwen.noticeID() {
		t.Fatal(page)
	}
	if page := open("2", "1", false); len(page) != 2 || page[0]["id"] != claude.noticeID() || page[1]["id"] != "ordinary" {
		t.Fatal(page)
	}
	handle := func(id, state, rev string) error {
		return a.write(func(s *storage.Session) error {
			_, e := a.noticeCommand(s, ID(), "notice.state", map[string]any{"id": id, "revision": json.Number(rev), "state": state})
			return e
		})
	}
	if err := handle(claude.noticeID(), "HANDLED", "0"); err != nil {
		t.Fatal(err)
	}
	finishOfflineCheck(t, a, []officialAgentUpdate{claude, qwen}, at)
	view, e := a.officialUpdatesView()
	if e != nil || view.Agents[0].Pending || !view.Agents[1].Pending || strings.Contains(view.Message, "model failure") {
		t.Fatal(view, e)
	}
	if page := open("25", "0", false); len(page) != 2 || page[0]["id"] != qwen.noticeID() {
		t.Fatal("old notice resurfaced", page)
	}
	newer := checkedAgent("claude", "2.0.27")
	finishOfflineCheck(t, a, []officialAgentUpdate{newer, qwen}, at+1)
	if page := open("25", "0", false); len(page) != 3 || page[0]["id"] != newer.noticeID() {
		t.Fatal("new target not visible", page)
	}
	if e := handle(claude.noticeID(), "OPEN", "1"); e == nil {
		t.Fatal("reactivated stale version")
	}
	history, e := a.inbox(url.Values{"id": {claude.noticeID()}})
	if e != nil || history.(map[string]any)["notice"].(map[string]any)["retired"] != true || len(history.(map[string]any)["history"].([]json.RawMessage)) != 1 {
		t.Fatal(history, e)
	}
	newer.State, qwen.State = "CURRENT", "CURRENT"
	finishOfflineCheck(t, a, []officialAgentUpdate{newer, qwen}, at+2)
	if page := open("25", "0", false); len(page) != 1 || page[0]["id"] != "ordinary" {
		t.Fatal(page)
	}
}

func TestOfficialApplyExactSelectionAndRelease(t *testing.T) {
	a := updateInboxFixture(t)
	at := time.Now().Unix()
	claude, qwen := checkedAgent("claude", "1.3.0"), checkedAgent("qwen", "1.4.0")
	history := localPartnerReleaseVersion(t, a, "claude", "1.1.0")
	current := localPartnerReleaseVersion(t, a, "claude", "1.0.0")
	bind := func(id string, snapshot map[string]any) string {
		putPartnerFixture(t, a, "connection", map[string]any{"id": "active", "partner_id": "claude", "state": "VERIFIED", "release_id": id, "release_snapshot": snapshot, "route": "account"})
		s, err := a.DB.OpenSession(false)
		if err != nil {
			t.Fatal(err)
		}
		defer s.Rollback()
		connections, err := agentConnections(s, "claude")
		if err != nil {
			t.Fatal(err)
		}
		return agentBaseline(connections)
	}
	claude.Baseline = bind(current.ID, partnerReleaseView(current))
	claude.Targets[1].ReleaseID = history.ID
	check := finishOfflineCheck(t, a, []officialAgentUpdate{claude, qwen}, at)
	var jobs []officialUpdateRecord
	reserve := func(id, partner, version, checkID string, when int64) error {
		_, err := a.reserveOfficialCommand(map[string]any{"action": "apply", "id": id, "partner_id": partner, "target_version": version, "check_id": checkID}, when, func(j officialUpdateRecord) { jobs = append(jobs, j) })
		return err
	}
	for _, test := range []struct {
		partner, version, checkID string
		when                      int64
	}{
		{"", "", check, at}, {"claude", "latest", check, at}, {"claude", "1.1.0", ID(), at}, {"claude", "1.1.0", check, at + 86400},
		{"claude", "1.4.0", check, at}, {"claude", "1.2.0", check, at}, {"claude", "1.1.0-rc.1", check, at},
		{"claude", "https://example.invalid/agent", check, at}, {"grok", "1.1.0", check, at},
	} {
		if err := reserve(ID(), test.partner, test.version, test.checkID, test.when); err == nil {
			t.Fatalf("accepted %+v", test)
		}
	}
	if _, e := a.reserveOfficialCommand(map[string]any{"id": ID(), "action": "apply", "partner_id": "claude", "check_id": check, "target_version": "1.1.0", "url": "https://example.invalid/agent"}, at, func(j officialUpdateRecord) { jobs = append(jobs, j) }); e == nil {
		t.Fatal("accepted caller-supplied package")
	}
	putPartnerFixture(t, a, "release-policy", map[string]any{"id": history.ID, "state": "DISABLED"})
	if e := reserve(ID(), "claude", "1.1.0", check, at); e == nil {
		t.Fatal("accepted disabled package")
	}
	if v, e := a.officialUpdatesView(); e != nil || v.Agents[0].Pending || v.Agents[0].State != "EXPIRED" || !v.Agents[1].Pending {
		t.Fatal("stale release projected as available", v, e)
	}
	putPartnerFixture(t, a, "release-policy", map[string]any{"id": history.ID, "state": "ENABLED"})
	runScheduleSQL(t, a, `INSERT INTO tasks(id,spec) VALUES('work','{"provider":"deepseek","partner_connection":{"partner_id":"claude"}}')`, "INSERT INTO attempts(task_id,state) VALUES ('work','RESERVED')")
	if e := reserve(ID(), "claude", "1.1.0", check, at); e == nil {
		t.Fatal("missed reserved work using a different API provider")
	}
	runScheduleSQL(t, a, "UPDATE attempts SET state='COMPLETED' WHERE task_id='work'")
	putPartnerFixture(t, a, "run", map[string]any{"partner_id": "claude", "id": "busy", "state": "RUNNING"})
	if e := reserve(ID(), "claude", "1.1.0", check, at); e == nil {
		t.Fatal("reserved in-flight connection")
	}
	putPartnerFixture(t, a, "run", map[string]any{"partner_id": "claude", "id": "busy", "state": "COMPLETED"})
	if len(jobs) != 0 {
		t.Fatal("invalid requests started work", jobs)
	}
	id := ID()
	for range 2 {
		if err := reserve(id, "claude", "1.1.0", check, at); err != nil {
			t.Fatal(err)
		}
	}
	if e := reserve(id, "claude", "1.3.0", check, at); e == nil {
		t.Fatal("rebound target")
	}
	if len(jobs) != 1 {
		t.Fatal("wrong job count", jobs)
	}
	var calls int
	err := a.executeOfficialApplyWith(context.Background(), jobs[0], func(ctx context.Context, agent officialAgentUpdate) (officialAgentUpdate, error) {
		calls++
		if agent.PartnerID != "claude" || agent.LatestVersion != "1.1.0" || agent.ReleaseID != history.ID {
			t.Fatal("wrong target", agent)
		}
		agent.Baseline = bind(history.ID, partnerReleaseView(history))
		agent.State = "INSTALLED"
		agent.CurrentVersion = agent.LatestVersion
		return agent, nil
	})
	if err != nil || calls != 1 {
		t.Fatal(err, calls)
	}
	view, err := a.officialUpdatesView()
	if err != nil || view.Agents[0].CurrentVersion != "1.1.0" || view.Agents[0].Pending || view.Agents[1].CurrentVersion != "1.0.0" || !view.Agents[1].Pending {
		t.Fatal(view, err)
	}
	if err = reserve(ID(), "claude", "1.3.0", check, at); err == nil {
		t.Fatal("applied old selection after success")
	}
	if err = reserve(ID(), "qwen", "1.4.0", check, at); err != nil {
		t.Fatal(err)
	}
	err = a.executeOfficialApplyWith(context.Background(), jobs[1], func(ctx context.Context, agent officialAgentUpdate) (officialAgentUpdate, error) {
		calls++
		return agent, errors.New("fixture: package unavailable")
	})
	view, readErr := a.officialUpdatesView()
	if err != nil || readErr != nil || calls != 2 || view.Agents[1].State != "FAILED" || view.Agents[1].CurrentVersion != "1.0.0" || view.Agents[1].Pending {
		t.Fatal(view, err, readErr, calls)
	}
}

func TestOfficialCatalogIsScopedToConnection(t *testing.T) {
	a := updateInboxFixture(t)
	at := time.Now().Unix()
	var job officialUpdateRecord
	if _, e := a.reserveOfficialCommand(map[string]any{"id": ID(), "action": "check"}, at, func(j officialUpdateRecord) { job = j }); e != nil {
		t.Fatal(e)
	}
	models := []officialModelUpdate{{ConnectionID: "one", Route: "account", State: "FAILED", Message: "one only"}, {ConnectionID: "chat:claude", Route: "chat_api", State: "REFRESHED", Count: 3}}
	if e := a.finishOfficialCheck(job, []officialAgentUpdate{{PartnerID: "claude", State: "CURRENT"}}, models, nil, nil, at, nil); e != nil {
		t.Fatal(e)
	}
	if v, e := a.officialUpdatesView(); e != nil || len(v.Models) != 0 || len(v.Agents) != 1 || strings.Contains(v.Message, "one only") {
		t.Fatal(v, e)
	}
	for _, expected := range models {
		result, e := a.officialCatalogStatus(expected.ConnectionID, expected.Route)
		if e != nil || result["catalog"] != expected {
			t.Fatal(result, e)
		}
	}
	if result, e := a.officialCatalogStatus("one", "api"); e != nil || result["catalog"] != nil {
		t.Fatal(result, e)
	}
}
