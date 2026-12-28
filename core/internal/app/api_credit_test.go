package app

import (
	"encoding/json"
	"strings"
	"testing"

	"workdesk/core/internal/storage"
)

func creditFixture(t *testing.T) *App {
	t.Helper()
	a := partnerFixture(t)
	if err := a.write(func(s *storage.Session) error {
		if _, err := s.Execute("CREATE TABLE IF NOT EXISTS collaboration(kind TEXT,id TEXT PRIMARY KEY,data TEXT,updated REAL)", nil); err != nil {
			return err
		}
		if err := putBudgetRow(s, "project_budget/1/project", map[string]any{"max_dispatches": 0, "max_concurrent": 0, "unknown_cost_policy": "block_unpriced"}); err != nil {
			return err
		}
		return putMemoryObject(s, "api_credit", "source", map[string]any{"id": "source", "mode": "tokens", "owners": []string{"a", "b"}, "provider": "deepseek", "remaining": "50", "revision": 1, "label": "额度样例"})
	}); err != nil {
		t.Fatal(err)
	}
	return a
}

func creditRun(project, account, route string) map[string]any {
	return map[string]any{"id": ID(), "mode": "run", "state": "QUEUED", "partner_id": "codex",
		"project_id": project, "account_id": account, "secret_version": "shared-version",
		"connection_snapshot": map[string]any{"route": route, "api_provider": "deepseek"}}
}

func submitCreditRun(a *App, run map[string]any) error {
	return a.write(func(s *storage.Session) error {
		if err := reservePartnerCredit(s, run); err != nil {
			return err
		}
		return a.putPartnerRun(s, run)
	})
}

func readCredit(t *testing.T, a *App) map[string]any {
	t.Helper()
	rows, err := a.query("SELECT data FROM collaboration WHERE id='source'")
	if err != nil || len(rows) != 1 {
		t.Fatalf("%v %v", rows, err)
	}
	var p map[string]any
	if err = json.Unmarshal([]byte(str(rows[0]["data"])), &p); err != nil {
		t.Fatal(err)
	}
	return p
}

func creditEvent(t *testing.T, a *App, run map[string]any, kind, remaining string) {
	t.Helper()
	event := map[string]any{"kind": kind, "type": "event", "request_id": "request", "api_provider": "deepseek", "usage_complete": true,
		"binding": map[string]any{"run_id": run["id"], "account_id": run["account_id"], "secret_version": run["secret_version"]}}
	if remaining != "" {
		event["credit_remaining"] = remaining
	}
	if err := a.partnerEvent(str(run["id"]), event); err != nil {
		t.Fatal(err)
	}
}

func finishCreditRun(t *testing.T, a *App, run map[string]any, state string) {
	t.Helper()
	m := readPartnerObject(t, a, "run", str(run["id"]))
	m["state"] = state
	if err := a.savePartner("run", m); err != nil {
		t.Fatal(err)
	}
}

func TestAPICreditProjectHistoryDoesNotBlockAndOfficialRouteIsExempt(t *testing.T) {
	a := creditFixture(t)
	if err := a.write(func(s *storage.Session) error {
		return reserveToolBudget(s, Job{ProjectID: "project", ID: "job", Action: "terminal.run"})
	}); err != nil {
		t.Fatal(err)
	}
	for _, r := range []map[string]any{creditRun("project", "a", "api"), creditRun("project", "a", "account"), creditRun("other", "c", "api")} {
		if err := submitCreditRun(a, r); err != nil {
			t.Fatal(err)
		}
	}
	if err := submitCreditRun(a, creditRun("other", "b", "api")); err == nil || !strings.Contains(err.Error(), "预留") {
		t.Fatalf("same API source double spend: %v", err)
	}
	view, err := a.projectBudgetView("project")
	if err != nil {
		t.Fatal(err)
	}
	result := view.(map[string]any)
	if result["policy"] != nil || number(result["reserved_dispatches"]) != 3 {
		t.Fatalf("project ledger: %v", result)
	}
}

func TestAPICreditProjectlessReservationLateReceiptAndRepeatedSettlement(t *testing.T) {
	a := creditFixture(t)
	r := creditRun("", "a", "api")
	if err := submitCreditRun(a, r); err != nil {
		t.Fatal(err)
	}
	creditEvent(t, a, r, "model_request_intent", "")
	finishCreditRun(t, a, r, "STOP_REQUESTED")
	if err := submitCreditRun(a, creditRun("another", "b", "api")); err == nil {
		t.Fatal("stop request must not release a live worker")
	}
	creditEvent(t, a, r, "model_usage", "17")
	creditEvent(t, a, r, "model_usage", "0")
	if p := readCredit(t, a); p["remaining"] != "17" || p["hold"] != r["id"] || number(p["revision"]) != 3 {
		t.Fatalf("live ledger must reflect the first receipt, while retaining this run's hold: %v", p)
	}
	finishCreditRun(t, a, r, "STOPPED_RUNTIME")
	finishCreditRun(t, a, r, "STOPPED_RUNTIME")
	p := readCredit(t, a)
	if p["remaining"] != "17" || p["hold"] != nil || number(p["revision"]) != 4 {
		t.Fatalf("invalid settlement: %v", p)
	}
	second := creditRun("another", "b", "api")
	if err := submitCreditRun(a, second); err != nil {
		t.Fatal(err)
	}
	creditEvent(t, a, second, "model_request_intent", "")
	creditEvent(t, a, second, "model_usage", "0")
	finishCreditRun(t, a, second, "COMPLETED")
	if err := submitCreditRun(a, creditRun("project", "a", "api")); err == nil || !strings.Contains(err.Error(), "用尽") {
		t.Fatalf("depleted source admitted: %v", err)
	}
	if err := submitCreditRun(a, creditRun("project", "a", "account")); err != nil {
		t.Fatal(err)
	}
	notices, err := a.query("SELECT json_extract(data,'$.href') AS href FROM collaboration WHERE kind='inbox_notice_v1'")
	if err != nil || len(notices) != 1 || str(notices[0]["href"]) != "#settings/usage/budget" {
		t.Fatalf("missing quota notice %v %v", notices, err)
	}
}

func TestAPICreditRejectedInputRetainsBalanceAndPointsToNamedKey(t *testing.T) {
	a := creditFixture(t)
	run := creditRun("project", "a", "api")
	policy := readCredit(t, a)
	policy["binding"], policy["label"] = run["secret_version"], "DeepSeek · 研究"
	if err := a.write(func(s *storage.Session) error {
		return putMemoryObject(s, "api_credit", "source", policy)
	}); err != nil {
		t.Fatal(err)
	}
	if err := submitCreditRun(a, run); err != nil {
		t.Fatal(err)
	}
	if err := a.partnerEvent(str(run["id"]), map[string]any{"type": "event", "kind": "api_credit_blocked",
		"message": "该 API 来源的剩余额度不足，未发出本次请求。"}); err != nil {
		t.Fatal(err)
	}
	finishCreditRun(t, a, run, "STOPPED_RUNTIME")
	if p := readCredit(t, a); p["remaining"] != "50" || p["hold"] != nil || p["uncertain"] != nil {
		t.Fatalf("invalid no-send outcome: %v", p)
	}
	saved := readPartnerObject(t, a, "run", str(run["id"]))
	if !strings.Contains(str(saved["api_credit_notice"]), "DeepSeek · 研究 · 该 API 来源的剩余额度不足") ||
		saved["api_credit_href"] != "#settings/usage/budget/deepseek/"+apiKeyID("deepseek", str(run["secret_version"])) {
		t.Fatal(saved)
	}
}

func TestAPICreditNoSendUnknownAndInvalidBalance(t *testing.T) {
	for _, value := range []string{"", "99", "-1", "0.5", "0.00000000000001"} {
		t.Run("balance="+value, func(t *testing.T) {
			a := creditFixture(t)
			r := creditRun("p1", "a", "api")
			if err := submitCreditRun(a, r); err != nil {
				t.Fatal(err)
			}
			finishCreditRun(t, a, r, "FAILED_NO_SEND")
			if p := readCredit(t, a); p["remaining"] != "50" || p["hold"] != nil || p["uncertain"] != nil {
				t.Fatal(p)
			}
			r = creditRun("p2", "b", "api")
			if err := submitCreditRun(a, r); err != nil {
				t.Fatal(err)
			}
			creditEvent(t, a, r, "model_request_intent", "")
			if value != "" {
				creditEvent(t, a, r, "model_usage", value)
			}
			finishCreditRun(t, a, r, "STOPPED_RUNTIME")
			p := readCredit(t, a)
			if p["uncertain"] != true || p["remaining"] != "50" {
				t.Fatalf("unknown/invalid receipt: %v", p)
			}
			if err := submitCreditRun(a, creditRun("p3", "a", "api")); err == nil || !strings.Contains(err.Error(), "未能确认") {
				t.Fatalf("admitted unknown: %v", err)
			}
		})
	}
}

func TestAPICreditFollowsExactKeyWhenWorkAccountChanges(t *testing.T) {
	a := creditFixture(t)
	old := ID()
	replacement := ID()
	owner := "a"
	if err := a.write(func(s *storage.Session) error {
		for _, row := range []map[string]any{
			{"id": "source", "label": "DeepSeek · qwe", "binding": old, "remaining": "0"},
			{"id": "second", "label": "DeepSeek · asd", "binding": replacement, "remaining": "30"},
		} {
			row["owners"], row["provider"], row["revision"], row["mode"] = []string{owner}, "deepseek", 2, "tokens"
			if err := putMemoryObject(s, "api_credit", str(row["id"]), row); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	blocked := creditRun("other", "new-partner", "api")
	blocked["secret_version"] = old
	if err := submitCreditRun(a, blocked); err == nil || !strings.Contains(err.Error(), "qwe") {
		t.Fatalf("exhausted shared key: %v", err)
	}
	run := creditRun("new-project", owner, "api")
	run["secret_version"] = replacement
	if err := submitCreditRun(a, run); err != nil {
		t.Fatal(err)
	}
	if run["api_key_id"] != apiKeyID("deepseek", replacement) {
		t.Fatal("incorrect work billing identity")
	}
	creditEvent(t, a, run, "model_request_intent", "")
	creditEvent(t, a, run, "model_usage", "0")
	finishCreditRun(t, a, run, "COMPLETED")
	notices, err := a.query(`SELECT data FROM collaboration WHERE kind='inbox_notice_v1'`)
	if err != nil || len(notices) != 1 || !strings.Contains(str(notices[0]["data"]), "#settings/usage/budget/deepseek/"+apiKeyID("deepseek", replacement)) {
		t.Fatalf("expected exact API credit link: %v %v", notices, err)
	}
}
