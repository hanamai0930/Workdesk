package app

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
)

// Only the persisted producing attempt can supply a handoff. Fetch the
// checked method through the same resolver as the single-Work reader.
func (a *App) coordOutput(projectID, projectRoot string, n *coordNode, v projectVersion) (map[string]any, error) {
	if v.Kind != "job" && v.Kind != "result" && v.Kind != "project_result" && v.Kind != "reply" {
		return nil, errors.New("请选择本节点成员交付的成果或回复")
	}
	row, err := a.query(projectMaterialRows+" WHERE kind=? AND source=? AND CAST(entry AS TEXT)=?", projectID, projectID, projectID, projectID, v.Kind, v.Source, v.Entry)
	if err != nil {
		return nil, err
	}
	if len(row) != 1 {
		return nil, errors.New("未找到本项目中该版本的来源")
	}
	task, attempt := str(row[0]["task_id"]), str(row[0]["attempt_id"])
	turns, err := a.query(`SELECT json_extract(t.spec,'$.work_mode') AS mode,
        json_extract(t.spec,'$.scene_snapshot.snapshot_hash') AS snapshot_hash,
        json_extract(t.spec,'$.cooperative.item_id') AS item_id, json_extract(t.spec,'$.cooperative.unit_key') AS unit_key,
        json_extract(r.data,'$.account_id') AS account_id, json_extract(r.data,'$.connection_id') AS connection_id,
        json_extract(r.data,'$.session_id') AS session_id,r.id AS run_id
        FROM tasks t JOIN attempts at ON at.task_id=t.id
        JOIN core_partner_objects r ON r.kind='run' AND json_extract(r.data,'$.parent_task_id')=t.id
        AND json_extract(r.data,'$.parent_attempt_id')=at.id AND json_extract(r.data,'$.parent_spec_hash')=t.spec_hash
        WHERE t.project_id=? AND t.id=? AND at.id=? AND at.state='COMPLETED'
        AND json_extract(r.data,'$.state')='COMPLETED' AND json_extract(r.data,'$.local_exit_confirmed')=1`, projectID, task, attempt)
	if err != nil {
		return nil, err
	}
	if len(turns) != 1 {
		return nil, errors.New("成果缺少已完成且已退出的原生成员运行")
	}
	turn := turns[0]
	schema := "scene-member-input/1"
	switch str(turn["mode"]) {
	case "independent":
		if n.TaskID != task || n.AttemptID != attempt {
			return nil, errors.New("所选独立回合不属于此节点")
		}
	case "cooperative":
		if n.Mode == "independent" || n.ItemID == "" || n.ItemID != str(turn["item_id"]) {
			return nil, errors.New("成员来源不属于此合作事项")
		}
		owners, err := a.query(`SELECT id FROM collaboration WHERE kind='work_unit_run' AND id='unit-run:'||?
          AND json_extract(data,'$.task_id')=? AND json_extract(data,'$.item_id')=? AND json_extract(data,'$.unit_key')=?`, attempt, task, n.ItemID, turn["unit_key"])
		if err != nil {
			return nil, err
		}
		if len(owners) != 1 {
			return nil, errors.New("该成果缺少原合作单元的派发记录")
		}
		schema = "cooperative-member-input/1"
	default:
		return nil, errors.New("成果没有可核对的成员工作方式")
	}
	input, err := a.frozenMemberInput(projectID, projectRoot, task, attempt, str(turn["snapshot_hash"]), v, str(turn["mode"]), schema)
	if err != nil {
		return nil, err
	}
	artifact := input["artifact"].(map[string]any)
	delete(input, "artifact")
	for k, val := range artifact {
		input[k] = val
	}
	for _, k := range []string{"run_id", "account_id", "connection_id", "unit_key", "snapshot_hash", "session_id"} {
		if turn[k] != nil {
			input[k] = turn[k]
		}
	}
	input["node_id"] = n.ID
	if n.ItemID != "" {
		input["item_id"] = n.ItemID
	}
	return input, nil
}

func coordReadVersion(value any) (projectVersion, error) {
	var v projectVersion
	raw, err := json.Marshal(value)
	if err != nil {
		return v, err
	}
	if err = json.Unmarshal(raw, &v); err != nil || v.Source == "" || v.Entry == "" || len(v.SHA256) != 64 {
		return v, errors.New("交付文件缺少来源、条目或摘要")
	}
	return v, nil
}

func coordVersionList(raw any) ([]projectVersion, error) {
	var list []projectVersion
	data, err := json.Marshal(raw)
	if err != nil {
		return nil, err
	}
	if err = json.Unmarshal(data, &list); err != nil || len(list) == 0 {
		return nil, errors.New("请选择至少一个准确交付文件")
	}
	seen := map[projectVersion]bool{}
	for _, v := range list {
		if _, err = coordReadVersion(v); err != nil {
			return nil, err
		}
		if seen[v] {
			return nil, errors.New("交付文件重复")
		}
		seen[v] = true
	}
	return list, nil
}

func coordRows(raw any) []map[string]any {
	if rows, ok := raw.([]map[string]any); ok {
		return rows
	}
	if rows, ok := raw.([]any); ok {
		result := make([]map[string]any, 0, len(rows))
		for _, row := range rows {
			if r, ok := row.(map[string]any); ok {
				result = append(result, r)
			}
		}
		return result
	}
	return nil
}
func coordContainsVersion(rows []map[string]any, version projectVersion) bool {
	for _, row := range rows {
		if v, err := coordReadVersion(row["version"]); err == nil && v == version {
			return true
		}
	}
	return false
}
func coordDigest(v any) string {
	b, _ := json.Marshal(v)
	return fmt.Sprintf("%x", sha256.Sum256(b))
}
