package app

import (
	"encoding/json"
	"errors"
	"net/url"
	"strings"

	"workdesk/core/internal/storage"
)

// A room callback contains only persisted identities. The native result supplies
// the interpreted action; the user evidence and authority are checked here.
func (a *App) roomMemoryAction(roomID, actionID string) (any, error) {
	if roomID == "" || !uuidPattern.MatchString(actionID) {
		return nil, errors.New("讨论记忆动作需要准确房间及动作身份")
	}
	var receipt map[string]any
	e := a.write(func(s *storage.Session) error {
		room, e := memoryJSON(s, "discussion_room", roomID)
		if e != nil {
			return e
		}
		var deferred map[string]any
		for _, entry := range anyRows(room["deferred_actions"]) {
			if str(entry["id"]) == actionID {
				deferred = entry
				break
			}
		}
		if deferred == nil {
			return errors.New("当前讨论没有此记忆动作")
		}
		user, _ := deferred["user_source"].(map[string]any)
		action, _ := deferred["action"].(map[string]any)
		if user == nil || action == nil {
			return errors.New("记忆动作缺少用户原文证据")
		}
		fingerprint := memoryHash([]any{roomID, str(deferred["source_attempt_id"]), user, action})
		key := "memory-room-action:" + actionID
		prior, e := s.Execute("SELECT data FROM collaboration WHERE kind='memory_room_action' AND id=?", []any{key})
		if e != nil {
			return e
		}
		if len(prior.Rows) > 0 {
			var saved map[string]any
			if json.Unmarshal([]byte(str(prior.Rows[0][0])), &saved) != nil || str(saved["fingerprint"]) != fingerprint {
				return errors.New("同一记忆动作身份对应不同内容")
			}
			receipt, _ = saved["receipt"].(map[string]any)
			return nil
		}
		if str(deferred["state"]) != "PENDING" {
			return errors.New("讨论记忆动作已经改变，请核对原回执")
		}
		var current map[string]any
		for _, message := range anyRows(room["messages"]) {
			if str(message["role"]) == "user" {
				current = message
			}
		}
		if current == nil || str(current["id"]) != str(user["id"]) || number(current["revision"]) != 1 || number(user["revision"]) != 1 || str(user["quote"]) != str(current["text"]) || str(user["text_sha256"]) != textMemoryHash(str(current["text"])) {
			return errors.New("当前用户消息、修订或原文摘要已变化，未执行记忆动作")
		}
		source := memorySource{Kind: "discussion_message", ID: str(current["id"]), Room: roomID, Revision: 1, Hash: str(user["text_sha256"])}
		if blockedMemorySource(s, source) {
			return errors.New("这条原文已撤回，不能重新提炼为记忆")
		}
		if e = validateRoomMemoryNative(s, roomID, str(deferred["source_attempt_id"]), user, action); e != nil {
			return e
		}
		params := map[string]any{}
		if given, ok := action["parameters"].(map[string]any); ok {
			for k, v := range given {
				params[k] = v
			}
		}
		// The legacy action protocol cannot confer user-only visibility or
		// long-term tracking authority. New partner writing uses memory.review.
		for _, field := range []string{"category", "author", "private_partner", "applies_to", "detail", "status", "retained"} {
			delete(params, field)
		}
		project := str(room["project_id"])
		// The interpreted action cannot broaden an instruction's original scope.
		if str(action["type"]) == "remember" {
			if memoryPersonalIntent(str(current["text"])) && str(params["scope"]) != "project" {
				project = ""
			}
		} else if scope := str(params["scope"]); scope == "personal" {
			project = ""
		} else if requested, ok := params["project_id"]; ok {
			project = str(requested)
		}
		params["scope"] = "personal"
		if project != "" {
			params["scope"] = "project"
		}
		params["project_id"] = project
		if e = memoryScope(s, str(params["scope"]), project); e != nil {
			return e
		}
		// Validate user evidence in its originating room, independently of the
		// existing memory's target scope for a prepared high-permission change.
		resolved, e := resolveLocalMemorySource(s, str(room["project_id"]), source)
		if e != nil {
			return e
		}
		kind := str(action["type"])
		switch kind {
		case "remember", "append_memory":
			refs, e := sourceList(params["sources"])
			if e != nil {
				return e
			}
			if kind == "append_memory" {
				old, e := getMemory(s, project, str(params["id"]), number(params["revision"]), false)
				if e != nil {
					return e
				}
				if old.PrivatePartner != "" || !liveMemory(s, old, 0) {
					return errors.New("待补充记忆的来源已撤回")
				}
				refs = append(refs, memorySource{Kind: "memory", ID: old.ID, Revision: old.Revision})
				if strings.TrimSpace(str(params["title"])) == "" {
					params["title"] = old.Title + " · 用户补充"
				}
			}
			refs = append(refs, resolved)
			params["sources"] = refs
			delete(params, "id")
			delete(params, "revision")
			if str(params["area"]) == "" {
				params["area"] = "note"
			}
			if str(params["title"]) == "" {
				params["title"] = "讨论中交代的事项"
			}
			if str(params["record_type"]) != "user_instruction" {
				params["record_type"] = "user_note"
			}
			params["formation"] = "explicit"
			params["source_quote"] = str(current["text"])
			links := []memoryLinkRef{}
			if given, ok := params["links"]; ok {
				b, _ := json.Marshal(given)
				if json.Unmarshal(b, &links) != nil {
					return errors.New("记忆关联无效")
				}
			}
			if str(params["record_type"]) != "user_instruction" || memoryRoomOnly(resolved.Quote) || (project == "" && !memoryPersonalIntent(resolved.Quote)) {
				links = append(links, memoryLinkRef{"room", roomID}, memoryLinkRef{"dialogue", roomID})
			}
			if project != "" {
				links = append(links, memoryLinkRef{"project", project})
			}
			params["links"] = links
			var saved map[string]any
			if kind == "remember" && str(params["record_type"]) == "user_instruction" {
				rows, e := s.Execute("SELECT data FROM collaboration WHERE kind=? AND json_extract(data,'$.auto_key')=? AND json_extract(data,'$.state')='ACTIVE'", []any{memoryKind, source.Kind + ":" + roomID + ":" + source.ID})
				if e != nil {
					return e
				}
				for _, raw := range rows.Rows {
					var prior memoryRecord
					if json.Unmarshal([]byte(str(raw[0])), &prior) == nil && prior.Project == project && memoryHash(prior.Links) == memoryHash(links) && prior.RecordType == "user_instruction" && prior.Formation == "explicit" && len(prior.Sources) > 0 && prior.Sources[0].Hash == source.Hash && liveMemory(s, prior, 0) {
						saved = map[string]any{"memory_id": prior.ID, "revision": prior.Revision, "state": prior.State, "project_id": prior.Project}
						break
					}
				}
			}
			if saved == nil {
				saved, e = createSharedMemory(s, actionID, params, memoryUIAccess)
			}
			if e != nil {
				return e
			}
			receipt = map[string]any{"state": "SAVED", "message": "已保存记忆，可从来源查看原话。", "receipt": saved, "links": []map[string]any{{"title": "查看这条记忆", "href": memoryLink(project, str(saved["memory_id"]), number(saved["revision"]))}}}
		case "edit_memory", "delete_memory", "archive_memory", "merge_memory":
			operation := map[string]string{"edit_memory": "memory.save", "delete_memory": "memory.delete", "archive_memory": "memory.archive", "merge_memory": "memory.merge"}[kind]
			params["request_source"] = resolved
			prepared, e := memoryCommand(s, actionID, "memory.change-prepare", map[string]any{"operation": operation, "parameters": params}, 0)
			if e != nil {
				return e
			}
			query := url.Values{"change_id": {str(prepared["proposal_id"])}}
			if project != "" {
				query.Set("project_id", project)
			}
			receipt = map[string]any{"state": "PREPARED", "message": "已准备具体范围与影响，请在记忆库完成高权限确认。", "receipt": prepared, "links": []map[string]any{{"title": "在记忆库确认", "href": "#resources/memory?" + query.Encode()}}}
		default:
			return errors.New("讨论记忆动作类型无效")
		}
		receipt["action_id"] = actionID
		return putMemoryObject(s, "memory_room_action", key, map[string]any{"id": key, "room_id": roomID, "action_id": actionID, "source_attempt_id": deferred["source_attempt_id"], "user_message_id": user["id"], "user_text_sha256": user["text_sha256"], "fingerprint": fingerprint, "receipt": receipt, "at": now()})
	})
	return receipt, e
}

func validateRoomMemoryNative(s *storage.Session, room, attempt string, user, action map[string]any) error {
	rows, e := s.Execute("SELECT t.spec,a.result,a.state,a.owner,t.id FROM attempts a JOIN tasks t ON t.id=a.task_id WHERE a.id=?", []any{attempt})
	if e != nil {
		return e
	}
	if len(rows.Rows) != 1 || str(rows.Rows[0][2]) != "COMPLETED" {
		return errors.New("记忆动作的原生回合尚未完成或身份不符")
	}
	var spec, result map[string]any
	if json.Unmarshal([]byte(str(rows.Rows[0][0])), &spec) != nil || json.Unmarshal([]byte(str(rows.Rows[0][1])), &result) != nil {
		return errors.New("原生记忆动作回执不可核对")
	}
	meta, _ := spec["cooperative"].(map[string]any)
	if str(meta["room_id"]) != room || str(result["task_id"]) != str(rows.Rows[0][4]) || str(result["attempt_id"]) != attempt || str(result["owner"]) != str(rows.Rows[0][3]) {
		return errors.New("记忆动作与当前讨论原生回合不符")
	}
	selected := false
	if refs, ok := meta["source_message_ids"].([]any); ok {
		for _, id := range refs {
			if str(id) == str(user["id"]) {
				selected = true
			}
		}
	}
	if !selected {
		return errors.New("当前用户消息不在原讨论输入中")
	}
	text := str(result["answer"])
	for {
		start := strings.Index(text, "<workdesk-actions>")
		if start < 0 {
			break
		}
		text = text[start+len("<workdesk-actions>"):]
		end := strings.Index(text, "</workdesk-actions>")
		if end < 0 {
			break
		}
		var protocol map[string]any
		if json.Unmarshal([]byte(strings.TrimSpace(text[:end])), &protocol) == nil && str(protocol["protocol"]) == "WORKDESK_ROOM_ACTION_V1" {
			evidence, _ := protocol["user_source"].(map[string]any)
			if evidence != nil && str(evidence["id"]) == str(user["id"]) && number(evidence["revision"]) == 1 && str(evidence["quote"]) == str(user["quote"]) && str(evidence["text_sha256"]) == str(user["text_sha256"]) {
				for _, candidate := range anyRows(protocol["actions"]) {
					if memoryHash(candidate) == memoryHash(action) {
						return nil
					}
				}
			}
		}
		text = text[end+len("</workdesk-actions>"):]
	}
	return errors.New("原生回复中没有与用户原文绑定的相同记忆动作")
}
