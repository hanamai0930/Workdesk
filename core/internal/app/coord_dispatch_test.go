package app

import (
	"encoding/json"
	"strings"
	"testing"

	"workdesk/core/internal/storage"
)

// Both independent and cooperative commands may return a work_item. Restore
// the selected producer using the registered mode and its exact attempt.
func TestCoordinationRestoresSourceByModeAndPinsIntegratedVersion(t *testing.T) {
	a := toolFixture(t)
	hash := strings.Repeat("b", 64)
	e := a.write(func(s *storage.Session) error {
		for _, q := range []string{"CREATE TABLE tasks(id TEXT,project_id TEXT,spec TEXT,spec_hash TEXT)", "CREATE TABLE attempts(id TEXT,task_id TEXT,state TEXT)", "CREATE TABLE collaboration(kind TEXT,id TEXT,data TEXT,updated REAL)", "CREATE TABLE core_partner_objects(kind TEXT,id TEXT,data TEXT)"} {
			if _, e := s.Execute(q, nil); e != nil {
				return e
			}
		}
		save := func(kind, id string, data map[string]any) error {
			raw, e := json.Marshal(data)
			if e != nil {
				return e
			}
			_, e = s.Execute("INSERT INTO collaboration VALUES(?,?,?,1)", []any{kind, id, string(raw)})
			return e
		}
		if e := save("teamwork_plan", "team", map[string]any{"units": []map[string]string{{"key": "draft", "role": "execute"}, {"key": "combine", "role": "integrate"}}}); e != nil {
			return e
		}
		if e := save("work_flow", "work-flow:work", map[string]any{"state": "RESULTS_AVAILABLE", "delivery": []map[string]string{{"key": "combine", "run_id": "unit-run:a-combine"}}}); e != nil {
			return e
		}
		for _, name := range []string{"independent", "draft", "combine"} {
			mode := "cooperative"
			if name == "independent" {
				mode = name
			}
			method := map[string]any{"id": "p", "revision": "v", "snapshot_hash": hash, "bundles": []any{}, "mcp": []any{}, "prompt": "use project method"}
			task, attempt := "t-"+name, "a-"+name
			spec := map[string]any{"work_mode": mode, "scene_snapshot": method}
			if mode == "cooperative" {
				spec["cooperative"] = map[string]any{"item_id": "work", "unit_key": name}
				if e := save("work_unit_run", "unit-run:"+attempt, map[string]any{"plan_id": "team", "item_id": "work", "unit_key": name, "task_id": task, "attempt_id": attempt}); e != nil {
					return e
				}
			}
			raw, _ := json.Marshal(spec)
			if _, e := s.Execute("INSERT INTO tasks VALUES(?,'project',?,'spec')", []any{task, string(raw)}); e != nil {
				return e
			}
			if _, e := s.Execute("INSERT INTO attempts VALUES(?,?,'COMPLETED')", []any{attempt, task}); e != nil {
				return e
			}
			record, _ := json.Marshal(map[string]any{"parent_task_id": task, "parent_attempt_id": attempt, "parent_spec_hash": "spec", "state": "COMPLETED", "local_exit_confirmed": true})
			if _, e := s.Execute("INSERT INTO core_partner_objects VALUES('run',?,?)", []any{"r-" + name, string(record)}); e != nil {
				return e
			}
			if e := save("scene_load", "scene-load:"+attempt, map[string]any{"preset": method, "task_id": task, "attempt_id": attempt, "skills": []any{}}); e != nil {
				return e
			}
			if e := save("work_result", "result:"+attempt, map[string]any{"task_id": task, "attempt_id": attempt, "snapshot": map[string]string{"answer": "response of " + name}}); e != nil {
				return e
			}
		}
		return nil
	})
	if e != nil {
		t.Fatal(e)
	}
	p := coordPlan{ProjectID: "project"}
	for _, c := range []struct{ mode, want, schema string }{{"independent", "independent", "scene-member-input/1"}, {"leader", "combine", "cooperative-member-input/1"}} {
		n := coordNode{coordDefinition: coordDefinition{Mode: c.mode, ID: "node"}, TaskID: "t-independent", AttemptID: "a-independent", ItemID: "work"}
		inputs, e := a.coordAutoOutputs(&p, &n)
		if e != nil || len(inputs) != 1 {
			t.Fatalf("%s: outputs=%v err=%v", c.mode, inputs, e)
		}
		in := inputs[0]
		if in["task_id"] != "t-"+c.want || in["schema"] != c.schema || in["execution_authority"] != "none" {
			t.Fatal(in)
		}
		member := coordNode{coordDefinition: coordDefinition{Mode: "independent", Preset: map[string]any{"provider": "kimi", "model": "test", "connection_id": "conn", "connection_revision": 1}}}
		_, payload, e := coordDispatchPayload(&p, &member, inputs, nil, nil)
		version, _ := coordReadVersion(in["version"])
		if e != nil || !strings.Contains(str(payload["goal"]), "文件 SHA-256："+version.SHA256) || !strings.Contains(str(payload["goal"]), "场景方法快照摘要："+hash) {
			t.Fatal("file digest and method digest must be identifiable", e)
		}
	}
}
