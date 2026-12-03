package app

import (
	"encoding/json"
	"testing"
)

func TestProcessRegistryKeepsLiveAndRecentExits(t *testing.T) {
	a := &App{Process: "audit", Epoch: 1, processes: make(map[string]map[string]any)}
	callback := func(method string, fields map[string]any) map[string]any {
		fields["process_instance"] = a.Process
		fields["owner_epoch"] = a.Epoch
		raw, err := json.Marshal(fields)
		if err != nil {
			t.Fatal(err)
		}
		value, err := a.callback(method, raw)
		if err != nil {
			t.Fatal(err)
		}
		return value.(map[string]any)
	}
	intent := func() string {
		return callback("process.intent", map[string]any{"command": []string{"fixture"}})["id"].(string)
	}
	active := intent()
	callback("process.started", map[string]any{"id": active, "pid": 1234})
	var last string
	for range 160 {
		last = intent()
		callback("process.exited", map[string]any{"id": last, "state": "FAILED_TO_START"})
	}
	if len(a.processes) != 129 || a.processes[active]["state"] != "RUNNING" || a.processes[last]["state"] != "FAILED_TO_START" {
		t.Fatalf("registry=%d active=%v last=%v", len(a.processes), a.processes[active]["state"], a.processes[last]["state"])
	}
}
