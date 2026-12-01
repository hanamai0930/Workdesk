package app

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"image/png"
	"path/filepath"
	"regexp"

	"workdesk/core/internal/storage"
)

var surfaceOperation = regexp.MustCompile(`^[A-Za-z0-9_-]{1,80}$`)

func surfaceToolDefinition() map[string]any {
	strField := map[string]string{"type": "string"}
	numField := map[string]string{"type": "integer"}
	return map[string]any{"name": "workdesk_computer", "description": "Use Computer Use inside this task when the user asks to operate an application. desktop.select asks the user to select a window in the current conversation. An initial desktop.inspect also asks for a window if none was chosen. Never guess a window or ask the user to start a separate task. Each operation needs human review. Call desktop.inspect first to obtain the controls, invocation_id and receipt_sha256. For desktop.view use inspect_job_id and inspect_sha256 to view the chosen window. For desktop.read or desktop.click add the control_hwnd and control_id from that inspection; click also needs expected_name from the same button. For desktop.set include the inspect and read job IDs and hashes and text; the host verifies the prior value. Use a new operation_id for each new observation or action; reuse it on transport retry. After a write or click, inspect again before requesting another change. For an OfficeSelection, read or replace only a non-empty plain-text selection in the document body. Check the receipt and read the result before declaring completion.",
		"inputSchema": map[string]any{"type": "object", "required": []string{"action", "operation_id"}, "additionalProperties": false, "properties": map[string]any{
			"action":       map[string]any{"enum": []string{"desktop.select", "desktop.inspect", "desktop.view", "desktop.read", "desktop.set", "desktop.click"}},
			"operation_id": strField, "inspect_job_id": strField, "inspect_sha256": strField, "read_job_id": strField, "read_sha256": strField,
			"control_hwnd": numField, "control_id": numField, "text": strField, "expected_name": strField}}}
}

func (a *App) proposeSurface(run, args map[string]any) (map[string]any, error) {
	target, ok := run["computer_window"].(map[string]any)
	if !ok || !surfaceOperation.MatchString(str(args["operation_id"])) {
		return nil, errors.New("缺少已选择窗口或有效的操作编号")
	}
	params := map[string]any{"work_surface": true}
	for k, v := range args {
		switch k {
		case "operation_id":
		case "action", "inspect_job_id", "inspect_sha256", "control_hwnd", "control_id", "read_job_id", "read_sha256", "text", "expected_name":
			params[k] = v
		default:
			return nil, errors.New("工具不能覆盖工作目标、任务或授权")
		}
	}
	if params["action"] == "desktop.inspect" {
		params["window_title"] = target["title"]
		params["target"] = target
	}
	id := taskPartnerCommandID("surface-proposal", str(run["id"]), str(args["operation_id"]))
	q := map[string]any{"id": id, "tool_version": computerVersion, "computer_window": target, "parameters": params, "input_files": []any{},
		"run_id": run["id"], "task_id": run["parent_task_id"], "attempt_id": run["parent_attempt_id"], "spec_hash": run["parent_spec_hash"],
		"project_id": run["project_id"], "process_instance": a.Process, "state": "PENDING", "expires_at": now() + 900,
		"authorization_id": taskPartnerCommandID("doc-grant", id, ""), "command_id": taskPartnerCommandID("doc-run", id, "")}
	err := a.write(func(s *storage.Session) error {
		if err := liveDocumentRun(s, q); err != nil {
			return err
		}
		rows, err := s.Execute("SELECT data FROM core_partner_objects WHERE kind=? AND id=?", []any{documentRequestKind, id})
		if err != nil {
			return err
		}
		if len(rows.Rows) > 0 {
			var old map[string]any
			if json.Unmarshal([]byte(str(rows.Rows[0][0])), &old) != nil || !sameDocumentValue(old["parameters"], params) {
				return errors.New("同一操作编号已用于其他参数")
			}
			q = old
			return nil
		}
		g := toolGrant{ID: str(q["authorization_id"]), ProjectID: str(q["project_id"]), TaskID: str(q["task_id"]), AttemptID: str(q["attempt_id"]), SpecHash: str(q["spec_hash"]),
			Tool: computerVersion, RequestID: id, Parameters: params, Process: a.Process}
		if err := checkWorkSurfaceBinding(s, g); err != nil {
			return err
		}
		frozen, err := a.workSurfaceParameters(s, g)
		if err != nil {
			return err
		}
		if !sameDocumentValue(frozen["target"], target) {
			return errors.New("请求目标与工作窗口不同")
		}
		return putPartner(s, documentRequestKind, q)
	})
	return q, err
}

func (a *App) surfaceMCPResult(q map[string]any, result any) ([]any, error) {
	invalid := errors.New("电脑操作的原始回执或归属无法核对")
	reply, ok := result.(map[string]any)
	if !ok {
		return nil, invalid
	}
	if err := a.write(func(s *storage.Session) error { return liveDocumentRun(s, q) }); err != nil {
		return nil, err
	}
	requested, _ := q["parameters"].(map[string]any)
	id := str(reply["invocation_id"])
	rows, err := a.query("SELECT data FROM core_tool_jobs WHERE id=? AND state='COMPLETED'", id)
	if err != nil {
		return nil, err
	}
	var job Job
	if len(rows) != 1 || json.Unmarshal([]byte(str(rows[0]["data"])), &job) != nil || !job.WorkSurface ||
		job.ID != id || job.Action != requested["action"] || job.AuthorizationID != q["authorization_id"] || job.CommandID != q["command_id"] || job.TaskID != q["task_id"] ||
		job.ProjectID != q["project_id"] || job.AttemptID != q["attempt_id"] || job.SpecHash != q["spec_hash"] || job.ToolVersion != computerVersion {
		return nil, invalid
	}
	var receipt map[string]any
	var image []byte
	var fingerprint string
	for _, file := range job.Artifacts {
		rel := filepath.FromSlash(file.RelativePath)
		switch rel {
		case filepath.Join("results", id, "surface-receipt.json"):
			if file.Bytes <= 0 || file.Bytes > 512<<10 {
				return nil, invalid
			}
			raw, err := readProjectVersion(a.Profile.DataRoot, rel, file.Bytes, file.SHA256)
			if err != nil {
				return nil, err
			}
			if json.Unmarshal(raw, &receipt) != nil {
				return nil, invalid
			}
			fingerprint = file.SHA256
		case filepath.Join("results", id, "window.png"):
			if job.Action != "desktop.view" || file.Mime != "image/png" || file.Bytes <= 0 || file.Bytes > 4<<20 {
				return nil, invalid
			}
			image, err = readProjectVersion(a.Profile.DataRoot, rel, file.Bytes, file.SHA256)
			if err != nil {
				return nil, err
			}
		}
	}
	if receipt == nil || receipt["work_surface"] != true || receipt["action"] != job.Action || !sameDocumentValue(receipt["target"], q["computer_window"]) || (job.Action == "desktop.view" && len(image) == 0) {
		return nil, invalid
	}
	raw, err := json.Marshal(map[string]any{"invocation_id": id, "receipt_sha256": fingerprint, "receipt": receipt})
	if err != nil {
		return nil, err
	}
	content := []any{map[string]any{"type": "text", "text": string(raw)}}
	if len(image) > 0 {
		size, err := png.DecodeConfig(bytes.NewReader(image))
		if err != nil || size.Width <= 0 || size.Height <= 0 || size.Width > 8192 || size.Height > 8192 || size.Width*size.Height > 16000000 {
			return nil, invalid
		}
		content = append(content, map[string]any{"type": "image", "mimeType": "image/png", "data": base64.StdEncoding.EncodeToString(image)})
	}
	return content, nil
}
