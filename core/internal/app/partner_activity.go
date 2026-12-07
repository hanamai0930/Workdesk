package app

import (
	"fmt"
	"path/filepath"
	"strings"
)

// A conversation shows public activity only. Keep full protocol messages,
// command arguments, tool output and account events in the on-demand detail view.
type activityStep struct {
	ID     string `json:"id"`
	Label  string `json:"label,omitempty"`
	State  string `json:"state"`
	Text   string `json:"text,omitempty"`
	Append bool   `json:"append,omitempty"`
	Stream string `json:"stream,omitempty"`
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
	"pwsh": "运行 PowerShell 命令", "bash": "运行命令", "commandExecution": "运行命令", "exec_command": "运行命令",
	"fileChange": "修改文件", "edit": "编辑文件", "write": "写入文件", "read": "读取文件", "grep": "搜索文件内容", "glob": "查找文件",
	"mcpToolCall": "调用 MCP 工具", "webSearch": "搜索网页", "web_search": "搜索网页", "skill": "使用 Skill", "office_render": "渲染文档",
	"todo_write": "更新工作计划", "plugin_manager": "管理插件", "list_mcp_resources": "读取 MCP 资源目录",
	"list_mcp_resource_templates": "读取 MCP 资源模板", "present": "提交成果", "collabAgentToolCall": "调用子代理",
}

func activityTool(name string, args map[string]any) string {
	label := activityToolNames[name]
	if label == "" {
		if name == "" {
			return "调用工具"
		}
		label = name
	}
	path := activityString(args, "file_path", "filePath", "path")
	if path != "" && len(path) < 512 {
		label += " · " + filepath.Base(strings.ReplaceAll(path, "\\", "/"))
	}
	return label
}

func conversationActivity(e map[string]any, seq int64) []activityStep {
	var rows []activityStep
	add := func(id, label, state, body string, appendText bool) {
		if id == "" {
			id = fmt.Sprint(seq)
		}
		rows = append(rows, activityStep{ID: id, Label: label, State: state, Text: body, Append: appendText})
	}
	n := activityObject(e["native"])
	p := activityObject(n["params"])
	session := activityString(p, "sessionId", "threadId")
	key := func(id string) string {
		if id == "" {
			return fmt.Sprint(seq)
		}
		return session + "/" + id
	}
	switch str(e["kind"]) {
	case "native_process_started":
		add("launch", "启动工作端", "completed", "", false)
	case "native_turn_bound":
		add("turn", "工作端已接收任务", "completed", "", false)
	case "workspace_steer_requested":
		add("steer/"+str(e["command_id"]), "本轮补充", "pending", str(e["text"]), false)
	case "workspace_steer_receipt":
		add("steer/"+str(e["command_id"]), "本轮补充", str(e["state"]), str(e["error"]), false)
	case "native_workspace_permission_blocked":
		add("sandbox-permission", "Windows 沙箱写权限", "failed", str(e["message"]), false)
	}
	if e["kind"] != "native_event" {
		return rows
	}
	switch method := str(n["method"]); method {
	case "item/started", "item/completed":
		item := activityObject(p["item"])
		kind := str(item["type"])
		switch kind {
		case "userMessage", "reasoning", "contextCompaction", "agentMessage", "":
			return rows
		}
		state := "running"
		if method == "item/completed" {
			state = "completed"
			if item["status"] == "failed" || item["error"] != nil || number(item["exitCode"]) != 0 {
				state = "failed"
			}
		}
		label := activityTool(kind, nil)
		if tool := str(item["tool"]); tool != "" {
			label = activityTool(tool, nil)
		}
		add(key(str(item["id"])), label, state, "", false)
	case "session.event":
		ev := activityObject(p["event"])
		d := activityObject(ev["data"])
		msg := activityObject(d["message"])
		switch str(ev["type"]) {
		case "turn/start":
			add(key("turn"), "工作端已接收任务", "completed", "", false)
		case "assistant/message":
			blocks, _ := msg["content"].([]any)
			for i, b := range blocks {
				part := activityObject(b)
				if part["type"] == "reasoning" || part["type"] == "thinking" {
					if body := activityString(part, "text", "reasoning", "thinking"); body != "" {
						add(key(fmt.Sprintf("analysis/%v/%d", msg["id"], i)), "思考过程", "completed", body, false)
					}
				}
			}
		case "assistant/chunk":
			delta := activityObject(d["delta"])
			if delta == nil {
				delta = activityObject(d["chunk"])
			}
			if strings.Contains(str(delta["type"]), "reason") {
				if body := activityString(delta, "text", "reasoning"); body != "" {
					add(key(fmt.Sprintf("analysis/%v/%v", d["messageId"], d["index"])), "思考过程", "running", body, true)
				}
			}
		case "tool/call":
			call := activityObject(d["call"])
			if call == nil {
				call = d
			}
			add(key(activityString(call, "callId", "toolCallId", "id")), activityTool(activityString(call, "name", "toolName"), activityObject(call["arguments"])), "running", "", false)
		case "tool/result":
			state := "completed"
			if msg["isError"] == true {
				state = "failed"
			}
			add(key(str(msg["toolCallId"])), "", state, "", false)
		}
	case "session/update":
		update := activityObject(p["update"])
		switch str(update["sessionUpdate"]) {
		case "tool_call", "tool_call_update":
			state := activityString(update, "status")
			if state == "" {
				state = "running"
			}
			add(key(str(update["toolCallId"])), activityString(update, "title", "kind"), state, "", false)
		case "agent_thought_chunk":
			if body := str(activityObject(update["content"])["text"]); body != "" {
				add(key("analysis/"+fmt.Sprint(seq)), "思考过程", "received", body, true)
				rows[len(rows)-1].Stream = key("thought")
			}
		}
	case "session/event":
		payload := activityObject(p["payload"])
		switch str(p["type"]) {
		case "turn.started":
			add(key("turn"), "工作端已接收任务", "completed", "", false)
		case "model.streaming":
			if payload["kind"] == "reasoning_delta" && str(payload["delta"]) != "" {
				add(key("analysis/"+str(payload["assistantMessageId"])), "思考过程", "received", str(payload["delta"]), true)
			}
		case "tool.updated":
			id := key(str(payload["toolCallId"]))
			switch str(payload["kind"]) {
			case "scheduled", "started":
				add(id, activityTool(str(payload["toolName"]), nil), "running", "", false)
			case "result":
				state := "completed"
				if activityObject(payload["result"])["success"] == false {
					state = "failed"
				}
				add(id, "", state, "", false)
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
				add(key(str(part["id"])), activityTool(str(part["name"]), activityObject(part["input"])), "running", "", false)
			case "tool_result":
				state := "completed"
				if part["is_error"] == true {
					state = "failed"
				}
				add(key(str(part["tool_use_id"])), "", state, "", false)
			case "thinking":
				if n["type"] == "assistant" && str(part["thinking"]) != "" {
					add(key(fmt.Sprintf("analysis/%v/%d", msg["id"], i)), "思考过程", "completed", str(part["thinking"]), false)
				}
			}
		}
	}
	return rows
}

func (a *App) partnerActivity(id string, after int64) (any, error) {
	page, err := a.partnerRunEvents(id, after)
	if err != nil {
		return nil, err
	}
	result := page.(map[string]any)
	events := result["events"].([]any)
	steps := []activityStep{}
	model := ""
	upstream := false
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
		steps = append(steps, conversationActivity(event, number(r["seq"]))...)
	}
	return map[string]any{"steps": steps, "reported_model": model, "upstream_model": upstream, "cursor": result["cursor"], "has_more": len(events) == 200}, nil
}
