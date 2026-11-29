package app

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/url"
	"strings"
	"testing"

	"workdesk/core/internal/storage"
)

func TestSceneMemberInputPinsTurnMethodAndOutput(t *testing.T) {
	a := toolFixture(t)
	snapshot := strings.Repeat("a", 64)
	err := a.write(func(s *storage.Session) error {
		for _, query := range []string{
			"CREATE TABLE tasks(id TEXT, project_id TEXT, spec TEXT)",
			"CREATE TABLE attempts(id TEXT, task_id TEXT)",
			"CREATE TABLE collaboration(kind TEXT,id TEXT,data TEXT,updated REAL)",
			"INSERT INTO attempts VALUES('turn','task'),('other','task')",
		} {
			if _, err := s.Execute(query, nil); err != nil {
				return err
			}
		}
		spec := map[string]any{"work_mode": "independent", "scene_snapshot": map[string]any{
			"id": "preset", "revision": "old", "snapshot_hash": snapshot, "scene": "computer",
			"prompt": "verify the result", "output": "receipt",
			"bundles": []any{map[string]any{"id": "bundle", "revision": "frozen-bundle", "skills": []any{map[string]string{"name": "verify", "path": "private-config"}}}},
			"mcp":     []any{map[string]string{"name": "tool", "revision": "frozen-extension", "config": "private-config"}},
		}}
		raw, _ := json.Marshal(spec)
		if _, err := s.Execute("INSERT INTO tasks VALUES('task','project',?)", []any{string(raw)}); err != nil {
			return err
		}
		for _, turn := range []string{"turn", "other"} {
			preset := map[string]string{"id": "preset", "revision": "old", "snapshot_hash": snapshot, "name": "Computer"}
			load, _ := json.Marshal(map[string]any{"task_id": "task", "attempt_id": turn, "preset": preset, "skills": []string{}, "mcp": []any{}})
			if _, err := s.Execute("INSERT INTO collaboration VALUES('scene_load',?,?,1)", []any{"scene-load:" + turn, string(load)}); err != nil {
				return err
			}
		}
		_, err := s.Execute(`INSERT INTO collaboration VALUES('work_result','result:turn','{"task_id":"task","attempt_id":"turn","snapshot":{"answer":"sample"}}',1)`, nil)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	v := projectVersion{Kind: "reply", Source: "result:turn", Entry: "answer", SHA256: fmt.Sprintf("%x", sha256.Sum256([]byte("sample")))}
	resolve := func(project, turn, hash string, version projectVersion) (any, error) {
		ref, _ := json.Marshal(version)
		return a.sceneMemberInput(project, "", url.Values{"task_id": {"task"}, "attempt_id": {turn}, "snapshot_hash": {hash}, "version": {string(ref)}})
	}
	value, err := resolve("project", "turn", snapshot, v)
	if err != nil {
		t.Fatal(err)
	}
	packet, _ := json.Marshal(value)
	if strings.Contains(string(packet), "private-config") || !strings.Contains(string(packet), "verify the result") || !strings.Contains(string(packet), `"execution_authority":"none"`) {
		t.Fatal(string(packet))
	}
	for _, revision := range []string{"frozen-bundle", "frozen-extension"} {
		if !strings.Contains(string(packet), revision) {
			t.Fatalf("missing dependency %s", revision)
		}
	}
	for _, condition := range []struct{ project, turn, hash string }{{"other", "turn", snapshot}, {"project", "other", snapshot}, {"project", "turn", strings.Repeat("b", 64)}} {
		if _, err := resolve(condition.project, condition.turn, condition.hash, v); err == nil {
			t.Fatalf("accepted mismatched input: %+v", condition)
		}
	}
	v.SHA256 = strings.Repeat("0", 64)
	if _, err := resolve("project", "turn", snapshot, v); err == nil {
		t.Fatal("accepted changed bytes")
	}
}
