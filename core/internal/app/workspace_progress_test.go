package app

import "testing"

func TestWorkspaceProgressKeepsLastVerifiableAction(t *testing.T) {
	a := partnerFixture(t)
	id := ID()
	putPartnerFixture(t, a, "run", map[string]any{"id": id, "mode": "run", "state": "RUNNING", "parent_attempt_id": "attempt"})
	item := map[string]any{"type": "commandExecution", "exitCode": 1, "command": "sensitive command"}
	native := map[string]any{"method": "item/completed", "params": map[string]any{"item": item}}
	for _, event := range []map[string]any{
		{"kind": "native_process_started"},
		{"kind": "native_event", "native": native},
		{"kind": "native_event", "native": map[string]any{"method": "item/reasoning/textDelta", "params": map[string]any{"delta": "private text"}}},
	} {
		if err := a.partnerEvent(id, event); err != nil {
			t.Fatal(err)
		}
	}
	observed := activityObject(readPartnerObject(t, a, "run", id)["workspace_progress"])
	if observed["label"] != "执行失败 · 运行命令" || number(observed["at"]) <= 0 || len(observed) != 2 {
		t.Fatalf("wrong persisted projection: %v", observed)
	}
}
