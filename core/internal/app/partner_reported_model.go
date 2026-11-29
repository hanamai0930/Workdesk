package app

// Only protocol fields from the run's native adapter can attest a model.
// The outer result.model is the requested configuration on older workers.
func reportedPartnerModel(e map[string]any) string {
	n := activityObject(e["native"])
	p := activityObject(n["params"])
	kind, typ, provider := str(e["kind"]), str(e["type"]), str(e["partner_id"])
	if kind == "model_usage" && e["usage_source"] == "UPSTREAM_RECEIPT" {
		return str(e["actual_model"])
	}
	if kind != "native_event" && kind != "native_session_bound" && typ != "result" {
		return ""
	}
	session := str(e["session_id"])
	if incoming := activityString(p, "sessionId", "threadId"); session != "" && incoming != "" && incoming != session {
		return ""
	}
	switch provider {
	case "codex":
		if kind == "native_session_bound" {
			return str(n["model"])
		}
		if n["method"] == "model/rerouted" {
			return str(p["toModel"])
		}
	case "deepseek":
		if n["method"] == "session.event" {
			ev := activityObject(p["event"])
			if ev["type"] == "assistant/message" {
				message := activityObject(activityObject(ev["data"])["message"])
				return str(activityObject(message["source"])["model"])
			}
		}
	case "claude":
		if n["type"] == "assistant" && n["parent_tool_use_id"] == nil {
			return str(activityObject(n["message"])["model"])
		}
	case "grok", "qwen", "gemini", "kimi":
		if typ == "result" {
			return str(activityObject(n["_meta"])["modelId"])
		}
		if n["method"] == "session/update" {
			meta := activityObject(activityObject(p["update"])["_meta"])
			return str(activityObject(meta["executionLifecycle"])["model"])
		}
	case "glm":
		if n["method"] == "session/event" && p["type"] == "session.updated" {
			return str(activityObject(p["payload"])["modelId"])
		}
	}
	return ""
}
