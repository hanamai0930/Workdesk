package app

import "strings"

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
