package app

import (
	"crypto/sha256"
	"fmt"
	"maps"
	"path"
	"regexp"
	"strings"
)

// The activity view projects public messages and metadata. It never transports
// protocol objects, raw errors, command arguments, or tool results.
type activityStep struct {
	ID     string       `json:"id"`
	Label  string       `json:"label,omitempty"`
	State  string       `json:"state"`
	Text   string       `json:"text,omitempty"`
	Append bool         `json:"append,omitempty"`
	Stream string       `json:"stream,omitempty"`
	Kind   string       `json:"kind,omitempty"`
	At     float64      `json:"at,omitempty"`
	Agent  *agentUpdate `json:"agent,omitempty"`
}

func activityObject(v any) map[string]any {
	m, _ := v.(map[string]any)
	return m
}
func activityString(m map[string]any, keys ...string) string {
	for _, key := range keys {
		if v := str(m[key]); v != "" {
			return v
		}
	}
	return ""
}

var activityToolNames = map[string]string{
	"pwsh": "运行 PowerShell 命令", "bash": "运行命令", "commandExecution": "运行命令", "exec_command": "运行命令", "execute": "运行命令",
	"fileChange": "修改文件", "edit": "编辑文件", "write": "写入文件", "read": "读取文件", "grep": "搜索文件内容", "glob": "查找文件",
	"mcpToolCall": "调用 MCP 工具", "webSearch": "搜索网页", "web_search": "搜索网页", "skill": "使用 Skill", "office_render": "渲染文档",
	"todo_write": "更新工作计划", "update_plan": "更新工作计划", "plugin_manager": "管理插件", "list_mcp_resources": "读取 MCP 资源目录",
	"list_mcp_resource_templates": "读取 MCP 资源模板", "present": "提交成果", "collabAgentToolCall": "调用子代理",
	"subagent": "派出子代理", "subagent_fork": "派出子代理", "wait_agent": "等待子代理",
	"dynamicToolCall": "调用工具", "imageView": "查看图片", "imageGeneration": "生成图片", "contextCompaction": "整理上下文",
	"read_file": "读取文件", "write_file": "写入文件", "edit_file": "编辑文件", "run_command": "运行命令", "search": "检索文件", "fetch": "获取网页",
}

func activityToolKind(name string) string {
	if name == "todo_write" || name == "update_plan" {
		return "plan"
	}
	return "tool"
}

var activityFile = regexp.MustCompile("(?i)^[\\p{L}\\p{N}_. -]{1,96}\\.(?:docx?|xlsx?|pptx?|pdf|odt|md|csv|tsv|png|jpg|py|go|tsx?|jsx?|cpp|cs)$")

func activityTool(name string, args map[string]any) string {
	label := activityToolNames[name]
	if label == "" {
		label = activityToolNames[strings.ToLower(name)]
	}
	if label == "" {
		return "调用工具"
	}
	switch name {
	case "read", "write", "edit", "read_file", "write_file", "edit_file":
		filename := path.Base(strings.ReplaceAll(activityString(args, "file_path", "filePath", "path"), "\\", "/"))
		if activityFile.MatchString(filename) {
			label += " · " + filename
		}
	}
	return label
}

// Only the SDK's explicit public fields may contribute text. Summary blocks
// are distinct from Codex reasoning content and encrypted provider data.
func activitySummary(value any) string {
	parts, _ := value.([]any)
	out := []string{}
	for _, entry := range parts {
		text := str(entry)
		if item := activityObject(entry); item["type"] == "summary_text" && !privateActivity(item) {
			text = str(item["text"])
		}
		if text != "" {
			out = append(out, text)
		}
	}
	return strings.Join(out, "\n")
}

func privateActivity(m map[string]any) bool {
	return m["hidden"] == true || m["private"] == true || m["redacted"] == true ||
		m["visibility"] == "private" || m["visibility"] == "hidden" || m["visibility"] == "internal"
}

func activityPlan(value any) string {
	parts, _ := value.([]any)
	out := []string{}
	for _, entry := range parts {
		item := activityObject(entry)
		label := map[string]string{"pending": "待处理", "inProgress": "进行中", "in_progress": "进行中", "completed": "已完成", "failed": "失败", "cancelled": "已取消"}[str(item["status"])]
		if text := activityString(item, "step", "content"); label != "" && text != "" {
			out = append(out, label+" · "+text)
		}
	}
	return strings.Join(out, "\n")
}

var retryIndex = regexp.MustCompile("(?i)(?:reconnecting|retrying|retry)[. :…]*([0-9]{1,3}/[0-9]{1,3})(?:[^0-9]|$)")

func retryLabel(p map[string]any) string {
	err := activityObject(p["error"])
	reason := strings.ToLower(str(err["message"]) + " " + str(err["additionalDetails"]) + " " + str(p["error"]))
	label := "工作端遇到错误"
	if strings.Contains(reason, "timed out") || strings.Contains(reason, "timeout") {
		label = "连接超时"
	}
	if m := retryIndex.FindStringSubmatch(reason); m != nil {
		label += " · " + m[1]
	}
	return label
}
func transportSwitch(p map[string]any) bool {
	return strings.Contains(strings.ToLower(str(p["message"])), "falling back from websockets to https transport")
}

func activityID(session, id string) string {
	// Native session ids and call ids are not presentation data.
	digest := sha256.Sum256([]byte(session + "\x00" + id))
	return fmt.Sprintf("%x", digest[:12])
}

func conversationActivity(e map[string]any, seq int64) []activityStep {
	return (&activityState{}).project(e, seq)
}

func (s *activityState) project(e map[string]any, seq int64) []activityStep {
	var rows []activityStep
	n := activityObject(e["native"])
	p := activityObject(n["params"])
	session := activityString(p, "sessionId", "threadId")
	if e["kind"] == "native_event" {
		if privateActivity(e) || privateActivity(n) || privateActivity(p) || privateActivity(activityObject(p["item"])) {
			return nil
		}
		if updates, handled := s.projectAgents(e, n, p, session); handled {
			return updates
		}
	}
	if own := str(e["session_id"]); own != "" && session != "" && own != session {
		return nil
	}
	eventID := fmt.Sprint(seq)
	key := func(id string) string {
		if id == "" {
			return eventID
		}
		return activityID(session, id)
	}
	add := func(id, kind, label, state, body string, appendText bool) {
		if id == "" {
			id = eventID
		}
		rows = append(rows, activityStep{ID: id, Kind: kind, Label: label, State: state, Text: body, Append: appendText})
	}
	switch str(e["kind"]) {
	case "native_process_started":
		add("launch", "connection", "启动工作端", "completed", "", false)
	case "native_session_bound":
		add("session", "connection", "工作端会话已连接", "completed", "", false)
	case "native_turn_bound":
		add("turn", "connection", "工作端已接收任务", "completed", "", false)
	case "workspace_steer_requested":
		add(key("steer/"+str(e["command_id"])), "progress", "本轮补充", "pending", "", false)
	case "workspace_steer_receipt":
		add(key("steer/"+str(e["command_id"])), "progress", "本轮补充", str(e["state"]), "", false)
	case "native_workspace_permission_blocked":
		add("sandbox-permission", "tool", "Windows 沙箱写权限", "failed", "", false)
	}
	if e["kind"] != "native_event" {
		return rows
	}
	method := str(n["method"])
	item := activityObject(p["item"])
	id := activityString(item, "id")
	if id == "" {
		id = str(p["itemId"])
	}
	switch method {
	case "error":
		if p["willRetry"] == true {
			add(eventID, "retry", retryLabel(p), "retrying", "", false)
		} else {
			add(eventID, "connection", "工作端报告错误", "failed", "", false)
		}
	case "warning":
		if transportSwitch(p) {
			add(eventID, "connection", "从 WebSockets 切换到 HTTPS", "retrying", "", false)
		}
	case "model/rerouted":
		add(eventID, "connection", "工作端已切换模型", "completed", "", false)
	case "turn/plan/updated":
		if label := workspacePlan(p["plan"]); label != "" {
			add(eventID, "plan", label, "completed", activityPlan(p["plan"]), false)
		}
	case "item/reasoning/summaryTextDelta":
		if text := str(p["delta"]); text != "" {
			if s.summary == key(id) && number(p["summaryIndex"]) > s.summaryIndex {
				text = "\n" + text
			}
			s.summary, s.summaryIndex = key(id), number(p["summaryIndex"])
			add(key(id), "thinking", "思考摘要", "running", text, true)
		}
	case "item/plan/delta":
		if text := str(p["delta"]); text != "" {
			add(key(id), "plan", "制定计划", "running", text, true)
		}
	case "item/agentMessage/delta":
		if text := str(p["delta"]); text != "" && (p["phase"] == "commentary" || p["phase"] == nil && s.commentary == key(id) && id != "") {
			add(key(id), "progress", "进度说明", "running", text, true)
		}
	case "item/started", "item/completed":
		state := "running"
		if method == "item/completed" {
			state = "completed"
			if item["status"] == "failed" || item["error"] != nil || number(item["exitCode"]) != 0 {
				state = "failed"
			}
			switch item["status"] {
			case "cancelled", "canceled", "declined", "interrupted":
				state = "cancelled"
			}
		}
		kind := str(item["type"])
		switch kind {
		case "reasoning":
			if summary := activitySummary(item["summary"]); summary != "" || s.summary == key(id) {
				add(key(id), "thinking", "思考摘要", state, summary, false)
			}
		case "agentMessage":
			if item["phase"] == "commentary" || item["phase"] == nil && s.commentary == key(id) && id != "" {
				add(key(id), "progress", "进度说明", state, str(item["text"]), false)
			}
		case "plan":
			add(key(id), "plan", "制定计划", state, str(item["text"]), false)
		case "contextCompaction":
			add(key(id), "progress", "整理上下文", state, "", false)
		default:
			if _, known := activityToolNames[kind]; known {
				label := workspaceItemAction(item)
				if label == "" {
					label = activityTool(kind, nil)
				}
				if tool := str(item["tool"]); activityToolNames[tool] != "" {
					label = activityTool(tool, nil)
					kind = tool
				}
				if kind == "collabAgentToolCall" && item["tool"] == "wait" {
					label = "等待子代理"
				}
				add(key(id), activityToolKind(kind), label, state, "", false)
			}
		}
	case "turn/completed":
		switch activityObject(p["turn"])["status"] {
		case "failed":
			add("end", "progress", "工作端本轮执行失败", "failed", "", false)
		case "interrupted":
			add("end", "progress", "工作端本轮已中断", "cancelled", "", false)
		case "completed":
			add("end", "progress", "工作端本轮已结束", "completed", "", false)
		}
	case "session.event":
		ev := activityObject(p["event"])
		d := activityObject(ev["data"])
		msg := activityObject(d["message"])
		if privateActivity(ev) || privateActivity(d) || privateActivity(msg) {
			return nil
		}
		switch str(ev["type"]) {
		case "turn/start":
			add("turn", "connection", "工作端已接收任务", "completed", "", false)
		case "assistant/message":
			if role := str(msg["role"]); role != "" && role != "assistant" {
				return nil
			}
			blocks, _ := msg["content"].([]any)
			progress := msg["phase"] == "commentary"
			for _, b := range blocks {
				if activityObject(b)["type"] == "tool-call" {
					progress = true
				}
			}
			message := activityString(msg, "id", "messageId")
			if message == "" {
				message = str(d["messageId"])
			}
			if message == "" {
				message = eventID
			}
			for i, b := range blocks {
				part := activityObject(b)
				if privateActivity(part) {
					continue
				}
				body := str(part["text"])
				blockID := key(fmt.Sprintf("analysis/%s/%d", message, i))
				switch part["type"] {
				case "reasoning", "reasoning-summary":
					if body != "" {
						add(blockID, "thinking", "思考摘要", "completed", body, false)
					}
				case "text":
					if body != "" && progress {
						add(blockID, "progress", "进度说明", "completed", body, false)
					}
				}
			}
		case "assistant/chunk":
			delta := activityObject(d["delta"])
			if delta == nil {
				delta = activityObject(d["chunk"])
			}
			if privateActivity(delta) {
				return nil
			}
			message := activityString(d, "messageId", "assistantMessageId")
			if message == "" {
				message = str(msg["id"])
			}
			index := d["index"]
			if index == nil {
				index = d["contentIndex"]
			}
			if index == nil {
				index = delta["index"]
			}
			blockID := key(fmt.Sprintf("analysis/%s/%d", message, number(index)))
			if message == "" {
				blockID = eventID
			}
			body := activityString(delta, "text", "delta")
			switch delta["type"] {
			case "reasoning", "reasoning-delta", "reasoning_delta", "reasoning-summary":
				if body != "" {
					add(blockID, "thinking", "思考摘要", "running", body, true)
				}
			case "text", "text-delta":
				if body != "" && delta["phase"] == "commentary" {
					add(blockID, "progress", "进度说明", "running", body, true)
				}
			}
		case "tool/call":
			call := activityObject(d["call"])
			if call == nil {
				call = d
			}
			name := activityString(call, "name", "toolName")
			add(key(activityString(call, "callId", "toolCallId", "id")), activityToolKind(name), activityTool(name, activityObject(call["arguments"])), "running", "", false)
		case "tool/result":
			state := "completed"
			if msg["isError"] == true || d["isError"] == true || d["success"] == false {
				state = "failed"
			}
			callID := activityString(msg, "toolCallId", "callId")
			if callID == "" {
				callID = activityString(d, "toolCallId", "callId")
			}
			add(key(callID), "", "", state, "", false)
		case "turn/end":
			switch activityObject(d["reason"])["kind"] {
			case "completed":
				add("end", "progress", "工作端本轮已结束", "completed", "", false)
			case "error", "failed":
				add("end", "progress", "工作端本轮执行失败", "failed", "", false)
			case "cancelled", "interrupted":
				add("end", "progress", "工作端本轮已中断", "cancelled", "", false)
			}
		case "error", "turn/error", "assistant/error":
			if d["willRetry"] == true {
				add(eventID, "retry", retryLabel(d), "retrying", "", false)
			} else {
				add(eventID, "progress", "工作端报告错误", "failed", "", false)
			}
		case "plan/updated":
			if label := workspacePlan(d["plan"]); label != "" {
				add(eventID, "plan", label, "completed", activityPlan(d["plan"]), false)
			}
		}
	case "session/update":
		update := activityObject(p["update"])
		switch str(update["sessionUpdate"]) {
		case "plan":
			if label := workspacePlan(update["entries"]); label != "" {
				add(eventID, "plan", label, "completed", activityPlan(update["entries"]), false)
			}
		case "tool_call", "tool_call_update":
			state := str(update["status"])
			if state == "" {
				state = "running"
			}
			label := ""
			if update["sessionUpdate"] == "tool_call" || str(update["kind"]) != "" {
				label = activityTool(str(update["kind"]), nil)
			}
			add(key(str(update["toolCallId"])), "tool", label, state, "", false)
		case "agent_thought_chunk":
			if body := str(activityObject(update["content"])["text"]); body != "" && !privateActivity(update) && !privateActivity(activityObject(update["content"])) {
				add(eventID, "thinking", "思考摘要", "received", body, true)
				rows[len(rows)-1].Stream = key("thought")
			}
		}
	case "session/event":
		payload := activityObject(p["payload"])
		switch str(p["type"]) {
		case "turn.started":
			add("turn", "connection", "工作端已接收任务", "completed", "", false)
		case "model.streaming":
			if payload["kind"] == "reasoning_delta" && str(payload["delta"]) != "" && !privateActivity(payload) {
				add(key("analysis/"+str(payload["assistantMessageId"])), "thinking", "思考摘要", "received", str(payload["delta"]), true)
			}
		case "tool.updated":
			toolID := key(str(payload["toolCallId"]))
			switch str(payload["kind"]) {
			case "scheduled", "started":
				add(toolID, "tool", activityTool(str(payload["toolName"]), nil), "running", "", false)
			case "result":
				state := "completed"
				if activityObject(payload["result"])["success"] == false {
					state = "failed"
				}
				add(toolID, "", "", state, "", false)
			}
		}
	}
	// Claude Code reports tools in assistant and user message content blocks.
	if n["type"] == "assistant" || n["type"] == "user" {
		msg := activityObject(n["message"])
		blocks, _ := msg["content"].([]any)
		for i, b := range blocks {
			part := activityObject(b)
			switch str(part["type"]) {
			case "tool_use":
				add(key(str(part["id"])), "tool", activityTool(str(part["name"]), activityObject(part["input"])), "running", "", false)
			case "tool_result":
				state := "completed"
				if part["is_error"] == true {
					state = "failed"
				}
				add(key(str(part["tool_use_id"])), "", "", state, "", false)
			case "thinking":
				if n["type"] == "assistant" && str(part["thinking"]) != "" && !privateActivity(part) && !privateActivity(msg) {
					add(key(fmt.Sprintf("analysis/%v/%d", msg["id"], i)), "thinking", "思考摘要", "completed", str(part["thinking"]), false)
				}
			}
		}
	}
	if method == "item/started" && item["type"] == "agentMessage" && item["phase"] == "commentary" && id != "" {
		s.commentary = key(id)
	}
	if method == "item/completed" {
		if s.commentary == key(id) {
			s.commentary = ""
		}
		if s.summary == key(id) {
			s.summary = ""
		}
	}
	if method == "turn/completed" {
		s.commentary = ""
		s.summary = ""
	}

	// A transport switch is not proof of recovery. Only subsequent response
	// activity or a successful terminal receipt can settle the active retry.
	if len(rows) > 0 {
		first := rows[0]
		previous := s.retry
		if first.State == "retrying" {
			s.retry = first.ID
			if previous != "" {
				state := "failed"
				if first.Kind == "connection" {
					// Changing transports closes this retry without proving success.
					state = "ended"
				}
				rows = append([]activityStep{{ID: previous, State: state}}, rows...)
			}
		} else if previous != "" && (first.Kind != "connection" || first.State == "failed") {
			s.retry = ""
			if first.State == "failed" || first.State == "cancelled" {
				rows = append([]activityStep{{ID: previous, State: first.State}}, rows...)
			} else {
				rows = append([]activityStep{{ID: previous, State: "completed"}, {ID: "recovered/" + eventID, Kind: "connection", Label: "工作端已恢复响应", State: "completed"}}, rows...)
			}
		}
	}
	return rows
}

// Page-local continuation state. It holds opaque ids only, never message
// contents, credentials, or raw event data. Cursors belong to one run in
// one application instance; refresh and concurrent readers can replay them.
type activityState struct {
	commentary, summary, retry string
	summaryIndex               int64
	agents                     map[string]agentBinding
}
type activityCursor struct {
	run   string
	after int64
}

func (a *App) activityAt(id string, after int64) (activityState, error) {
	var state activityState
	if after <= 0 {
		return state, nil
	}
	cursor := int64(0)
	a.mu.Lock()
	for key, saved := range a.activityPages {
		if key.run == id && key.after <= after && key.after > cursor {
			state, cursor = saved, key.after
		}
	}
	a.mu.Unlock()
	// A cursor can be resumed by multiple views. Never add children to an older page.
	state.agents = maps.Clone(state.agents)
	// A resumed client after a process restart may present a cursor without
	// a corresponding page in memory. Replay only this run, one page at a time.
	for cursor < after {
		raw, err := a.partnerRunEvents(id, cursor)
		if err != nil {
			return state, err
		}
		page := activityObject(raw)
		for _, item := range page["events"].([]any) {
			row := activityObject(item)
			seq := number(row["seq"])
			if seq > after {
				return state, nil
			}
			state.project(activityObject(row["event"]), seq)
			if seq == after {
				return state, nil
			}
		}
		if number(page["cursor"]) <= cursor {
			break
		}
		cursor = number(page["cursor"])
	}
	return state, nil
}

func (a *App) rememberActivity(id string, after int64, state activityState) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.activityPages == nil {
		a.activityPages = make(map[activityCursor]activityState)
	}
	target := activityCursor{id, after}
	if _, ok := a.activityPages[target]; !ok && len(a.activityPages) >= 64 {
		oldest := target
		for key := range a.activityPages {
			if oldest == target || key.after < oldest.after {
				oldest = key
			}
		}
		delete(a.activityPages, oldest)
	}
	a.activityPages[target] = state
}

func (a *App) partnerActivity(id string, after int64) (any, error) {
	return a.partnerEventView(id, after, false)
}

func (a *App) partnerEventView(id string, after int64, record bool) (any, error) {
	page, err := a.partnerRunEvents(id, after)
	if err != nil {
		return nil, err
	}
	result := page.(map[string]any)
	events := result["events"].([]any)
	steps := []activityStep{}
	model := ""
	upstream := false
	if len(events) > 0 {
		state, err := a.activityAt(id, after)
		if err != nil {
			return nil, err
		}
		for _, row := range events {
			r := activityObject(row)
			event := activityObject(r["event"])
			if name := reportedPartnerModel(event); name != "" {
				if event["kind"] == "model_usage" {
					upstream = true
				}
				if event["kind"] == "model_usage" || !upstream {
					model = name
				}
			}
			delta := state.project(event, number(r["seq"]))
			at, _ := r["at"].(float64)
			for i := range delta {
				delta[i].At = at
			}
			if record {
				projectAgentRecord(r, event, delta)
				continue
			}
			steps = append(steps, delta...)
		}
		a.rememberActivity(id, number(result["cursor"]), state)
	}
	if record {
		return result, nil
	}
	return map[string]any{"steps": steps, "reported_model": model, "upstream_model": upstream, "cursor": result["cursor"], "has_more": len(events) == 200}, nil
}
