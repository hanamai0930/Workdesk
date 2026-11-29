package app

import (
	"errors"
	"fmt"
	"workdesk/core/internal/storage"
)

func coordHasDeclaredFiles(v any) bool {
	switch list := v.(type) {
	case nil:
		return false
	case []any:
		return len(list) > 0
	case []string:
		return len(list) > 0
	default:
		return true
	}
}
func coordReadNode(n *coordNode) bool {
	return n.Mode == "independent" && n.Preset["parallel_readonly"] == true && n.Preset["provider"] == "codex" && str(n.Preset["connection_id"]) != "" && len(n.WritePaths) == 0
}

// At claim time check the actual account and the previous member's observed
// native restrictions. A declared scope in a node never establishes isolation.
func coordParallelAdmission(s *storage.Session, p *coordPlan, n *coordNode) error {
	for i := range p.Nodes {
		other := &p.Nodes[i]
		if other.ID == n.ID || !coordActiveNode(other) {
			continue
		}
		if !coordReadNode(n) || !coordReadNode(other) || other.State != "RUNNING" || other.Dispatch["source"] == "existing" {
			return errors.New("仍有工作占用本项目写入位置")
		}
		connection, e := partnerObject(s, "connection", str(n.Preset["connection_id"]))
		if e != nil {
			return e
		}
		rows, e := s.Execute(`SELECT json_extract(r.data,'$.account_id') FROM core_partner_objects r
  WHERE r.kind='run' AND json_extract(r.data,'$.parent_task_id')=? AND json_extract(r.data,'$.parent_attempt_id')=?
    AND json_extract(r.data,'$.partner_id')='codex' AND json_extract(r.data,'$.resolved_permission.value')='coordination_readonly'
    AND EXISTS (SELECT 1 FROM core_partner_events e WHERE e.run_id=r.id AND json_extract(e.data,'$.kind')='native_permission_applied'
        AND json_extract(e.data,'$.resolved_permission.value')='coordination_readonly')`, []any{other.TaskID, other.AttemptID})
		if e != nil {
			return e
		}
		if len(rows.Rows) != 1 {
			return errors.New("等待在途成员的原生只读权限回执")
		}
		if str(connection["account_id"]) == "" || connection["account_id"] == rows.Rows[0][0] {
			return fmt.Errorf("连接与 %s 共用账号，等待其完成", other.Title)
		}
	}
	return nil
}
