package app

import (
	"encoding/json"
	"errors"
	"strings"
	"workdesk/core/internal/storage"
)

// Use existing command receipts and task events as the journal. Starting another
// attempt cannot inherit a previous turn's completion or queued guidance.
func (a *App) workDelivery(s *storage.Session, id, kind string, p map[string]any) (map[string]any, error) {
	task, attempt, hash := str(p["task_id"]), str(p["attempt_id"]), str(p["spec_hash"])
	r, e := s.Execute(`SELECT a.state,a.result,a.stop_requested,a.session_id FROM tasks t JOIN attempts a ON a.task_id=t.id WHERE t.id=? AND t.spec_hash=? AND json_extract(t.spec,'$.work_mode')='independent' AND json_extract(t.spec,'$.execution')='partner_native' AND a.id=? AND a.id=(SELECT id FROM attempts WHERE task_id=t.id ORDER BY started DESC,id DESC LIMIT 1)`, []any{task, hash, attempt})
	if e != nil {
		return nil, e
	}
	if len(r.Rows) != 1 {
		return nil, errors.New("原任务或尝试已变化，请刷新")
	}
	state := str(r.Rows[0][0])
	run := str(p["run_id"])
	rr, e := s.Execute(`SELECT data FROM core_partner_objects WHERE kind='run' AND id=? AND json_extract(data,'$.parent_task_id')=? AND json_extract(data,'$.parent_attempt_id')=? AND json_extract(data,'$.parent_spec_hash')=?`, []any{run, task, attempt, hash})
	if e != nil {
		return nil, e
	}
	if len(rr.Rows) != 1 {
		return nil, errors.New("当前运行与原任务不符")
	}
	var native map[string]any
	if e = json.Unmarshal([]byte(str(rr.Rows[0][0])), &native); e != nil {
		return nil, e
	}
	out := map[string]any{"task_id": task, "attempt_id": attempt, "spec_hash": hash, "run_id": run, "command_id": id}
	if kind == "work.guidance" {
		note, ok := p["note"].(string)
		if !ok || len(note) > 8000 {
			return nil, errors.New("补充要求过长或格式不正确")
		}
		var prev string
		last, e := s.Execute("SELECT json_extract(payload,'$.command_id') FROM events WHERE task_id=? AND attempt_id=? AND kind='work.guidance' ORDER BY seq DESC LIMIT 1", []any{task, attempt})
		if e != nil {
			return nil, e
		}
		if len(last.Rows) > 0 {
			prev = str(last.Rows[0][0])
		}
		if str(p["previous"]) != prev {
			return nil, errors.New("补充要求已有新版本，请刷新")
		}
		if (state != "RUNNING" && state != "WAITING_INPUT" && state != "WAITING_APPROVAL" && state != "COMPLETED") || number(r.Rows[0][2]) != 0 {
			return nil, errors.New("此回合当前不能排队补充")
		}
		out["note"] = strings.TrimSpace(note)
		return out, nil
	}
	return nil, errors.New("仅支持向原工作补充要求")
}

func (a *App) workDeliveryView(task string) (any, error) {
	rows, e := a.query(`SELECT kind,seq,coalesce(json_extract(payload,'$.receipt'),payload) AS receipt FROM events WHERE task_id=? AND attempt_id=(SELECT id FROM attempts WHERE task_id=? ORDER BY started DESC,id DESC LIMIT 1) AND kind='work.guidance' ORDER BY seq`, task, task)
	if e != nil {
		return nil, e
	}
	out := map[string]any{"state": "OPEN"}
	for _, row := range rows {
		var entry map[string]any
		if e = json.Unmarshal([]byte(str(row["receipt"])), &entry); e != nil {
			return nil, e
		}
		if row["kind"] == "work.guidance" {
			out["guidance"] = entry
		}
	}
	return out, nil
}
