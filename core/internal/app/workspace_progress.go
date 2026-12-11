package app

import (
	"fmt"
	"strings"
)

// Project protocol metadata at ingestion. A chat poll only reads the saved label and timestamp.
func workspaceAction(event map[string]any) string {
	switch str(event["kind"]) {
	case "native_process_started":
		return "已启动工作端"
	case "native_turn_bound":
		return "工作端已接收任务"
	case "native_event":
	default:
		return ""
	}
	native := activityObject(event["native"])
	params := activityObject(native["params"])
	switch str(native["method"]) {
	case "turn/plan/updated":
		return workspacePlan(params["plan"])
	case "item/started", "item/completed":
		item := activityObject(params["item"])
		if _, ok := activityToolNames[str(item["type"])]; !ok {
			return ""
		}
		state := "started"
		if native["method"] == "item/completed" {
			state = "completed"
			if item["status"] == "failed" || item["error"] != nil || number(item["exitCode"]) != 0 {
				state = "failed"
			}
		}
		return workspaceToolAction(str(item["type"]), state)
	case "session/update":
		u := activityObject(params["update"])
		switch u["sessionUpdate"] {
		case "plan":
			return workspacePlan(u["entries"])
		case "tool_call":
			state := str(u["status"])
			if state == "" {
				state = "received"
			}
			return workspaceToolAction(str(u["kind"]), state)
		case "tool_call_update":
			return workspaceToolAction(str(u["kind"]), str(u["status"]))
		}
	case "session.event":
		e := activityObject(params["event"])
		d := activityObject(e["data"])
		switch e["type"] {
		case "turn/start":
			return "工作端已接收任务"
		case "tool/call":
			call := activityObject(d["call"])
			if call == nil {
				call = d
			}
			return workspaceToolAction(activityString(call, "name", "toolName"), "started")
		case "tool/result":
			if activityObject(d["message"])["isError"] == true {
				return "工具执行失败"
			}
			return "工具已返回结果"
		}
	case "session/event":
		payload := activityObject(params["payload"])
		switch params["type"] {
		case "turn.started":
			return "工作端已接收任务"
		case "tool.updated":
			state := str(payload["kind"])
			if state == "result" {
				state = "completed"
				if activityObject(payload["result"])["success"] == false {
					state = "failed"
				}
			}
			return workspaceToolAction(str(payload["toolName"]), state)
		}
	}
	if native["type"] == "assistant" || native["type"] == "user" {
		blocks, _ := activityObject(native["message"])["content"].([]any)
		for i := len(blocks) - 1; i >= 0; i-- {
			b := activityObject(blocks[i])
			switch b["type"] {
			case "tool_use":
				return workspaceToolAction(str(b["name"]), "started")
			case "tool_result":
				if b["is_error"] == true {
					return "工具执行失败"
				}
				return "工具已返回结果"
			}
		}
	}
	return ""
}

func workspaceToolAction(tool, state string) string {
	label := activityToolNames[tool]
	if label == "" {
		switch strings.ToLower(tool) {
		case "read":
			label = "读取文件"
		case "write", "edit":
			label = "修改文件"
		case "execute", "bash":
			label = "运行命令"
		case "search", "grep", "glob":
			label = "检索文件"
		case "fetch", "websearch":
			label = "检索网页"
		default:
			label = "调用工具"
		}
	}
	switch state {
	case "pending", "scheduled", "received":
		return "已收到工具调用 · " + label
	case "started", "running", "in_progress":
		return "开始" + label
	case "completed":
		return "已完成 · " + label
	case "failed":
		return "执行失败 · " + label
	}
	return ""
}

func workspacePlan(raw any) string {
	steps, ok := raw.([]any)
	if !ok || len(steps) == 0 {
		return ""
	}
	done := 0
	for _, step := range steps {
		switch str(activityObject(step)["status"]) {
		case "completed":
			done++
		case "pending", "inProgress", "in_progress":
		default:
			return ""
		}
	}
	return fmt.Sprintf("计划已完成 %d/%d 步", done, len(steps))
}

// A bounded sequence of distinct actions, without command contents or private messages.
func recordWorkspaceAction(run map[string]any, label string, at float64) {
	current := map[string]any{"at": at, "label": label}
	history, _ := run["workspace_steps"].([]any)
	if len(history) > 0 && str(activityObject(history[len(history)-1])["label"]) == label {
		history = history[:len(history)-1]
	}
	history = append(history, current)
	if len(history) > 6 {
		history = history[len(history)-6:]
	}
	run["workspace_steps"] = history
	run["workspace_progress"] = current
}
