package app

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"regexp"
	"strings"
	"unicode/utf8"

	"workdesk/core/internal/storage"
)

var processCreationTime = regexp.MustCompile(`^[0-9]{1,20}$`)

func validPickerWindow(target map[string]any) bool {
	if len(target) != 5 || !processCreationTime.MatchString(str(target["process_start"])) {
		return false
	}
	for _, key := range []string{"hwnd", "pid"} {
		n := number(target[key])
		if n <= 0 || n > 1<<53-1 || !sameDocumentValue(target[key], n) {
			return false
		}
	}
	for _, key := range []string{"title", "class_name"} {
		v := str(target[key])
		if strings.TrimSpace(v) == "" || utf8.RuneCountInString(v) > 512 || strings.ContainsRune(v, 0) {
			return false
		}
	}
	return true
}

// An MCP call can request a choice, but cannot list windows or supply the choice.
// Parallel calls in one turn share the same pending decision.
func (a *App) awaitSurfaceTarget(ctx, caller context.Context, binding map[string]any) (map[string]any, error) {
	id := taskPartnerCommandID("window-selection", str(binding["id"]), "")
	q := map[string]any{"id": id, "run_id": binding["id"], "project_id": binding["project_id"], "task_id": binding["parent_task_id"],
		"attempt_id": binding["parent_attempt_id"], "spec_hash": binding["parent_spec_hash"], "process_instance": a.Process,
		"state": "PENDING", "tool_version": computerVersion, "parameters": map[string]any{"action": "desktop.select"},
		"input_files": []any{}, "command_id": taskPartnerCommandID("choose-window", id, ""), "expires_at": now() + 900}
	var target map[string]any
	err := a.write(func(s *storage.Session) error {
		if err := liveDocumentRun(s, q); err != nil {
			return err
		}
		run, err := partnerObject(s, "run", str(binding["id"]))
		if err != nil {
			return err
		}
		if target, _ = run["computer_window"].(map[string]any); target != nil {
			return nil
		}
		if run["computer_mcp"] != true {
			return errors.New("当前工作端未连接电脑操作工具")
		}
		rows, err := s.Execute("SELECT 1 FROM core_partner_objects WHERE kind=? AND id=?", []any{documentRequestKind, id})
		if err != nil || len(rows.Rows) > 0 {
			return err
		}
		return putPartner(s, documentRequestKind, q)
	})
	if err != nil || target != nil {
		return target, err
	}
	result, err := a.waitDocument(ctx, caller, q)
	if err != nil {
		return nil, err
	}
	decision, _ := result.(map[string]any)
	target, _ = decision["computer_window"].(map[string]any)
	if target == nil {
		return nil, errors.New("本回合缺少所选窗口")
	}
	return target, nil
}

func (a *App) selectSurfaceWindow(s *storage.Session, command string, p map[string]any) (map[string]any, error) {
	target, _ := p["computer_window"].(map[string]any)
	if len(p) != 2 || !validPickerWindow(target) {
		return nil, errors.New("请从当前窗口列表选择操作目标")
	}
	q, err := partnerObject(s, documentRequestKind, str(p["request_id"]))
	if err != nil {
		return nil, err
	}
	params, _ := q["parameters"].(map[string]any)
	if q["command_id"] != command || q["tool_version"] != computerVersion || params["action"] != "desktop.select" || q["state"] != "PENDING" || q["process_instance"] != a.Process || number(q["expires_at"]) <= int64(now()) {
		return nil, errors.New("本次选窗请求已变化或结束")
	}
	if err = liveDocumentRun(s, q); err != nil {
		return nil, err
	}
	run, err := partnerObject(s, "run", str(q["run_id"]))
	if err != nil {
		return nil, err
	}
	if run["computer_mcp"] != true || run["computer_window"] != nil {
		return nil, errors.New("当前回合已绑定窗口或已结束")
	}
	raw, err := json.Marshal(target)
	if err != nil {
		return nil, err
	}
	_, err = s.Execute(`UPDATE attempts SET baseline=json_set(coalesce(baseline,'{}'),'$.computer_window',json(?)) WHERE id=? AND task_id=?`, []any{string(raw), q["attempt_id"], q["task_id"]})
	if err != nil {
		return nil, err
	}
	run["computer_window"] = target
	if err = putPartner(s, "run", run); err != nil {
		return nil, err
	}
	q["state"], q["computer_window"] = "SELECTED", target
	if err = putPartner(s, documentRequestKind, q); err != nil {
		return nil, err
	}
	return map[string]any{"request_id": q["id"], "task_id": q["task_id"], "attempt_id": q["attempt_id"], "state": "SELECTED", "computer_window": target}, nil
}

func (a *App) callSurface(ctx, caller context.Context, binding, args map[string]any) ([]any, error) {
	if !surfaceOperation.MatchString(str(args["operation_id"])) {
		return nil, errors.New("窗口操作需要有效的操作编号")
	}
	switch str(args["action"]) {
	case "desktop.select":
		if len(args) != 2 {
			return nil, errors.New("目标窗口由用户在当前对话选择")
		}
	case "desktop.inspect", "desktop.view", "desktop.read", "desktop.set", "desktop.click":
	default:
		return nil, errors.New("不支持该电脑操作")
	}
	target, err := a.awaitSurfaceTarget(ctx, caller, binding)
	if err != nil {
		return nil, err
	}
	if args["action"] == "desktop.select" {
		raw, _ := json.Marshal(map[string]any{"state": "SELECTED", "computer_window": target})
		return []any{map[string]any{"type": "text", "text": string(raw)}}, nil
	}
	scope := maps.Clone(binding)
	scope["computer_window"] = target
	q, err := a.proposeSurface(scope, args)
	if err != nil {
		return nil, err
	}
	result, err := a.waitDocument(ctx, caller, q)
	if err != nil {
		return nil, err
	}
	return a.surfaceMCPResult(q, result)
}
