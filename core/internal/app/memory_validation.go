package app

import (
	"net/url"
	"workdesk/core/internal/storage"
)

// A walk lives only for a single read in a single database snapshot. Do not
// retain it on App or Session: even the next operation in a write transaction
// must see withdrawals, changes of grants and new room messages.
type memoryWalk struct {
	session  *storage.Session
	rooms    map[string]discussionView
	verified map[memoryVisit]bool
}

type discussionView struct {
	project, title, path string
	deleted              bool
	messages             map[string]map[string]any
}

// A deeper path has a smaller remaining ancestry budget. A shallower success
// must never let a deep (or cyclic) path skip its depth check.
type memoryVisit struct {
	id         string
	revision   int64
	depth      int
	project    string
	historical bool
	sources    string
}

func newMemoryWalk(s *storage.Session) *memoryWalk {
	return &memoryWalk{session: s, rooms: make(map[string]discussionView), verified: make(map[memoryVisit]bool)}
}

func (walk *memoryWalk) discussion(id string) (discussionView, error) {
	if room, ok := walk.rooms[id]; ok {
		return room, nil
	}
	raw, err := memoryJSON(walk.session, "discussion_room", id)
	if err != nil {
		return discussionView{}, err
	}
	room := discussionView{project: str(raw["project_id"]), title: str(raw["title"]),
		deleted: str(raw["state"]) == "DELETED" || raw["deleted"] == true, messages: make(map[string]map[string]any)}
	if location, ok := raw["location"].(map[string]any); ok && str(location["chat_id"]) != "" {
		room.path = "#workspace/" + url.PathEscape(str(location["chat_id"])) + "/" + url.PathEscape(str(location["channel"])) + "/"
	}
	for _, msg := range anyRows(raw["messages"]) {
		id := str(msg["id"])
		if _, exists := room.messages[id]; !exists {
			room.messages[id] = msg
		}
	}
	// Bound retention during a sweep across unrelated projects.
	if len(walk.rooms) < 8 {
		walk.rooms[id] = room
	}
	return room, nil
}

func (walk *memoryWalk) checkSaved(row memoryRecord, depth int, historical bool) bool {
	if row.State == "DELETED" || depth > 12 {
		return false
	}
	key := memoryVisit{row.ID, row.Revision, depth, row.Project, historical, memoryHash(row.Sources)}
	if row.ID != "" && walk.verified[key] {
		return true
	}
	if !walk.live(row, depth) {
		return false
	}
	if row.ID != "" {
		walk.verified[key] = true
	}
	return true
}
