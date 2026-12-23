package app

import (
	"sort"
	"strings"
)

// The display is a projection of official receipts. No prompt inference, tool
// arguments, reasoning, embedded protocol objects or raw thread ids reach it.
type agentUpdate struct {
	Parent   string `json:"parent,omitempty"`
	Name     string `json:"name,omitempty"`
	Task     string `json:"task,omitempty"`
	Model    string `json:"model,omitempty"`
	Progress string `json:"progress,omitempty"`
	Result   string `json:"result,omitempty"`
}

type agentBinding struct {
	parent, state string
}

func agentRow(id string, ref agentBinding, info agentUpdate) activityStep {
	info.Parent = ref.parent
	info.Name = agentText(info.Name, 80)
	info.Model = agentText(info.Model, 96)
	info.Task = agentText(info.Task, 1200)
	info.Progress = agentText(info.Progress, 600)
	info.Result = agentText(info.Result, 12000)
	return activityStep{ID: id, Kind: "agent", Label: "子代理", State: ref.state, Agent: &info}
}

// Store only a presence hint for lazy history cards. Opening the card replays
// the actual receipts for this run; no transcript is stored in the run index.
func hasAgentReceipt(e map[string]any) bool {
	n := activityObject(e["native"])
	switch n["method"] {
	case "item/completed", "item/started":
		t := activityObject(activityObject(n["params"])["item"])["type"]
		if t != "subAgentActivity" && t != "collabAgentToolCall" {
			return false
		}
	case "thread/started", "subagent.started", "subagent.finished":
	case "session.event":
		if activityObject(activityObject(n["params"])["event"])["type"] != "subagent/catalog" {
			return false
		}
	default:
		return false
	}
	for _, step := range (&activityState{}).project(e, 0) {
		if step.Agent != nil {
			return true
		}
	}
	return false
}

// The complete Work timeline uses the same allowlisted text as the activity
// card. A child turn must not appear there as a second parent answer or end.
func projectAgentRecord(row, event map[string]any, delta []activityStep) {
	if event["kind"] != "native_event" || (event["partner_id"] != "codex" && event["partner_id"] != "deepseek") {
		return
	}
	n := activityObject(event["native"])
	p := activityObject(n["params"])
	id := activityString(p, "threadId", "sessionId")
	item := activityObject(p["item"])
	ev := activityObject(p["event"])
	child := id != "" && str(event["session_id"]) != "" && id != str(event["session_id"])
	if child || n["method"] == "subagent.started" || n["method"] == "subagent.finished" ||
		item["type"] == "subAgentActivity" || ev["type"] == "subagent/catalog" || len(delta) > 0 && delta[0].Agent != nil {
		row["event"] = map[string]any{"kind": "agent_activity", "updates": delta}
	}
}

func agentText(value string, limit int) string {
	value = strings.TrimSpace(value)
	if len(value) <= limit {
		return value
	}
	if r := []rune(value); len(r) > limit {
		return string(r[:limit]) + "…"
	}
	return value
}

func agentResult(value any) string {
	var parts []string
	blocks, _ := value.([]any)
	for _, b := range blocks {
		part := activityObject(b)
		if part["type"] == "text" && !privateActivity(part) {
			parts = append(parts, str(part["text"]))
		}
	}
	return strings.Join(parts, "\n")
}

// Keys belong to this run and root session. Only an explicit native
// parent/child edge can admit another session into the activity stream.
func (s *activityState) projectAgents(e, n, p map[string]any, session string) ([]activityStep, bool) {
	root := str(e["session_id"])
	if root == "" || (e["partner_id"] != "codex" && e["partner_id"] != "deepseek") {
		return nil, false
	}
	method := str(n["method"])
	item := activityObject(p["item"])
	key := func(id string) string {
		if id == root || id == "" {
			return ""
		}
		return "agent/" + activityID(root, id)
	}
	known := func(id string) bool {
		if id == root {
			return true
		}
		_, ok := s.agents[key(id)]
		return ok
	}
	var rows []activityStep
	// A tool acknowledgement can precede both the child's first turn and
	// its result. Only a new turn can reopen a completed agent.
	put := func(parent, id, state string, info agentUpdate, restart bool) {
		k := key(id)
		if k == "" || id == parent || !known(parent) {
			return
		}
		ref, ok := s.agents[k]
		if !ok {
			if len(s.agents) >= 256 {
				return
			}
			if s.agents == nil {
				s.agents = make(map[string]agentBinding)
			}
			ref = agentBinding{parent: key(parent), state: "running"}
		} else if ref.parent != key(parent) {
			return
		}
		if state != "" && (restart || ref.state == "running" || ref.state == "pending" || ref.state == "unknown" || ref.state == "ended") {
			ref.state = state
		}
		s.agents[k] = ref
		rows = append(rows, agentRow(k, ref, info))
	}
	if method == "subagent.started" || method == "subagent.finished" {
		parent, id := str(p["parentSessionId"]), str(p["childSessionId"])
		if session != "" && session != parent || p["provider"] == "external" {
			return nil, true
		}
		if method == "subagent.started" {
			put(parent, id, "running", agentUpdate{}, true)
		} else {
			state := "unknown"
			switch str(p["stopReason"]) {
			case "aborted", "interrupted", "cancelled":
				state = "cancelled"
			case "error", "refusal":
				state = "failed"
			case "max-tokens":
				state = "truncated"
			case "completed", "":
				if p["status"] == "ok" {
					state = "completed"
				}
			}
			if p["status"] == "error" && state != "cancelled" {
				state = "failed"
			}
			var info agentUpdate
			if state == "completed" || state == "truncated" {
				info.Result = agentResult(p["lastAssistantMessage"])
			}
			put(parent, id, state, info, false)
		}
		return rows, true
	}
	ev := activityObject(p["event"])
	data := activityObject(ev["data"])
	if method == "session.event" {
		if privateActivity(ev) || privateActivity(data) {
			return nil, true
		}
		if ev["type"] == "subagent/catalog" {
			if data["mode"] == "continuable" {
				put(session, str(data["childId"]), "", agentUpdate{Name: str(data["name"]), Task: str(data["label"])}, false)
			}
			return rows, true
		}
	}
	if method == "thread/started" {
		thread := activityObject(p["thread"])
		spawn := activityObject(activityObject(activityObject(thread["source"])["subAgent"])["thread_spawn"])
		if spawn != nil && !privateActivity(thread) && !privateActivity(spawn) {
			parent := str(spawn["parent_thread_id"])
			if other := str(thread["parentThreadId"]); other == "" || other == parent {
				put(parent, str(thread["id"]), "running", agentUpdate{Name: activityString(spawn, "agent_nickname", "agent_role")}, false)
			}
			return rows, true
		}
	}
	if session == "" || !known(session) {
		return nil, false
	}
	if method == "item/started" || method == "item/completed" {
		switch item["type"] {
		case "subAgentActivity":
			state := map[string]string{"started": "running", "interacted": "", "completed": "completed", "interrupted": "cancelled"}[str(item["kind"])]
			if state != "" || item["kind"] == "interacted" {
				path := strings.Split(strings.TrimRight(str(item["agentPath"]), "/"), "/")
				put(session, str(item["agentThreadId"]), state, agentUpdate{Name: path[len(path)-1], Model: str(item["model"])}, false)
			}
			return rows, true
		case "collabAgentToolCall":
			if sender := str(item["senderThreadId"]); sender != "" && sender != session {
				return nil, true
			}
			states := activityObject(item["agentsStates"])
			ids := []string{}
			for id := range states {
				ids = append(ids, id)
			}
			sort.Strings(ids)
			if item["tool"] == "spawnAgent" {
				receivers, _ := item["receiverThreadIds"].([]any)
				for _, id := range receivers {
					if _, ok := states[str(id)]; !ok {
						ids = append(ids, str(id))
					}
				}
			}
			for _, id := range ids {
				status := activityObject(states[id])
				if privateActivity(status) || item["tool"] != "spawnAgent" && !known(id) {
					continue
				}
				state := map[string]string{"pendingInit": "pending", "running": "running", "completed": "completed", "errored": "failed", "interrupted": "cancelled", "shutdown": "ended", "notFound": "unknown"}[str(status["status"])]
				var info agentUpdate
				if item["tool"] == "spawnAgent" {
					info.Task = str(item["prompt"])
					info.Model = str(item["model"])
				}
				if state == "completed" {
					info.Result = str(status["message"])
				}
				put(session, id, state, info, false)
			}
			if len(rows) > 0 {
				return rows, true
			}
		}
	}
	// Foreign-session events never fall through to the parent's step list.
	if session == root {
		return nil, false
	}
	k := key(session)
	ref := s.agents[k]
	state := ""
	var info agentUpdate
	switch method {
	case "session.event":
		switch ev["type"] {
		case "subagent/descriptor":
			info.Task = str(data["label"])
			info.Model = str(data["agentModel"])
		case "tool/call":
			info.Progress = activityTool(activityString(data, "name", "toolName"), nil)
		default:
			return nil, true
		}
	case "turn/started":
		state = "running"
	case "turn/completed":
		turn := activityObject(p["turn"])
		if privateActivity(turn) {
			return nil, true
		}
		state = map[string]string{"completed": "completed", "interrupted": "cancelled", "failed": "failed"}[str(turn["status"])]
	case "item/completed":
		switch item["type"] {
		case "agentMessage":
			switch item["phase"] {
			case "commentary":
				info.Progress = str(item["text"])
			case "final_answer", nil:
				info.Result = str(item["text"])
			}
		case "commandExecution", "fileChange", "webSearch", "imageView", "imageGeneration", "mcpToolCall":
			info.Progress = activityTool(str(item["type"]), nil)
		default:
			return nil, true
		}
	default:
		return nil, true
	}
	if state != "" && (method == "turn/started" || ref.state == "running" || ref.state == "pending") {
		ref.state = state
		s.agents[k] = ref
	}
	return []activityStep{agentRow(k, ref, info)}, true
}
