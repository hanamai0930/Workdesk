package app

import (
	"errors"
	"net/url"
	"regexp"
	"sort"
	"strings"
	"unicode/utf8"

	"workdesk/core/internal/storage"
)

// Identity belongs to the partner, never a display name, account or a role in a group.
func partnerName(id string) string {
	switch id {
	case "openai":
		return "codex"
	case "anthropic":
		return "claude"
	case "xai":
		return "grok"
	default:
		return id
	}
}
func knownReader(id string) bool {
	switch id {
	case "codex", "deepseek", "claude", "gemini", "glm", "kimi", "grok", "qwen":
		return true
	}
	return false
}

func authorizedPair(s *storage.Session, q url.Values) bool {
	who := q.Get("partner_id")
	if !knownReader(who) {
		return false
	}
	if id := q.Get("room_id"); id != "" {
		room, e := memoryJSON(s, "discussion_room", id)
		if e != nil || room["deleted"] == true || room["state"] == "DELETED" {
			return false
		}
		loc, _ := room["location"].(map[string]any)
		return str(loc["channel"]) == who && str(room["project_id"]) == q.Get("project_id")
	}
	if id := q.Get("dialogue_id"); id != "" {
		chat, e := memoryJSON(s, "ui_chat", id)
		return e == nil && chat["deleted"] != true && partnerName(str(chat["provider"])) == who && chat["route"] == "api"
	}
	return false
}

// A persisted span is a range in Unicode code points. Never concatenate a protected
// gap into an apparent continuous quotation. Invalid ranges fail closed.
var noRecord = regexp.MustCompile("(?i)禁记|不要记|不准记|禁止记|别记|不许记|不得记|不能记|不必记住|不需要记住|无需记住|不要写入记忆|不进记忆|不要保存|别保存|不要形成记忆|do not remember|don't remember")
var pairOnly = regexp.MustCompile("(?i)只(?:希望|想|让|给|能让)?你(?:一个人)?(?:记|知道|看)|仅(?:限)?你(?:我)?(?:可读|知道|记|看)|仅两人可读|不共享|不公开|不要分享|别告诉|保密|私密|仅你我|只限你我|只给你看|只在我们之间|keep (?:it|this) private")
var errRestricted = errors.New("该来源不允许用于当前记忆范围")

func sourceSegments(message map[string]any, text, channel string) (map[string]string, bool) {
	raw, has := message["memory_privacy"]
	if !has {
		// Old messages have no independently verified boundaries.
		if noRecord.MatchString(text) {
			return nil, true
		}
		if pairOnly.MatchString(text) {
			if knownReader(channel) {
				return map[string]string{"pair:" + channel: text}, true
			}
			return nil, true
		}
		return map[string]string{"": text}, false
	}
	policy, ok := raw.(map[string]any)
	if !ok {
		return nil, true
	}
	parts := map[string]string{}
	owner := str(policy["partner_id"])
	pair := knownReader(owner) && owner == channel
	spans := anyRows(policy["spans"])
	if len(spans) == 0 {
		if pair && policy["forbidden"] != true && !noRecord.MatchString(text) {
			parts["pair:"+owner] = text
		}
		return parts, true
	}
	chars := []rune(text)
	add := func(key, value string) {
		value = strings.Trim(value, " \r\n\t。！？!?；;")
		if value == "" {
			return
		}
		if parts[key] != "" {
			parts[key] += " … "
		}
		parts[key] += value
	}
	next := 0
	for _, span := range spans {
		lo, hi := int(number(span["start"])), int(number(span["end"]))
		if lo < next || hi <= lo || hi > len(chars) || span["mode"] != "private" && span["mode"] != "forbidden" {
			return nil, true
		}
		add("shared", string(chars[next:lo]))
		if span["mode"] == "private" && pair {
			add("pair:"+owner, string(chars[lo:hi]))
		}
		next = hi
	}
	add("shared", string(chars[next:]))
	if pairOnly.MatchString(parts["shared"]) || noRecord.MatchString(parts["shared"]) {
		delete(parts, "shared")
	}
	return parts, true
}

// Require an independent source for a reply to a protected question, including
// legacy turns that predate stored spans. Only the in-memory read view changes.
func markLegacyReplies(messages []map[string]any, channel string) bool {
	hidden := map[string]bool{}
	previous, anyLimited := false, false
	for _, m := range messages {
		role := str(m["role"])
		text := str(m["content"])
		if text == "" {
			text = str(m["text"])
		}
		limited := m["memory_privacy"] != nil
		if role == "user" || role == "human" {
			if !limited {
				_, limited = sourceSegments(m, text, channel)
			}
			previous = limited
		} else if !limited {
			source, _ := m["source"].(map[string]any)
			parent := str(source["in_reply_to"])
			if parent == "" && previous || parent != "" && hidden[parent] {
				m["memory_privacy"] = map[string]any{"forbidden": true}
				limited = true
			}
		}
		if limited {
			hidden[str(m["id"])] = true
			anyLimited = true
		}
	}
	return anyLimited
}

func protectedItem(s *storage.Session, id string) bool {
	row, err := memoryJSON(s, "workspace_collaboration", "workspace-collaboration:"+id)
	return err == nil && row["memory_privacy"] != nil
}

func protectedWork(row map[string]any) bool {
	if row["memory_privacy"] != nil {
		return true
	}
	for _, instruction := range anyRows(row["instructions"]) {
		if _, limited := sourceSegments(instruction, str(instruction["text"]), ""); limited {
			return true
		}
	}
	return false
}

func restrictSource(ref *memorySource, message map[string]any, text, channel string) error {
	chunks, limited := sourceSegments(message, text, channel)
	if !limited && ref.Segment == "" {
		return nil
	}
	body, ok := chunks[ref.Segment]
	if !ok || body == "" {
		return errRestricted
	}
	ref.Quote = body
	return nil
}

func checkMemoryAudience(s *storage.Session, row memoryRecord) error {
	for _, ref := range row.Sources {
		owner := ""
		if strings.HasPrefix(ref.Segment, "pair:") {
			owner = strings.TrimPrefix(ref.Segment, "pair:")
		}
		if ref.Kind == "memory" {
			source, e := getMemory(s, row.Project, ref.ID, ref.Revision, true)
			if e != nil {
				return e
			}
			owner = source.PrivatePartner
		}
		if ref.Kind == "user_input" {
			input, e := memoryJSON(s, "memory_user_input", ref.ID)
			if e != nil {
				return e
			}
			owner = str(input["private_partner"])
		}
		if owner != "" && owner != row.PrivatePartner {
			return errRestricted
		}
	}
	return nil
}

func editorialFields(row *memoryRecord, p map[string]any) error {
	if id, ok := p["private_partner"]; ok {
		if row.Revision > 0 && row.PrivatePartner != str(id) {
			return errors.New("已有记忆不能通过改写变更读者范围")
		}
		row.PrivatePartner = str(id)
	}
	if row.PrivatePartner != "" && !knownReader(row.PrivatePartner) {
		return errors.New("请指定仅两人可读的伙伴")
	}
	if v, ok := p["retained"].(bool); ok {
		row.Retained = v
	}
	if _, ok := p["category"]; !ok && row.Category == "" && row.PrivatePartner == "" {
		return nil
	}
	for field, target := range map[string]*string{"category": &row.Category, "detail": &row.Detail, "status": &row.Status} {
		if v, ok := p[field]; ok {
			*target = strings.TrimSpace(str(v))
		}
	}
	if id, ok := p["applies_to"]; ok {
		if str(id) != "" && (row.Category != "preference" || !knownReader(str(id))) {
			return errors.New("请核对偏好适用的伙伴")
		}
		row.AppliesTo = str(id)
	}
	row.Author = "user"
	row.Occurred = now()
	if row.Revision == 0 && p["retained"] == nil {
		row.Retained = true
	}
	if row.Category == "topic" && row.TopicID == "" {
		row.TopicID = row.ID
	}
	return validateEditorial(*row)
}
func validateEditorial(row memoryRecord) error {
	switch row.Category {
	case "profile", "preference", "topic", "recent":
	case "project", "experience":
		if row.Project == "" {
			return errors.New("项目和经验记忆需要关联项目")
		}
	default:
		return errors.New("请选择一种记忆类别")
	}
	switch row.Status {
	case "", "idea", "decided", "tried", "verified", "reference", "done", "pending":
	default:
		return errors.New("记忆进展无效")
	}
	if utf8.RuneCountInString(row.Detail) > 4000 {
		return errors.New("展开正文最多 4000 字")
	}
	return nil
}
func correctMemory(s *storage.Session, command string, row memoryRecord, p map[string]any) (map[string]any, error) {
	body := strings.TrimSpace(str(p["body"]))
	if row.State != "ACTIVE" || number(p["revision"]) != row.Revision || !liveMemory(s, row, 0) || body == "" || utf8.RuneCountInString(body) > memoryBriefLimit {
		return nil, errors.New("请核对当前记忆版本和更正内容")
	}
	at := now()
	input := map[string]any{"id": command, "text": body, "private_partner": row.PrivatePartner, "at": at, "command_id": command}
	if e := putMemoryObject(s, "memory_user_input", command, input); e != nil {
		return nil, e
	}
	row.Sources = []memorySource{{Kind: "user_input", ID: command, Hash: textMemoryHash(body), Revision: 1, Role: "user", At: at}}
	row.Reason = strings.TrimSpace(str(p["reason"]))
	if utf8.RuneCountInString(row.Reason) > 200 {
		return nil, errors.New("更正依据最多 200 字")
	}
	if p["status"] != nil {
		row.Status = str(p["status"])
	}
	if e := validateEditorial(row); e != nil {
		return nil, e
	}
	row.Author = "user"
	row.Body = body
	row.Detail = ""
	row.Occurred = at
	row.Formation = "explicit"
	if e := writeMemory(s, &row, command); e != nil {
		return nil, e
	}
	return map[string]any{"memory_id": row.ID, "project_id": row.Project, "revision": row.Revision, "state": row.State}, nil
}

func recentAge(row memoryRecord, at float64) float64 {
	if row.Category != "recent" || row.Retained || row.Occurred <= 0 || row.Status != "done" && row.Status != "reference" {
		return 0
	}
	return (at - row.Occurred) / 86400
}
func expiredRecent(row memoryRecord, at float64) bool { return recentAge(row, at) >= 30 }
func compactRecent(row *memoryRecord, at float64) {
	if recentAge(*row, at) >= 7 {
		row.Faded = true
		row.Detail = ""
	}
}

// A named project can be recalled from a casual conversation. Attach no other
// project's general instructions or knowledge grants to the request.
func readingScope(s *storage.Session, row memoryRecord, project, partner, room, dialogue, topic string, q url.Values) bool {
	if row.Category == "" || row.RecordType == "user_instruction" {
		return memoryApplies(row, project, partner, room, dialogue)
	}
	if row.Project != "" && row.Project != project {
		if topic == "" || row.PrivatePartner != "" || row.Category != "project" && row.Category != "experience" {
			return false
		}
		if len([]rune(row.Title)) >= 3 && strings.Contains(strings.ToLower(topic), strings.ToLower(row.Title)) {
			return true
		}
		if !q.Has("named:" + row.Project) {
			value := ""
			r, e := s.Execute("SELECT name FROM projects WHERE id=?", []any{row.Project})
			if e == nil && len(r.Rows) == 1 {
				value = str(r.Rows[0][0])
			}
			q.Set("named:"+row.Project, value)
		}
		name := q.Get("named:" + row.Project)
		return utf8.RuneCountInString(name) >= 2 && strings.Contains(strings.ToLower(topic), strings.ToLower(name))
	}
	return true
}

func attachEvidence(walk *memoryWalk, row *memoryRecord, topic, room, partner string) {
	row.Detail = "" // long narrative and history remain on the local detail route
	if row.Category == "" {
		return
	}
	rank := func(ref memorySource) int {
		layer := 2
		if room != "" && ref.Room == room {
			layer = 0
		}
		if ref.Partner != partner {
			layer++
		}
		return layer
	}
	sort.SliceStable(row.Sources, func(i, j int) bool { return rank(row.Sources[i]) < rank(row.Sources[j]) })
	if len(row.Sources) > 4 {
		row.Sources = row.Sources[:4]
	}
	for i, ref := range row.Sources {
		ref.Title = ""
		if ref.Segment != "" {
			ref.Href = ""
			ref.Hash = ""
		}
		if strings.HasPrefix(ref.Segment, "pair:") && row.PrivatePartner == "" {
			row.Sources = nil
			return
		}
		switch ref.Kind {
		case "memory", "material", "knowledge", "resource", "work_item":
			// A catalog entry is a locator, not proof that the file exists.
			ref.Unavailable = true
		default:
			original, e := walk.resolve(row.Project, row.Sources[i], 0)
			if e != nil || original.Quote == "" {
				ref.Unavailable = true
			} else {
				ref.Excerpt = memoryExcerpt(original.Quote, topic, 280)
			}
		}
		row.Sources[i] = ref
	}
}
