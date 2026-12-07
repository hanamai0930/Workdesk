package app

import (
	"encoding/json"
	"errors"
	"slices"

	"workdesk/core/internal/components"
)

var migratedWorkAccess = []string{"workspace", "full"}

func partnerReleaseView(release components.Release) map[string]any {
	raw, _ := json.Marshal(release)
	var value map[string]any
	_ = json.Unmarshal(raw, &value)
	if endpoint := workEndpointForRelease(value); endpoint != "" {
		value["work_endpoint"] = endpoint
		value["api_provider_allowlist"] = workEndpointAPIProviders(endpoint)
		value["work_access_allowlist"] = migratedWorkAccess
	}
	return value
}

func workEndpointSupportsPermission(release map[string]any, value string) bool {
	return workEndpointForRelease(release) == "" || slices.Contains(migratedWorkAccess, value)
}

func partnerWorkEndpoint(partner, version string) string {
	switch partner {
	case "gemini":
		if cmp, ok := components.CompareVersions(version, "1.0.0"); ok && cmp >= 0 {
			return "antigravity"
		}
	case "grok":
		if cmp, ok := components.CompareVersions(version, "2.0.0"); ok && cmp >= 0 {
			return "grok-build-2"
		}
	}
	return ""
}

func workEndpointForRelease(release map[string]any) string {
	return partnerWorkEndpoint(str(release["component_id"]), str(release["version"]))
}

func workEndpointAPIProviders(endpoint string) []string {
	switch endpoint {
	case "antigravity":
		return []string{"gemini"}
	case "grok-build-2":
		return []string{}
	default:
		return nil
	}
}

func checkWorkEndpointRoute(release, account map[string]any, route string) error {
	endpoint := workEndpointForRelease(release)
	if route == "account" && str(account["work_endpoint"]) != endpoint {
		return errors.New("请选择此代工作端单独添加的官方账号")
	}
	if route == "api" {
		switch endpoint {
		case "antigravity":
			if accountAPIProvider(account) != "gemini" {
				return errors.New("Antigravity CLI 仅接入 Google / Gemini 官方 API")
			}
		case "grok-build-2":
			return errors.New("Grok Build 2 目前使用官方账号连接，既有 API 连接可继续使用 Grok Build 1")
		}
	}
	return nil
}
