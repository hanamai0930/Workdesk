package app

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
)

// The human's grant belongs to subsequent work. A discussion starts a fresh
// native session with the smaller permission frozen on this exact attempt.
func (a *App) roomReading(parent, spec, link map[string]any, access string) (string, error) {
	room, _ := spec["cooperative"].(map[string]any)
	kind, reading := room["room_reading"]
	if !reading {
		return access, nil
	}
	task := str(link["parent_task_id"])
	if (kind != "plan" && kind != "chat") || spec["work_mode"] != "cooperative" ||
		spec["project_id"] != parent["project_id"] || room["discussion"] != "room" ||
		!uuidPattern.MatchString(str(room["room_id"])) || !uuidPattern.MatchString(task) || task != parent["id"] ||
		room["room_delegation"] != nil || link["workspace_collaboration"] != nil ||
		link["scene_mcp"] != nil || link["resume_session"] != nil {
		return "", errors.New("讨论任务与本轮安排、工具或会话范围不符")
	}
	var baseline map[string]any
	if json.Unmarshal([]byte(str(parent["baseline"])), &baseline) != nil {
		return "", errors.New("无法核对本轮讨论的工作范围")
	}
	scope, _ := baseline["room_boundary"].(map[string]any)
	permission := "workspace"
	if spec["provider"] == "codex" {
		permission = "coordination_readonly"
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
