package app

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
)

func agentSample(partner, method string, params map[string]any) map[string]any {
	e := activityEvent(method, params)
	e["session_id"] = "PRIVATE-root"
	e["partner_id"] = partner
	return e
}

func TestAgentActivityCodex(t *testing.T) {
	var s activityState
	project := func(thread, method string, fields map[string]any) []activityStep {
		fields["threadId"] = thread
		out := s.project(agentSample("codex", method, fields), 1)
		buf, _ := json.Marshal(out)
		if strings.Contains(string(buf), "PRIVATE") {
			t.Fatalf("non-public field in %s", buf)
		}
		return out
	}
	const child = "PRIVATE-child"
	const root = "PRIVATE-root"
	text := func(value string) map[string]any {
		return map[string]any{"item": map[string]any{"type": "agentMessage", "phase": "final_answer", "text": value}}
	}
	if len(project(child, "item/completed", text("PRIVATE"))) != 0 {
		t.Fatal("unbound child")
	}
	receipt := map[string]any{"type": "subAgentActivity", "agentThreadId": child, "agentPath": "/root/checker", "kind": "started", "model": "example"}
	start := map[string]any{"item": receipt}
	if !hasAgentReceipt(agentSample("codex", "item/started", map[string]any{"threadId": root, "item": receipt})) {
		t.Fatal("missing lazy hint")
	}
	a := project(root, "item/started", start)
	b := project(root, "item/completed", start)
	if len(a) != 1 || len(b) != 1 || a[0].ID != b[0].ID || b[0].State != "running" || b[0].Agent.Name != "checker" {
		t.Fatal(a, b)
	}
	if len(project(child, "item/completed", map[string]any{"item": map[string]any{"type": "reasoning", "summary": []any{"PRIVATE"}}})) != 0 {
		t.Fatal("child reasoning")
	}
	if len(project("PRIVATE-other", "item/completed", text("PRIVATE"))) != 0 {
		t.Fatal("unrelated session")
	}
	if len(project(child, "item/completed", map[string]any{"private": true, "item": text("PRIVATE")["item"]})) != 0 {
		t.Fatal("private message")
	}
	result := project(child, "item/completed", text("核对通过"))
	if len(result) != 1 || result[0].Agent.Result != "核对通过" || result[0].ID != a[0].ID {
		t.Fatal(result)
	}
	stop := project(child, "turn/completed", map[string]any{"turn": map[string]any{"status": "completed"}})
	if len(stop) != 1 || stop[0].ID != a[0].ID || stop[0].State != "completed" {
		t.Fatal(stop)
	}
	if got := project(root, "turn/completed", map[string]any{"turn": map[string]any{"status": "completed"}}); len(got) != 1 || got[0].ID != "end" {
		t.Fatal(got)
	}
}

func TestAgentActivityDeepSeek(t *testing.T) {
	for _, test := range []struct{ reason, expected string }{
		{"completed", "completed"}, {"aborted", "cancelled"}, {"max-tokens", "truncated"}, {"error", "failed"}, {"refusal", "failed"},
	} {
		var s activityState
		call := func(method string, params map[string]any) activityStep {
			rows := s.project(agentSample("deepseek", method, params), 1)
			buf, _ := json.Marshal(rows)
			if len(rows) != 1 || rows[0].Agent == nil || strings.Contains(string(buf), "PRIVATE") {
				t.Fatalf("unexpected %s", buf)
			}
			return rows[0]
		}
		event := func(session, kind string, data map[string]any) activityStep {
			return call("session.event", map[string]any{"sessionId": session, "event": map[string]any{"type": kind, "data": data}})
		}
		link := map[string]any{"parentSessionId": "PRIVATE-root", "childSessionId": "PRIVATE-child"}
		created := call("subagent.started", link)
		descriptor := event("PRIVATE-child", "subagent/descriptor", map[string]any{"agentModel": "example", "label": "复核"})
		catalog := event("PRIVATE-root", "subagent/catalog", map[string]any{"childId": "PRIVATE-child", "name": "checker", "label": "复核", "mode": "continuable"})
		if created.State != "running" || created.ID != catalog.ID || created.ID != descriptor.ID || descriptor.Agent.Model != "example" || catalog.Agent.Name != "checker" || catalog.Agent.Task != "复核" {
			t.Fatal(created, descriptor, catalog)
		}
		link["lastAssistantMessage"] = []any{map[string]any{"type": "reasoning", "text": "PRIVATE"}, map[string]any{"type": "text", "hidden": true, "text": "PRIVATE"}, map[string]any{"type": "text", "text": "合格"}}
		link["stopReason"] = test.reason
		link["status"] = "ok"
		end := call("subagent.finished", link)
		if end.State != test.expected || end.ID != created.ID || (end.Agent.Result == "合格") != (test.expected == "completed" || test.expected == "truncated") {
			t.Fatal(end)
		}
		link["parentSessionId"] = "PRIVATE-foreign"
		if len(s.project(agentSample("deepseek", "subagent.finished", link), 2)) != 0 {
			t.Fatal("unrelated parent")
		}
	}
}

func TestAgentActivityCursorAndRecord(t *testing.T) {
	a := partnerFixture(t)
	run := ID()
	putPartnerFixture(t, a, "run", map[string]any{"id": run, "mode": "run", "state": "RUNNING", "parent_attempt_id": "attempt", "partner_id": "codex"})
	emit := func(session string, item map[string]any) {
		if err := a.partnerEvent(run, agentSample("codex", "item/completed", map[string]any{"threadId": session, "item": item})); err != nil {
			t.Fatal(err)
		}
	}
	emit("PRIVATE-root", map[string]any{"type": "subAgentActivity", "agentThreadId": "PRIVATE-child", "agentPath": "/root/checker", "kind": "started"})
	if readPartnerObject(t, a, "run", run)["has_subagents"] != true {
		t.Fatal("missing run hint")
	}
	head, err := a.partnerActivity(run, 0)
	if err != nil {
		t.Fatal(err)
	}
	after := number(activityObject(head)["cursor"])
	emit("PRIVATE-child", map[string]any{"type": "agentMessage", "phase": "final_answer", "text": "完成复核"})
	emit("PRIVATE-root", map[string]any{"type": "subAgentActivity", "agentThreadId": "PRIVATE-second", "agentPath": "/root/editor", "kind": "started"})
	tail, err := a.partnerActivity(run, after)
	if err != nil {
		t.Fatal(err)
	}
	earlier, err := a.activityAt(run, after)
	if err != nil || len(earlier.agents) != 1 {
		t.Fatal("later page changed an earlier cursor")
	}
	a.activityPages = nil
	replay, err := a.partnerActivity(run, after)
	if err != nil || !reflect.DeepEqual(tail, replay) {
		t.Fatal("lost agent after restart", err)
	}
	record, err := a.partnerEventView(run, after, true)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := json.Marshal(record)
	if !strings.Contains(string(b), "完成复核") || strings.Contains(string(b), "PRIVATE") {
		t.Fatal(string(b))
	}
}
