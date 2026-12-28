package app

import (
	"context"
	"errors"
	"workdesk/core/internal/components"
)

func connectionObjects(value any) []map[string]any {
	// The in-process catalog has not gone through JSON. The readiness
	// calculation needs just the IDs, not a second serialized catalog.
	if partners, ok := value.([]components.Partner); ok {
		rows := make([]map[string]any, 0, len(partners))
		for _, partner := range partners {
			rows = append(rows, map[string]any{"id": partner.ID})
		}
		return rows
	}
	if rows, ok := value.([]map[string]any); ok {
		return rows
	}
	rows := []map[string]any{}
	if items, ok := value.([]any); ok {
		for _, item := range items {
			if row, ok := item.(map[string]any); ok {
				rows = append(rows, row)
			}
		}
	}
	return rows
}

func connectionFlags(value any) map[string]bool {
	out := map[string]bool{}
	switch values := value.(type) {
	case map[string]bool:
		for key, state := range values {
			out[key] = state
		}
	case map[string]any:
		for key, state := range values {
			out[key] = state == true
		}
	}
	return out
}

// The original launcher and the settings page observe the same account facts.
// Website sign-in confirmations remain independent from native Work login.
func mergeConnectionSetup(legacy, snapshot map[string]any) map[string]any {
	out := map[string]any{}
	for key, value := range legacy {
		out[key] = value
	}
	connections := connectionFlags(legacy["connections"])
	work := connectionFlags(legacy["work_accounts"])
	chat := connectionFlags(legacy["chat_accounts"])
	api := connectionFlags(legacy["api_connections"])
	login := map[string]string{}
	partners := connectionObjects(snapshot["partners"])
	for _, partner := range partners {
		id := str(partner["id"])
		if _, ok := work[id]; !ok {
			work[id] = false
		}
		if _, ok := chat[id]; !ok {
			chat[id] = false
		}
		if _, ok := connections[id]; !ok {
			connections[id] = false
		}
		login[id] = "connect"
	}
	for _, provider := range connectionObjects(snapshot["api_providers"]) {
		id := str(provider["id"])
		if _, ok := api[id]; !ok {
			api[id] = false
		}
	}
	accounts := map[string]map[string]any{}
	for _, account := range connectionObjects(snapshot["accounts"]) {
		accounts[str(account["id"])] = account
		if account["kind"] == "official_login" {
			work[str(account["partner_id"])] = false
		}
	}
	apiByPartner := map[string]map[string]bool{}
	for _, connection := range connectionObjects(snapshot["connections"]) {
		if connection["superseded_by"] != nil || connection["state"] == "DISABLED" || connection["state"] == "DISCONNECTED" || connection["state"] == "REMOVED" {
			continue
		}
		account := accounts[str(connection["account_id"])]
		if account == nil || account["partner_id"] != connection["partner_id"] || account["state"] == "DISCONNECTED" || account["state"] == "DISABLED" || account["state"] == "REMOVED" {
			continue
		}
		if connection["route"] == "account" && account["kind"] == "official_login" {
			if account["auth_state"] == "AUTHENTICATED" || (account["auth_state"] == nil && account["state"] == "AUTHENTICATED") {
				work[str(account["partner_id"])] = true
			}
			continue
		}
		if connection["route"] != "api" || account["key_ready"] != true {
			continue
		}
		provider := str(connection["api_provider"])
		if provider == "" {
			provider = str(connection["driver_provider"])
		}
		if provider == "" {
			provider = str(account["api_provider"])
		}
		if provider == "" && account["kind"] == "deepseek_api" {
			provider = "deepseek"
		}
		if provider == "" {
			continue
		}
		if account["kind"] == "deepseek_api" && provider != "deepseek" {
			continue
		}
		if declared := str(account["api_provider"]); declared != "" && declared != provider {
			continue
		}
		id := str(connection["partner_id"])
		if apiByPartner[id] == nil {
			apiByPartner[id] = map[string]bool{}
		}
		apiByPartner[id][provider] = true
		api[provider] = true
		connections[id] = true
	}
	ready := legacy["ready"] == true
	for _, partner := range partners {
		id := str(partner["id"])
		connections[id] = connections[id] || work[id] || chat[id]
		ready = ready || connections[id]
	}
	out["ready"], out["account_available"] = ready, len(partners) > 0 || legacy["account_available"] == true
	out["connections"], out["work_accounts"], out["chat_accounts"], out["api_connections"] = connections, work, chat, api
	out["api_connections_by_partner"], out["work_login"] = apiByPartner, login
	out["partners"], out["api_providers"] = snapshot["partners"], snapshot["api_providers"]
	out["account_source"] = "VERSIONED_PARTNER_RECORDS_WITH_LEGACY_COMPATIBILITY"
	return out
}

func (a *App) connectionSetup(ctx context.Context, readyOnly bool) (any, error) {
	// Routing needs current account and connection facts only. Never read or
	// decorate historical prompts, tools, model receipts or component jobs here.
	value, err := a.partnerSnapshot("/api/v2/partners", "setup")
	if err != nil {
		return nil, err
	}
	snapshot, ok := value.(map[string]any)
	if !ok {
		return nil, errors.New("伙伴连接状态格式无效")
	}
	// Readiness is the union of both sources. Positive current evidence
	// suffices for navigation only. Negative results still need the legacy
	// check and a complete setup page, including local accounts.
	if readyOnly && mergeConnectionSetup(nil, snapshot)["ready"] == true {
		return map[string]any{"ready": true}, nil
	}
	status, value, err := a.legacyRequest(ctx, "GET", "/api/v1/connection-setup", nil)
	if err != nil {
		return nil, err
	}
	legacy, ok := value.(map[string]any)
	if !ok || status != 200 {
		return nil, errors.New("暂时无法读取已有连接状态")
	}
	return mergeConnectionSetup(legacy, snapshot), nil
}
