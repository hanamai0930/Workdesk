package app

import "encoding/json"

type nativeObservation struct {
	Kind            string   `json:"kind"`
	Source          string   `json:"source"`
	Skills          []string `json:"skills,omitempty"`
	MCP             []string `json:"mcp,omitempty"`
	Plugins         []string `json:"plugins,omitempty"`
	Unknown         []string `json:"unavailable,omitempty"`
	Partial         bool     `json:"partial,omitempty"`
	Servers         []string `json:"servers,omitempty"`
	ConnectionState string   `json:"connection_state,omitempty"`
	RunID           string   `json:"run_id"`
	At              any      `json:"at"`
}

// Read only the documented event fields. Upstream payloads can contain private paths and arguments.
func (a *App) latestNativeObservation(id, kind string) (*nativeObservation, error) {
	rows, err := a.query(`SELECT e.at,e.run_id,e.data FROM core_partner_events e
        JOIN core_partner_objects r ON r.kind='run' AND r.id=e.run_id
        WHERE json_extract(r.data,'$.release_id')=? AND json_extract(e.data,'$.kind')=?
        ORDER BY e.seq DESC LIMIT 1`, id, kind)
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	var event nativeObservation
	if err = json.Unmarshal([]byte(str(rows[0]["data"])), &event); err != nil {
		return nil, err
	}
	event.RunID, event.At = str(rows[0]["run_id"]), rows[0]["at"]
	return &event, nil
}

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
	schema, err := a.DB.Schema()
	if err != nil {
		return nil, err
	}
	if schema == "3" {
		for key, kind := range map[string]string{"observation": "native_capability_inventory", "task_mcp": "native_scene_mcp_configured"} {
			data[key], err = a.latestNativeObservation(id, kind)
			if err != nil {
				return nil, err
			}
		}
	}
	return data, nil
}
