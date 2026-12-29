package app

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
)

func taskPartnerCommandID(action, task, attempt string) string {
	h := sha256.Sum256([]byte("partner-task:" + action + ":" + task + ":" + attempt))
	x := hex.EncodeToString(h[:16])
	return x[:8] + "-" + x[8:12] + "-4" + x[13:16] + "-a" + x[17:20] + "-" + x[20:]
}

func (a *App) partnerTaskParent(p map[string]any) (map[string]any, map[string]any, error) {
	rows, err := a.query(`SELECT t.id,t.spec,t.spec_hash,t.project_id,t.state AS task_state,a.id AS attempt_id,a.state AS attempt_state,a.workspace,a.stop_requested,a.worker_instance,a.baseline FROM tasks t JOIN attempts a ON a.task_id=t.id WHERE t.id=? AND a.id=?`, p["task_id"], p["attempt_id"])
	if err != nil || len(rows) != 1 {
		return nil, nil, errors.New("原任务与尝试无法准确核对")
	}
	parent := rows[0]
	if str(parent["spec_hash"]) == "" || parent["spec_hash"] != p["spec_hash"] {
		return nil, nil, errors.New("原任务版本已变化；未新建伙伴运行")
	}
	var spec map[string]any
	if json.Unmarshal([]byte(str(parent["spec"])), &spec) != nil || spec["execution"] != "partner_native" {
		return nil, nil, errors.New("原任务未冻结伙伴执行路线")
	}
	return parent, spec, nil
}

var partnerResumeKeys = []string{"resume_session", "resume_run_id", "resume_attempt_id"}

func samePartnerResume(a, b map[string]any) bool {
	for _, key := range partnerResumeKeys {
		if str(a[key]) != str(b[key]) {
			return false
		}
	}
	return true
}

func (a *App) partnerTaskResume(p, parent, binding, connection, account map[string]any, access string) (map[string]any, error) {
	var baseline, resume map[string]any
	if raw := str(parent["baseline"]); raw != "" {
		if json.Unmarshal([]byte(raw), &baseline) != nil {
			return nil, errors.New("本次尝试的预订记录无法核对")
		}
		resume, _ = baseline["partner_resume"].(map[string]any)
	}
	if !samePartnerResume(p, resume) {
		return nil, errors.New("原生续跑与本次预订记录不符，未派发")
	}
	rows, e := a.query(`SELECT id,state,workspace,session_id,stop_requested FROM attempts WHERE task_id=? AND id<>? ORDER BY started DESC,id DESC LIMIT 1`, p["task_id"], p["attempt_id"])
	if e != nil {
		return nil, e
	}
	if len(rows) == 0 && len(resume) == 0 {
		return nil, nil
	}
	if relocation, ok := baseline["workspace_relocation"].(map[string]any); ok {
		if len(rows) != 1 || len(resume) != 0 || rows[0]["id"] != relocation["prior_attempt_id"] ||
			rows[0]["state"] != "COMPLETED" || number(rows[0]["stop_requested"]) != 0 ||
			parent["project_id"] != relocation["project_id"] || samePartnerWorkspace(rows[0]["workspace"], parent["workspace"]) {
			return nil, errors.New("正式工作区接续未绑定迁移前的已完成回合")
		}
		migrations, err := a.query(`SELECT json_extract(data,'$.source') AS source, json_extract(data,'$.target') AS target
			FROM collaboration WHERE kind='workspace_location_migration' AND id=? AND json_extract(data,'$.project_id')=?`,
			"workspace-migration:"+str(parent["project_id"]), parent["project_id"])
		if err != nil || len(migrations) != 1 || !samePartnerWorkspace(migrations[0]["source"], rows[0]["workspace"]) ||
			!samePartnerWorkspace(migrations[0]["target"], parent["workspace"]) {
			return nil, errors.New("正式工作区与已登记的迁移目录不符")
		}
		old, err := a.boundPartnerTaskRun(map[string]any{"task_id": p["task_id"], "attempt_id": rows[0]["id"]})
		if err != nil || old == nil || old["state"] != "COMPLETED" || old["local_exit_confirmed"] != true ||
			old["connection_id"] != binding["id"] || fmt.Sprint(old["connection_revision"]) != fmt.Sprint(binding["revision"]) ||
			old["account_id"] != account["id"] || old["secret_version"] != account["secret_version"] ||
			old["release_id"] != connection["release_id"] || !sameComputerPermission(old, access) {
			return nil, errors.New("原工作端的完成状态、连接或权限与迁移接续不符")
		}
		return nil, nil
	}
	if recovery, ok := baseline["partner_model_recovery"].(map[string]any); ok {
		if len(rows) != 1 || len(resume) != 0 || rows[0]["state"] != "FAILED" || number(rows[0]["stop_requested"]) != 0 ||
			rows[0]["id"] != recovery["prior_attempt_id"] || rows[0]["session_id"] != recovery["prior_session_id"] ||
			!samePartnerWorkspace(rows[0]["workspace"], parent["workspace"]) || str(binding["model"]) == "" || binding["model"] == "official-default" {
			return nil, errors.New("型号恢复与原失败回合或本次具体型号不符")
		}
		old, err := a.boundPartnerTaskRun(map[string]any{"task_id": p["task_id"], "attempt_id": rows[0]["id"], "run_id": recovery["prior_run_id"]})
		if err != nil || old == nil || old["id"] != recovery["prior_run_id"] || old["mode"] != "run" || old["state"] != "FAILED" ||
			old["local_exit_confirmed"] != true || old["stop_requested"] == true || old["result"] != nil ||
			str(old["reported_model"]) != "" || old["usage"] != nil || str(old["turn_id"]) != "" ||
			old["session_id"] != rows[0]["session_id"] || old["partner_id"] != binding["provider"] ||
			old["connection_id"] != connection["id"] || number(old["connection_revision"]) != number(connection["revision"]) ||
			old["account_id"] != account["id"] || old["secret_version"] != account["secret_version"] ||
			old["release_id"] != connection["release_id"] || !samePartnerWorkspace(old["workspace"], parent["workspace"]) || !sameComputerPermission(old, access) {
			return nil, errors.New("原工作端、连接或型号失败回执不符")
		}
		if old["model_preflight_rejected"] != true {
			if old["partner_id"] != "codex" || old["error"] != legacyCodexModelRejection {
				return nil, errors.New("原失败回执并非型号预检拒绝")
			}
			events, err := a.query("SELECT data FROM core_partner_events WHERE run_id=? ORDER BY seq", old["id"])
			if err != nil || !modelPreflightRejected(events) {
				return nil, errors.New("未确认原工作在型号预检阶段结束")
			}
		}
		return nil, nil
	}
	if handoff, ok := baseline["partner_handoff"].(map[string]any); ok {
		if len(resume) != 0 || len(rows) != 1 || rows[0]["id"] != handoff["prior_attempt_id"] || rows[0]["session_id"] != handoff["prior_session_id"] || rows[0]["state"] != "COMPLETED" || number(rows[0]["stop_requested"]) != 0 || !samePartnerWorkspace(rows[0]["workspace"], parent["workspace"]) || binding["id"] != handoff["connection_id"] || fmt.Sprint(binding["revision"]) != fmt.Sprint(handoff["connection_revision"]) {
			return nil, errors.New("新模型接续记录与原尝试或所选连接不符")
		}
		old, err := a.boundPartnerTaskRun(map[string]any{"task_id": p["task_id"], "attempt_id": rows[0]["id"], "run_id": handoff["prior_run_id"]})
		if err != nil || old == nil || old["id"] != handoff["prior_run_id"] || old["session_id"] != rows[0]["session_id"] || old["state"] != "COMPLETED" || old["local_exit_confirmed"] != true || !samePartnerWorkspace(old["workspace"], parent["workspace"]) || old["connection_id"] != binding["id"] || fmt.Sprint(old["connection_revision"]) != fmt.Sprint(binding["revision"]) || old["partner_id"] != binding["provider"] || old["account_id"] != account["id"] || old["secret_version"] != account["secret_version"] || old["release_id"] != connection["release_id"] {
			return nil, errors.New("原模型的完成回执与切换记录不符")
		}
		if !sameComputerPermission(old, access) {
			return nil, errors.New("原窗口权限模式已变化，请另开工作")
		}
		snapshot, _ := old["connection_snapshot"].(map[string]any)
		if snapshot == nil || snapshot["route"] != connection["route"] || connectionAPIProvider(snapshot) != connectionAPIProvider(connection) {
			return nil, errors.New("原工作端路线与交接记录不符")
		}
		sameModel := str(snapshot["model"]) == str(connection["model"])
		if handoff["reason"] == "workspace_context" {
			permission, _ := old["resolved_permission"].(map[string]any)
			if !sameModel || permission["value"] != access || old["stop_requested"] == true {
				return nil, errors.New("工作接续须沿用已完成回合的型号和权限")
			}
			release, err := a.partnerNativeRelease(binding)
			if err != nil {
				return nil, err
			}
			if release.Resume.Method != "" && release.Resume.supports(binding, access) {
				return nil, errors.New("工作端支持准确原生续跑，未切换会话")
			}
		} else if sameModel || handoff["reason"] != nil {
			return nil, errors.New("原工作端型号与切换记录不符")
		}
		_, err = receivedPartnerTurnResult(old)
		return nil, err
	}
	release, e := a.partnerNativeRelease(binding)
	if e != nil {
		return nil, e
	}
	if len(rows) != 1 || release.Resume.Method == "" || !release.Resume.supports(binding, access) {
		return nil, errors.New("该准确原生会话的恢复尚未核实，未改为新会话")
	}
	prior := rows[0]
	if str(resume["resume_run_id"]) == "" || str(resume["resume_session"]) == "" || prior["id"] != resume["resume_attempt_id"] || prior["session_id"] != resume["resume_session"] || prior["state"] != "COMPLETED" || number(prior["stop_requested"]) != 0 || !samePartnerWorkspace(prior["workspace"], parent["workspace"]) {
		return nil, errors.New("原尝试状态、工作目录或原生会话不符，未改为新会话")
	}
	old, e := a.boundPartnerTaskRun(map[string]any{"task_id": p["task_id"], "attempt_id": prior["id"], "run_id": resume["resume_run_id"]})
	if e != nil || old == nil || old["state"] != "COMPLETED" || old["local_exit_confirmed"] != true || old["session_id"] != resume["resume_session"] || old["partner_id"] != binding["provider"] || old["account_id"] != account["id"] || old["secret_version"] != account["secret_version"] || old["connection_id"] != connection["id"] || number(old["connection_revision"]) != number(connection["revision"]) || old["release_id"] != connection["release_id"] || !samePartnerWorkspace(old["workspace"], parent["workspace"]) {
		return nil, errors.New("原已完成工作、账号、凭据、版本或目录不符，未续跑")
	}
	if !sameComputerPermission(old, access) {
		return nil, errors.New("原窗口权限模式已变化，请另开工作")
	}
	oldConnection, _ := old["connection_snapshot"].(map[string]any)
	if oldConnection == nil || oldConnection["route"] != connection["route"] || oldConnection["model"] != connection["model"] || (connection["route"] == "api" && connectionAPIProvider(oldConnection) != connectionAPIProvider(connection)) {
		return nil, errors.New("原会话的路线、API 厂商或模型已变化，未续跑")
	}
	if _, e = receivedPartnerTurnResult(old); e != nil {
		return nil, e
	}
	return resume, nil
}

const legacyCodexModelRejection = "No models are available. Set `model` explicitly or check your model catalog configuration."

func modelPreflightRejected(events []map[string]any) bool {
	found := false
	for _, row := range events {
		var event map[string]any
		if json.Unmarshal([]byte(str(row["data"])), &event) != nil {
			return false
		}
		switch {
		case event["type"] == "error":
			if found || event["receipt_unknown"] != false || event["error_class"] != "NativeRejected" || event["error"] != legacyCodexModelRejection {
				return false
			}
			found = true
		case event["type"] == "ready", event["kind"] == "native_process_started", event["kind"] == "native_permission_configured", event["kind"] == "native_diagnostic":
		case event["kind"] == "native_event":
			native, _ := event["native"].(map[string]any)
			if native["method"] != "remoteControl/status/changed" && native["method"] != "account/updated" {
				return false
			}
		default:
			return false
		}
	}
	return found
}

func sameComputerPermission(old map[string]any, access string) bool {
	previous, _ := old["resolved_permission"].(map[string]any)
	return (previous["value"] == "computer_only") == (access == "computer_only")
}

func (a *App) projectlessChatTask(spec, link map[string]any, access string) bool {
	task := str(link["parent_task_id"])
	room, _ := spec["cooperative"].(map[string]any)
	materials, frozen := spec["materials"].(map[string]any)
	allowed := access == "workspace"
	if _, declared := room["standalone_access"]; declared {
		allowed = standaloneChatAccess(spec, room, link, access)
	}
	return uuidPattern.MatchString(task) && spec["project_id"] == "" && spec["work_mode"] == "cooperative" &&
		room["discussion"] == "room" && uuidPattern.MatchString(str(room["room_id"])) && frozen && len(materials) == 0 &&
		allowed && link["workspace_collaboration"] == nil && link["scene_mcp"] == nil &&
		link["resume_session"] == nil && samePartnerWorkspace(link["workspace"], filepath.Join(a.Profile.DataRoot, "tasks", task, "chat-work"))
}

func samePartnerWorkspace(left, right any) bool {
	return str(left) != "" && str(right) != "" && strings.EqualFold(filepath.Clean(str(left)), filepath.Clean(str(right)))
}

func (a *App) boundPartnerTaskRun(p map[string]any) (map[string]any, error) {
	rows, err := a.query(`SELECT data FROM core_partner_objects WHERE kind='run' AND json_extract(data,'$.parent_task_id')=? AND json_extract(data,'$.parent_attempt_id')=?`, p["task_id"], p["attempt_id"])
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return nil, nil
	}
	if len(rows) != 1 {
		return nil, errors.New("原尝试关联的伙伴运行不唯一，保留未知且不重发")
	}
	var run map[string]any
	if json.Unmarshal([]byte(str(rows[0]["data"])), &run) != nil {
		return nil, errors.New("原伙伴运行记录无法读取")
	}
	if (str(p["spec_hash"]) != "" && run["parent_spec_hash"] != p["spec_hash"]) || (str(p["run_id"]) != "" && run["id"] != p["run_id"]) {
		return nil, errors.New("伙伴运行与原尝试身份不符")
	}
	return run, nil
}

func (a *App) partnerTaskRead(run map[string]any, after int64) (any, error) {
	value, err := a.partnerRun(str(run["id"]))
	if err != nil {
		return nil, err
	}
	result := value.(map[string]any)
	events, err := a.partnerRunEvents(str(run["id"]), after)
	if err != nil {
		return nil, err
	}
	page := events.(map[string]any)
	result["events"], result["cursor"] = page["events"], page["cursor"]
	return result, nil
}

// Only the frozen parent task can select a service tier. A standard turn must
// explicitly clear Fast when the official account resumes an existing thread.
func partnerTaskTier(spec, binding map[string]any) (string, error) {
	account := binding["provider"] == "codex" && binding["route"] == "account"
	switch str(spec["tier"]) {
	case "", "default", "standard":
		if account {
			return "default", nil
		}
		return "", nil
	case "fast":
		if account && binding["tier"] == "fast" && binding["model"] == spec["model"] && str(spec["model"]) != "" && spec["model"] != "official-default" {
			models, _ := binding["turn_models"].([]any)
			for _, raw := range models {
				model, _ := raw.(map[string]any)
				if model["id"] != spec["model"] {
					continue
				}
				tiers, _ := model["tiers"].([]any)
				for _, tier := range tiers {
					if tier == "fast" {
						return "fast", nil
					}
				}
			}
		}
	}
	return "", errors.New("此工作端、账号或型号未提供所选速度模式")
}

func (a *App) partnerTask(method string, p map[string]any) (any, error) {
	if method != "partner.task.poll" {
		a.admission.Lock()
		defer a.admission.Unlock()
	}
	parent, spec, err := a.partnerTaskParent(p)
	if err != nil {
		return nil, err
	}
	run, err := a.boundPartnerTaskRun(p)
	if err != nil {
		return nil, err
	}
	if method == "partner.task.start" {
		if run != nil {
			digest := sha256.Sum256([]byte(str(p["prompt"])))
			if run["parent_prompt_sha256"] != hex.EncodeToString(digest[:]) || !samePartnerResume(run, p) {
				return nil, errors.New("原尝试已登记不同消息；未重发")
			}
			return a.partnerTaskRead(run, 0)
		}
		if a.retiring.Load() {
			return nil, errors.New("核心正在停止，未接纳伙伴工作")
		}
		if err = a.verifySources(); err != nil {
			return nil, err
		}
		if number(parent["stop_requested"]) != 0 || (str(parent["attempt_state"]) != "SEND_INTENT" && str(parent["attempt_state"]) != "RUNNING") {
			return nil, errors.New("原尝试未处于可派发状态，未创建伙伴工作")
		}
		if parent["worker_instance"] != a.Process {
			return nil, errors.New("原尝试属于旧执行所有者；只核对原回执，不重新派发")
		}
		if !samePartnerWorkspace(p["workspace"], parent["workspace"]) {
			return nil, errors.New("运行目录与原尝试不符")
		}
		binding, _ := spec["partner_connection"].(map[string]any)
		if binding == nil {
			binding, _ = spec["execution_connection"].(map[string]any)
		}
		if binding == nil || binding["id"] != p["connection_id"] || fmt.Sprint(binding["revision"]) != fmt.Sprint(p["connection_revision"]) || binding["provider"] != spec["provider"] {
			return nil, errors.New("原任务的伙伴连接绑定不符")
		}
		current, err := a.partnerObjectsWhere("connection", "AND id=?", binding["id"])
		if err != nil {
			return nil, err
		}
		var connection map[string]any
		for _, c := range current {
			if c["id"] == binding["id"] {
				connection = c
			}
		}
		if connection == nil || fmt.Sprint(connection["revision"]) != fmt.Sprint(binding["revision"]) {
			return nil, errors.New("原伙伴连接已修改，未改用其他配置")
		}
		if connection["partner_id"] != binding["provider"] || connection["route"] != binding["route"] || (connection["route"] == "api" && connectionAPIProvider(connection) != str(binding["api_provider"])) {
			return nil, errors.New("原官方端、账号路线或 API 厂商不符")
		}
		accounts, err := a.partnerObjects("account")
		if err != nil {
			return nil, err
		}
		var account map[string]any
		for _, c := range accounts {
			if c["id"] == connection["account_id"] {
				account = c
			}
		}
		if account == nil || account["id"] != binding["account_id"] || account["secret_version"] != binding["secret_version"] || connection["release_id"] != binding["release_id"] {
			return nil, errors.New("原账号、凭据或工作端版本已变化")
		}
		if connection["route"] == "account" && str(account["auth_state"]) != "AUTHENTICATED" && str(account["state"]) != "AUTHENTICATED" {
			return nil, errors.New("官方账号尚未确认登录，未发起模型工作")
		}
		authGeneration := account["auth_generation"]
		if authGeneration == nil {
			authGeneration = account["login_run_id"]
		}
		if connection["route"] == "account" && authGeneration != binding["auth_generation"] {
			return nil, errors.New("原官方登录身份已重新选择，请重新准备分工")
		}
		savedModel := str(connection["model"])
		if savedModel == "" && connection["route"] == "account" {
			savedModel = "official-default"
		}
		if original, changed := binding["saved_model"]; changed {
			if original != savedModel || !validPartnerAPIModel(str(binding["model"])) {
				return nil, errors.New("当前连接与冻结的型号配置不符")
			}
			if binding["model"] != "official-default" {
				connection["model"] = binding["model"]
			} else if savedModel != "official-default" {
				return nil, errors.New("所选连接未提供官方默认型号")
			}
		} else if str(binding["model"]) != savedModel {
			return nil, errors.New("原模型绑定与保存的连接不符")
		}
		value := str(spec["access"])
		if value == "" || value == "inherit" {
			value = "workspace"
		}
		markers, err := a.query("SELECT data FROM collaboration WHERE kind='coord_readonly_turn' AND id=?", "coord-read:"+str(p["attempt_id"]))
		if err != nil {
			return nil, err
		}
		if len(markers) > 0 {
			var ref map[string]any
			if json.Unmarshal([]byte(str(markers[0]["data"])), &ref) != nil || ref["task_id"] != p["task_id"] || ref["project_id"] != parent["project_id"] || ref["connection_id"] != binding["id"] || binding["provider"] != "codex" || value == "full" {
				return nil, errors.New("项目只读成员的端、账号或原任务范围不符")
			}
			value = "coordination_readonly"
		}
		resume, err := a.partnerTaskResume(p, parent, binding, connection, account, value)
		if err != nil {
			return nil, err
		}
		prompt := str(p["prompt"])
		if strings.TrimSpace(prompt) == "" || len(prompt) > 2*1024*1024 {
			return nil, errors.New("原生工作消息无效")
		}
		digest := sha256.Sum256([]byte(prompt))
		link := map[string]any{"parent_task_id": p["task_id"], "parent_attempt_id": p["attempt_id"], "parent_spec_hash": p["spec_hash"], "parent_prompt_sha256": hex.EncodeToString(digest[:]), "workspace": parent["workspace"]}
		if _, changed := binding["saved_model"]; changed {
			link["turn_model"] = connection["model"]
		}
		if effort := str(spec["effort"]); effort != "" {
			link["turn_effort"] = effort
		}
		tier, err := partnerTaskTier(spec, binding)
		if err != nil {
			return nil, err
		}
		if tier != "" {
			link["turn_tier"] = tier
		}
		for key, value := range resume {
			link[key] = value
		}
		if cooperative, ok := spec["cooperative"].(map[string]any); ok {
			if contract, ok := cooperative["workspace_collaboration"].(map[string]any); ok {
				if contract["protocol"] != "workdesk.collaboration/1" || contract["item_id"] != cooperative["item_id"] ||
					contract["unit_key"] != cooperative["unit_key"] || contract["provider"] != binding["provider"] ||
					contract["connection_id"] != binding["id"] || contract["plan_version"] != cooperative["plan_version"] {
					return nil, errors.New("协作 MCP 的角色与准确任务不符")
				}
				if contract["parallel_expert"] == true {
					var baseline map[string]any
					taskID := str(p["task_id"])
					expertDir := filepath.Join(a.Profile.DataRoot, "tasks", taskID, "expert-work")
					paths, valid := contract["write_paths"].([]any)
					materials, hasManifest := spec["materials"].(map[string]any)
					if value != "workspace" || len(resume) != 0 || filepath.Base(taskID) != taskID || !valid || len(paths) != 0 ||
						!hasManifest || len(materials) != 0 || contract["access_boundary"] != "PRIVATE_WORKING_DIRECTORY_NO_APPROVAL_EXPANSION" ||
						(contract["unit_key"] != "content" && contract["unit_key"] != "expression") || contract["strategy"] != "host_experts" ||
						contract["scope"] != "references" || json.Unmarshal([]byte(str(parent["baseline"])), &baseline) != nil ||
						!samePartnerWorkspace(parent["workspace"], expertDir) || !samePartnerWorkspace(baseline["expert_workspace"], expertDir) {
						return nil, errors.New("专家回合与已确认的空工作目录及权限不符")
					}
				}
				servers := []any{map[string]any{"config": map[string]any{"transport": "http"}}}
				if err := a.checkPartnerTaskMCP(servers, binding, value, parent["workspace"]); err != nil {
					return nil, err
				}
				link["workspace_collaboration"] = contract
			}
		}
		if spec["work_mode"] == "independent" && spec["interaction"] != "chat" && spec["plan_only"] != true && value != "coordination_readonly" {
			var turn map[string]any
			if raw := str(parent["baseline"]); raw != "" && json.Unmarshal([]byte(raw), &turn) != nil {
				return nil, errors.New("本回合窗口选择记录无法读取")
			}
			target, explicit := turn["computer_window"]
			if !explicit {
				target = spec["computer_window"]
			}
			server := map[string]any{"config": map[string]any{"transport": "http"}}
			scene, _ := spec["scene_snapshot"].(map[string]any)
			selectedWindow := target != nil || value == "computer_only" || scene["scene"] == "computer"
			eligible := turn["computer_mcp"] != false && (binding["provider"] != "gemini" || turn["computer_mcp"] == true || target != nil)
			transport := a.checkPartnerTaskMCP([]any{server}, binding, value, parent["workspace"]) == nil
			if selectedWindow && eligible && transport {
				link["computer_mcp"] = true
				if target != nil {
					link["computer_window"] = target
				}
			}
			if scene["scene"] == "documents" && value != "computer_only" && transport &&
				(binding["provider"] == "codex" || binding["provider"] == "kimi" || binding["provider"] == "deepseek") {
				link["document_mcp"] = true
			}
			// GitHub has its own narrowly scoped transport rule. A control-only
			// release without this rule cannot reach external repositories.
			general := transport &&
				(binding["provider"] != "gemini" || turn["task_http_mcp"] == true)
			independent := a.workspaceControlWork(parent, spec, value)
			if independent && (general || a.githubAllowed(binding, value)) && a.builtinEnabled("builtin-github") {
				link["github_mcp"] = true
			}
			// The two application tools have their own admission. A control-only
			// release grants neither general MCP, documents nor window access.
			if independent && (general || a.supportsControlOnly(binding, value)) && a.builtinEnabled("builtin-management") && a.allowNewRequests(str(parent["id"]), str(parent["attempt_id"])) {
				link["control_mcp"] = true
			}
		}
		if value == "computer_only" && (binding["provider"] != "codex" || link["computer_mcp"] != true) {
			return nil, errors.New("仅操作选定窗口需要支持 HTTP MCP 的 Codex 独立 Work")
		}
		if scene, _ := spec["scene_snapshot"].(map[string]any); scene != nil {
			if servers, _ := scene["mcp"].([]any); len(servers) != 0 {
				if value == "coordination_readonly" || value == "computer_only" {
					return nil, errors.New("本次受限任务不能装载额外场景工具")
				}
				if err := a.checkPartnerTaskMCP(servers, binding, value, parent["workspace"]); err != nil {
					return nil, err
				}
				for _, entry := range servers {
					server, _ := entry.(map[string]any)
					cfg, _ := server["config"].(map[string]any)
					if server["name"] == "workdesk_github" || server["name"] == "github" || strings.HasPrefix(str(cfg["url"]), "https://api.githubcopilot.com/mcp") {
						delete(link, "github_mcp")
					}
				}
				link["scene_mcp"] = servers
			}
		}
		if parent["project_id"] == "" {
			if !a.projectlessChatTask(spec, link, value) {
				return nil, errors.New("无项目聊天的任务来源、权限或运行目录不符")
			}
			link["projectless_chat"] = true
		}
		value, err = a.roomReading(parent, spec, link, value)
		if err != nil {
			return nil, err
		}
		command := map[string]any{"id": taskPartnerCommandID("start", str(p["task_id"]), str(p["attempt_id"])), "kind": "partner.run", "payload": map[string]any{"connection_id": binding["id"], "connection_revision": connection["revision"], "project_id": parent["project_id"], "prompt": prompt, "work_access": value, "confirm_full_access": value == "full"}}
		if _, err = a.partnerCommandWithParent(command, link); err != nil {
			// This guard rejects admission inside the transaction, before a
			// run or launch callback exists. A lost reply remains ambiguous.
			if errors.Is(err, errPartnerAccountBusy) {
				return map[string]any{"deferred": "ACCOUNT_BUSY", "no_dispatch": true,
					"task_id": p["task_id"], "attempt_id": p["attempt_id"], "spec_hash": p["spec_hash"]}, nil
			}
			return nil, err
		}
		run, err = a.boundPartnerTaskRun(p)
		if err != nil || run == nil {
			return nil, errors.New("伙伴启动回执未知，请核对同一尝试，不重发")
		}
	} else if method == "partner.task.stop" {
		if run == nil {
			return nil, errors.New("原伙伴启动结果尚未登记，不新建或重发")
		}
		if !terminalPartner(str(run["state"])) && str(run["state"]) != "STOP_REQUESTED" {
			_, err = a.partnerCommand(map[string]any{"id": taskPartnerCommandID("stop", str(p["task_id"]), str(p["attempt_id"])), "kind": "partner.stop", "payload": map[string]any{"run_id": run["id"]}})
			if err != nil {
				return nil, err
			}
		}
	} else if method != "partner.task.poll" {
		return nil, errors.New("伙伴任务接口不存在")
	}
	if run == nil {
		return nil, errors.New("原伙伴运行不存在，不创建替代运行")
	}
	return a.partnerTaskRead(run, number(p["after_seq"]))
}
