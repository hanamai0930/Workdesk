package app

import (
	"errors"
	"workdesk/core/internal/storage"
)

// Link a real, existing execution without acquiring or replaying its grant.
// Project scheduling may observe this run and reuse only its verified result.
func coordAttach(s *storage.Session, plan *coordPlan, n *coordNode, p map[string]any) error {
	task, attempt, item := str(p["task_id"]), str(p["attempt_id"]), str(p["item_id"])
	for i := range plan.Nodes {
		other := &plan.Nodes[i]
		if (item != "" && other.ItemID == item) || (attempt != "" && other.AttemptID == attempt) {
			return errors.New("同一工作回合已登记在本项目计划")
		}
	}
	if n.Mode == "independent" {
		if task == "" || attempt == "" || item != "" {
			return errors.New("请选择原独立任务及其准确回合")
		}
		r, e := s.Execute(`SELECT t.spec_hash FROM tasks t JOIN attempts a ON a.task_id=t.id WHERE t.project_id=? AND t.id=? AND a.id=? AND json_extract(t.spec,'$.execution')='partner_native' AND json_extract(t.spec,'$.work_mode')='independent'`, []any{plan.ProjectID, task, attempt})
		if e != nil {
			return e
		}
		if len(r.Rows) != 1 {
			return errors.New("原任务回合不属于本项目或不使用独立官方端")
		}
		n.TaskID, n.AttemptID = task, attempt
		n.Dispatch = map[string]any{"source": "existing", "spec_hash": r.Rows[0][0], "inputs": []any{}}
	} else {
		if item == "" || task != "" || attempt != "" {
			return errors.New("请选择属于本项目的合作事项")
		}
		r, e := s.Execute(`SELECT w.id FROM work_items w JOIN collaboration c ON c.kind='work_cooperation_conversation' AND json_extract(c.data,'$.item_id')=w.id WHERE w.project_id=? AND w.id=? AND json_extract(c.data,'$.mode')=?`, []any{plan.ProjectID, item, n.Mode})
		if e != nil {
			return e
		}
		if len(r.Rows) != 1 {
			return errors.New("原合作事项不属于本项目或策略不符")
		}
		n.ItemID = item
		n.Dispatch = map[string]any{"source": "existing", "inputs": []any{}}
	}
	// Prior work did not consume this plan's future dependencies; linking it as
	// their execution would misrepresent its inputs.
	if len(n.Depends) != 0 || len(n.Inputs) != 0 || n.Condition != nil || n.ReviewPoint != "" {
		return errors.New("已有工作只能作为项目输入节点，后续检查请建立依赖它的新节点")
	}
	n.State = "RUNNING"
	n.Reason = "已关联原有工作，沿原任务核对状态"
	return nil
}
