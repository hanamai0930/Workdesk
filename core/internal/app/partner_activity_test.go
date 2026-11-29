package app

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestActivityRetainsToolIdentityAndPublicReasoning(t *testing.T) {
	parse := func(raw string) []activityStep {
		t.Helper()
		var n map[string]any
		if err := json.Unmarshal([]byte(raw), &n); err != nil {
			t.Fatal(err)
		}
		return conversationActivity(map[string]any{"kind": "native_event", "native": n}, 1)
	}
	call := parse(`{"method":"session.event","params":{"sessionId":"work","event":{"type":"tool/call","data":{"callId":"id","name":"read","arguments":{"path":"dir/example.docx","private":"private input"}}}}}`)
	done := parse(`{"method":"session.event","params":{"sessionId":"work","event":{"type":"tool/result","data":{"message":{"toolCallId":"id","isError":false,"content":[{"type":"text","text":"private result"}]}}}}}`)
	if len(call) != 1 || len(done) != 1 || call[0].ID != done[0].ID || call[0].Label != "读取文件 · example.docx" || done[0].State != "completed" {
		t.Fatalf("step lifecycle: %#v %#v", call, done)
	}
	body, _ := json.Marshal(append(call, done...))
	if strings.Contains(string(body), "private") {
		t.Fatal("tool payload leaked into the conversation summary")
	}
	thinking := parse(`{"method":"session.event","params":{"sessionId":"work","event":{"type":"assistant/message","data":{"message":{"id":"m","content":[{"type":"reasoning","text":"public step explanation"}]}}}}}`)
	if len(thinking) != 1 || thinking[0].Text != "public step explanation" {
		t.Fatal("missing DeepSeek reasoning block")
	}
	if len(parse(`{"method":"item/completed","params":{"threadId":"c","item":{"id":"r","type":"reasoning","content":[{"text":"internal"}]}}}`)) != 0 {
		t.Fatal("Codex reasoning displayed as activity")
	}
	failed := parse(`{"method":"item/completed","params":{"threadId":"c","item":{"id":"command","type":"commandExecution","exitCode":1}}}`)
	if len(failed) != 1 || failed[0].State != "failed" {
		t.Fatal("lost failed command")
	}
}

func TestPartnerModelRequiresNativeEvidence(t *testing.T) {
	configured := map[string]any{"type": "result", "model": "requested"}
	if reportedPartnerModel(configured) != "" {
		t.Fatal("configured model treated as reported")
	}
	usage := map[string]any{"kind": "model_usage", "usage_source": "UPSTREAM_RECEIPT", "actual_model": "server-version", "model": "requested"}
	if reportedPartnerModel(usage) != "server-version" {
		t.Fatal("lost upstream model")
	}
	var call map[string]any
	json.Unmarshal([]byte(`{"partner_id":"deepseek","session_id":"original","kind":"native_event","native":{"method":"session.event","params":{"sessionId":"child","event":{"type":"assistant/message","data":{"message":{"source":{"model":"other"}}}}}}}`), &call)
	if reportedPartnerModel(call) != "" {
		t.Fatal("child model reported as primary model")
	}
}
