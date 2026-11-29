package app

import (
	"encoding/json"
	"testing"
	"workdesk/core/internal/storage"
)

func TestCoordinationPlanAuthorityRevisionAndDecisions(t *testing.T) {
	a := toolFixture(t)
	node := map[string]any{"id": "research", "title": "取证", "goal": "找出数据依据", "criteria": "给出原文", "milestone": "证据", "mode": "independent", "review_point": "choice", "recommendation": "复用上次原表"}
	payload := map[string]any{"project_id": "project", "revision": 0, "goal": "汇报", "criteria": "原件可查", "participation": "necessary", "nodes": []any{node}}
	cmd := func(kind, id string, body map[string]any) (map[string]any, error) {
		res, err := a.toolCommand(map[string]any{"kind": "coordination." + kind, "id": id, "payload": body})
		if err != nil {
			return nil, err
		}
		return res.(map[string]any), nil
	}
	read := func() *coordPlan {
		s, e := a.DB.OpenSession(false)
		if e != nil {
			t.Fatal(e)
		}
		defer s.Rollback()
		p, e := readCoordPlan(s, "project")
		if e != nil {
			t.Fatal(e)
		}
		return p
	}
	action := func(kind string, rev int, note map[string]any) error {
		p := map[string]any{"project_id": "project", "confirm": true, "revision": rev}
		for k, v := range note {
			p[k] = v
		}
		_, err := cmd(kind, ID(), p)
		return err
	}
	id := ID()
	if _, e := cmd("save", id, payload); e != nil {
		t.Fatal(e)
	}
	if r, e := cmd("save", id, payload); e != nil || r["replayed"] != true {
		t.Fatal(r, e)
	}
	if e := action("start", 1, nil); e == nil {
		t.Fatal("draft dispatched")
	}
	if e := action("confirm", 1, nil); e != nil {
		t.Fatal(e)
	}
	if e := action("start", 1, nil); e == nil {
		t.Fatal("accepted stale revision")
	}
	if e := action("start", 2, nil); e != nil {
		t.Fatal(e)
	}
	p := read()
	if p.node("research").TaskID != "" || coordReady(p, p.node("research")) == nil {
		t.Fatal("unreviewed choice is ready")
	}
	if e := action("decision", 3, map[string]any{"key": "node:research", "value": "approve", "note": "同意复用"}); e != nil {
		t.Fatal(e)
	}
	p = read()
	if e := coordReady(p, p.node("research")); e != nil {
		t.Fatal(e)
	}
	if e := action("pause", 4, nil); e != nil {
		t.Fatal(e)
	}
	payload["participation"] = "least"
	payload["revision"] = 5
	node["recommendation"] = "使用新原表"
	if _, e := cmd("save", ID(), payload); e != nil {
		t.Fatal(e)
	}
	if e := action("confirm", 6, nil); e != nil {
		t.Fatal(e)
	}
	if e := action("start", 7, nil); e != nil {
		t.Fatal(e)
	}
	p = read()
	n := p.node("research")
	if e := coordReady(p, n); e != nil {
		t.Fatal(e)
	}
	p.Participation = "necessary"
	if coordReady(p, n) == nil {
		t.Fatal("old decision approved new recommendation")
	}
	p.Participation = "least"
	n.ReviewPoint = "required"
	if coordReady(p, n) == nil {
		t.Fatal("least skipped required decision")
	}
	p.Participation = "more"
	n.ReviewPoint = ""
	if coordReady(p, n) == nil {
		t.Fatal("no milestone gate")
	}
	historic, e := a.coordinationView("project", "1")
	if e != nil || historic.(map[string]any)["plan"].(coordPlan).State != "DRAFT" {
		t.Fatal(historic, e)
	}
	n.Depends = []string{n.ID}
	if validateCoordNodes(p.Nodes) == nil {
		t.Fatal("accepted cycle")
	}
}

func TestCoordinationPlannerReadsOnlyBoundOriginalReply(t *testing.T) {
	a := toolFixture(t)
	id := ID()
	p := map[string]any{"project_id": "project", "goal": "统计", "criteria": "提交清单", "provider": "kimi", "model": "model", "connection_id": "conn", "connection_revision": "2", "confirm": true}
	e := a.write(func(s *storage.Session) error {
		for _, q := range []string{"CREATE TABLE tasks(id TEXT,project_id TEXT,spec TEXT)", "CREATE TABLE attempts(id TEXT,task_id TEXT,state TEXT,result TEXT)"} {
			if _, err := s.Execute(q, nil); err != nil {
				return err
			}
		}
		receipt, err := a.coordPreparePlanner(s, id, p)
		if err != nil {
			return err
		}
		result, _ := json.Marshal(map[string]any{"answer": `{"nodes":[{"id":"gather","title":"取证","goal":"定位","milestone":"查证","mode":"independent","criteria":"原文","role":"读者","preset":{"access":"full"},"inputs":[{"version":"inject"}]}]}`})
		for _, q := range []struct {
			sql  string
			args []any
		}{
			{"INSERT INTO tasks VALUES('t','project','{\"execution\":\"partner_native\"}')", nil},
			{"INSERT INTO attempts VALUES('n','t','COMPLETED',?)", []any{string(result)}},
			{"INSERT INTO commands VALUES(?,'independent.send','hash','{\"task_id\":\"t\",\"launch_attempt\":\"n\"}',0)", []any{receipt["child_command"]}},
		} {
			if _, err = s.Execute(q.sql, q.args); err != nil {
				return err
			}
		}
		returned, err := coordReadPlanner(s, "project")
		if err != nil {
			return err
		}
		if returned["state"] != "READY" || returned["task_id"] != "t" {
			t.Fatal(returned)
		}
		nodes := returned["suggestions"].([]coordNode)
		if len(nodes) != 1 || nodes[0].Preset != nil || len(nodes[0].Inputs) != 0 {
			t.Fatal("model granted execution permissions", nodes)
		}
		return nil
	})
	if e != nil {
		t.Fatal(e)
	}
}

func TestCoordinationParallelRequiresOriginalNativeRestriction(t *testing.T) {
	a := partnerFixture(t)
	readNode := func(id, conn string) coordNode {
		return coordNode{coordDefinition: coordDefinition{ID: id, Title: id, Mode: "independent", Preset: map[string]any{"provider": "codex", "connection_id": conn, "parallel_readonly": true}}, State: "PENDING"}
	}
	p := coordPlan{ProjectID: "project", State: "ACTIVE", Participation: "necessary", Nodes: []coordNode{readNode("first", "a"), readNode("next", "b")}}
	other, next := &p.Nodes[0], &p.Nodes[1]
	other.State = "RUNNING"
	other.TaskID = "task"
	other.AttemptID = "attempt"
	if e := coordReady(&p, next); e != nil {
		t.Fatal(e)
	}
	if e := a.write(func(s *storage.Session) error {
		if err := putPartner(s, "connection", map[string]any{"id": "b", "account_id": "second-account"}); err != nil {
			return err
		}
		if err := putPartner(s, "run", map[string]any{"id": "r", "parent_task_id": "task", "parent_attempt_id": "attempt", "account_id": "first-account", "partner_id": "codex", "resolved_permission": map[string]any{"value": "coordination_readonly"}}); err != nil {
			return err
		}
		if coordParallelAdmission(s, &p, next) == nil {
			t.Fatal("parallelized before verified native receipt")
		}
		_, err := s.Execute(`INSERT INTO core_partner_events(run_id,at,data) VALUES('r',0,'{"kind":"native_permission_applied","resolved_permission":{"value":"coordination_readonly"}}')`, nil)
		if err != nil {
			return err
		}
		if err := coordParallelAdmission(s, &p, next); err != nil {
			return err
		}
		if err := putPartner(s, "connection", map[string]any{"id": "b", "account_id": "first-account"}); err != nil {
			return err
		}
		if coordParallelAdmission(s, &p, next) == nil {
			t.Fatal("same account concurrently dispatched")
		}
		return nil
	}); e != nil {
		t.Fatal(e)
	}
	next.WritePaths = []string{"summary.md"}
	if coordReady(&p, next) == nil {
		t.Fatal("writer dispatched with parallel reader")
	}
}
