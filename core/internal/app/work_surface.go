package app

import (
	"encoding/json"
	"errors"
	"maps"
	"path/filepath"
	"strings"
	"unicode/utf8"

	"workdesk/core/internal/storage"
)

// Human selects a real target inside the current independent Work. This scope
// is checked at authorization, submission and dispatch, apart from agent tools.
func checkWorkSurfaceBinding(s *storage.Session, g toolGrant) error {
	p := g.Parameters
	if p["work_surface"] != true || g.TaskID == "" || g.AttemptID == "" || g.SpecHash == "" {
		return errors.New("需要当前独立 Work 的电脑操作确认")
	}
	keys := []string{"action", "work_surface"}
	switch p["action"] {
	case "desktop.inspect":
		title := str(p["window_title"])
		if strings.TrimSpace(title) == "" || utf8.RuneCountInString(title) > 512 || strings.ContainsRune(title, 0) {
			return errors.New("请输入唯一匹配的准确窗口标题")
		}
		keys = append(keys, "window_title")
		if p["target"] != nil {
			keys = append(keys, "target")
		}
	case "desktop.view":
		keys = append(keys, "inspect_job_id", "inspect_sha256")
	case "desktop.click":
		if _, ok := p["expected_name"].(string); !ok {
			return errors.New("缺少原检查中的按钮名称")
		}
		keys = append(keys, "inspect_job_id", "inspect_sha256", "control_hwnd", "control_id", "expected_name")
	case "desktop.read":
		keys = append(keys, "inspect_job_id", "inspect_sha256", "control_hwnd", "control_id")
	case "desktop.set":
		text, ok := p["text"].(string)
		if !ok || utf8.RuneCountInString(text) > 4096 || strings.ContainsRune(text, 0) {
			return errors.New("请输入最多 4096 字的普通文本")
		}
		keys = append(keys, "inspect_job_id", "inspect_sha256", "read_job_id", "read_sha256", "text")
		if p["control_hwnd"] != nil || p["control_id"] != nil {
			keys = append(keys, "control_hwnd", "control_id")
		}
	default:
		return errors.New("未知的任务窗口操作")
	}
	if len(keys) != len(p) {
		return errors.New("电脑操作参数与本次确认不符")
	}
	for _, key := range keys {
		if p[key] == nil {
			return errors.New("电脑操作缺少确认参数")
		}
	}
	target, err := getAttemptSurfaceTarget(s, g)
	if err != nil {
		return err
	}
	if p["action"] == "desktop.inspect" && (target != nil && str(p["window_title"]) != str(target["title"]) || target != nil && p["target"] != nil && !sameDocumentValue(p["target"], target)) {
		return errors.New("目标必须是本回合选中的同一窗口")
	}
	if g.RequestID != "" && target == nil {
		return errors.New("请先为本回合选择目标窗口")
	}
	return nil
}

func getAttemptSurfaceTarget(s *storage.Session, g toolGrant) (map[string]any, error) {
	rows, err := s.Execute(`SELECT CASE WHEN json_type(a.baseline,'$.computer_window') IS NOT NULL THEN json_extract(a.baseline,'$.computer_window')
		ELSE json_extract(t.spec,'$.computer_window') END FROM tasks t JOIN attempts a ON a.task_id=t.id
		WHERE t.id=? AND t.project_id=? AND t.spec_hash=? AND a.id=?
		AND json_extract(t.spec,'$.runtime_mode')='official' AND json_extract(t.spec,'$.work_mode')='independent'
		AND coalesce(json_extract(t.spec,'$.interaction'),'')<>'chat' AND coalesce(json_extract(t.spec,'$.plan_only'),0)=0
		AND t.state IN ('SEND_INTENT','RUNNING','WAITING_INPUT','WAITING_APPROVAL','COMPLETED')
		AND a.state IN ('SEND_INTENT','RUNNING','WAITING_INPUT','WAITING_APPROVAL','COMPLETED') AND a.stop_requested=0
		AND a.id=(SELECT id FROM attempts WHERE task_id=t.id ORDER BY started DESC,id DESC LIMIT 1)
		AND NOT EXISTS(SELECT 1 FROM collaboration d WHERE d.kind='display' AND d.id='display:task:'||t.id
			AND json_extract(d.data,'$.deleted')=1)`, []any{g.TaskID, g.ProjectID, g.SpecHash, g.AttemptID})
	if err != nil {
		return nil, err
	}
	if len(rows.Rows) != 1 {
		return nil, errors.New("电脑操作需要当前独立 Work 及有效回合")
	}
	return decodeSurfaceTarget(rows.Rows[0][0])
}

func decodeSurfaceTarget(value any) (map[string]any, error) {
	if value == nil {
		return nil, nil
	}
	var target map[string]any
	if json.Unmarshal([]byte(str(value)), &target) != nil || len(target) != 5 || number(target["hwnd"]) <= 0 || number(target["pid"]) <= 0 || str(target["process_start"]) == "" || str(target["class_name"]) == "" || str(target["title"]) == "" {
		return nil, errors.New("预选窗口的原始身份不完整")
	}
	return target, nil
}

func (a *App) workSurfaceReceipt(s *storage.Session, g toolGrant, prefix, action string) (map[string]any, error) {
	jobID, digest := str(g.Parameters[prefix+"_job_id"]), str(g.Parameters[prefix+"_sha256"])
	invalid := errors.New("原窗口作业、所属回合或回执摘要已变化")
	if !uuidPattern.MatchString(jobID) || len(digest) != 64 {
		return nil, invalid
	}
	rows, err := s.Execute(`SELECT data FROM core_tool_jobs WHERE id=? AND project_id=? AND state='COMPLETED'`,
		[]any{jobID, g.ProjectID})
	if err != nil {
		return nil, err
	}
	var prior Job
	if len(rows.Rows) != 1 || json.Unmarshal([]byte(str(rows.Rows[0][0])), &prior) != nil ||
		!prior.WorkSurface || prior.ID != jobID || prior.ToolVersion != computerVersion || prior.TaskID != g.TaskID ||
		prior.AttemptID != g.AttemptID || prior.SpecHash != g.SpecHash || prior.Action != action || len(prior.Artifacts) != 1 {
		return nil, invalid
	}
	f := prior.Artifacts[0]
	rel := filepath.Join("results", jobID, "surface-receipt.json")
	if f.SHA256 != digest || f.Bytes <= 0 || f.Bytes > 512<<10 || filepath.FromSlash(f.RelativePath) != rel {
		return nil, invalid
	}
	raw, err := readProjectVersion(a.Profile.DataRoot, rel, f.Bytes, digest)
	if err != nil {
		return nil, err
	}
	var receipt map[string]any
	if json.Unmarshal(raw, &receipt) != nil || receipt["work_surface"] != true || receipt["action"] != action {
		return nil, invalid
	}
	return receipt, nil
}

// Resolve target and expected value from the versioned receipts. Clients only
// submit receipt references, a selection observed there, and the desired text.
func (a *App) workSurfaceParameters(s *storage.Session, g toolGrant) (map[string]any, error) {
	p := maps.Clone(g.Parameters)
	target, err := getAttemptSurfaceTarget(s, g)
	if err != nil {
		return nil, err
	}
	if p["action"] == "desktop.inspect" {
		if target != nil {
			p["target"] = target
		}
		return p, nil
	}
	inspect, err := a.workSurfaceReceipt(s, g, "inspect", "desktop.inspect")
	if err != nil {
		return nil, err
	}
	if target != nil && !sameDocumentValue(inspect["target"], target) {
		return nil, errors.New("原检查回执不属于预选窗口")
	}
	p["target"] = inspect["target"]
	if p["action"] == "desktop.view" {
		return p, nil
	}
	if p["action"] == "desktop.set" {
		read, err := a.workSurfaceReceipt(s, g, "read", "desktop.read")
		if err != nil {
			return nil, err
		}
		control, ok := read["control"].(map[string]any)
		value, readable := read["value"].(string)
		if !ok || !readable || read["inspect_job_id"] != p["inspect_job_id"] || read["inspect_sha256"] != p["inspect_sha256"] ||
			!sameDocumentValue(read["target"], inspect["target"]) {
			return nil, errors.New("所选值与原窗口检查不符")
		}
		if p["control_hwnd"] != nil && (!sameDocumentValue(p["control_hwnd"], control["control_hwnd"]) || !sameDocumentValue(p["control_id"], control["control_id"])) {
			return nil, errors.New("填写目标与读取回执中的控件不符")
		}
		p["control_hwnd"], p["control_id"], p["expected"] = control["control_hwnd"], control["control_id"], value
		if control["class_name"] == "OfficeSelection" {
			selection, ok := read["office_selection"].(map[string]any)
			if !ok || len(selection) == 0 {
				return nil, errors.New("原办公文档选区定位回执不完整")
			}
			p["office_selection"] = selection
		}
	}
	controls, _ := inspect["controls"].([]any)
	for _, entry := range controls {
		c, ok := entry.(map[string]any)
		if !ok || !sameDocumentValue(c["control_hwnd"], p["control_hwnd"]) || !sameDocumentValue(c["control_id"], p["control_id"]) {
			continue
		}
		if p["action"] == "desktop.click" {
			name, ok := c["name"].(string)
			if ok && strings.EqualFold(str(c["class_name"]), "Button") && name == p["expected_name"] {
				return p, nil
			}
		} else if strings.EqualFold(str(c["class_name"]), "Edit") || c["class_name"] == "OfficeSelection" {
			return p, nil
		}
	}
	return nil, errors.New("所选编辑框不在原窗口检查中")
}
