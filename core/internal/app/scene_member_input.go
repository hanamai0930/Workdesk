package app

import (
	"encoding/json"
	"errors"
	"net/url"
	"path/filepath"
)

// Resolve a member's inputs from the original independent turn. Publish only
// method text, capability labels and the verified output reference. Runtime
// configuration and grants belong to the execution that obtained them.
func (a *App) sceneMemberInput(project, root string, q url.Values) (any, error) {
	task, attempt, snapshot := q.Get("task_id"), q.Get("attempt_id"), q.Get("snapshot_hash")
	var version projectVersion
	if task == "" || attempt == "" || len(snapshot) != 64 || json.Unmarshal([]byte(q.Get("version")), &version) != nil ||
		(version.Kind != "job" && version.Kind != "result" && version.Kind != "reply") {
		return nil, errors.New("请选择原任务回合、场景快照和成果版本")
	}
	return a.frozenMemberInput(project, root, task, attempt, snapshot, version, "independent", "scene-member-input/1")
}

// The public stage-5 route only resolves independent turns. Coordination
// also verifies the cooperative item's membership before calling this reader.
func (a *App) frozenMemberInput(project, root, task, attempt, snapshot string, version projectVersion, mode, schema string) (map[string]any, error) {
	rows, err := a.query(`SELECT json_extract(t.spec,'$.scene_snapshot.prompt') AS prompt,
		json_extract(t.spec,'$.scene_snapshot.output') AS output,
		json_extract(t.spec,'$.scene_snapshot.scene') AS scene,
		json_extract(c.data,'$.preset.id') AS preset_id,
		json_extract(c.data,'$.preset.revision') AS revision,
		json_extract(c.data,'$.preset.name') AS name,
		json_extract(c.data,'$.skills') AS skills,
		(SELECT json_group_array(json_object('id',json_extract(b.value,'$.id'),'revision',json_extract(b.value,'$.revision'),
			'skills',json((SELECT json_group_array(json_extract(k.value,'$.name')) FROM json_each(b.value,'$.skills') k))))
			FROM json_each(t.spec,'$.scene_snapshot.bundles') b) AS bundles,
		(SELECT json_group_array(json_object('name',json_extract(m.value,'$.name'),'label',json_extract(m.value,'$.label'),
			'extension_id',json_extract(m.value,'$.extension_id'),'revision',json_extract(m.value,'$.revision')))
			FROM json_each(t.spec,'$.scene_snapshot.mcp') m) AS tools
		FROM tasks t JOIN attempts n ON n.task_id=t.id
		JOIN collaboration c ON c.kind='scene_load' AND c.id='scene-load:'||n.id
		WHERE t.project_id=? AND t.id=? AND n.id=? AND json_extract(t.spec,'$.work_mode')=?
		AND json_extract(c.data,'$.task_id')=t.id AND json_extract(c.data,'$.attempt_id')=n.id
		AND json_extract(c.data,'$.preset.snapshot_hash')=?
		AND json_extract(t.spec,'$.scene_snapshot.snapshot_hash')=json_extract(c.data,'$.preset.snapshot_hash')
		AND json_extract(t.spec,'$.scene_snapshot.id')=json_extract(c.data,'$.preset.id')
		AND json_extract(t.spec,'$.scene_snapshot.revision')=json_extract(c.data,'$.preset.revision')`, project, task, attempt, mode, snapshot)
	if err != nil {
		return nil, err
	}
	if len(rows) != 1 {
		return nil, errors.New("原项目回合与冻结的场景修订不一致")
	}
	item, _, err := a.projectVersionBytes(project, root, version, 64<<20)
	if err != nil {
		return nil, err
	}
	if item["task_id"] != task || item["attempt_id"] != attempt {
		return nil, errors.New("成果属于另一个回合，请选择本回合的版本")
	}
	method := rows[0]
	for _, field := range []string{"skills", "bundles", "tools"} {
		var items []any
		if err := json.Unmarshal([]byte(str(method[field])), &items); err != nil {
			return nil, errors.New("原回合的能力清单不可读")
		}
		method[field] = items
	}
	method["snapshot_hash"] = snapshot
	encoded, err := json.Marshal(version)
	if err != nil {
		return nil, err
	}
	artifact := map[string]any{"version": version, "name": filepath.Base(str(item["name"])), "bytes": item["bytes"],
		"export": "/api/v2/projects/" + project + "/export?" + url.Values{"version": {string(encoded)}}.Encode()}
	return map[string]any{"schema": schema, "project_id": project, "task_id": task, "attempt_id": attempt,
		"method": method, "artifact": artifact, "bytes_verified": true, "execution_authority": "none"}, nil
}
