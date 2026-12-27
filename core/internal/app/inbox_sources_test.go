package app

import (
	"encoding/json"
	"net/url"
	"slices"
	"testing"
)

// Exercise the production unified query and notice command. Two approvals on
// one task must remain distinct, and inbox handling never approves a request.
func TestInboxRequestsAndFailuresAcrossPages(t *testing.T) {
	a := updateInboxFixture(t)
	runScheduleSQL(t, a,
		`INSERT INTO tasks(id,title,project_id,spec) VALUES ('t1','同一任务','alpha','{}'),('t2','另一项目','beta','{}')`,
		`INSERT INTO attempts(id,task_id,state,started,result) VALUES ('wait','t1','WAITING_APPROVAL',9,'{}'),('failed','t2','FAILED',25,'{}')`,
		`INSERT INTO approvals(id,state,task_id,attempt_id,created) VALUES ('first','PENDING','t1','wait',40),('second','PENDING','t1','wait',20)`,
		`INSERT INTO collaboration(kind,id,data,updated) VALUES
		  ('ui_chat','c1','{"project_id":"alpha","title":"本次聊天"}',30),
		  ('ui_chat_turn','old','{"chat_id":"c1","state":"FAILED","created":15}',15),
		  ('ui_chat_turn','recent','{"chat_id":"c1","state":"FAILED_NO_SEND","created":30}',30),
		  ('ui_chat_turn','workspace','{"chat_id":"c1","state":"FAILED","created":60,"workspace_reply":true}',60),
		  ('ui_chat','c2','{"project_id":"beta","title":"已恢复"}',31),
		  ('ui_chat_turn','outdated','{"chat_id":"c2","state":"FAILED","created":22}',22),
		  ('ui_chat_turn','recovered','{"chat_id":"c2","state":"COMPLETED","created":31}',31)`)
	for _, run := range []map[string]any{
		{"id": "solo", "partner_id": "claude", "mode": "run", "state": "FAILED", "project_id": "alpha", "ended": 50},
		{"id": "linked", "partner_id": "qwen", "mode": "run", "state": "FAILED", "parent_task_id": "t2", "parent_attempt_id": "failed", "project_id": "beta", "ended": 51},
	} {
		putPartnerFixture(t, a, "run", run)
	}
	const first, second, failed, solo, chat = "notice:approval:first", "notice:approval:second", "notice:attempt:failed:FAILED", "notice:run:solo", "notice:chat:recent"
	// Walk multiple pages again after each filter/command, using the returned
	// cursor. A duplicate or a stale result changes the expected sequence.
	check := func(project, state, supplement string, want ...string) {
		t.Helper()
		var got []string
		cursor := "0"
		for {
			result, err := a.inbox(url.Values{"project_id": {project}, "state": {state}, "supplement": {supplement}, "limit": {"2"}, "cursor": {cursor}, "completion": {"exclude"}})
			if err != nil {
				t.Fatal(err)
			}
			page := result.(map[string]any)
			rows := page["notifications"].([]map[string]any)
			if len(rows) > 2 {
				t.Fatalf("oversize page: %v", rows)
			}
			for _, item := range rows {
				id := str(item["id"])
				got = append(got, id)
				if project != "" && item["project_id"] != project || item["state"] != state {
					t.Fatal("filter leaked", item)
				}
				switch id {
				case first, second:
					if id != "notice:approval:"+str(item["approval_id"]) || item["task_id"] != "t1" || item["attempt_id"] != "wait" || item["source_state"] != "PENDING" {
						t.Fatal(item)
					}
				case solo:
					if item["source_kind"] != "partner_failure" || item["href"] != "#work/partners/run/solo" {
						t.Fatal(item)
					}
				case chat:
					if item["source_kind"] != "chat_failure" || item["href"] != "#chat/c1" {
						t.Fatal(item)
					}
				}
			}
			if page["has_more"] != true {
				break
			}
			if len(rows) != 2 || len(got) >= len(want) || page["cursor"] == cursor {
				t.Fatal("invalid continuation", page, got)
			}
			cursor = str(page["cursor"])
		}
		if !slices.Equal(got, want) {
			t.Fatalf("project=%s state=%s supplement=%s got %q, want %q", project, state, supplement, got, want)
		}
	}
	check("", "OPEN", "", solo, first, chat, failed, second)
	check("alpha", "OPEN", "", solo, first, chat, second)
	check("beta", "OPEN", "", failed)
	check("", "OPEN", "exclude", first, failed, second)
	handle := func(id string) {
		t.Helper()
		cmd := map[string]any{"id": ID(), "kind": "notice.state", "payload": map[string]any{"id": id, "revision": json.Number("0"), "state": "HANDLED"}}
		for _, replay := range []bool{false, true} {
			got, err := a.toolCommand(cmd)
			if err != nil || got.(map[string]any)["replayed"] != replay {
				t.Fatal(got, err)
			}
		}
	}
	handle(first)
	check("", "OPEN", "", solo, chat, failed, second)
	check("alpha", "OPEN", "", solo, chat, second)
	check("alpha", "HANDLED", "", first)
	handle(solo)
	handle(chat)
	check("", "OPEN", "", failed, second)
	check("alpha", "OPEN", "", second)
	check("beta", "OPEN", "", failed)
	check("alpha", "HANDLED", "", solo, first, chat)
	check("alpha", "HANDLED", "exclude", first)
	runScheduleSQL(t, a, `INSERT INTO collaboration(kind,id,data,updated) VALUES ('ui_chat_turn','again','{"chat_id":"c1","state":"COMPLETED","created":99}',99)`)
	check("", "OPEN", "", failed, second)
	check("alpha", "HANDLED", "", solo, first, chat)
	results, err := a.query("SELECT r.id,r.state,a.state AS attempt FROM approvals r JOIN attempts a ON a.id=r.attempt_id ORDER BY r.id")
	if err != nil || len(results) != 2 {
		t.Fatal(results, err)
	}
	for _, item := range results {
		if item["state"] != "PENDING" || item["attempt"] != "WAITING_APPROVAL" {
			t.Fatal("notice changed the underlying request", item)
		}
	}
}
