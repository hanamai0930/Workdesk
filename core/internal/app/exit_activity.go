package app

import (
	"context"
	"strconv"
)

type exitAction struct {
	Key     string         `json:"key"`
	Kind    string         `json:"kind"`
	Payload map[string]any `json:"payload"`
}

type exitActivity struct {
	Active  bool             `json:"active"`
	Actions []exitAction     `json:"actions"`
	Waiting []string         `json:"waiting"`
	Details []map[string]any `json:"details"`
}

func (v *exitActivity) describe(label, href string, started any) {
	v.Details = append(v.Details, map[string]any{"label": label, "href": href, "started": started})
}

func (v *exitActivity) action(kind, key string, payload map[string]any) {
	v.Actions = append(v.Actions, exitAction{kind + ":" + key, kind, payload})
}

func (a *App) exitActivity(ctx context.Context) (exitActivity, error) {
	var result exitActivity
	if err := a.Legacy.Call(ctx, "legacy.exit-activity", map[string]any{}, &result); err != nil {
		return result, err
	}
	return a.coreExitActivity(result)
}

func (a *App) coreExitActivity(result exitActivity) (exitActivity, error) {
	plans, err := a.query(`SELECT json_extract(value,'$.project_id') project_id, json_extract(value,'$.revision') revision
		FROM core_meta WHERE key LIKE 'coordination/1/%' AND json_extract(value,'$.state')='ACTIVE' ORDER BY key`)
	if err != nil {
		return result, err
	}
	for _, p := range plans {
		key := taskPartnerCommandID("exit-coordination", str(p["project_id"]), strconv.FormatInt(number(p["revision"]), 10))
		result.describe("项目统筹 · 等待暂停", "#projects", nil)
		result.action("coordination.pause", key, map[string]any{"project_id": p["project_id"], "revision": p["revision"], "confirm": true})
	}
	jobs, err := a.query(`SELECT id,state,json_extract(data,'$.owner_epoch') owner,json_extract(data,'$.tool_name') tool FROM core_tool_jobs
		WHERE state IN ('QUEUED','RUNNING','STOP_REQUESTED','STOP_UNKNOWN','ORPHANED_UNKNOWN') ORDER BY id`)
	if err != nil {
		return result, err
	}
	for _, j := range jobs {
		id := str(j["id"])
		if number(j["owner"]) == a.Epoch && (j["state"] == "QUEUED" || j["state"] == "RUNNING") {
			result.describe("本地工具 · 执行中", "#control", nil)
			result.action("tool.cancel", id, map[string]any{"invocation_id": id})
		} else if number(j["owner"]) == a.Epoch || j["state"] == "STOP_REQUESTED" {
			result.Waiting = append(result.Waiting, "等待本地工具退出或核对原运行")
		}
	}
	a.mu.Lock()
	partnerLive := make(map[string]bool, len(a.partnerProcesses))
	for id := range a.partnerProcesses {
		partnerLive[id] = true
	}
	localJobs := len(a.jobs)
	a.mu.Unlock()
	if localJobs > 0 || len(partnerLive) > 0 {
		result.Waiting = append(result.Waiting, "正在等待本机运行进程结束。")
	}
	updates, err := a.officialUpdatesView()
	if err != nil {
		return result, err
	}
	if updates.State == "CHECKING" || updates.State == "APPLYING" {
		result.Waiting = append(result.Waiting, "正在等待本次组件更新结束。")
	}
	schema, err := a.DB.Schema()
	if err != nil {
		return result, err
	}
	if schema == "3" {
		rows, err := a.query(`SELECT p.id,p.kind,json_extract(p.data,'$.state') state,json_extract(p.data,'$.stop_requested') stopped,
			json_extract(p.data,'$.partner_id') partner,json_extract(p.data,'$.created') started,
        json_extract(p.data,'$.process_instance') process,json_extract(p.data,'$.local_exit_confirmed') exited,a.state parent_state
			FROM core_partner_objects p LEFT JOIN attempts a ON a.id=json_extract(p.data,'$.parent_attempt_id')
			WHERE p.kind IN ('run','operation') AND json_extract(p.data,'$.state') NOT IN ('COMPLETED','FAILED','FAILED_NO_SEND','CANCELLED','STOPPED_RUNTIME') ORDER BY p.kind,p.id`)
		if err != nil {
			return result, err
		}
		for _, r := range rows {
			id := str(r["id"])
			if r["kind"] == "run" && number(r["exited"]) == 1 && !partnerLive[id] {
				// Local shutdown does not resolve or replay an uncertain remote request.
				continue
			}
			// A task-owned run receives its stop once through the original task's worker.
			controlledByParent := false
			switch str(r["parent_state"]) {
			case "RESERVED", "SEND_INTENT", "RUNNING", "STOP_REQUESTED", "WAITING_APPROVAL", "WAITING_INPUT":
				controlledByParent = true
			}
			if !controlledByParent {
				label, href := "工作端操作", "#settings/operations"
				if r["kind"] == "run" {
					href = "#work/partners/run/" + id
					if name := str(r["partner"]); name != "" {
						label = "伙伴工作 · " + name
					}
				}
				result.describe(label, href, r["started"])
			}
			if r["kind"] == "run" && !controlledByParent && r["state"] != "STOP_REQUESTED" && number(r["stopped"]) == 0 && (partnerLive[id] || (r["state"] == "QUEUED" && r["process"] == a.Process)) {
				result.action("partner.stop", id, map[string]any{"run_id": id})
			} else {
				result.Waiting = append(result.Waiting, "等待工作端结束或核实本机退出")
			}
		}
	}
	// Fence automatic dispatch before stopping leaf attempts. Re-read after
	// each batch so a parent interrupt never sends a second stop to its child.
	gates := make([]exitAction, 0)
	for _, item := range result.Actions {
		switch item.Kind {
		case "coordination.pause", "plan.queue", "planning.state", "work-item.flow", "work-item.cooperation-intervene", "discussion.stop":
			gates = append(gates, item)
		}
	}
	if len(gates) > 0 {
		result.Actions = gates
	}
	result.Active = len(result.Actions) > 0 || len(result.Waiting) > 0
	return result, nil
}
