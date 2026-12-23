package app

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
)

func activityEvent(method string, params map[string]any) map[string]any {
	return map[string]any{"kind": "native_event", "native": map[string]any{"method": method, "params": params}}
}

func TestActivityStreamingAndPublicFields(t *testing.T) {
	var s activityState
	parse := func(native string, seq int64) []activityStep {
		var n map[string]any
		if err := json.Unmarshal([]byte(native), &n); err != nil {
			t.Fatal(err)
		}
		rows := s.project(map[string]any{"kind": "native_event", "native": n}, seq)
		data, _ := json.Marshal(rows)
		if strings.Contains(string(data), "PRIVATE") {
			t.Fatalf("private fields reached activity: %s", data)
		}
		return rows
	}
	start := parse(`{"method":"item/started","params":{"item":{"type":"agentMessage","id":"a","phase":"commentary","text":""}}}`, 1)
	delta := parse(`{"method":"item/agentMessage/delta","params":{"itemId":"a","delta":"检查"}}`, 2)
	done := parse(`{"method":"item/completed","params":{"item":{"type":"agentMessage","id":"a","phase":"commentary","text":"检查完成"}}}`, 3)
	if len(start) != 1 || len(delta) != 1 || len(done) != 1 || start[0].ID != delta[0].ID || delta[0].ID != done[0].ID || !delta[0].Append || done[0].Append || done[0].Text != "检查完成" || done[0].State != "completed" {
		t.Fatalf("commentary lifecycle: %#v %#v %#v", start, delta, done)
	}
	summary := parse(`{"method":"item/reasoning/summaryTextDelta","params":{"itemId":"r","summaryIndex":0,"delta":"公开"}}`, 4)
	complete := parse(`{"method":"item/completed","params":{"item":{"type":"reasoning","id":"r","summary":["公开说明",{"type":"summary_text","text":"第二部分"},{"type":"reasoning_text","text":"PRIVATE"}],"content":["PRIVATE"]}}}`, 5)
	if len(summary) != 1 || len(complete) != 1 || summary[0].ID != complete[0].ID || !summary[0].Append || complete[0].Text != "公开说明\n第二部分" || complete[0].Kind != "thinking" {
		t.Fatalf("reasoning summary: %#v %#v", summary, complete)
	}
	plan := parse(`{"method":"turn/plan/updated","params":{"plan":[{"step":"准备","status":"completed"},{"step":"检验","status":"inProgress"}],"explanation":"PRIVATE"}}`, 6)
	if len(plan) != 1 || plan[0].Kind != "plan" || plan[0].Label != "计划已完成 1/2 步" || !strings.Contains(plan[0].Text, "检验") {
		t.Fatal(plan)
	}
	tool := parse(`{"method":"item/completed","params":{"item":{"type":"commandExecution","id":"PRIVATE","command":"go test ./PRIVATE","aggregatedOutput":"PRIVATE","exitCode":0}}}`, 7)
	if len(tool) != 1 || tool[0].Kind != "tool" || tool[0].Label != "运行测试命令" {
		t.Fatal(tool)
	}
	for _, native := range []string{
		`{"method":"item/agentMessage/delta","params":{"itemId":"a","delta":"PRIVATE"}}`,
		`{"method":"item/completed","params":{"item":{"type":"agentMessage","id":"b","phase":"final_answer","text":"PRIVATE"}}}`,
		`{"method":"item/reasoning/textDelta","params":{"itemId":"r","delta":"PRIVATE"}}`,
		`{"method":"item/completed","params":{"item":{"type":"reasoning","id":"r","content":["PRIVATE"]}}}`,
		`{"method":"account/updated","params":{"name":"PRIVATE"}}`,
		`{"method":"item/commandExecution/outputDelta","params":{"delta":"PRIVATE"}}`,
	} {
		if rows := parse(native, 8); len(rows) > 0 {
			t.Fatal(rows)
		}
	}
}

func TestActivityDeepSeekSteps(t *testing.T) {
	var s activityState
	seq := int64(0)
	project := func(raw string) []activityStep {
		seq++
		var ev map[string]any
		if err := json.Unmarshal([]byte(raw), &ev); err != nil {
			t.Fatal(err)
		}
		rows := s.project(activityEvent("session.event", map[string]any{"sessionId": "PRIVATE", "event": ev}), seq)
		data, _ := json.Marshal(rows)
		if strings.Contains(string(data), "PRIVATE") {
			t.Fatalf("private fields reached activity: %s", data)
		}
		return rows
	}
	a := project(`{"type":"assistant/chunk","data":{"messageId":"m","delta":{"type":"reasoning-delta","text":"第一"}}}`)
	b := project(`{"type":"assistant/chunk","data":{"messageId":"m","index":0,"chunk":{"type":"reasoning","text":"步"}}}`)
	done := project(`{"type":"assistant/message","data":{"message":{"id":"m","content":[{"type":"reasoning","text":"第一步"},{"type":"text","text":"在核对文件"},{"type":"tool-call","arguments":{"secret":"PRIVATE"}}]}}}`)
	if len(a) != 1 || len(b) != 1 || len(done) != 2 || a[0].ID != b[0].ID || a[0].ID != done[0].ID || !a[0].Append || !b[0].Append || done[0].Append || done[0].State != "completed" || done[0].Text != "第一步" || done[1].Kind != "progress" {
		t.Fatal(a, b, done)
	}
	if end := project(`{"type":"assistant/message","data":{"message":{"id":"final","content":[{"type":"reasoning","text":"PRIVATE","hidden":true},{"type":"text","text":"PRIVATE"}]}}}`); len(end) != 0 {
		t.Fatal(end)
	}
	call := project(`{"type":"tool/call","data":{"call":{"name":"todo_write","toolCallId":"c","arguments":{"command":"PRIVATE"}}}}`)
	result := project(`{"type":"tool/result","data":{"callId":"c","isError":true,"output":"PRIVATE"}}`)
	if len(call) != 1 || len(result) != 1 || call[0].Kind != "plan" || call[0].ID != result[0].ID || result[0].State != "failed" {
		t.Fatal(call, result)
	}
	if fail := project(`{"type":"turn/end","data":{"reason":{"kind":"error","message":"PRIVATE"}}}`); len(fail) != 1 || fail[0].State != "failed" {
		t.Fatal(fail)
	}
}

func TestActivityPagesResumeRecoverAndIsolate(t *testing.T) {
	a := partnerFixture(t)
	run := ID()
	putPartnerFixture(t, a, "run", map[string]any{"id": run, "mode": "run", "state": "RUNNING", "parent_attempt_id": "attempt"})
	emit := func(method string, p map[string]any) {
		if err := a.partnerEvent(run, activityEvent(method, p)); err != nil {
			t.Fatal(err)
		}
	}
	page := func(after int64) ([]activityStep, int64) {
		v, err := a.partnerActivity(run, after)
		if err != nil {
			t.Fatal(err)
		}
		m := activityObject(v)
		return m["steps"].([]activityStep), number(m["cursor"])
	}
	emit("item/started", map[string]any{"item": map[string]any{"type": "agentMessage", "phase": "commentary", "id": "a"}})
	emit("error", map[string]any{"willRetry": true, "error": map[string]any{"message": "Reconnecting... 1/5", "additionalDetails": "request timed out PRIVATE"}})
	head, cursor := page(0)
	if len(head) != 2 || head[1].At <= 0 || head[1].Kind != "retry" || head[1].State != "retrying" || !strings.Contains(head[1].Label, "1/5") {
		t.Fatal(head)
	}
	emit("warning", map[string]any{"message": "Falling back from WebSockets to HTTPS transport. request timed out PRIVATE"})
	mid, next := page(cursor)
	if len(mid) != 2 || mid[0].ID != head[1].ID || mid[0].State != "ended" || strings.Contains(head[1].Label, "正在") || mid[1].Kind != "connection" || mid[1].State != "retrying" {
		t.Fatal(mid)
	}
	emit("item/agentMessage/delta", map[string]any{"itemId": "a", "delta": "检查"})
	tail, _ := page(next)
	if len(tail) != 3 || tail[0].ID != mid[1].ID || tail[0].State != "completed" || tail[1].Label != "工作端已恢复响应" || tail[2].ID != head[0].ID || !tail[2].Append {
		t.Fatal(tail)
	}
	a.mu.Lock()
	a.activityPages = nil
	a.mu.Unlock()
	again, _ := page(next)
	if !reflect.DeepEqual(again, tail) {
		t.Fatalf("resumed cursor mismatch: %#v %#v", again, tail)
	}
	data, _ := json.Marshal([][]activityStep{head, mid, tail})
	if strings.Contains(string(data), "PRIVATE") {
		t.Fatal(string(data))
	}
	if other, err := a.activityAt(ID(), next); err != nil || !reflect.DeepEqual(other, activityState{}) {
		t.Fatal(other, err)
	}
}
