package app

import (
	"encoding/json"
	"fmt"
	"math"
	"path"
	"regexp"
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
	if session := activityString(params, "sessionId", "threadId"); session != "" && str(event["session_id"]) != "" && session != event["session_id"] {
		return ""
	}
	switch str(native["method"]) {
	case "warning":
		if transportSwitch(params) {
			return "从 WebSockets 切换到 HTTPS"
		}
	case "error":
		if params["willRetry"] == true {
			return retryLabel(params) + "，正在重试"
		}
		return "工作端报告错误，等待运行结果"
	case "turn/plan/updated":
		return workspacePlan(params["plan"])
	case "item/started", "item/completed":
		item := activityObject(params["item"])
		switch item["type"] {
		case "agentMessage":
			if item["phase"] == "commentary" {
				return "工作端正在报告进度"
			}
		case "reasoning":
			if activitySummary(item["summary"]) != "" {
				return "工作端已更新思考摘要"
			}
		case "plan":
			return "工作端正在制定计划"
		}
		if _, ok := activityToolNames[str(item["type"])]; !ok {
			return ""
		}
		state := "started"
		exit, reported := workspaceExitCode(item["exitCode"])
		if native["method"] == "item/completed" {
			state = "completed"
			if item["status"] == "failed" || item["error"] != nil || (reported && exit != 0) {
				state = "failed"
			}
		}
		switch item["status"] {
		case "declined", "cancelled", "interrupted":
			return "操作已中断"
		}
		action := workspaceItemAction(item)
		if action == "" {
			action = activityToolNames[str(item["type"])]
		}
		if state == "completed" && item["type"] == "commandExecution" {
			if !reported {
				return "命令已结束 · " + action
			}
			switch action {
			case "运行构建脚本", "运行验证脚本", "运行构建命令", "运行测试命令", "运行打包命令":
				return strings.TrimPrefix(action, "运行") + "正常退出"
			}
		}
		return workspaceActionState(action, state)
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
		case "error", "turn/error", "assistant/error":
			if d["willRetry"] == true {
				return retryLabel(d) + "，正在重试"
			}
			return "工作端报告错误，等待运行结果"
		case "plan/updated":
			return workspacePlan(d["plan"])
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

func workspaceExitCode(value any) (int64, bool) {
	switch code := value.(type) {
	case int:
		return int64(code), true
	case int64:
		return code, true
	case float64:
		return int64(code), code == math.Trunc(code)
	case json.Number:
		n, err := code.Int64()
		return n, err == nil
	}
	return 0, false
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
	return workspaceActionState(label, state)
}

func workspaceActionState(label, state string) string {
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

// Match direct invocations only. An argument, log line or embedded example
// containing a script name is not evidence that the script ran.
var workspaceShell = regexp.MustCompile(`(?is)^(?:"(?:[^"\r\n]*[\\/])?(?:pwsh|powershell)(?:\.exe)?"|(?:pwsh|powershell)(?:\.exe)?)\s+-command\s+(.+)$`)
var workspaceScript = regexp.MustCompile(`(?i)^(?:(?:pwsh|powershell)(?:\.exe)?\s+(?:-noprofile\s+)?(?:-executionpolicy\s+\w+\s+)?-file\s+|&\s+)?(?:\.[\\/])?(build|verify|test|tests)\.ps1$`)

// Only accept simple literal arguments; shell substitutions and compound or
// quoted commands fall back to the native tool description.
var workspaceLiteralInvocation = regexp.MustCompile(`(?i)^(cmake --build|go build|cargo build|npm run build|pnpm build|go test|cargo test|npm test|pnpm test|pytest|ctest|compress-archive|get-content|get-childitem|get-filehash)(?: [a-z0-9_./:\\=,*-]+)*$`)

// Identify the leading command of a batch only. Its exit code cannot prove
// that every operation completed. Never project paths, arguments or stdout.
var workspaceLeading = regexp.MustCompile(`(?i)^(get-content|get-childitem|get-filehash|rg --files|rg|expand-archive|copy-item|add-type|& "\$env:windir[/\\]microsoft\.net[/\\]framework64[/\\]v[0-9.]+[/\\]csc\.exe")(?:[ \t;\r\n]|$)`)
var stopPreference = regexp.MustCompile(`(?i)^\$ErrorActionPreference=(?:'Stop'|'"'Stop'"')\r?\n`)

func workspaceBatch(cmd string) string {
	cmd = stopPreference.ReplaceAllString(cmd, "")
	if m := workspaceLeading.FindStringSubmatch(cmd); m != nil {
		switch strings.ToLower(m[1]) {
		case "get-content":
			return "读取文件等操作"
		case "get-childitem", "rg --files":
			return "列出文件等操作"
		case "get-filehash":
			return "核对文件指纹等操作"
		case "rg":
			return "搜索项目等操作"
		case "expand-archive":
			return "解压文件等操作"
		case "copy-item":
			return "复制文件等操作"
		case "add-type":
			return "加载类型等操作"
		default:
			return "调用 C# 编译器等操作"
		}
	}
	if strings.ContainsAny(cmd, "\r\n") {
		return "运行多行命令"
	}
	return ""
}

func workspaceItemAction(item map[string]any) string {
	if item["type"] == "fileChange" {
		changes, _ := item["changes"].([]any)
		kind := ""
		for _, raw := range changes {
			name := strings.ToLower(path.Base(strings.ReplaceAll(str(activityObject(raw)["path"]), "\\", "/")))
			category := ""
			switch name {
			case "build.ps1", "cmakelists.txt", "makefile":
				category = "构建配置"
			case "verify.ps1", "test.ps1", "tests.ps1":
				category = "验证脚本"
			default:
				switch path.Ext(name) {
				case ".h", ".hpp":
					category = "接口头文件"
				case ".cpp", ".cc", ".cxx", ".c":
					category = " C/C++ 源码"
				case ".cs":
					category = " C# 源码"
				case ".py":
					category = " Python 源码"
				case ".md", ".rst":
					category = "说明文档"
				case ".docx", ".odt", ".tex":
					category = "文档"
				case ".csv", ".tsv", ".xlsx":
					category = "表格"
				}
			}
			if category == "" || (kind != "" && kind != category) {
				return ""
			}
			kind = category
		}
		if kind != "" {
			return "修改" + kind
		}
	}
	if item["type"] != "commandExecution" {
		return ""
	}
	actions, _ := item["commandActions"].([]any)
	if len(actions) == 1 {
		switch activityObject(actions[0])["type"] {
		case "read":
			return "读取项目文件"
		case "listFiles":
			return "查看文件列表"
		case "search":
			return "检索项目内容"
		}
	}
	cmd := strings.TrimSpace(str(item["command"]))
	if outer := workspaceShell.FindStringSubmatch(cmd); outer != nil {
		cmd = strings.TrimSpace(outer[1])
		if len(cmd) > 1 && (cmd[0] == '\'' || cmd[0] == '"') && cmd[len(cmd)-1] == cmd[0] {
			cmd = cmd[1 : len(cmd)-1]
		}
	}
	if m := workspaceScript.FindStringSubmatch(cmd); m != nil {
		if strings.EqualFold(m[1], "build") {
			return "运行构建脚本"
		}
		return "运行验证脚本"
	}
	if m := workspaceLiteralInvocation.FindStringSubmatch(cmd); m != nil {
		switch strings.ToLower(m[1]) {
		case "cmake --build", "go build", "cargo build", "npm run build", "pnpm build":
			return "运行构建命令"
		case "go test", "cargo test", "npm test", "pnpm test", "pytest", "ctest":
			return "运行测试命令"
		case "compress-archive":
			return "运行打包命令"
		case "get-content":
			return "读取项目文件"
		case "get-childitem":
			return "查看文件列表"
		case "get-filehash":
			return "核对文件指纹"
		}
	}
	return workspaceBatch(cmd)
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
	// A completion supersedes its matching action label in the compact view.
	// Individual tool invocations remain in the original event record.
	action := strings.TrimPrefix(strings.TrimPrefix(label, "已完成 · "), "执行失败 · ")
	if name, normal := strings.CutSuffix(label, "正常退出"); normal {
		action = "运行" + name
	}
	if action != label && len(history) > 0 && str(activityObject(history[len(history)-1])["label"]) == "开始"+action {
		history = history[:len(history)-1]
	}
	if len(history) > 0 && str(activityObject(history[len(history)-1])["label"]) == label {
		history = history[:len(history)-1]
	}
	history = append(history, current)
	if len(history) > 6 {
		history = history[len(history)-6:]
	}
	run["workspace_steps"] = history
	switch label {
	case "构建脚本正常退出", "验证脚本正常退出", "构建命令正常退出", "测试命令正常退出", "打包命令正常退出":
		run["workspace_checkpoint"] = label
	}
	if checkpoint := str(run["workspace_checkpoint"]); checkpoint != "" && checkpoint != label {
		current = map[string]any{"at": at, "label": "此前" + checkpoint + " · " + label}
	}
	run["workspace_progress"] = current
}
