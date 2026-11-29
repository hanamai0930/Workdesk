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
	if p["work_surface"] != true || g.RequestID != "" || g.TaskID == "" || g.AttemptID == "" || g.SpecHash == "" {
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
	case "desktop.read":
		keys = append(keys, "inspect_job_id", "inspect_sha256", "control_hwnd", "control_id")
	case "desktop.set":
		text, ok := p["text"].(string)
		if !ok || utf8.RuneCountInString(text) > 4096 || strings.ContainsRune(text, 0) {
			return errors.New("请输入最多 4096 字的普通文本")
		}
		keys = append(keys, "inspect_job_id", "inspect_sha256", "read_job_id", "read_sha256", "text")
	default:
		return errors.New("该工作链仅支持检查窗口、读取选定编辑框及单次写入")
	}
	if len(keys) != len(p) {
		return errors.New("电脑操作参数与本次确认不符")
	}
	for _, key := range keys {
		if p[key] == nil {
			return errors.New("电脑操作缺少确认参数")
		}
	}
	rows, err := s.Execute(`SELECT 1 FROM tasks t JOIN attempts a ON a.task_id=t.id
		WHERE t.id=? AND t.project_id=? AND t.spec_hash=? AND a.id=?
		AND json_extract(t.spec,'$.runtime_mode')='official' AND json_extract(t.spec,'$.work_mode')='independent'
		AND json_extract(t.spec,'$.work_scene')='computer' AND coalesce(json_extract(t.spec,'$.plan_only'),0)=0
		AND t.state IN ('RUNNING','WAITING_INPUT','WAITING_APPROVAL','COMPLETED')
		AND a.state IN ('RUNNING','WAITING_INPUT','WAITING_APPROVAL','COMPLETED') AND a.stop_requested=0
		AND a.id=(SELECT id FROM attempts WHERE task_id=t.id ORDER BY started DESC,id DESC LIMIT 1)
		AND NOT EXISTS(SELECT 1 FROM collaboration d WHERE d.kind='display' AND d.id='display:task:'||t.id
			AND json_extract(d.data,'$.deleted')=1)`, []any{g.TaskID, g.ProjectID, g.SpecHash, g.AttemptID})
	if err != nil {
		return err
	}
	if len(rows.Rows) != 1 {
		return errors.New("电脑操作需要当前独立 Work 电脑场景及有效回合")
	}
	return nil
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
	if p["action"] == "desktop.inspect" {
		return p, nil
	}
	inspect, err := a.workSurfaceReceipt(s, g, "inspect", "desktop.inspect")
	if err != nil {
		return nil, err
	}
	p["target"] = inspect["target"]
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
		p["control_hwnd"], p["control_id"], p["expected"] = control["control_hwnd"], control["control_id"], value
	}
	controls, _ := inspect["controls"].([]any)
	for _, entry := range controls {
		c, ok := entry.(map[string]any)
		if ok && strings.EqualFold(str(c["class_name"]), "Edit") && sameDocumentValue(c["control_hwnd"], p["control_hwnd"]) &&
			sameDocumentValue(c["control_id"], p["control_id"]) {
			return p, nil
		}
	}
	return nil, errors.New("所选编辑框不在原窗口检查中")
}
