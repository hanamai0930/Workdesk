package app

import (
	"encoding/json"
	"fmt"
	"strings"
)

type coordVerdict struct {
	NodeID  string `json:"node_id"`
	SHA256  string `json:"sha256"`
	Outcome string `json:"outcome"`
	Note    string `json:"note"`
}

func coordReviewPrompt(n *coordNode, inputs []map[string]any) string {
	if n.Preset["review_dependencies"] != true || len(n.Depends) == 0 {
		return ""
	}
	subjects := make([]map[string]any, 0, len(inputs))
	for _, in := range inputs {
		for _, d := range n.Depends {
			if d == str(in["node_id"]) {
				subjects = append(subjects, map[string]any{"node_id": d, "version": in["version"], "file": in["file"]})
				break
			}
		}
	}
	raw, _ := json.Marshal(subjects)
	return "\n独立核对以下每一版实际材料，按节点目标检查。仅回复一个 JSON 对象。checks 中每条含 node_id、sha256、outcome（pass 或 revise）和 note（实际核查依据或具体缺陷）。每个列出的版本应有一条结论。\n" + string(raw)
}

// Called in the transaction that registers a completed independent review.
// Unsupported prose stays available as the reviewer's own result for human
// interpretation. No model response can approve the final project delivery.
func (a *App) coordApplyReviewReport(plan *coordPlan, n *coordNode) {
	if n.Preset["review_dependencies"] != true || len(n.Outputs) != 1 || len(n.Depends) == 0 {
		return
	}
	proof := n.Outputs[0]
	ref, e := coordReadVersion(proof["version"])
	if e != nil || ref.Kind != "reply" {
		n.Reason = "请核对原检查成果并登记结论"
		return
	}
	body, e := a.projectReply(plan.ProjectID, ref.Source, 256<<10)
	if e != nil {
		n.Reason = "原检查回复待核"
		return
	}
	original := strings.TrimSpace(string(body))
	if strings.HasPrefix(original, "\x60\x60\x60") {
		lines := strings.Split(original, "\n")
		if len(lines) > 2 && strings.TrimSpace(lines[len(lines)-1]) == "\x60\x60\x60" {
			original = strings.Join(lines[1:len(lines)-1], "\n")
		}
	}
	roots, e := a.query("SELECT root FROM projects WHERE id=?", plan.ProjectID)
	if e != nil || len(roots) != 1 {
		n.Reason = "原项目位置待核"
		return
	}
	root := str(roots[0]["root"])
	var result struct {
		Checks []coordVerdict `json:"checks"`
	}
	if json.Unmarshal([]byte(original), &result) != nil || len(result.Checks) == 0 || len(result.Checks) > 128 {
		n.Reason = "检查者已返回原文，请在任务中登记具体版本的结论"
		return
	}
	type review struct {
		target *coordNode
		record map[string]any
	}
	var records []review
	var redo []string
	seenRedo := map[string]bool{}
	seen := map[string]bool{}
	expected := map[string]projectVersion{}
	for _, dep := range n.Depends {
		target := plan.node(dep)
		if target == nil || target.State != "DONE" {
			return
		}
		for _, out := range target.Outputs {
			v, err := coordReadVersion(out["version"])
			if err != nil {
				return
			}
			key := dep + "/" + v.SHA256
			// Identical bytes from two different source entries need an explicit choice.
			if _, dup := expected[key]; dup {
				n.Reason = "同一节点有同摘要的多个来源，请逐件登记检查"
				return
			}
			expected[key] = v
		}
	}
	for _, check := range result.Checks {
		key := check.NodeID + "/" + check.SHA256
		v, ok := expected[key]
		target := plan.node(check.NodeID)
		if !ok || target == nil || seen[key] || !coordContainsVersion(coordRows(n.Dispatch["inputs"]), v) ||
			strings.TrimSpace(check.Note) == "" || len([]rune(check.Note)) > 4000 || check.Outcome != "pass" && check.Outcome != "revise" {
			n.Reason = "原检查结论与实际接收版本不一致，请核对"
			return
		}
		original, e := a.coordOutput(plan.ProjectID, root, target, v)
		if e != nil || original["task_id"] == proof["task_id"] || original["run_id"] == proof["run_id"] ||
			str(original["session_id"]) != "" && original["session_id"] == proof["session_id"] {
			n.Reason = "独立检查来源待核"
			return
		}
		seen[key] = true
		record := map[string]any{"id": taskPartnerCommandID("coord-review", str(proof["run_id"]), key), "node_id": n.ID, "subject_node_id": target.ID,
			"versions": []projectVersion{v}, "outcome": check.Outcome, "note": check.Note, "source": proof, "recorded_by": "native_reviewer", "criteria": target.Criteria, "at": now()}
		records = append(records, review{target, record})
		if check.Outcome == "revise" && !seenRedo[check.NodeID] {
			redo = append(redo, check.NodeID)
			seenRedo[check.NodeID] = true
		}
	}
	if len(seen) != len(expected) {
		n.Reason = "原检查未覆盖所有输入版本，请核对"
		return
	}
	if len(redo) > 0 {
		var notes []string
		for _, r := range records {
			if r.record["outcome"] == "revise" {
				notes = append(notes, r.target.Title+"："+str(r.record["note"]))
			}
		}
		resume := plan.State == "ACTIVE" && plan.Participation == "least"
		limit := number(n.Preset["auto_rework_limit"])
		used := int64(0)
		for _, d := range plan.Decisions {
			if d["kind"] == "review.rework" && d["reviewer"] == n.ID {
				used++
			}
		}
		if e := coordReopenNodes(plan, redo, ID(), strings.Join(notes, "\n")); e != nil {
			n.Reason = e.Error()
			return
		}
		plan.Decisions = append(plan.Decisions, map[string]any{"kind": "review.rework", "reviewer": n.ID, "actor": "native_reviewer", "source_run": proof["run_id"], "nodes": redo, "at": now()})
		if resume && limit >= 1 && limit <= 2 && used < limit {
			plan.State = "ACTIVE"
		}
	}
	for _, r := range records {
		r.target.Reviews = append(r.target.Reviews, r.record)
	}
	if len(redo) == 0 {
		n.Reason = fmt.Sprintf("已按原生回复登记 %d 项版本检查", len(records))
	}
}
