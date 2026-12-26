package app

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"workdesk/core/internal/storage"
)

// Build durable receipts for two authors and a separate reviewer. The second
// author is attached through a cooperative item, not an independent task.
func TestCoordinationDeliverExactMembersWithoutAcceptance(t *testing.T) {
	a := toolFixture(t)
	project := ID()
	plan := coordPlan{ID: ID(), ProjectID: project, Revision: 7, State: "ACTIVE", Goal: "汇总", Criteria: "可追溯"}
	const snap = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	refs := map[string]projectVersion{}
	e := a.write(func(s *storage.Session) error {
		for _, q := range []string{"CREATE TABLE tasks(id TEXT,project_id TEXT,spec TEXT,spec_hash TEXT)",
			"CREATE TABLE attempts(id TEXT,task_id TEXT,state TEXT)", "CREATE TABLE collaboration(kind TEXT,id TEXT,data TEXT,updated REAL)",
			"CREATE TABLE IF NOT EXISTS core_partner_objects(kind TEXT,id TEXT,revision INTEGER,data TEXT,updated REAL, PRIMARY KEY(kind,id))"} {
			if _, e := s.Execute(q, nil); e != nil {
				return e
			}
		}
		if _, e := s.Execute("INSERT INTO projects(id,root) VALUES(?,?)", []any{project, a.Profile.ProgramRoot}); e != nil {
			return e
		}
		put := func(kind, id string, v any) error {
			raw, _ := json.Marshal(v)
			_, e := s.Execute("INSERT INTO collaboration VALUES(?,?,?,1)", []any{kind, id, string(raw)})
			return e
		}
		for _, key := range []string{"author-a", "author-b", "reviewer"} {
			task, attempt, run := ID(), ID(), ID()
			node := coordNode{coordDefinition: coordDefinition{ID: key, Title: key, Criteria: "exact"}, State: "AWAITING_HANDOFF", TaskID: task, AttemptID: attempt}
			load := map[string]any{"id": "preset", "revision": 1, "snapshot_hash": snap, "name": "method"}
			spec := map[string]any{"work_mode": "independent", "scene_snapshot": map[string]any{"id": "preset", "revision": 1, "snapshot_hash": snap, "prompt": "method", "output": "report", "bundles": []any{}, "mcp": []any{}}}
			if key == "author-b" {
				node.TaskID, node.AttemptID, node.ItemID = "", "", "item-b"
				spec["work_mode"] = "cooperative"
				spec["cooperative"] = map[string]any{"item_id": node.ItemID, "unit_key": "write"}
				if e := put("work_unit_run", "unit-run:"+attempt, map[string]any{"task_id": task, "item_id": node.ItemID, "unit_key": "write"}); e != nil {
					return e
				}
			}
			if key == "reviewer" {
				node.Depends = []string{"author-a", "author-b"}
			}
			plan.Nodes = append(plan.Nodes, node)
			body, _ := json.Marshal(spec)
			if _, e := s.Execute("INSERT INTO tasks VALUES(?,?,?,?)", []any{task, project, string(body), "spec-" + key}); e != nil {
				return e
			}
			if _, e := s.Execute("INSERT INTO attempts VALUES(?,?,'COMPLETED')", []any{attempt, task}); e != nil {
				return e
			}
			native, _ := json.Marshal(map[string]any{"parent_task_id": task, "parent_attempt_id": attempt, "parent_spec_hash": "spec-" + key, "state": "COMPLETED", "local_exit_confirmed": true, "session_id": run})
			if _, e := s.Execute("INSERT INTO core_partner_objects(kind,id,revision,data,updated) VALUES('run',?,1,?,1)", []any{run, string(native)}); e != nil {
				return e
			}
			if e := put("scene_load", "scene-load:"+attempt, map[string]any{"task_id": task, "attempt_id": attempt, "preset": load, "skills": []any{}}); e != nil {
				return e
			}
			answer := key
			if key == "reviewer" {
				checks := []coordVerdict{}
				for _, k := range node.Depends {
					checks = append(checks, coordVerdict{k, refs[k].SHA256, "pass", "逐项核对原材料"})
				}
				data, _ := json.Marshal(map[string]any{"checks": checks})
				answer = string(data)
			}
			if e := put("work_result", "result:"+key, map[string]any{"task_id": task, "attempt_id": attempt, "snapshot": map[string]any{"answer": answer}}); e != nil {
				return e
			}
			refs[key] = projectVersion{"reply", "result:" + key, "answer", fmt.Sprintf("%x", sha256.Sum256([]byte(answer)))}
		}
		return nil
	})
	if e != nil {
		t.Fatal(e)
	}
	cmd := func(kind string, p map[string]any) error {
		return a.write(func(s *storage.Session) error { _, e := a.coordDeliveryCommand(s, ID(), kind, p, &plan); return e })
	}
	handoff := func(key string, v projectVersion) error {
		return cmd("coordination.handoff", map[string]any{"node_id": key, "versions": []projectVersion{v}})
	}
	if handoff("author-a", refs["author-b"]) == nil {
		t.Fatal("accepted another node's output")
	}
	for i := range plan.Nodes {
		key := plan.Nodes[i].ID
		if err := handoff(key, refs[key]); err != nil {
			t.Fatal(key, err)
		}
	}
	if plan.Nodes[1].Outputs[0]["schema"] != "cooperative-member-input/1" {
		t.Fatal("cooperative provenance lost")
	}
	rev := plan.node("reviewer")
	review := func(key string) error {
		return cmd("coordination.review", map[string]any{"node_id": rev.ID, "subject_node_id": key, "versions": []projectVersion{refs[key]}, "outcome": "pass", "note": "复核原版"})
	}
	if review("author-a") == nil {
		t.Fatal("recorded review without frozen input")
	}
	rev.Dispatch = map[string]any{"inputs": append(append([]map[string]any{}, plan.Nodes[0].Outputs...), plan.Nodes[1].Outputs...)}
	rev.Preset = map[string]any{"review_dependencies": true}
	a.coordApplyReviewReport(&plan, rev)
	for _, k := range rev.Depends {
		if reviews := plan.node(k).Reviews; len(reviews) != 1 || reviews[0]["recorded_by"] != "native_reviewer" {
			t.Fatalf("missing version-bound native verdict: %v", rev.Reason)
		}
	}
	// Reporting a result does not require an extra independent review.
	plan.node("author-b").Reviews = nil
	if e := cmd("coordination.deliver", map[string]any{"node_ids": rev.Depends}); e != nil {
		t.Fatal(e)
	}
	if str(plan.Delivery["manifest_id"]) == "" || !strings.Contains(str(plan.Delivery["report_markdown"]), "author-b") {
		t.Fatal(plan.Delivery)
	}
	for _, decision := range []string{"accept", "return"} {
		if e := cmd("coordination.decide", map[string]any{"manifest_id": plan.Delivery["manifest_id"], "decision": decision, "node_ids": []string{"author-b"}}); e == nil {
			t.Fatal("retired delivery decision unexpectedly succeeded")
		}
	}
	if plan.Delivery["state"] != "DELIVERED" || plan.State != "DELIVERED" || rev.State != "DONE" || plan.node("author-b").State != "DONE" {
		t.Fatal("delivery unexpectedly created a waiting step")
	}
}
