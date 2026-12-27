package app

// A component inventory describes this installed release only. Runtime events stay with their run.
func (a *App) partnerInventory(id string) (any, error) {
	data, err := a.componentManager().PackagedCapabilities(id)
	if err != nil {
		return nil, err
	}
	release, err := a.partnerNativeRelease(map[string]any{"release_id": id, "provider": data["partner_id"], "version": data["version"]})
	if err != nil {
		return nil, err
	}
	data["default_skills"], data["mcp_transports"], data["mcp_routes"] = release.DefaultSkills, release.MCP.Transports, release.MCP.Routes
	return data, nil
}
