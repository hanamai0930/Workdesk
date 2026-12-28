package app

import (
	"context"
	"encoding/json"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"
	"workdesk/core/internal/storage"
)

func TestOfficialInboxExpiredCheckAndPartialInstallation(t *testing.T) {
	a := updateInboxFixture(t)
	at := time.Now().Unix()
	claude, qwen, missing := checkedAgent("claude", "1.3.2"), checkedAgent("qwen", "1.1.2"), checkedAgent("glm", "2.0.0")
	claude.Targets = nil
	claude.Baseline = ""
	// This pre-target check has no matching saved notice, and only two of
	// the three releases are still installed.
	old := officialUpdateRecord{officialUpdateView: officialUpdateView{State: "READY", Policy: officialUpdatePolicy{Interval: 60, Mode: "notify", Revision: 1}, LastChecked: at - 6300, LastCheckID: ID(),
		Agents: []officialAgentUpdate{claude, qwen, missing}}}
	if err := a.write(func(s *storage.Session) error { return putBudgetRow(s, a.officialScheduleKey(), old) }); err != nil {
		t.Fatal(err)
	}
	read := func(n int) []map[string]any {
		t.Helper()
		raw, e := a.inbox(url.Values{"state": {"OPEN"}})
		if e != nil {
			t.Fatal(e)
		}
		notices := raw.(map[string]any)["notifications"].([]map[string]any)
		if len(notices) != n {
			t.Fatalf("got %d, wanted %d: %+v", len(notices), n, notices)
		}
		return notices
	}
	for _, item := range read(2) {
		if item["source_state"] != "EXPIRED" || item["check_id"] != "" || strings.Contains(str(item["title"]), "可更新") || item["partner_id"] == "glm" {
			t.Fatal(item)
		}
	}
	view, e := a.officialUpdatesView()
	if e != nil || len(view.Agents) != 2 || view.LastCheckID != "" {
		t.Fatal(view, e)
	}
	for _, agent := range view.Agents {
		if !agent.Pending || len(agent.Targets) != 0 || agent.State != "EXPIRED" {
			t.Fatal(agent)
		}
	}
	if _, e := a.reserveOfficialCommand(map[string]any{"id": ID(), "action": "apply", "partner_id": "claude", "target_version": claude.LatestVersion, "check_id": old.LastCheckID}, at, func(officialUpdateRecord) { t.Fatal("legacy check started work") }); e == nil {
		t.Fatal("applied stale target")
	}
	if e := a.write(func(s *storage.Session) error {
		_, e := a.noticeCommand(s, ID(), "notice.state", map[string]any{"id": claude.noticeID(), "revision": json.Number("0"), "state": "HANDLED"})
		return e
	}); e != nil {
		t.Fatal(e)
	}
	if read(1)[0]["id"] != qwen.noticeID() {
		t.Fatal("handled update resurfaced")
	}
	claude = checkedAgent("claude", "1.3.2")
	finishOfflineCheck(t, a, []officialAgentUpdate{claude, qwen, missing}, at)
	if read(1)[0]["source_state"] != "AVAILABLE" {
		t.Fatal("current check did not refresh")
	}
	failed := qwen
	failed.State, failed.LatestVersion, failed.Targets = "FAILED", "", nil
	finishOfflineCheck(t, a, []officialAgentUpdate{claude, failed}, at+1)
	if read(1)[0]["source_state"] != "EXPIRED" {
		t.Fatal("timeout hid known update")
	}
	qwenRelease := localPartnerReleaseVersion(t, a, "qwen", "1.0.0")
	if err := os.Rename(qwenRelease.Path, qwenRelease.Path+"-removed"); err != nil {
		t.Fatal(err)
	}
	read(0)
	if v, err := a.officialUpdatesView(); err != nil || len(v.Agents) != 1 || v.Agents[0].PartnerID != "claude" {
		t.Fatal(v, err)
	}
	if err := os.Rename(qwenRelease.Path+"-removed", qwenRelease.Path); err != nil {
		t.Fatal(err)
	}
	read(1)
	putPartnerFixture(t, a, "release-policy", map[string]any{"id": qwenRelease.ID, "state": "DISABLED"})
	read(0)
	if v, err := a.officialUpdatesView(); err != nil || len(v.Agents) != 2 || v.Agents[1].State != "DISABLED" {
		t.Fatal(v, err)
	}
}

func TestOfficialInboxRejectsUnadaptedTargets(t *testing.T) {
	for _, tt := range []struct{ partner, version, target, reason string }{
		{"grok", "1.0.92", "2.0.9", "不同的工作端"}, {"gemini", "0.37.1", "1.5.25", "不同的工作端"},
		{"grok", "2.0.9", "2.0.13", "DeepSeek API"}, {"gemini", "1.5.25", "1.6.1", "DeepSeek API"},
	} {
		t.Run(tt.partner+"_"+tt.version, func(t *testing.T) {
			a := updateInboxFixture(t)
			r := localPartnerReleaseVersion(t, a, tt.partner, tt.version)
			putPartnerFixture(t, a, "connection", map[string]any{"id": "current", "partner_id": tt.partner, "release_id": r.ID, "release_snapshot": partnerReleaseView(r), "state": "VERIFIED", "route": "api", "api_provider": "deepseek"})
			item := checkedAgent(tt.partner, tt.target)
			item.CurrentVersion = tt.version
			s, e := a.DB.OpenSession(false)
			if e != nil {
				t.Fatal(e)
			}
			conns, e := agentConnections(s, tt.partner)
			s.Rollback()
			if e != nil {
				t.Fatal(e)
			}
			item.Baseline = agentBaseline(conns)
			at := time.Now().Unix()
			check := finishOfflineCheck(t, a, []officialAgentUpdate{item}, at)
			v, e := a.officialUpdatesView()
			if e != nil || len(v.Agents) != 1 || v.Agents[0].Pending || len(v.Agents[0].Targets) != 0 || v.Agents[0].State != "NEEDS_ADAPTATION" || !strings.Contains(v.Agents[0].Message, tt.reason) {
				t.Fatal(v, e)
			}
			if _, e = a.reserveOfficialCommand(map[string]any{"id": ID(), "action": "apply", "partner_id": tt.partner, "target_version": tt.target, "check_id": check}, at, func(officialUpdateRecord) { t.Fatal("unadapted installation started") }); e == nil {
				t.Fatal("accepted incompatible version")
			}
		})
	}
}

func TestOfficialInboxMissingReleaseSkipsStaleConnection(t *testing.T) {
	a := officialScheduleFixture(t)
	putPartnerFixture(t, a, "connection", map[string]any{"id": "current", "partner_id": "grok", "release_id": "missing", "release_snapshot": map[string]any{"version": "2.0.9"}, "state": "VERIFIED"})
	result, err := a.checkOfficialAgents(context.Background())
	if err != nil || len(result) != 0 {
		t.Fatal(result, err)
	}
}

func TestInboxTaskUsesVisibleLabelsInsteadOfPrompt(t *testing.T) {
	a := updateInboxFixture(t)
	runScheduleSQL(t, a,
		`INSERT INTO projects(id,root,name) VALUES ('alpha','fixture','研究项目')`,
		`INSERT INTO tasks(id,title,project_id,spec) VALUES ('t1','WORKDESK_DISCUSSION_ROOM_V1 原始指令','alpha','{"provider":"deepseek","partner_connection":{"partner_id":"grok"},"cooperative":{"room_id":"room"}}')`,
		`INSERT INTO attempts(id,task_id,state,started,result) VALUES ('failed','t1','FAILED',1,'{}'), ('wait','t1','WAITING_APPROVAL',2,'{}')`,
		`INSERT INTO approvals(id,state,task_id,attempt_id,created) VALUES ('request','PENDING','t1','wait',3)`)
	if err := a.write(func(s *storage.Session) error {
		if err := putMemoryObject(s, "discussion_room", "room", map[string]any{"location": map[string]any{"chat_id": "chat"}}); err != nil {
			return err
		}
		return putMemoryObject(s, "workspace_chat", "chat", map[string]any{"title": "算法对照"})
	}); err != nil {
		t.Fatal(err)
	}
	raw, e := a.inbox(url.Values{"state": {"OPEN"}})
	if e != nil {
		t.Fatal(e)
	}
	items := raw.(map[string]any)["notifications"].([]map[string]any)
	if len(items) != 2 || items[0]["title"] != "研究项目 · 算法对照 · Grok · 审批请求" || items[1]["title"] != "研究项目 · 算法对照 · Grok · 未完成" {
		t.Fatal(items)
	}
}

func TestOfficialUnconnectedReleaseKeepsEndpointGeneration(t *testing.T) {
	a := updateInboxFixture(t)
	localPartnerReleaseVersion(t, a, "grok", "1.0.92")
	localPartnerReleaseVersion(t, a, "gemini", "0.37.1")
	grok, gemini := checkedAgent("grok", "2.0.9"), checkedAgent("gemini", "1.5.25")
	grok.CurrentVersion, gemini.CurrentVersion = "1.0.92", "0.37.1"
	finishOfflineCheck(t, a, []officialAgentUpdate{grok, gemini}, time.Now().Unix())
	view, e := a.officialUpdatesView()
	if e != nil || len(view.Agents) != 2 {
		t.Fatal(view, e)
	}
	for _, agent := range view.Agents {
		if agent.State != "NEEDS_ADAPTATION" || !strings.Contains(agent.Message, "不同的工作端") || agent.Pending || len(agent.Targets) > 0 {
			t.Fatal(agent)
		}
	}
}

func TestOfficialInstalledWithRetainedAPINeedsExplanation(t *testing.T) {
	a := updateInboxFixture(t)
	older := localPartnerReleaseVersion(t, a, "grok", "2.0.9")
	newer := localPartnerReleaseVersion(t, a, "grok", "2.0.13")
	putPartnerFixture(t, a, "connection", map[string]any{"id": "first", "partner_id": "grok", "release_id": older.ID, "release_snapshot": partnerReleaseView(older), "state": "VERIFIED", "route": "api", "api_provider": "deepseek"})
	putPartnerFixture(t, a, "connection", map[string]any{"id": "second", "partner_id": "grok", "release_id": newer.ID, "release_snapshot": partnerReleaseView(newer), "state": "VERIFIED", "route": "account"})
	item := officialAgentUpdate{PartnerID: "grok", CurrentVersion: "2.0.9、2.0.13", LatestVersion: "2.0.13", State: "INSTALLED", Message: "已更新一个连接"}
	finishOfflineCheck(t, a, []officialAgentUpdate{item}, time.Now().Unix())
	view, e := a.officialUpdatesView()
	if e != nil || len(view.Agents) != 1 || view.Agents[0].State != "NEEDS_ADAPTATION" || view.Agents[0].Pending || !strings.Contains(view.Agents[0].Message, "DeepSeek API") {
		t.Fatal(view, e)
	}
}
