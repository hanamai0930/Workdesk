package app

import (
	"errors"
	"fmt"
	"strings"

	"workdesk/core/internal/storage"
)

func coordNodeIDs(raw any) ([]string, error) {
	var ids []string
	switch x := raw.(type) {
	case []any:
		for _, v := range x {
			ids = append(ids, str(v))
		}
	case []string:
		ids = x
	default:
		return nil, errors.New("请选择交付节点")
	}
	if len(ids) == 0 {
		return nil, errors.New("请选择交付节点")
	}
	seen := map[string]bool{}
	for _, id := range ids {
		if id == "" || seen[id] {
			return nil, errors.New("交付节点为空或重复")
		}
		seen[id] = true
	}
	return ids, nil
}

func (a *App) coordDeliveryCommand(s *storage.Session, id, kind string, p map[string]any, plan *coordPlan) (map[string]any, error) {
	roots, e := s.Execute("SELECT root FROM projects WHERE id=?", []any{plan.ProjectID})
	if e != nil {
		return nil, e
	}
	if len(roots.Rows) != 1 {
		return nil, errors.New("项目位置不存在")
	}
	root := str(roots.Rows[0][0])
	note := strings.TrimSpace(str(p["note"]))
	if len([]rune(note)) > 4000 {
		return nil, errors.New("意见超过 4000 字")
	}
	if kind == "coordination.decide" {
		return a.coordDecideManifest(plan, root, id, p, note)
	}
	if plan.State != "ACTIVE" && plan.State != "PAUSED" {
		return nil, errors.New("请在已启动的项目计划中处理成果")
	}
	if kind == "coordination.deliver" {
		return a.coordMakeManifest(plan, root, id, p, note)
	}
	n := plan.node(str(p["node_id"]))
	if n == nil {
		return nil, errors.New("所选项目节点不存在")
	}
	versions, e := coordVersionList(p["versions"])
	if e != nil {
		return nil, e
	}
	switch kind {
	case "coordination.handoff":
		if n.State == "DONE" && len(n.Outputs) > 0 {
			if len(n.Outputs) != len(versions) {
				return nil, errors.New("已有冻结交接，需要另开修订")
			}
			for _, v := range versions {
				if !coordContainsVersion(n.Outputs, v) {
					return nil, errors.New("已有冻结交接，需要另开修订")
				}
			}
		} else if n.State != "AWAITING_HANDOFF" && n.State != "RUNNING" && n.State != "DONE" {
			return nil, errors.New("等待本节点原工作完成，再登记成果")
		}
		if n.Mode != "independent" && n.ItemID != "" && n.State == "RUNNING" {
			return nil, errors.New("合作事项仍在推进，请等待原事项完成")
		}
		outputs := make([]map[string]any, 0, len(versions))
		for _, v := range versions {
			output, e := a.coordOutput(plan.ProjectID, root, n, v)
			if e != nil {
				return nil, e
			}
			outputs = append(outputs, output)
		}
		n.Outputs, n.State, n.Reason = outputs, "DONE", ""
		return map[string]any{"node_id": n.ID, "versions": versions, "state": n.State}, nil
	case "coordination.review":
		return a.coordReview(plan, root, id, n, versions, p, note)
	}
	return nil, errors.New("未知交付操作")
}

func (a *App) coordReview(plan *coordPlan, root, id string, n *coordNode, versions []projectVersion, p map[string]any, note string) (map[string]any, error) {
	target := plan.node(str(p["subject_node_id"]))
	if target == nil || target.ID == n.ID || target.State != "DONE" || n.State != "DONE" || len(n.Outputs) == 0 {
		return nil, errors.New("请先取得产出和独立检查任务各自的交接结果")
	}
	direct := false
	for _, dep := range n.Depends {
		if dep == target.ID {
			direct = true
		}
	}
	if !direct {
		return nil, errors.New("检查节点须直接接收待核成果")
	}
	inputs := coordRows(n.Dispatch["inputs"])
	// A reviewer must have received these exact bytes and returned its own
	// result. A different title or role on the same run is insufficient.
	proof := n.Outputs[0]
	proofVersion, e := coordReadVersion(proof["version"])
	if e != nil {
		return nil, e
	}
	actual, e := a.coordOutput(plan.ProjectID, root, n, proofVersion)
	if e != nil {
		return nil, e
	}
	for _, v := range versions {
		if !coordContainsVersion(target.Outputs, v) || !coordContainsVersion(inputs, v) {
			return nil, errors.New("该版本不在检查者实际收到的清单中")
		}
		source, e := a.coordOutput(plan.ProjectID, root, target, v)
		if e != nil {
			return nil, e
		}
		if source["task_id"] == actual["task_id"] || source["run_id"] == actual["run_id"] || str(source["session_id"]) != "" && source["session_id"] == actual["session_id"] {
			return nil, errors.New("检查证据须来自另一成员任务和会话")
		}
	}
	outcome := str(p["outcome"])
	if note == "" || outcome != "pass" && outcome != "revise" {
		return nil, errors.New("请选择检查结论并填写原检查结果的依据")
	}
	record := map[string]any{"id": id, "node_id": n.ID, "subject_node_id": target.ID, "versions": versions, "outcome": outcome, "note": note,
		"source": actual, "recorded_by": "Human", "criteria": target.Criteria, "at": now()}
	if outcome == "revise" {
		if err := coordReopenNodes(plan, []string{target.ID}, id, note); err != nil {
			return nil, err
		}
	}
	target.Reviews = append(target.Reviews, record)
	return record, nil
}

// Only dependent work is reopened. A live or unknown execution retains its
// ownership until its original receipt has been reconciled.
func coordReopenNodes(plan *coordPlan, roots []string, id, note string) error {
	affected := map[string]bool{}
	for _, key := range roots {
		if plan.node(key) == nil {
			return errors.New("返工目标不存在")
		}
		affected[key] = true
	}
	for changed := true; changed; {
		changed = false
		for _, n := range plan.Nodes {
			if affected[n.ID] || n.State == "SKIPPED" {
				continue
			}
			for _, dep := range n.Depends {
				if affected[dep] {
					affected[n.ID] = true
					changed = true
					break
				}
			}
		}
	}
	for i := range plan.Nodes {
		n := &plan.Nodes[i]
		if !affected[n.ID] {
			continue
		}
		switch n.State {
		case "DONE", "AWAITING_HANDOFF", "PENDING", "SKIPPED":
		default:
			return fmt.Errorf("先核对节点 %s 的在途运行，再退回该范围", n.Title)
		}
	}
	for i := range plan.Nodes {
		n := &plan.Nodes[i]
		if !affected[n.ID] {
			continue
		}
		lineage := map[string]any{"note": note, "decision_id": id, "prior_task_id": n.TaskID, "prior_item_id": n.ItemID, "prior_attempt_id": n.AttemptID, "prior_outputs": n.Outputs}
		n.Dispatch = map[string]any{"generation": plan.Revision + 1, "rework": lineage}
		n.State, n.Reason, n.TaskID, n.AttemptID, n.ItemID = "PENDING", note, "", "", ""
		n.Outputs = nil
		n.Reviews = nil
	}
	// Resumption rechecks the original grants and remaining budget.
	plan.State = "PAUSED"
	return nil
}

func coordPassingReview(n *coordNode, v projectVersion) map[string]any {
	for i := len(n.Reviews) - 1; i >= 0; i-- {
		r := n.Reviews[i]
		list, e := coordVersionList(r["versions"])
		if e != nil {
			continue
		}
		for _, selected := range list {
			if selected == v {
				if r["outcome"] == "pass" {
					return r
				}
				return nil
			}
		}
	}
	return nil
}

// A later rework of a sibling can give the reviewer a new attempt. An
// unaffected version retains its original independently verifiable evidence.
func (a *App) coordReviewEvidence(plan *coordPlan, root string, review map[string]any) (projectVersion, error) {
	source, _ := review["source"].(map[string]any)
	v, e := coordReadVersion(source["version"])
	if e != nil {
		return v, e
	}
	key := str(review["node_id"])
	if plan.node(key) == nil || source["node_id"] != key {
		return v, errors.New("原独立检查节点不存在")
	}
	origin := coordNode{coordDefinition: coordDefinition{ID: key}, TaskID: str(source["task_id"]), AttemptID: str(source["attempt_id"]), ItemID: str(source["item_id"])}
	got, e := a.coordOutput(plan.ProjectID, root, &origin, v)
	if e != nil {
		return v, e
	}
	if got["run_id"] != source["run_id"] {
		return v, errors.New("独立检查运行已改变")
	}
	return v, nil
}

func (a *App) coordMakeManifest(plan *coordPlan, root, id string, p map[string]any, note string) (map[string]any, error) {
	ids, e := coordNodeIDs(p["node_ids"])
	if e != nil {
		return nil, e
	}
	for _, n := range plan.Nodes {
		if n.State != "DONE" && n.State != "SKIPPED" {
			return nil, fmt.Errorf("节点 %s 尚未完成", n.Title)
		}
	}
	var entries []map[string]any
	var report strings.Builder
	fmt.Fprintf(&report, "# 项目交付说明\n\n%s\n\n验收条件：%s\n\n", plan.Goal, plan.Criteria)
	seen := map[projectVersion]bool{}
	for _, key := range ids {
		n := plan.node(key)
		if n == nil || n.State != "DONE" || len(n.Outputs) == 0 {
			return nil, errors.New("所选节点没有冻结的成果")
		}
		for _, output := range n.Outputs {
			v, e := coordReadVersion(output["version"])
			if e != nil {
				return nil, e
			}
			if seen[v] {
				return nil, errors.New("多个交付项重复指向同一版本")
			}
			seen[v] = true
			checked := coordPassingReview(n, v)
			if checked == nil {
				return nil, fmt.Errorf("节点 %s 的成果还没有该版本的独立检查", n.Title)
			}
			reviewer := plan.node(str(checked["node_id"]))
			pv, e := a.coordReviewEvidence(plan, root, checked)
			if e != nil {
				return nil, e
			}
			entry, e := a.coordOutput(plan.ProjectID, root, n, v)
			if e != nil {
				return nil, e
			}
			entry["review_id"], entry["reviewer_node_id"], entry["review_version"], entry["criteria"] = checked["id"], reviewer.ID, pv, n.Criteria
			entries = append(entries, entry)
			fmt.Fprintf(&report, "- %s · %s\n  - 成果摘要：%s\n  - 独立检查：%s。%s\n", n.Title, str(entry["name"]), v.SHA256, reviewer.Title, str(checked["note"]))
		}
	}
	if note != "" {
		fmt.Fprintf(&report, "\n使用与交付说明：%s\n", note)
	}
	manifest := map[string]any{"manifest_id": id, "plan_revision": plan.Revision, "project_id": plan.ProjectID, "criteria": plan.Criteria,
		"goal": plan.Goal, "entries": entries, "node_ids": ids, "note": note, "report_markdown": report.String(), "state": "PENDING", "at": now()}
	manifest["sha256"] = coordDigest(manifest)
	plan.Delivery, plan.State = manifest, "DELIVERED"
	return map[string]any{"manifest_id": id, "sha256": manifest["sha256"], "state": plan.State}, nil
}

func (a *App) coordDecideManifest(plan *coordPlan, root, id string, p map[string]any, note string) (map[string]any, error) {
	m := plan.Delivery
	if plan.State != "DELIVERED" || str(m["manifest_id"]) == "" || p["manifest_id"] != m["manifest_id"] || m["state"] != "PENDING" {
		return nil, errors.New("待验收清单已改变，请重新查看")
	}
	switch str(p["decision"]) {
	case "accept":
		for _, entry := range coordRows(m["entries"]) {
			v, e := coordReadVersion(entry["version"])
			if e != nil {
				return nil, e
			}
			n := plan.node(str(entry["node_id"]))
			if n == nil {
				return nil, errors.New("找不到交付节点")
			}
			if _, e = a.coordOutput(plan.ProjectID, root, n, v); e != nil {
				return nil, e
			}
			review := coordPassingReview(n, v)
			if review == nil || review["id"] != entry["review_id"] {
				return nil, errors.New("交付清单的检查证据已改变")
			}
			if _, e = a.coordReviewEvidence(plan, root, review); e != nil {
				return nil, e
			}
		}
		plan.State = "ACCEPTED"
		m["state"] = "ACCEPTED"
	case "return":
		if note == "" {
			return nil, errors.New("请说明退回原因")
		}
		keys, e := coordNodeIDs(p["node_ids"])
		if e != nil {
			return nil, e
		}
		allowed, e := coordNodeIDs(m["node_ids"])
		if e != nil {
			return nil, e
		}
		scope := map[string]bool{}
		for _, key := range allowed {
			scope[key] = true
		}
		for _, key := range keys {
			if !scope[key] {
				return nil, errors.New("只能退回清单中的成果节点")
			}
		}
		if e = coordReopenNodes(plan, keys, id, note); e != nil {
			return nil, e
		}
		m["state"], m["returned_nodes"] = "RETURNED", keys
	default:
		return nil, errors.New("请选择接受或退回")
	}
	m["decision"] = map[string]any{"id": id, "value": p["decision"], "note": note, "actor": "Human", "at": now(), "manifest_sha256": m["sha256"]}
	return map[string]any{"manifest_id": m["manifest_id"], "state": plan.State, "decision": m["decision"]}, nil
}
