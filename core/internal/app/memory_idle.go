package app

import (
	"encoding/json"
	"errors"
	"net/url"
	"strings"

	"workdesk/core/internal/storage"
)

func configureReview(policy *memoryPolicy, p map[string]any) error {
	if _, ok := p["idle_allowed"]; !ok {
		return nil
	}
	minutes := number(p["idle_minutes"])
	enabled, ok := p["idle_allowed"].(bool)
	reader := str(p["idle_partner"])
	if !ok || minutes < 5 || minutes > 1440 || reader != "" && !knownReader(reader) {
		return errors.New("请核对整理伙伴和空闲间隔（5 至 1440 分钟）")
	}
	policy.IdleAllowed = enabled
	policy.IdlePartner = reader
	policy.IdleMinutes = minutes
	policy.IdleConnection = ""
	policy.IdleModel = ""
	if enabled {
		policy.IdleConnection = str(p["idle_connection_revision"])
		policy.IdleModel = str(p["idle_model"])
		if reader == "" || len(policy.IdleConnection) != 64 || policy.IdleModel == "" || len(policy.IdleModel) > 200 {
			return errors.New("请明确指定可用伙伴、连接和型号，再授权额外用量")
		}
	}
	return nil
}

// Queue only new, public messages after consent. Never walk the user's library
// on opening a project, on startup, or while changing a setting.
func enqueueReview(s *storage.Session, room, id string) (map[string]any, error) {
	policy, e := readMemoryPolicy(s)
	result := map[string]any{"created": 0, "queued": false}
	if e != nil || !policy.Automatic || !policy.IdleAllowed || id == "" || room == "" {
		return result, e
	}
	data, e := memoryJSON(s, "discussion_room", room)
	if e != nil {
		return result, e
	}
	loc, _ := data["location"].(map[string]any)
	for _, m := range anyRows(data["messages"]) {
		flow, _ := m["flow"].(map[string]any)
		if m["id"] != id || m["role"] != "user" || m["handoff"] != nil || m["forward_origin"] != nil || flow["work"] != nil || number(flow["sequence"]) > 0 {
			continue
		}
		text := str(m["text"])
		if len(text) > 6000 || strings.TrimSpace(text) == "" {
			continue
		}
		if _, limited := sourceSegments(m, text, str(loc["channel"])); limited {
			continue
		}
		ref := memorySource{ID: id, Kind: "discussion_message", Room: room, Revision: max(number(m["revision"]), 1), Hash: textMemoryHash(text)}
		if blockedMemorySource(s, ref) {
			continue
		}
		key := "idle-source:" + memorySourceKey(ref)
		result["queued"] = true
		return result, putMemoryObject(s, "memory_pending", key, map[string]any{"source": ref, "project_id": str(data["project_id"]), "revision": policy.Revision})
	}
	return result, nil
}

type idleSource struct {
	Ref      memorySource `json:"source"`
	Project  string       `json:"project_id"`
	Revision int64        `json:"revision"`
}

func pendingSource(s *storage.Session, raw string, policy memoryPolicy) (idleSource, bool) {
	var item idleSource
	if json.Unmarshal([]byte(raw), &item) != nil || item.Revision != policy.Revision || item.Ref.Segment != "" || item.Ref.Kind != "discussion_message" || blockedMemorySource(s, item.Ref) {
		return item, false
	}
	ref, e := resolveLocalMemorySource(s, item.Project, item.Ref)
	if e != nil || ref.Role != "user" || ref.At <= 0 || ref.At < now()-30*86400 {
		return item, false
	}
	item.Ref = ref
	return item, true
}
func reviewBusy(s *storage.Session) bool {
	rows, e := s.Execute(`SELECT 1 WHERE EXISTS(SELECT 1 FROM attempts WHERE state IN ('RUNNING','RESERVED','SEND_INTENT','STOP_REQUESTED','WAITING_INPUT','WAITING_APPROVAL'))
        OR EXISTS(SELECT 1 FROM collaboration WHERE kind='ui_chat_turn' AND json_extract(data,'$.state') IN ('RESERVED','RUNNING','SEND_INTENT','STOP_REQUESTED'))
        OR EXISTS(SELECT 1 FROM core_tool_jobs WHERE state IN ('QUEUED','RUNNING','STOP_REQUESTED'))`, nil)
	return e != nil || len(rows.Rows) > 0
}
func idleReview(s *storage.Session, method string, p map[string]any, policy memoryPolicy, out map[string]any) error {
	if !policy.Automatic || !policy.IdleAllowed || policy.IdlePartner == "" || policy.IdlePartner != str(p["partner_id"]) || policy.Revision != number(p["revision"]) {
		return nil
	}
	const key = "memory-idle-ticket"
	if method == "memory.idle-plan" {
		if reviewBusy(s) {
			return nil
		}
		if active, e := memoryJSON(s, "memory_ticket", key); e == nil && number(active["revision"]) == policy.Revision && number(active["until"]) > int64(now()) {
			return nil
		}
		rows, e := s.Execute("SELECT id,data FROM collaboration WHERE kind='memory_pending' ORDER BY updated LIMIT 24", nil)
		if e != nil {
			return e
		}
		room, project := "", ""
		entries := []map[string]any{}
		pointers := map[string]string{}
		size := 0
		for _, r := range rows.Rows {
			item, ok := pendingSource(s, str(r[1]), policy)
			if !ok {
				if _, e := s.Execute("DELETE FROM collaboration WHERE id=? AND kind='memory_pending'", []any{r[0]}); e != nil {
					return e
				}
				continue
			}
			ref := item.Ref
			if room != "" && ref.Room != room {
				continue
			}
			if size+len(ref.Quote) > 15000 || len(entries) >= 6 {
				break
			}
			size += len(ref.Quote)
			room = ref.Room
			project = item.Project
			entries = append(entries, map[string]any{"id": ref.ID, "text": ref.Quote, "at": ref.At})
			pointers[str(r[0])] = textMemoryHash(str(r[1]))
		}
		if len(entries) == 0 {
			return nil
		}
		ticket := ID()
		out["ticket"] = ticket
		out["entries"] = entries
		if policy.Recall {
			context, e := memoryContext(s, url.Values{"room_id": {room}, "project_id": {project}, "partner_id": {policy.IdlePartner}, "topic": {str(entries[0]["text"])}, "limit": {"4"}}, policy)
			if e != nil {
				return e
			}
			rows := []map[string]any{}
			for _, row := range context["memories"].([]memoryRecord) {
				if row.PrivatePartner != "" || row.AppliesTo != "" || row.WorkID != "" || row.Category == "" || row.Project != project {
					continue
				}
				rows = append(rows, map[string]any{"id": row.ID, "revision": row.Revision, "category": row.Category, "subject": row.Subject, "title": row.Title, "body": row.Body, "topic_id": row.TopicID})
			}
			out["memories"] = rows
		}
		refs := []map[string]any{}
		for _, row := range anyRows(out["memories"]) {
			refs = append(refs, map[string]any{"id": row["id"], "revision": row["revision"]})
		}
		return putMemoryObject(s, "memory_ticket", key, map[string]any{"memories": refs, "ticket": ticket, "revision": policy.Revision, "until": int64(now()) + 240, "pointers": pointers})
	}
	active, e := memoryJSON(s, "memory_ticket", key)
	if e != nil || active["ticket"] != str(p["ticket"]) || number(active["revision"]) != policy.Revision || number(active["until"]) < int64(now()) {
		return errors.New("空闲整理已过期或已结束")
	}
	if method == "memory.idle-check" || p["state"] == "completed" {
		valid := !reviewBusy(s)
		pointers, _ := active["pointers"].(map[string]any)
		for id, hash := range pointers {
			r, e := s.Execute("SELECT data FROM collaboration WHERE kind='memory_pending' AND id=?", []any{id})
			if e != nil || len(r.Rows) != 1 || textMemoryHash(str(r.Rows[0][0])) != hash {
				valid = false
				break
			}
			if _, ok := pendingSource(s, str(r.Rows[0][0]), policy); !ok {
				valid = false
				break
			}
		}
		for _, item := range anyRows(active["memories"]) {
			row, e := memoryJSON(s, memoryKind, str(item["id"]))
			if e != nil || row["state"] != "ACTIVE" || str(row["private_partner"]) != "" || number(row["revision"]) != number(item["revision"]) || memoryReferencesAvailable(s, []map[string]any{item}, 0) != nil {
				valid = false
				break
			}
		}
		if method == "memory.idle-check" {
			out["valid"] = valid
			return nil
		}
		if !valid {
			p["state"] = "stopped"
		}
	}
	if _, e := s.Execute("DELETE FROM collaboration WHERE kind='memory_ticket' AND id=?", []any{key}); e != nil {
		return e
	}
	state := str(p["state"])
	count := 0
	if state == "completed" && reviewBusy(s) {
		state = "stopped"
	}
	if state == "completed" {
		raw := strings.TrimSpace(str(p["answer"]))
		raw = strings.TrimSuffix(strings.TrimPrefix(raw, "<workdesk-memory>"), "</workdesk-memory>")
		review, e := readReview(raw)
		if e != nil {
			state = "failed"
		} else {
			pointers, _ := active["pointers"].(map[string]any)
			for key, hash := range pointers {
				r, e := s.Execute("SELECT data FROM collaboration WHERE kind='memory_pending' AND id=?", []any{key})
				if e != nil {
					return e
				}
				if len(r.Rows) != 1 || textMemoryHash(str(r.Rows[0][0])) != hash {
					continue
				}
				item, ok := pendingSource(s, str(r.Rows[0][0]), policy)
				if ok {
					origin := reviewOrigin{Idle: true, Partner: policy.IdlePartner, Project: item.Project, Room: item.Ref.Room, Message: item.Ref.ID}
					for _, d := range review.Items {
						if d.SourceID != item.Ref.ID || d.Private || d.Relation || d.Proposal || d.Category == "preference" || d.Category == "profile" || d.Category == "experience" || d.Category == "project" {
							continue
						}
						status, e := origin.maintain(s, d, item.Ref, "memory-idle:"+str(p["ticket"]), policy)
						if e != nil {
							return e
						}
						if status == "saved" {
							count++
						}
					}
				}
				if _, e := s.Execute("DELETE FROM collaboration WHERE id=? AND kind='memory_pending'", []any{key}); e != nil {
					return e
				}
			}
		}
	} else if state != "stopped" {
		state = "failed"
	}
	policy.LastReview = map[string]any{"at": now(), "partner_id": policy.IdlePartner, "state": state, "count": count}
	out["count"] = count
	out["state"] = state
	return putMemoryObject(s, "memory_policy", "memory-policy", policy)
}
