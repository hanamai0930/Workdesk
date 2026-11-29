package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"path"
	"reflect"
	"regexp"
	"strings"

	"workdesk/core/internal/storage"
)

type coordPlan struct {
	ID            string           `json:"id"`
	ProjectID     string           `json:"project_id"`
	Goal          string           `json:"goal"`
	Criteria      string           `json:"criteria"`
	Scope         string           `json:"scope"`
	Participation string           `json:"participation"`
	State         string           `json:"state"`
	Revision      int64            `json:"revision"`
	Updated       float64          `json:"updated"`
	Nodes         []coordNode      `json:"nodes"`
	Decisions     []map[string]any `json:"decisions"`
	Delivery      map[string]any   `json:"delivery,omitempty"`
	Gates         map[string]bool  `json:"gates"`
	PlannerID     string           `json:"planner_id,omitempty"`
}
type coordDefinition struct {
	ID             string           `json:"id"`
	Title          string           `json:"title"`
	Goal           string           `json:"goal"`
	Criteria       string           `json:"criteria"`
	Milestone      string           `json:"milestone"`
	Mode           string           `json:"mode"`
	Role           string           `json:"role,omitempty"`
	ReviewPoint    string           `json:"review_point,omitempty"`
	Recommendation string           `json:"recommendation,omitempty"`
	Depends        []string         `json:"depends"`
	WritePaths     []string         `json:"write_paths,omitempty"`
	Condition      *coordCondition  `json:"condition,omitempty"`
	Preset         map[string]any   `json:"preset"`
	Inputs         []map[string]any `json:"inputs,omitempty"`
}
type coordCondition struct {
	Key   string `json:"key"`
	Value string `json:"value"`
}
type coordNode struct {
	coordDefinition
	State     string           `json:"state"`
	TaskID    string           `json:"task_id,omitempty"`
	AttemptID string           `json:"attempt_id,omitempty"`
	ItemID    string           `json:"item_id,omitempty"`
	Reason    string           `json:"reason,omitempty"`
	Outputs   []map[string]any `json:"outputs,omitempty"`
	Reviews   []map[string]any `json:"reviews,omitempty"`
	Dispatch  map[string]any   `json:"dispatch,omitempty"`
}

func (p *coordPlan) node(id string) *coordNode {
	for i := range p.Nodes {
		if p.Nodes[i].ID == id {
			return &p.Nodes[i]
		}
	}
	return nil
}
func readCoordPlan(s *storage.Session, project string) (*coordPlan, error) {
	var v coordPlan
	ok, err := budgetRow(s, "coordination/1/"+project, &v)
	if !ok || err != nil {
		return nil, err
	}
	return &v, nil
}
func saveCoordPlan(s *storage.Session, p *coordPlan) error {
	p.Revision++
	p.Updated = now()
	if err := putBudgetRow(s, fmt.Sprintf("coordination_history/1/%s/%012d", p.ProjectID, p.Revision), p); err != nil {
		return err
	}
	return putBudgetRow(s, "coordination/1/"+p.ProjectID, p)
}
func checkCoordProject(s *storage.Session, project string) error {
	row, e := s.Execute("SELECT 1 FROM projects WHERE id=?", []any{project})
	if e != nil {
		return e
	}
	if len(row.Rows) != 1 {
		return errors.New("请选择存在的项目")
	}
	return nil
}
func (a *App) coordinationView(project string, history string) (any, error) {
	s, e := a.DB.OpenSession(false)
	if e != nil {
		return nil, e
	}
	defer s.Rollback()
	if e = checkCoordProject(s, project); e != nil {
		return nil, e
	}
	plan, e := readCoordPlan(s, project)
	if e != nil {
		return nil, e
	}
	if history != "" {
		ver, e := budgetInteger(history)
		if e != nil || ver == nil || *ver < 1 {
			return nil, errors.New("项目计划修订号无效")
		}
		var old coordPlan
		found, e := budgetRow(s, fmt.Sprintf("coordination_history/1/%s/%012d", project, *ver), &old)
		if e != nil {
			return nil, e
		}
		if !found {
			return nil, errors.New("找不到该计划修订")
		}
		return map[string]any{"plan": old, "historical": true}, nil
	}
	if plan != nil {
		for i := range plan.Nodes {
			n := &plan.Nodes[i]
			if n.State == "PENDING" {
				if err := coordReady(plan, n); err != nil && n.Reason == "" {
					n.Reason = err.Error()
				}
			}
		}
	}
	planner, e := coordReadPlanner(s, project)
	if e != nil {
		return nil, e
	}
	return map[string]any{"plan": plan, "planner": planner}, nil
}

var coordID = regexp.MustCompile(`^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,95}$`)

func coordText(v string, limit int) bool { return strings.TrimSpace(v) != "" && len(v) <= limit }
func validCoordMode(m string) bool {
	return m == "independent" || m == "fixed" || m == "leader" || m == "host_experts"
}
func validateCoordNodes(nodes []coordNode) error {
	if len(nodes) == 0 || len(nodes) > 128 {
		return errors.New("计划需要 1 至 128 项任务")
	}
	graph := map[string][]string{}
	for i := range nodes {
		n := &nodes[i]
		if _, dup := graph[n.ID]; dup || !coordID.MatchString(n.ID) {
			return fmt.Errorf("节点标识重复或无效：%s", n.ID)
		}
		if n.Preset["parallel_readonly"] == true && (!coordReadNode(n) || n.Preset["access"] == "auto" || n.Preset["access"] == "full" || coordHasDeclaredFiles(n.Preset["deliverable_files"])) {
			return fmt.Errorf("%s 的并行只读执行需要独立 Codex、准确连接且不声明文件写入", n.ID)
		}
		if !coordText(n.Title, 1024) || !coordText(n.Goal, 32000) || !coordText(n.Criteria, 8000) || !coordText(n.Milestone, 512) || !validCoordMode(n.Mode) {
			return fmt.Errorf("请补齐 %s 的名称、目标、验收条件、阶段和工作方式", n.ID)
		}
		if n.Condition != nil && (!coordText(n.Condition.Key, 256) || !coordText(n.Condition.Value, 1024)) {
			return errors.New("条件分支需要明确的决策键和值")
		}
		if n.ReviewPoint != "" && ((n.ReviewPoint != "choice" && n.ReviewPoint != "required") || !coordText(n.Recommendation, 8000)) {
			return fmt.Errorf("节点 %s 须说明取舍及推荐方案", n.ID)
		}
		for j, name := range n.WritePaths {
			clean := path.Clean(strings.ReplaceAll(name, "\\", "/"))
			if clean == "." || strings.HasPrefix(clean, "/") || strings.Contains(clean, ":") || clean == ".." || strings.HasPrefix(clean, "../") || !coordText(name, 1024) {
				return fmt.Errorf("节点 %s 的写入范围须为项目内的相对路径", n.ID)
			}
			n.WritePaths[j] = clean
		}
		graph[n.ID] = n.Depends
	}
	seen := map[string]uint8{}
	var visit func(string) error
	visit = func(k string) error {
		if seen[k] == 1 {
			return fmt.Errorf("任务依赖成环：%s", k)
		}
		if seen[k] == 2 {
			return nil
		}
		deps, ok := graph[k]
		if !ok {
			return fmt.Errorf("依赖的节点不存在：%s", k)
		}
		seen[k] = 1
		used := map[string]bool{}
		for _, d := range deps {
			if used[d] {
				return fmt.Errorf("重复依赖：%s", d)
			}
			used[d] = true
			if e := visit(d); e != nil {
				return e
			}
		}
		seen[k] = 2
		return nil
	}
	for _, n := range nodes {
		if e := visit(n.ID); e != nil {
			return e
		}
	}
	return nil
}
func coordActiveNode(n *coordNode) bool {
	switch n.State {
	case "DISPATCHING", "RUNNING", "UNKNOWN", "STOP_REQUESTED", "RECONCILE":
		return true
	}
	return false
}
func coordDecisionValue(p *coordPlan, k string) (string, bool) {
	for i := len(p.Decisions) - 1; i >= 0; i-- {
		d := p.Decisions[i]
		if d["kind"] == "coordination.decision" && d["key"] == k {
			return str(d["value"]), true
		}
	}
	return "", false
}
func coordReady(p *coordPlan, n *coordNode) error {
	if p.State != "ACTIVE" {
		return errors.New("等待项目启动或恢复")
	}
	if n.State != "PENDING" {
		return errors.New("节点已领取或已结束")
	}
	if n.Condition != nil {
		v, ok := coordDecisionValue(p, n.Condition.Key)
		if !ok || v != n.Condition.Value {
			return fmt.Errorf("等待条件 %s = %s", n.Condition.Key, n.Condition.Value)
		}
	}
	for _, d := range n.Depends {
		dep := p.node(d)
		if dep == nil || dep.State != "DONE" {
			return fmt.Errorf("等待前置节点 %s 交接指定成果", d)
		}
	}
	if p.Participation == "more" && !p.Gates[n.Milestone] {
		return fmt.Errorf("等待确认进入阶段 %s", n.Milestone)
	}
	if n.ReviewPoint == "required" || n.ReviewPoint == "choice" && p.Participation != "least" {
		allowed := false
		for i := len(p.Decisions) - 1; i >= 0; i-- {
			d := p.Decisions[i]
			if d["kind"] == "coordination.decision" && str(d["key"]) == "node:"+n.ID && d["definition"] == coordDigest(n.coordDefinition) {
				allowed = d["value"] == "approve"
				break
			}
		}
		if !allowed {
			return fmt.Errorf("需要决定：%s", n.Recommendation)
		}
	}
	for i := range p.Nodes {
		other := &p.Nodes[i]
		if other.ID == n.ID || !coordActiveNode(other) {
			continue
		}
		if coordReadNode(n) && coordReadNode(other) && other.State == "RUNNING" && other.Dispatch["source"] != "existing" && str(other.Preset["connection_id"]) != str(n.Preset["connection_id"]) {
			continue
		}
		// Official work endpoints act in the project workspace. Declared disjoint
		// paths alone do not enforce isolation; serialize potential writers.
		return fmt.Errorf("等待同一项目工作区的成员 %s 交还执行位置", other.Title)
	}
	return nil
}
func coordRecord(p *coordPlan, kind, id string, detail map[string]any) {
	entry := map[string]any{"kind": kind, "command_id": id, "at": now(), "based_on_revision": p.Revision, "actor": "Human"}
	for k, v := range detail {
		entry[k] = v
	}
	p.Decisions = append(p.Decisions, entry)
}
func coordDraft(id string, payload map[string]any, old *coordPlan) (*coordPlan, error) {
	if old != nil && old.State != "DRAFT" && old.State != "CONFIRMED" && old.State != "PAUSED" {
		return nil, errors.New("请先暂停项目，再修订后续计划")
	}
	p := coordPlan{ID: id, ProjectID: str(payload["project_id"]), Goal: str(payload["goal"]), Criteria: str(payload["criteria"]), Scope: str(payload["scope"]), Participation: str(payload["participation"]), State: "DRAFT", Gates: map[string]bool{}, Decisions: []map[string]any{}, PlannerID: str(payload["planner_id"])}
	if !coordText(p.Goal, 32000) || !coordText(p.Criteria, 8000) || len(p.Scope) > 32000 {
		return nil, errors.New("请填写项目目标及验收条件")
	}
	if p.Participation == "" {
		p.Participation = "necessary"
	}
	if p.Participation != "more" && p.Participation != "least" && p.Participation != "necessary" {
		return nil, errors.New("决策参与度无效")
	}
	raw, e := json.Marshal(payload["nodes"])
	if e != nil || len(raw) > 2<<20 {
		return nil, errors.New("项目节点配置过大或不可读")
	}
	var defs []coordDefinition
	if e = json.Unmarshal(raw, &defs); e != nil {
		return nil, e
	}
	for _, d := range defs {
		p.Nodes = append(p.Nodes, coordNode{coordDefinition: d, State: "PENDING"})
	}
	if e = validateCoordNodes(p.Nodes); e != nil {
		return nil, e
	}
	if old != nil {
		p.ID, p.Revision, p.Decisions = old.ID, old.Revision, old.Decisions
		if p.PlannerID == "" {
			p.PlannerID = old.PlannerID
		}
		for i := range old.Nodes {
			previous := &old.Nodes[i]
			if previous.Dispatch["rework"] != nil && previous.State == "PENDING" {
				n := p.node(previous.ID)
				if n == nil {
					return nil, fmt.Errorf("请保留待返工节点 %s 和受影响检查", previous.Title)
				}
				n.Dispatch, n.Reason = previous.Dispatch, previous.Reason
			}
			if previous.State == "PENDING" || previous.State == "SKIPPED" || previous.State == "BLOCKED" && previous.TaskID == "" && previous.ItemID == "" {
				continue
			}
			n := p.node(previous.ID)
			if n == nil || !reflect.DeepEqual(n.coordDefinition, previous.coordDefinition) {
				return nil, fmt.Errorf("已派工节点 %s 的原分工和材料须保留，只可调整后续节点", previous.Title)
			}
			*n = *previous
		}
		for i := range p.Nodes {
			n := &p.Nodes[i]
			if n.State == "PENDING" && n.Condition != nil {
				if v, ok := coordDecisionValue(&p, n.Condition.Key); ok && v != n.Condition.Value {
					n.State = "SKIPPED"
					n.Reason = "已有决定选择了其他分支"
				}
			}
		}
	}
	return &p, nil
}
func (a *App) coordinationCommand(s *storage.Session, id, kind string, payload map[string]any) (map[string]any, error) {
	project := str(payload["project_id"])
	if e := checkCoordProject(s, project); e != nil {
		return nil, e
	}
	p, e := readCoordPlan(s, project)
	if e != nil {
		return nil, e
	}
	rev := int64(0)
	if p != nil {
		rev = p.Revision
	}
	got, e := budgetInteger(payload["revision"])
	if e != nil || got == nil || rev != *got {
		return nil, errors.New("项目计划修订已变更，请刷新后核对")
	}
	if kind == "coordination.plan-request" {
		return a.coordPreparePlanner(s, id, payload)
	}
	detail := map[string]any{}
	out := map[string]any{}
	if kind == "coordination.save" {
		if str(payload["planner_id"]) != "" && (p == nil || p.PlannerID != str(payload["planner_id"])) {
			planner, err := coordReadPlanner(s, project)
			if err != nil {
				return nil, err
			}
			if planner == nil || planner["id"] != payload["planner_id"] || planner["state"] != "READY" {
				return nil, errors.New("所选规划建议尚未成功读取或版本已变化")
			}
		}
		p, e = coordDraft(id, payload, p)
		if e != nil {
			return nil, e
		}
	} else {
		if p == nil {
			return nil, errors.New("请先保存项目计划")
		}
		switch kind {
		case "coordination.handoff", "coordination.review", "coordination.deliver", "coordination.decide":
			out, e = a.coordDeliveryCommand(s, id, kind, payload, p)
			if e != nil {
				return nil, e
			}
		default:
			if payload["confirm"] != true {
				return nil, errors.New("请明确确认此项目操作")
			}
			switch kind {
			case "coordination.confirm":
				if p.State != "DRAFT" {
					return nil, errors.New("只有草案可确认")
				}
				p.State = "CONFIRMED"
			case "coordination.start", "coordination.resume":
				if (kind == "coordination.start" && p.State != "CONFIRMED") || (kind == "coordination.resume" && p.State != "PAUSED") {
					return nil, errors.New("当前计划状态不能启动或恢复")
				}
				p.State = "ACTIVE"
			case "coordination.pause":
				if p.State != "ACTIVE" {
					return nil, errors.New("只有执行中的项目可暂停")
				}
				p.State = "PAUSED"
			case "coordination.stop":
				n := p.node(str(payload["node_id"]))
				if n == nil || !coordActiveNode(n) {
					return nil, errors.New("请选择在途或待核的成员")
				}
				if n.Dispatch == nil {
					n.Dispatch = map[string]any{}
				}
				n.Dispatch["stop_requested"] = true
				p.State = "PAUSED"
				detail["node_id"] = n.ID
			case "coordination.attach":
				n := p.node(str(payload["node_id"]))
				if n == nil || n.State != "PENDING" || (p.State != "DRAFT" && p.State != "PAUSED") {
					return nil, errors.New("请在草案或暂停计划中选择尚未派工的节点")
				}
				if e := coordAttach(s, p, n, payload); e != nil {
					return nil, e
				}
				detail["node_id"] = n.ID
			case "coordination.continue":
				if p.State != "ACCEPTED" && p.State != "DELIVERED" && p.State != "PAUSED" {
					return nil, errors.New("请从已交付、已验收或暂停的项目续作")
				}
				detail["prior_delivery"] = p.Delivery
				p.Delivery = nil
				p.State = "DRAFT"
				p.Gates = map[string]bool{}
			case "coordination.gate":
				if p.State != "ACTIVE" {
					return nil, errors.New("须在启动后确认进入阶段")
				}
				name := str(payload["milestone"])
				found := false
				for _, n := range p.Nodes {
					if n.Milestone == name {
						found = true
						break
					}
				}
				if !found {
					return nil, errors.New("未找到待确认的里程碑")
				}
				p.Gates[name] = true
				detail["milestone"] = name
			case "coordination.decision":
				if p.State != "ACTIVE" && p.State != "PAUSED" && p.State != "CONFIRMED" {
					return nil, errors.New("请先确认项目路线")
				}
				k, v, note := str(payload["key"]), str(payload["value"]), str(payload["note"])
				if !coordText(k, 256) || !coordText(v, 1024) || !coordText(note, 8000) {
					return nil, errors.New("决定须包含问题、选择及理由")
				}
				detail["key"], detail["value"], detail["note"] = k, v, note
				if strings.HasPrefix(k, "node:") {
					node := p.node(strings.TrimPrefix(k, "node:"))
					if node == nil || node.ReviewPoint == "" || node.State != "PENDING" {
						return nil, errors.New("当前取舍节点无效或已执行")
					}
					detail["definition"] = coordDigest(node.coordDefinition)
				}
				for i := range p.Nodes {
					n := &p.Nodes[i]
					if n.Condition != nil && n.Condition.Key == k {
						if n.State != "PENDING" && n.State != "SKIPPED" && n.Condition.Value != v {
							return nil, errors.New("此决定已用于派工，请修订后续计划")
						}
						if n.State == "PENDING" || n.State == "SKIPPED" {
							if n.Condition.Value == v {
								n.State = "PENDING"
								n.Reason = ""
							} else {
								n.State = "SKIPPED"
								n.Reason = "本次选择了其他条件分支"
							}
						}
					}
				}
			default:
				return nil, errors.New("未知项目统筹操作")
			}
		}
	}
	if !strings.HasPrefix(kind, "coordination.handoff") && kind != "coordination.review" && kind != "coordination.deliver" && kind != "coordination.decide" {
		coordRecord(p, kind, id, detail)
	}
	if e = saveCoordPlan(s, p); e != nil {
		return nil, e
	}
	if out == nil {
		out = map[string]any{}
	}
	out["project_id"], out["plan_id"], out["revision"], out["state"] = p.ProjectID, p.ID, p.Revision, p.State
	return out, nil
}
