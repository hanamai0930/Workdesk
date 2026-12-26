package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"workdesk/core/internal/storage"
)

type coordPlanner struct {
	ID      string         `json:"id"`
	Command string         `json:"command"`
	Project string         `json:"project"`
	Send    map[string]any `json:"send"`
	Error   string         `json:"error,omitempty"`
	Failed  bool           `json:"failed,omitempty"`
}

func (a *App) coordPreparePlanner(s *storage.Session, id string, p map[string]any) (map[string]any, error) {
	goal, criteria, scope := str(p["goal"]), str(p["criteria"]), str(p["scope"])
	if p["confirm"] != true || !coordText(goal, 32000) || len(criteria) > 8000 || len(scope) > 32000 {
		return nil, errors.New("请确认由所选工作端规划的目标")
	}
	project := str(p["project_id"])
	prev, e := coordReadPlanner(s, project)
	if e != nil {
		return nil, e
	}
	if prev != nil {
		switch str(prev["state"]) {
		case "READY", "INVALID", "FAILED", "FAILED_NO_SEND", "STOPPED_RUNTIME", "CANCELLED", "REJECTED":
		default:
			return nil, errors.New("上一项规划仍在途或回执待核，请先查看原任务")
		}
	}
	provider, model, connection := str(p["provider"]), str(p["model"]), str(p["connection_id"])
	revision, e := budgetInteger(p["connection_revision"])
	if e != nil || revision == nil || *revision < 1 || provider == "" || model == "" || connection == "" {
		return nil, errors.New("请选择项目规划使用的实际伙伴、型号与连接修订")
	}
	// The bridge rechecks the frozen identity when it creates the native task.
	cmd := taskPartnerCommandID("coord-plan", project, id)
	prompt := "作为项目统筹，按用户目标提出近期可执行任务和远期里程碑。只规划和回复，不执行项目、不修改文件。回复单个 JSON 对象，格式为 {\"nodes\":[{\"id\":\"sources\",\"title\":\"任务名\",\"goal\":\"具体目标\",\"criteria\":\"可验证完成条件\",\"milestone\":\"里程碑名\",\"mode\":\"independent\",\"depends\":[],\"role\":\"推荐分工与理由\"}]}。每项 id 使用不同 ASCII 英文标识，depends 引用前置 id，mode 可选 independent、fixed、leader、host_experts；简单任务优先单人。成员身份、预算和权限由用户按实际连接选择。\n项目目标：" + goal + "\n范围及约束：" + scope + "\n交付与完成要求：" + criteria
	plan, err := readCoordPlan(s, project)
	if err != nil {
		return nil, err
	}
	if plan != nil {
		milestones := []map[string]any{}
		for _, n := range plan.Nodes {
			milestones = append(milestones, map[string]any{"id": n.ID, "title": n.Title, "milestone": n.Milestone, "state": n.State})
		}
		decisions := []map[string]any{}
		for _, d := range plan.Decisions {
			if d["kind"] == "coordination.decision" {
				decisions = append(decisions, coordSelectFields(d, "key", "value", "note"))
			}
		}
		history, _ := json.Marshal(map[string]any{"revision": plan.Revision, "participation": plan.Participation, "tasks": milestones, "decisions": decisions})
		prompt += "\n沿用已经确认的项目决定和原任务状态。只建议后续安排。\n" + string(history)
	}
	if utf8.RuneCountInString(prompt) > 16000 {
		return nil, errors.New("项目目标与前置记录超过单回合规划范围，请缩小近期任务或单独安排后续里程碑")
	}
	v := coordPlanner{ID: id, Command: cmd, Project: project, Send: map[string]any{"project_id": project, "goal": prompt, "provider": provider, "model": model, "connection_id": connection, "connection_revision": fmt.Sprint(*revision), "effort": "default", "tier": "standard", "access": "workspace", "plan_only": true, "files": []string{}, "attachments": []any{}}}
	if err := putBudgetRow(s, "coord_planner/1/"+project, v); err != nil {
		return nil, err
	}
	if err := putBudgetRow(s, "coord_planner_request/1/"+id, v); err != nil {
		return nil, err
	}
	return map[string]any{"project_id": project, "planner_id": id, "child_command": cmd, "state": "PREPARED"}, nil
}

// Only the request that durably created this intent crosses the legacy bridge.
// The original child command receipt remains queryable after a lost response.
func (a *App) sendCoordPlanner(id, project string) {
	var v coordPlanner
	s, e := a.DB.OpenSession(false)
	if e != nil {
		return
	}
	found, e := budgetRow(s, "coord_planner_request/1/"+id, &v)
	s.Rollback()
	if !found || e != nil || v.Project != project {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	status, result, e := a.legacyRequest(ctx, "POST", "/api/v1/command", map[string]any{"id": v.Command, "kind": "independent.send", "payload": v.Send})
	if e == nil && status == 200 {
		return
	}
	if e != nil {
		v.Error = "规划命令响应待核，请查原命令：" + v.Command
	} else {
		resultMap, _ := result.(map[string]any)
		v.Failed = status >= 400 && status < 500 && resultMap["explicit_rejection"] == true
		v.Error = "规划命令未确认"
		if m, ok := result.(map[string]any); ok && str(m["error"]) != "" {
			v.Error = str(m["error"])
		}
	}
	_ = a.write(func(s *storage.Session) error {
		var cur coordPlanner
		ok, err := budgetRow(s, "coord_planner/1/"+project, &cur)
		if err != nil || !ok || cur.ID != id {
			return err
		}
		return putBudgetRow(s, "coord_planner/1/"+project, v)
	})
}
func coordReadPlanner(s *storage.Session, project string) (map[string]any, error) {
	var v coordPlanner
	found, e := budgetRow(s, "coord_planner/1/"+project, &v)
	if e != nil || !found {
		return nil, e
	}
	out := map[string]any{"id": v.ID, "command_id": v.Command, "state": "AWAITING_RECEIPT", "error": v.Error}
	r, e := s.Execute(`SELECT json_extract(c.receipt,'$.task_id'),json_extract(c.receipt,'$.launch_attempt'),a.state,json_extract(a.result,'$.answer')
 FROM commands c JOIN tasks t ON t.id=json_extract(c.receipt,'$.task_id') AND t.project_id=?
 JOIN attempts a ON a.id=json_extract(c.receipt,'$.launch_attempt') AND a.task_id=t.id
 WHERE c.id=? AND c.kind='independent.send' AND json_extract(t.spec,'$.execution')='partner_native'`, []any{project, v.Command})
	if e != nil {
		return nil, e
	}
	if len(r.Rows) != 1 {
		if v.Failed {
			out["state"] = "REJECTED"
		}
		return out, nil
	}
	row := r.Rows[0]
	out["task_id"], out["attempt_id"], out["state"] = row[0], row[1], row[2]
	if row[2] != "COMPLETED" {
		return out, nil
	}
	answer := strings.TrimSpace(str(row[3]))
	var body struct {
		Nodes []coordDefinition `json:"nodes"`
	}
	if strings.HasPrefix(answer, "```") {
		lines := strings.Split(answer, "\n")
		if len(lines) > 2 && strings.TrimSpace(lines[len(lines)-1]) == "```" {
			answer = strings.Join(lines[1:len(lines)-1], "\n")
		}
	}
	if len(answer) > 1<<20 || json.Unmarshal([]byte(answer), &body) != nil {
		out["state"] = "INVALID"
		out["error"] = "规划答复没有可读取的任务列表，可查看原回复并手动修订。"
		return out, nil
	}
	// Official responses may suggest work, but never supply grants, credentials,
	// file selections, callbacks or prefilled execution presets.
	nodes := make([]coordNode, 0, len(body.Nodes))
	for _, d := range body.Nodes {
		nodes = append(nodes, coordNode{coordDefinition: coordDefinition{ID: d.ID, Title: d.Title, Goal: d.Goal, Criteria: d.Criteria, Milestone: d.Milestone, Mode: d.Mode, Depends: d.Depends, Role: d.Role}})
	}
	if e = validateCoordNodes(nodes); e != nil {
		out["state"] = "INVALID"
		out["error"] = e.Error()
		return out, nil
	}
	out["state"] = "READY"
	out["suggestions"] = nodes
	return out, nil
}
