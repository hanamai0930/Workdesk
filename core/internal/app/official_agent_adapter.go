package app

import (
	"encoding/json"

	"workdesk/core/internal/components"
	"workdesk/core/internal/storage"
)

// The host can negotiate these ACP capabilities without an account or model
// turn. Route policy stays bounded to the previously supported adapter.
func negotiatedACP(old partnerNativeRelease, target components.Release, proof *components.ACPProbe) (partnerNativeRelease, bool) {
	switch target.ComponentID {
	case "qwen", "gemini", "grok", "kimi":
	default:
		return partnerNativeRelease{}, false
	}
	if proof == nil || proof.Protocol != 1 || old.Partner != target.ComponentID || old.Resume.Method != "session/load" {
		return partnerNativeRelease{}, false
	}
	next := partnerNativeRelease{Partner: target.ComponentID, Version: target.Version}
	if proof.LoadSession {
		next.Resume = old.Resume
	}
	next.MCP = old.MCP
	next.MCP.Transports = nil
	for _, transport := range old.MCP.Transports {
		if transport == "stdio" || (transport == "http" && proof.HTTP) {
			next.MCP.Transports = append(next.MCP.Transports, transport)
		}
	}
	return next, true
}

func registerNativeAdapter(s *storage.Session, target components.Release, adapted partnerNativeRelease, proof any) error {
	raw, err := json.Marshal(adapted)
	if err != nil {
		return err
	}
	var fields map[string]any
	if err = json.Unmarshal(raw, &fields); err != nil {
		return err
	}
	fields["id"], fields["release_id"], fields["evidence"] = target.ID, target.ID, proof
	return putPartner(s, "native-adapter", fields)
}
