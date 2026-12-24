package app

import (
	"encoding/json"
	"net/url"
	"testing"

	"workdesk/core/internal/storage"
)

func TestInboxNativeAttemptsKeepTheirOriginalRun(t *testing.T) {
	a := partnerFixture(t)
	a.Profile.Channel = "release"
	installPartnerRecordFixture(t, a)
	first, last := ID(), ID()
	if err := a.write(func(s *storage.Session) error {
		for _, sql := range []string{
			"ALTER TABLE tasks ADD COLUMN spec TEXT",
			"ALTER TABLE tasks ADD COLUMN spec_hash TEXT",
			"CREATE TABLE attempts(id TEXT PRIMARY KEY,task_id TEXT,state TEXT,started REAL,result TEXT)",
			"CREATE TABLE approvals(id TEXT,state TEXT,task_id TEXT,attempt_id TEXT,created REAL)",
			"CREATE TABLE native_requests(id TEXT,state TEXT,task_id TEXT,attempt_id TEXT,created REAL)",
			`INSERT INTO tasks(id,title,spec,spec_hash) VALUES('work','two turns','{"execution":"partner_native"}','frozen'),('plain','local','{}','other')`,
			`INSERT INTO attempts VALUES ('local','plain','COMPLETED',1,'{}'),('lost','work','SEND_UNKNOWN',2,NULL)`,
		} {
			if _, err := s.Execute(sql, nil); err != nil {
				return err
			}
		}
		for index, run := range []string{first, last} {
			result, _ := json.Marshal(map[string]string{"partner_run_id": run})
			if _, err := s.Execute("INSERT INTO attempts VALUES (?,'work','COMPLETED',?,?)", []any{[]string{"first", "last"}[index], index + 3, string(result)}); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	put := func(id, attempt, task string) {
		putPartnerFixture(t, a, "run", map[string]any{"id": id, "mode": "run", "state": "COMPLETED", "parent_task_id": task, "parent_attempt_id": attempt, "parent_spec_hash": "frozen", "partner_id": "codex"})
	}
	put(first, "first", "work")
	put(last, "last", "work")
	put(ID(), "lost", "other-task")
	page, err := a.inbox(url.Values{"completion": {"only"}})
	if err != nil {
		t.Fatal(err)
	}
	items := page.(map[string]any)["notifications"].([]map[string]any)
	if len(items) != 3 {
		t.Fatal("lost completion notices")
	}
	for i, href := range []string{"#work/partners/run/" + last, "#work/partners/run/" + first, "#control/task/plain"} {
		if items[i]["href"] != href {
			t.Fatalf("attempt %v links to %v, want %s", items[i]["attempt_id"], items[i]["href"], href)
		}
	}
	detail, err := a.partnerRun(first)
	if err != nil {
		t.Fatal(err)
	}
	if detail.(map[string]any)["run"].(map[string]any)["parent_attempt_id"] != "first" {
		t.Fatal("wrong source run")
	}
	check := func(id, want string) {
		t.Helper()
		result, err := a.inbox(url.Values{"id": {"notice:attempt:" + id}})
		if err != nil {
			t.Fatal(err)
		}
		if got := str(result.(map[string]any)["notice"].(map[string]any)["href"]); got != want {
			t.Fatalf("%s links to %q, want %q", id, got, want)
		}
	}
	check("first:COMPLETED", "#work/partners/run/"+first)
	check("lost:SEND_UNKNOWN", "")
	put(ID(), "first", "work")
	check("first:COMPLETED", "")
	put(last, "last", "different-task")
	check("last:COMPLETED", "")
}
