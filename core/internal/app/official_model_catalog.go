package app

import (
	"context"
	"errors"
	"time"
)

type officialModelUpdate struct {
	ConnectionID    string  `json:"connection_id"`
	ConnectionLabel string  `json:"connection_label"`
	Provider        string  `json:"provider"`
	Route           string  `json:"route"`
	State           string  `json:"state"`
	Count           int     `json:"count"`
	Message         string  `json:"message"`
	CheckedAt       float64 `json:"checked_at"`
}

// The update page and rail only need work-endpoint versions. Provide the
// saved, exact observation to the connection that owns it, without probing it.
func (a *App) officialCatalogStatus(connection, route string) (map[string]any, error) {
	if connection == "" || (route != "chat_api" && route != "account" && route != "api") {
		return nil, errors.New("请选择需要查看型号的连接")
	}
	s, err := a.DB.OpenSession(false)
	if err != nil {
		return nil, err
	}
	defer s.Rollback()
	row, _, err := a.readOfficialSchedule(s, time.Now().Unix())
	if err != nil {
		return nil, err
	}
	for _, item := range row.Models {
		if item.ConnectionID == connection && item.Route == route {
			return map[string]any{"catalog": item}, nil
		}
	}
	return map[string]any{"catalog": nil}, nil
}

func (a *App) checkOfficialModels(ctx context.Context) ([]officialModelUpdate, error) {
	var targets []map[string]any
	if err := a.Legacy.Call(ctx, "partner.catalog.targets", map[string]any{}, &targets); err != nil {
		return nil, err
	}
	results := make([]officialModelUpdate, 0, len(targets))
	for _, target := range targets {
		if err := ctx.Err(); err != nil {
			return results, err
		}
		item := officialModelUpdate{ConnectionID: str(target["connection_id"]), Route: str(target["route"]), ConnectionLabel: str(target["connection_label"]),
			Provider: str(target["provider"]), CheckedAt: now()}
		params := map[string]any{"target": target}
		if item.Route == "account" && (item.Provider == "codex" || item.Provider == "deepseek") {
			id, state, err := a.inspectModelCatalog(ctx, target)
			if err != nil || state != "COMPLETED" {
				item.State = "FAILED"
				item.Message = "未取得此工作端的完整目录，已保留上次结果。"
				if state == "BUSY" {
					item.State = "DEFERRED"
					item.Message = "账号有在途操作，稍后再检查型号。"
				}
				results = append(results, item)
				continue
			}
			params["inspect_run"] = id
		}
		if err := a.Legacy.Call(ctx, "partner.catalog.refresh", params, &item); err != nil {
			if ctx.Err() != nil {
				return results, ctx.Err()
			}
			item.State = "FAILED"
			item.Message = "型号目录暂时无法读取，已保留上次结果。"
		}
		results = append(results, item)
	}
	return results, nil
}

// account.inspect only reads native account and model metadata. The account owner
// rejects concurrent operations. Never send a prompt or continue a login run here.
func (a *App) inspectModelCatalog(ctx context.Context, target map[string]any) (string, string, error) {
	rows, err := a.query(`SELECT id FROM core_partner_objects WHERE kind='run'
        AND json_extract(data,'$.account_id')=?
        AND json_extract(data,'$.state') NOT IN ('COMPLETED','FAILED','CANCELLED','STOPPED_RUNTIME','FAILED_NO_SEND') LIMIT 1`, target["account_id"])
	if err != nil {
		return "", "", err
	}
	if len(rows) > 0 {
		return "", "BUSY", nil
	}
	value, err := a.partnerCommand(map[string]any{"id": ID(), "kind": "account.inspect", "payload": map[string]any{
		"account_id": target["account_id"], "release_id": target["release_id"]}})
	if err != nil {
		return "", "", err
	}
	response, _ := value.(map[string]any)
	receipt, _ := response["receipt"].(map[string]any)
	if receipt["reused_existing_login"] == true {
		return "", "BUSY", nil
	}
	id := str(receipt["run_id"])
	if !uuidPattern.MatchString(id) {
		return "", "", errors.New("型号核对回执缺少运行编号")
	}
	timer := time.NewTimer(75 * time.Second)
	defer timer.Stop()
	ticker := time.NewTicker(500 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return id, "", ctx.Err()
		case <-timer.C:
			return id, "", errors.New("型号核对回执超时")
		case <-ticker.C:
			runs, err := a.query(`SELECT json_extract(data,'$.state') AS state FROM core_partner_objects WHERE kind='run' AND id=?`, id)
			if err != nil {
				return id, "", err
			}
			if len(runs) > 0 && terminalPartner(str(runs[0]["state"])) {
				return id, str(runs[0]["state"]), nil
			}
		}
	}
}
