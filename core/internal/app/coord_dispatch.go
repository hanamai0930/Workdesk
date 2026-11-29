package app

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"time"

	"workdesk/core/internal/storage"
)

// Only the project owner reserves a node. The normal native task command still
// owns its attempt, budget, workspace and original command receipt.
func (a *App) tickCoordination() error {
	rows, err := a.query(`SELECT value FROM core_meta WHERE key LIKE 'coordination/1/%' AND json_extract(value,'$.state') IN ('ACTIVE','PAUSED') ORDER BY key`)
	if err != nil {
		return err
	}
	for _, row := range rows {
		var p coordPlan
		if err := json.Unmarshal([]byte(str(row["value"])), &p); err != nil {
			return err
		}
		for i := range p.Nodes {
			n := &p.Nodes[i]
			switch {
			case n.State == "DISPATCHING" && n.Dispatch["phase"] == "PREPARING":
				if n.Dispatch["stop_requested"] == true {
					if e := a.coordChange(&p, n, func(x *coordNode) { x.State = "BLOCKED"; x.Reason = "派发前已停止" }); e != nil {
						return e
					}
				} else if p.State == "ACTIVE" {
					if e := a.coordPrepare(&p, n); e != nil {
						return e
					}
				}
			case n.State == "DISPATCHING" || n.State == "UNKNOWN" && n.TaskID == "" && n.ItemID == "":
				_, e := a.coordReconcile(&p, n, false)
				if e != nil {
					return e
				}
			case n.State == "RUNNING" || n.State == "STOP_REQUESTED" || n.State == "UNKNOWN" && (n.TaskID != "" || n.ItemID != ""):
				_, e := a.coordObserve(&p, n)
				if e != nil {
					return e
				}
			case p.State == "ACTIVE" && n.State == "PENDING" && coordReady(&p, n) == nil:
				if e := a.coordClaim(&p, n); e != nil {
					return e
				}
			default:
				continue
			}

		}
	}
	return nil
}

// Apply an observation only while it still belongs to this generation.
func (a *App) coordChange(p *coordPlan, n *coordNode, change func(*coordNode)) error {
	return a.write(func(s *storage.Session) error {
		current, e := readCoordPlan(s, p.ProjectID)
		if e != nil || current == nil {
			return e
		}
		row := current.node(n.ID)
		if row == nil || row.State != n.State || coordDigest(row.Dispatch) != coordDigest(n.Dispatch) || row.TaskID != n.TaskID || row.ItemID != n.ItemID {
			return nil
		}
		change(row)
		if row.State == "DONE" && n.State != "DONE" {
			a.coordApplyReviewReport(current, row)
		}
		return saveCoordPlan(s, current)
	})
}
func (a *App) coordClaim(p *coordPlan, n *coordNode) error {
	id := ID()
	fresh := false
	e := a.write(func(s *storage.Session) error {
		current, e := readCoordPlan(s, p.ProjectID)
		if e != nil || current == nil {
			return e
		}
		row := current.node(n.ID)
		if row == nil || current.Revision != p.Revision || coordReady(current, row) != nil {
			return nil
		}
		if err := coordParallelAdmission(s, current, row); err != nil {
			if row.Reason == err.Error() {
				return nil
			}
			row.Reason = err.Error()
			return saveCoordPlan(s, current)
		}
		if _, err := checkBudget(s, p.ProjectID, "UNPRICED_EXECUTION"); err != nil {
			if row.Reason == err.Error() {
				return nil
			}
			row.Reason = err.Error()
			return saveCoordPlan(s, current)
		}
		if row.Dispatch == nil {
			row.Dispatch = map[string]any{}
		}
		row.Dispatch["phase"] = "PREPARING"
		row.Dispatch["command_id"] = id
		row.Dispatch["owner_epoch"] = a.Epoch
		row.Dispatch["claimed_at"] = now()
		row.State = "DISPATCHING"
		row.Reason = ""
		fresh = true
		if e = saveCoordPlan(s, current); e == nil {
			p = current
			n = row
		}
		return e
	})
	if e != nil || !fresh {
		return e
	}
	return a.coordPrepare(p, n)
}

func (a *App) coordPrepare(p *coordPlan, n *coordNode) error {
	rootRows, e := a.query("SELECT root FROM projects WHERE id=?", p.ProjectID)
	if e != nil || len(rootRows) != 1 {
		return e
	}
	id := str(n.Dispatch["command_id"])
	inputs, files, attached, e := a.coordInputs(p, n, str(rootRows[0]["root"]), id)
	var kind string
	var payload map[string]any
	if e == nil {
		kind, payload, e = coordDispatchPayload(p, n, inputs, files, attached)
	}
	if e != nil {
		reason := e.Error()
		return a.coordChange(p, n, func(x *coordNode) { x.State = "BLOCKED"; x.Reason = reason })
	}

	prepared := false
	e = a.write(func(s *storage.Session) error {
		current, e := readCoordPlan(s, p.ProjectID)
		if e != nil || current == nil {
			return e
		}
		row := current.node(n.ID)
		if current.State != "ACTIVE" || row == nil || row.State != "DISPATCHING" || row.Dispatch["phase"] != "PREPARING" || row.Dispatch["command_id"] != id || row.Dispatch["stop_requested"] == true {
			return nil
		}
		row.Dispatch["phase"] = "SUBMITTING"
		row.Dispatch["inputs"] = inputs
		row.Dispatch["payload"] = payload
		row.Dispatch["kind"] = kind
		if e = saveCoordPlan(s, current); e == nil {
			p = current
			n = row
			prepared = true
		}
		return e
	})
	if e != nil || !prepared {
		return e
	}
	_, e = a.coordReconcile(p, n, true)
	return e
}

func (a *App) coordReconcile(p *coordPlan, n *coordNode, fresh bool) (bool, error) {
	id := str(n.Dispatch["command_id"])
	if id == "" {
		return false, nil
	}
	rows, e := a.query("SELECT receipt FROM commands WHERE id=? AND kind=?", id, n.Dispatch["kind"])
	if e != nil {
		return false, e
	}
	var receipt map[string]any
	var problem string
	if len(rows) == 1 {
		e = json.Unmarshal([]byte(str(rows[0]["receipt"])), &receipt)
		if e != nil {
			return false, e
		}
	}
	if receipt == nil && fresh && p.State == "ACTIVE" && n.Dispatch["stop_requested"] != true {
		payload := map[string]any{}
		for k, v := range n.Dispatch["payload"].(map[string]any) {
			payload[k] = v
		}
		payload["_coord_dispatch"] = map[string]any{"project_id": p.ProjectID, "node_id": n.ID}
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		status, body, err := a.legacyRequest(ctx, "POST", "/api/v1/command", map[string]any{"kind": n.Dispatch["kind"], "id": id, "payload": payload})
		cancel()
		result, _ := body.(map[string]any)
		if err == nil && status == 200 {
			receipt, _ = result["receipt"].(map[string]any)
		}
		problem = str(result["error"])
		if err == nil && status >= 400 && status < 500 && result["explicit_rejection"] == true {
			return true, a.coordChange(p, n, func(x *coordNode) { x.State = "BLOCKED"; x.Reason = str(result["error"]) })
		}
	}
	if receipt == nil {
		if n.State == "UNKNOWN" {
			return false, nil
		}
		return true, a.coordChange(p, n, func(x *coordNode) {
			x.State = "UNKNOWN"
			x.Reason = "原命令回执未确认，已保留原命令核对。" + problem
		})
	}
	item, _ := receipt["work_item"].(map[string]any)
	task, attempt, itemID := str(receipt["task_id"]), str(receipt["launch_attempt"]), str(item["id"])
	if n.Mode == "independent" {
		itemID = ""
	}
	if (n.Mode != "independent" && itemID == "") || (n.Mode == "independent" && (task == "" || attempt == "")) {
		return false, errors.New("原节点派发回执缺少任务身份")
	}
	return true, a.coordChange(p, n, func(x *coordNode) {
		x.TaskID = task
		x.AttemptID = attempt
		x.ItemID = itemID
		x.State = "RUNNING"
		x.Reason = ""
		x.Dispatch["receipt"] = coordSelectFields(receipt, "task_id", "launch_attempt", "spec_hash", "state", "work_item")
	})
}

func (a *App) coordObserve(p *coordPlan, n *coordNode) (bool, error) {
	state, reason := "", ""
	if n.Dispatch["stop_requested"] == true {
		// A paused flow only fences new work. Confirm each already owned
		// attempt and native process before reporting actual cessation.
		predicate := "t.id=? AND at.id=?"
		args := []any{n.TaskID, n.AttemptID}
		if n.Mode != "independent" {
			predicate = "json_extract(t.spec,'$.cooperative.item_id')=?"
			args = []any{n.ItemID}
		}
		live, e := a.query("SELECT at.id FROM attempts at JOIN tasks t ON t.id=at.task_id WHERE ("+predicate+") AND (at.state NOT IN ('COMPLETED','FAILED','FAILED_NO_SEND','INTERRUPTED','STOPPED_RUNTIME','CANCELLED') OR EXISTS(SELECT 1 FROM core_partner_objects run WHERE run.kind='run' AND json_extract(run.data,'$.parent_attempt_id')=at.id AND coalesce(json_extract(run.data,'$.local_exit_confirmed'),0)=0 AND json_extract(run.data,'$.state') NOT IN ('FAILED_NO_SEND','CANCELLED'))) LIMIT 1", args...)
		if e != nil {
			return false, e
		}
		if len(live) == 0 {
			return true, a.coordChange(p, n, func(x *coordNode) {
				x.State = "STOPPED"
				x.Reason = "派发已停止，已核对原成员尝试和本机运行。"
			})
		}
		if n.Dispatch["stop_sent"] == nil {
			return a.coordStopRun(p, n)
		}
		return false, nil
	}
	if n.Mode != "independent" && n.ItemID != "" {
		rows, e := a.query(`SELECT json_extract(c.data,'$.state') AS state,json_extract(c.data,'$.problem') AS problem,json_extract(f.data,'$.state') AS flow_state,json_extract(f.data,'$.reason') AS flow_reason FROM collaboration c LEFT JOIN collaboration f ON f.kind='work_flow' AND f.id='work-flow:'||json_extract(c.data,'$.item_id') WHERE c.kind='work_cooperation_conversation' AND json_extract(c.data,'$.item_id')=?`, n.ItemID)
		if e != nil || len(rows) != 1 {
			return false, e
		}
		row := rows[0]
		state = str(row["flow_state"])
		reason = str(row["problem"])
		if reason == "" {
			reason = str(row["flow_reason"])
		}
		if state != "RESULTS_AVAILABLE" {
			// This remains the original cooperation owner's work item. A waiting
			// discussion or paused preparation is resumed from that same item.
			if reason == "" && str(row["state"]) == "DISCUSSING" {
				reason = "合作成员正在讨论，任务说明及待决定事项见原合作对话。"
			}
			if n.Reason != reason {
				return true, a.coordChange(p, n, func(x *coordNode) { x.Reason = reason })
			}
			return false, nil
		}
	} else {
		rows, e := a.query("SELECT state FROM attempts WHERE id=? AND task_id=?", n.AttemptID, n.TaskID)
		if e != nil || len(rows) != 1 {
			return false, e
		}
		state = str(rows[0]["state"])
		switch state {
		case "COMPLETED":
		case "FAILED", "FAILED_NO_SEND", "STOPPED_RUNTIME", "CANCELLED", "INTERRUPTED":
			return true, a.coordChange(p, n, func(x *coordNode) { x.State = "BLOCKED"; x.Reason = "原成员尝试：" + state })
		default:
			if n.Reason != state {
				return true, a.coordChange(p, n, func(x *coordNode) { x.Reason = state })
			}
			return false, nil
		}
	}
	var outputs []map[string]any
	if n.Preset["manual_handoff"] != true {
		var err error
		outputs, err = a.coordAutoOutputs(p, n)
		if err != nil {
			reason = err.Error()
		}
	}
	if len(outputs) == 0 && reason == "" {
		reason = "成员已结束，请从原回合选择交付版本。"
	}
	return true, a.coordChange(p, n, func(x *coordNode) {
		if len(outputs) > 0 {
			x.State = "DONE"
			x.Reason = ""
			x.Outputs = outputs
		} else {
			x.State = "AWAITING_HANDOFF"
			x.Reason = reason
		}
	})
}

func (a *App) coordAutoOutputs(p *coordPlan, n *coordNode) ([]map[string]any, error) {
	root, e := a.query("SELECT root FROM projects WHERE id=?", p.ProjectID)
	if e != nil || len(root) != 1 {
		return nil, e
	}
	sql := projectMaterialRows + " WHERE kind IN ('result','reply','job')"
	args := []any{p.ProjectID, p.ProjectID, p.ProjectID, p.ProjectID}
	if n.Mode == "independent" {
		sql += " AND task_id=? AND attempt_id=?"
		args = append(args, n.TaskID, n.AttemptID)
	} else {
		// The final integrated unit is the producer. An intermediate member report
		// must never become the project's final deliverable accidentally.
		sql += ` AND attempt_id=(SELECT json_extract(u.data,'$.attempt_id') FROM collaboration flow JOIN json_each(flow.data,'$.delivery') final JOIN collaboration u ON u.kind='work_unit_run' AND u.id=json_extract(final.value,'$.run_id') JOIN collaboration plan ON plan.kind='teamwork_plan' AND plan.id=json_extract(u.data,'$.plan_id') JOIN json_each(plan.data,'$.units') stage ON json_extract(stage.value,'$.key')=json_extract(u.data,'$.unit_key') WHERE flow.kind='work_flow' AND flow.id='work-flow:'||? AND json_extract(flow.data,'$.state')='RESULTS_AVAILABLE' AND flow.id='work-flow:'||json_extract(u.data,'$.item_id') AND json_extract(final.value,'$.key')=json_extract(stage.value,'$.key') AND json_extract(stage.value,'$.role')='integrate' ORDER BY u.updated DESC LIMIT 1)`
		args = append(args, n.ItemID)
	}
	rows, e := a.query(sql+" ORDER BY at DESC,source,entry LIMIT 65", args...)
	if e != nil {
		return nil, e
	}
	if len(rows) > 64 {
		return nil, errors.New("该回合有多个成果，请选择准确版本")
	}
	out := []map[string]any{}
	seen := map[string]bool{}
	hasFile := false
	for _, r := range rows {
		if r["kind"] != "reply" {
			hasFile = true
		}
	}
	for _, r := range rows {
		if hasFile && r["kind"] == "reply" {
			continue
		}
		v := materialRef(r)
		if v.Kind == "reply" {
			raw, e := a.projectReply(p.ProjectID, v.Source, 8<<20)
			if e != nil {
				return nil, e
			}
			v.SHA256 = fmt.Sprintf("%x", sha256.Sum256(raw))
		}
		name := strings.ToLower(filepath.Base(str(r["name"])))
		if seen[name] {
			return nil, errors.New("同名成果含多个来源版本，请明确选定交付版")
		}
		seen[name] = true
		input, e := a.coordOutput(p.ProjectID, str(root[0]["root"]), n, v)
		if e != nil {
			return nil, e
		}
		out = append(out, input)
	}
	return out, nil
}

func (a *App) coordStopRun(p *coordPlan, n *coordNode) (bool, error) {
	kind := "task.stop"
	var body map[string]any
	if n.Mode != "independent" && n.ItemID != "" {
		rows, e := a.query(`SELECT json_extract(data,'$.revision') AS revision,json_extract(data,'$.state') AS state,json_extract(data,'$.pending.task_id') AS task_id,json_extract(data,'$.pending.attempt_id') AS attempt_id FROM collaboration WHERE kind='work_cooperation_conversation' AND json_extract(data,'$.item_id')=?`, n.ItemID)
		if e != nil || len(rows) != 1 {
			return false, e
		}
		if rows[0]["state"] == "RUNNING" {
			kind = "work-item.cooperation-intervene"
			body = map[string]any{"id": n.ItemID, "revision": rows[0]["revision"], "action": "interrupt", "note": "用户停止此项目节点"}
		} else {
			body = map[string]any{"task_id": rows[0]["task_id"], "attempt_id": rows[0]["attempt_id"]}
		}
	} else {
		body = map[string]any{"task_id": n.TaskID, "attempt_id": n.AttemptID}
	}
	if kind == "task.stop" {
		rows, e := a.query("SELECT owner FROM attempts WHERE id=? AND task_id=?", body["attempt_id"], body["task_id"])
		if e != nil || len(rows) != 1 {
			return false, e
		}
		body["owner"] = rows[0]["owner"]
	}
	id := taskPartnerCommandID("coord-stop", p.ID, str(n.Dispatch["command_id"]))
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	status, result, e := a.legacyRequest(ctx, "POST", "/api/v1/command", map[string]any{"id": id, "kind": kind, "payload": body})
	return true, a.coordChange(p, n, func(x *coordNode) {
		x.Dispatch["stop_sent"] = id
		x.State = "STOP_REQUESTED"
		x.Reason = "已请求停止，等待原成员状态"
		if e != nil || status != 200 {
			x.Reason = "停止回执待核，请在原任务核对"
			if r, ok := result.(map[string]any); ok && str(r["error"]) != "" {
				x.Reason = str(r["error"])
			}
		}
	})
}
