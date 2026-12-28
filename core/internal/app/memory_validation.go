package app

import (
	"encoding/json"
	"errors"
	"net/url"
	"workdesk/core/internal/storage"
)

// A walk lives only for a single read in a single database snapshot. Do not
// retain it on App or Session: even the next operation in a write transaction
// must see withdrawals, changes of grants and new room messages.
type memoryWalk struct {
	session  *storage.Session
	rooms    map[string]discussionView
	tasks    map[string]taskSourceView
	verified map[memoryVisit]bool
	versions map[string]int64
}

type discussionView struct {
	project, title, path, channel string
	deleted                       bool
	messages                      map[string]map[string]any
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
	return &memoryWalk{session: s, rooms: make(map[string]discussionView), tasks: make(map[string]taskSourceView), verified: make(map[memoryVisit]bool), versions: make(map[string]int64)}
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
		room.channel = str(location["channel"])
		room.path = "#workspace/" + url.PathEscape(str(location["chat_id"])) + "/" + url.PathEscape(str(location["channel"])) + "/"
	}
	messages := anyRows(raw["messages"])
	if markLegacyReplies(messages, room.channel) {
		room.title = "讨论原文"
	}
	for _, msg := range messages {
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

// Many memories may cite the same long task. Only its immutable source metadata
// is shared within this read. Check project scope and reply ancestry on every use.
type taskSourceView struct {
	project, title, goal, href string
	activity                   bool
}

func (walk *memoryWalk) taskSource(id string) (taskSourceView, error) {
	if row, ok := walk.tasks[id]; ok {
		return row, nil
	}
	var row taskSourceView
	s := walk.session
	rows, e := s.Execute("SELECT title,project_id,spec FROM tasks WHERE id=? AND NOT EXISTS(SELECT 1 FROM collaboration WHERE kind='display' AND id='display:task:'||tasks.id AND json_extract(data,'$.deleted'))", []any{id})
	if e != nil {
		return row, e
	}
	if len(rows.Rows) != 1 {
		return row, errors.New("本机工作来源已删除或范围不符")
	}
	var spec map[string]any
	if json.Unmarshal([]byte(str(rows.Rows[0][2])), &spec) != nil {
		return row, errRestricted
	}
	meta, _ := spec["cooperative"].(map[string]any)
	// The original discussion is the only safe locator for selected history.
	if restrictedRecord(meta) || str(meta["room_id"]) != "" {
		return row, errRestricted
	}
	row.title, row.project, row.goal = str(rows.Rows[0][0]), str(rows.Rows[0][1]), str(spec["goal"])
	row.href = "#work/task/" + url.PathEscape(id)
	work, workErr := memoryJSON(s, "workspace_work", "workspace-work:"+id)
	if workErr == nil {
		if protectedWork(work) {
			return row, errRestricted
		}
		origin, _ := work["origin"].(map[string]any)
		if str(origin["chat_id"]) != "" && str(origin["channel"]) != "" && str(work["id"]) != "" {
			row.href = "#workspace/" + url.PathEscape(str(origin["chat_id"])) + "/" + url.PathEscape(str(origin["channel"])) + "/work/task/" + url.PathEscape(str(work["id"]))
			row.activity = true
		}
	}
	if work["privacy_review"] != "resolved" && (noRecord.MatchString(row.goal) || pairOnly.MatchString(row.goal)) {
		return row, errRestricted
	}
	if item := str(meta["item_id"]); item != "" {
		if protectedItem(s, item) {
			return row, errRestricted
		}
		row.href = "#work-items/item/" + url.PathEscape(item) + "/record"
		row.activity = false
	}
	if len(walk.tasks) < 256 {
		walk.tasks[id] = row
	}
	return row, nil
}
