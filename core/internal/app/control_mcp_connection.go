package app

import (
	"encoding/json"
	"errors"
	"time"
	"workdesk/core/internal/storage"
)

const controlConnectionQuery = `SELECT data FROM collaboration WHERE kind='workspace_control' AND id=?`

// Private bridge callback. The caller supplies a proposal reference, never
// command parameters. The UI's POST may already hold the admission lock.
func (a *App) commitWorkspaceConnection(p map[string]any) map[string]any {
	failed := func(reason string) map[string]any {
		return map[string]any{"ok": false, "error": reason}
	}
	id, revision := str(p["id"]), str(p["revision"])
	if len(p) != 4 || id == "" || !uuidPattern.MatchString(revision) || a.Process == "" {
		return failed("请从原对话确认指定的连接提议。")
	}
	rows, err := a.query(controlConnectionQuery, id)
	if err != nil || len(rows) != 1 {
		return failed("找不到这项连接提议，请回到原对话核对。")
	}
	snapshot := str(rows[0]["data"])
	row, err := params([]byte(snapshot))
	if err != nil || !json.Valid([]byte(snapshot)) || row["id"] != id || row["revision"] != revision ||
		row["instance"] != a.Process || row["state"] != "committing" || row["action"] != "connection_change" ||
		!uuidPattern.MatchString(str(row["native_id"])) {
		return failed("提议未确认、已变更或不属于本次运行。")
	}
	decision, _ := row["decided"].(json.Number)
	decided, err := decision.Float64()
	if err != nil {
		return failed("缺少本次确认时间，请重新核对。")
	}
	prepared, _ := row["prepared"].(map[string]any)
	native, _ := prepared["native"].(map[string]any)
	kind := str(native["kind"])
	payload, _ := native["payload"].(map[string]any)
	if len(native) != 2 || (kind != "connection.disable" && kind != "connection.save") || payload == nil {
		return failed("仅可停用、启用或切换现有连接。")
	}
	reason := "工作端未确认变更，请核对原连接、账号和目标版本。"
	command := map[string]any{"id": row["native_id"], "kind": kind, "payload": payload}
	_, err = a.partnerCommand(command, func(s *storage.Session, replay bool) error {
		// Recheck after obtaining the write transaction, including for retries.
		current, e := s.Execute(controlConnectionQuery, []any{id})
		if e != nil || len(current.Rows) != 1 || current.Rows[0][0] != snapshot {
			reason = "提议已变化，请在原对话重新核对。"
			return errors.New(reason)
		}
		age := float64(time.Now().UnixNano())/1e9 - decided
		if a.retiring.Load() || age < 0 || age > 15 {
			reason = "本次确认已失效，请在原对话重新核对。"
			return errors.New(reason)
		}
		if replay {
			// The successful command has already advanced the connection.
			reason = "确认记录与已保存的操作不符，请核对原连接。"
		}
		if err := checkControlledConnection(s, kind, payload, replay); err != nil {
			reason = err.Error()
			return err
		}
		return nil
	})
	if err != nil {
		return failed(reason)
	}
	return map[string]any{"ok": true}
}

func checkControlledConnection(s *storage.Session, kind string, p map[string]any, replay bool) error {
	id := str(p["id"])
	if kind == "connection.disable" {
		if len(p) != 2 {
			return errors.New("停用只能指定原连接及其修订。")
		}
		id = str(p["connection_id"])
	}
	revision, _ := p["revision"].(json.Number)
	expected, err := revision.Int64()
	if id == "" || err != nil || expected < 1 {
		return errors.New("缺少有效的原连接或修订，不能新建连接。")
	}
	if replay {
		return nil
	}
	c, err := partnerObject(s, "connection", id)
	if err != nil || c["id"] != id || number(c["revision"]) != expected || c["superseded_by"] != nil ||
		c["state"] == "REMOVED" || c["state"] == "DISCONNECTED" {
		return errors.New("原连接已变化或不可用，请重新核对。")
	}
	if kind == "connection.disable" {
		return nil
	}
	if str(p["partner_id"]) == "" || c["partner_id"] != str(p["partner_id"]) || str(p["account_id"]) == "" ||
		c["account_id"] != str(p["account_id"]) || c["route"] != str(p["route"]) || str(p["release_id"]) == "" {
		return errors.New("仅可使用原伙伴、原账号和原接入方式的已安装版本。")
	}
	keys := 8 // id, revision, partner_id, account_id, route, release_id, model, options
	if c["route"] == "api" {
		keys += 2
		provider := connectionAPIProvider(c)
		if provider == "" || p["api_provider"] != provider || p["driver_provider"] != provider {
			return errors.New("不能更换原连接的 API 提供方。")
		}
	}
	options, _ := p["options"].(map[string]any)
	original := c["options"]
	if original == nil {
		original = map[string]any{}
	}
	model, ok := p["model"].(string)
	if len(p) != keys || !ok || c["model"] != model || options == nil || !sameDocumentValue(options, original) {
		return errors.New("启用或切换版本时须保留原型号和选项。")
	}
	return nil
}
