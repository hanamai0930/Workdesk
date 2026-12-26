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
			"ALTER TABLE projects ADD COLUMN name TEXT",
			"ALTER TABLE tasks ADD COLUMN spec TEXT",
			"ALTER TABLE tasks ADD COLUMN spec_hash TEXT",
			"CREATE TABLE attempts(id TEXT PRIMARY KEY,task_id TEXT,state TEXT,started REAL,result TEXT,stop_requested INTEGER DEFAULT 0)",
			"CREATE TABLE approvals(id TEXT,state TEXT,task_id TEXT,attempt_id TEXT,created REAL)",
			"CREATE TABLE native_requests(id TEXT,state TEXT,task_id TEXT,attempt_id TEXT,created REAL)",
			`INSERT INTO tasks(id,title,spec,spec_hash) VALUES('work','two turns','{"execution":"partner_native"}','frozen'),('plain','local','{}','other')`,
			`INSERT INTO attempts(id,task_id,state,started,result) VALUES ('local','plain','COMPLETED',1,'{}'),('lost','work','SEND_UNKNOWN',2,NULL)`,
		} {
			if _, err := s.Execute(sql, nil); err != nil {
				return err
			}
		}
		for index, run := range []string{first, last} {
			result, _ := json.Marshal(map[string]string{"partner_run_id": run})
			if _, err := s.Execute("INSERT INTO attempts(id,task_id,state,started,result) VALUES (?,'work','COMPLETED',?,?)", []any{[]string{"first", "last"}[index], index + 3, string(result)}); err != nil {
				return err
			}
		}
		for _, sql := range []string{
			`UPDATE attempts SET result=json_set(result,'$.delivery_report.title','对照表','$.delivery_report.summary','已列出差异') WHERE id='first'`,
			"INSERT INTO attempts(id,task_id,state,started,result,stop_requested) VALUES ('live','plain','WAITING_INPUT',5,'{}',0),('stopped','plain','RUNNING',6,'{}',1)",
			"INSERT INTO native_requests VALUES ('live','PENDING','plain','live',5),('old','PENDING','plain','local',4),('stopped','PENDING','plain','stopped',6)",
		} {
			if _, err := s.Execute(sql, nil); err != nil {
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
	labels := []map[string]any{
		{"id": first, "parent_attempt_id": "first", "parent_task_id": "work", "parent_spec_hash": "frozen"},
		{"id": last, "parent_attempt_id": "last", "parent_task_id": "work", "parent_spec_hash": "changed"},
	}
	if err := a.partnerWorkLabels(labels); err != nil {
		t.Fatal(err)
	}
	label, ok := labels[0]["work_label"].(map[string]any)
	if !ok || label["title"] != "对照表" || label["summary"] != "已列出差异" || labels[1]["work_label"] != nil {
		t.Fatal("misbound work label", labels)
	}
	feed, err := a.inbox(url.Values{})
	if err != nil {
		t.Fatal(err)
	}
	seen := 0
	for _, row := range feed.(map[string]any)["notifications"].([]map[string]any) {
		if row["category"] == "approval" {
			if row["id"] != "notice:native:live" {
				t.Fatal("stale request", row)
			}
			seen++
		}
	}
	if seen != 1 {
		t.Fatal("live request missing")
	}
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
