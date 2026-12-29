package app

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
)

// A standalone choice applies to one fresh native message. It grants no
// project inputs, delegated session or additional Workdesk tools.
func standaloneChatAccess(spec, room, link map[string]any, access string) bool {
	_, reading := room["room_reading"]
	_, delegated := room["room_delegation"]
	materials, frozen := spec["materials"].(map[string]any)
	if !controlAccess(access) || spec["access"] != access || room["standalone_access"] != access ||
		spec["execution"] != "partner_native" || spec["plan_only"] == true || room["room_operation"] != "message" ||
		reading || delegated || room["workspace_collaboration"] != nil || !frozen || len(materials) != 0 {
		return false
	}
	if files, ok := spec["attachments"].([]any); spec["attachments"] != nil && (!ok || len(files) != 0) {
		return false
	}
	for _, key := range []string{"workspace_collaboration", "scene_mcp", "control_mcp", "github_mcp",
		"computer_mcp", "computer_window", "document_mcp", "discussion_read_root", "resume_session", "resume_run_id", "resume_attempt_id"} {
		if link[key] != nil {
			return false
		}
	}
	return true
}

// Preparation uses its smaller permission. A standalone message keeps the
// user's explicit choice only when the same attempt reserved it.
func (a *App) roomReading(parent, spec, link map[string]any, access string) (string, error) {
	room, _ := spec["cooperative"].(map[string]any)
	kind, reading := room["room_reading"]
	_, standalone := room["standalone_access"]
	if !reading && !standalone && room["discussion"] != "room" {
		return access, nil
	}
	var baseline map[string]any
	if raw := str(parent["baseline"]); raw != "" && json.Unmarshal([]byte(raw), &baseline) != nil {
		return "", errors.New("无法核对本轮讨论的工作范围")
	}
	scope, _ := baseline["room_boundary"].(map[string]any)
	if !reading && !standalone {
		if scope["kind"] == "standalone" {
			return "", errors.New("独立聊天缺少本轮权限选择")
		}
		return access, nil
	}
	permission := "workspace"
	if standalone {
		attempt := str(link["parent_attempt_id"])
		if !standaloneChatAccess(spec, room, link, access) || !uuidPattern.MatchString(attempt) ||
			attempt != parent["attempt_id"] || scope["project"] != nil {
			return "", errors.New("独立聊天与本轮消息、权限或执行范围不符")
		}
		kind, permission = "standalone", access
	} else if kind != "plan" && kind != "chat" {
		return "", errors.New("讨论任务的读取范围无效")
	} else if spec["provider"] == "codex" {
		permission = "coordination_readonly"
	}
	task := str(link["parent_task_id"])
	if spec["work_mode"] != "cooperative" ||
		spec["project_id"] != parent["project_id"] || room["discussion"] != "room" ||
		!uuidPattern.MatchString(str(room["room_id"])) || !uuidPattern.MatchString(task) || task != parent["id"] ||
		room["room_delegation"] != nil || link["workspace_collaboration"] != nil ||
		link["scene_mcp"] != nil || link["resume_session"] != nil {
		return "", errors.New("讨论任务与本轮安排、工具或会话范围不符")
	}
	dir := a.Profile.DataRoot
	for _, name := range []string{"tasks", task, "chat-work"} {
		dir = filepath.Join(dir, name)
		if info, err := os.Lstat(dir); err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return "", errors.New("本轮讨论工作目录不可用")
		}
	}
	if scope["kind"] != kind || scope["permission"] != permission || !samePartnerWorkspace(scope["workspace"], dir) ||
		!samePartnerWorkspace(parent["workspace"], dir) || !samePartnerWorkspace(link["workspace"], dir) {
		return "", errors.New("本轮讨论工作目录或权限与预订记录不符")
	}
	if kind == "plan" {
		if str(parent["project_id"]) == "" || !filepath.IsAbs(str(scope["project"])) {
			return "", errors.New("本轮安排缺少原项目资料目录")
		}
		link["discussion_read_root"] = scope["project"]
	}
	return permission, nil
}
