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
		value["api_provider_allowlist"] = workEndpointAPIProviders(release.ComponentID, release.Version)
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

func workEndpointAPIProviders(partner, version string) []string {
	switch partnerWorkEndpoint(partner, version) {
	case "antigravity":
		if version == "1.5.25" {
			return []string{"gemini", "deepseek"}
		}
		return []string{"gemini"}
	case "grok-build-2":
		if version == "2.0.9" {
			return []string{"deepseek"}
		}
		return []string{}
	default:
		return nil
	}
}

func workEndpointAllowsAPI(partner, version, provider string) bool {
	allowed := workEndpointAPIProviders(partner, version)
	return allowed == nil || slices.Contains(allowed, provider)
}

func workEndpointAllowsUpgrade(target components.Release, connection map[string]any) bool {
	snapshot, _ := connection["release_snapshot"].(map[string]any)
	current := partnerWorkEndpoint(target.ComponentID, str(snapshot["version"]))
	next := partnerWorkEndpoint(target.ComponentID, target.Version)
	return current == next && (str(connection["route"]) != "api" ||
		workEndpointAllowsAPI(target.ComponentID, target.Version, connectionAPIProvider(connection)))
}

func checkWorkEndpointRoute(release, account map[string]any, route string) error {
	endpoint := workEndpointForRelease(release)
	if route == "account" && str(account["work_endpoint"]) != endpoint {
		return errors.New("请选择此代工作端单独添加的官方账号")
	}
	if route == "api" && !workEndpointAllowsAPI(str(release["component_id"]), str(release["version"]), accountAPIProvider(account)) {
		return errors.New("此版本工作端未接入所选 API，请另选工作端版本或 API 服务")
	}
	return nil
}
