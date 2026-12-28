package app

import (
	"errors"
	"net/url"
	"regexp"
	"regexp/syntax"
	"sort"
	"strings"
	"unicode"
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
// Keep the same conservative fallback for legacy rows as the message writer.
// A document name like “保密协议” alone does not restrict its discussion.
type directivePattern struct {
	pattern, anchored *regexp.Regexp
	starts            map[rune]bool
}

// The directive expressions have several alternatives. On a long transcript
// skip offsets which cannot start any branch, then check the full rule there.
// Unknown or nullable prefixes always fall back to the ordinary search.
func newDirectivePattern(expr string) directivePattern {
	p := directivePattern{pattern: regexp.MustCompile(expr)}
	tree, err := syntax.Parse(expr, syntax.Perl)
	if err != nil {
		return p
	}
	starts := map[rune]bool{}
	var collect func(*syntax.Regexp) bool
	collect = func(r *syntax.Regexp) bool {
		switch r.Op {
		case syntax.OpAlternate:
			for _, alt := range r.Sub {
				if !collect(alt) {
					return false
				}
			}
		case syntax.OpConcat, syntax.OpCapture:
			return collect(r.Sub[0])
		case syntax.OpLiteral:
			first := r.Rune[0]
			starts[first] = true
			if r.Flags&syntax.FoldCase != 0 {
				for c := unicode.SimpleFold(first); c != first; c = unicode.SimpleFold(c) {
					starts[c] = true
				}
			}
		case syntax.OpCharClass:
			for i := 0; i < len(r.Rune); i += 2 {
				if r.Rune[i+1]-r.Rune[i] > 64 {
					return false
				}
				for c := r.Rune[i]; c <= r.Rune[i+1]; c++ {
					starts[c] = true
				}
			}
		default:
			return false
		}
		return true
	}
	if collect(tree) {
		p.starts = starts
		p.anchored = regexp.MustCompile("^(?:" + expr + ")")
	}
	return p
}

func (p directivePattern) matches(text string) bool {
	if len(text) < 2048 || p.anchored == nil {
		return p.pattern.MatchString(text)
	}
	for offset, c := range text {
		if p.starts[c] && p.anchored.MatchString(text[offset:]) {
			return true
		}
	}
	return false
}

var neutralTerms = regexp.MustCompile(`保密(?:协议|条款|合同|制度|法律|法案|义务|条例|政策|声明|守则|规定)|分别记|分别保存|识别记|区别记|特别记`)
var noRecord = newDirectivePattern(`(?i)禁记|(?:不要|不准|禁止|别|不许|不得|不能|不必|不需要|无需|不用|请勿|切勿)(?:再|给我)?(?:把|将)?(?:这|那|上|本|此)?(?:一)?(?:段|条|句|件事|次|部分|个)?(?:话|内容|消息|对话|事情|信息)?(?:记|保存|存下|留存|(?:写|存|录|放|加|纳|收)(?:入|到|进)|形成|作为|用于)(?:到|进|为|入)?(?:长期|你的|个人|共享)?(?:记忆)?|(?:不|别|勿|不要)(?:进|入|留|做|作)(?:长期)?记忆|(?:不|没必要)记住|不记录|不留痕|(?:do not|don['’]t|never) (?:remember|memorize|save|store|record)`)
var pairOnly = newDirectivePattern(`(?i)只(?:希望|想|让|给|能让|能|允许)?你(?:一个人)?(?:可读|记|知道|能看|看)|(?:只有|只让|只限|只给|只在|仅限|仅)(?:你(?:和|与|跟|、)?我|我(?:和|与|跟|、)?你|我们(?:两人|俩|两个|两个人)?|两人|双方)(?:之间|可读|知道|可见|能看|可看|看|知晓|共享|保留|记住)?|仅(?:限)?你(?:可读|知道|记|看|可见)|你知我知|不(?:对外|向外|向其他人|向其他伙伴)?(?:共享|公开|分享|外传|外泄)|(?:不要|不准|禁止|别|不许|不得|不能|请勿|切勿)(?:再|去)?(?:把|将)?(?:这|那|上|本|此)?(?:一)?(?:段|条|句|件事|次|部分|个)?(?:话|内容|消息|对话|事情|信息|记录)?(?:对外|向外|跟别人|跟其他伙伴|向别人|向其他伙伴|给别人|让别人|让其他伙伴)?(?:分享|共享|透露|外传|外泄|转发|转告|公开|告诉|传给|发给|知道|看到|说出去)|保密|私密|keep (?:it|this) (?:private|between us)|(?:do not|don['’]t|never) (?:share|disclose|tell)|between (?:you and me|us)`)

func (p directivePattern) MatchString(text string) bool {
	if !p.matches(text) {
		return false
	}
	return !neutralTerms.MatchString(text) || p.matches(neutralTerms.ReplaceAllString(text, "·"))
}

var errRestricted = errors.New("该来源不允许用于当前记忆范围")

// Only the decision persisted by the owner of this turn can release it.
// Absence of this field identifies pre-review records. Unknown states, including
// an interrupted or malformed decision, must never fall back to guessing.
func awaitingPrivacy(row map[string]any) bool {
	state, exists := row["privacy_review"]
	if !exists {
		return false
	}
	if state != "resolved" {
		return true
	}
	// A manual or inherited restriction is always a whole-message floor.
	if floor, ok := row["privacy_floor"].(map[string]any); ok && len(floor) != 0 {
		policy, _ := row["memory_privacy"].(map[string]any)
		if policy["spans"] != nil || floor["forbidden"] == true && policy["forbidden"] != true {
			return true
		}
		if who := str(floor["partner_id"]); who != "" && policy["partner_id"] != who && policy["forbidden"] != true {
			return true
		}
	}
	return false
}

func restrictedRecord(row map[string]any) bool {
	_, marked := row["memory_privacy"]
	return marked || awaitingPrivacy(row)
}

func sourceSegments(message map[string]any, text, channel string) (map[string]string, bool) {
	if awaitingPrivacy(message) {
		return nil, true
	}
	reviewed := message["privacy_review"] == "resolved"
	raw, has := message["memory_privacy"]
	if !has {
		if reviewed {
			return map[string]string{"": text}, false
		}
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
	if !ok || policy["pending"] == true {
		return nil, true
	}
	parts := map[string]string{}
	owner := str(policy["partner_id"])
	pair := knownReader(owner) && owner == channel
	if reviewed && str(message["privacy_partner"]) != "" && owner != "" && message["privacy_partner"] != owner {
		return nil, true
	}
	spans := anyRows(policy["spans"])
	if raw, hasSpans := policy["spans"]; hasSpans {
		if raw == nil || len(spans) == 0 {
			return nil, true
		}
		// Earlier writers sometimes protected only a heading. Never use the
		// following lines as an independently verified source.
		if number(policy["version"]) != 2 && (reviewed || strings.ContainsAny(text, "\r\n") || noRecord.MatchString(text) && policy["forbidden"] != true) {
			return nil, true
		}
	}
	if len(spans) == 0 {
		if pair && policy["forbidden"] != true && (reviewed || !noRecord.MatchString(text)) {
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
		// anyRows decodes JSON numbers as float64. Strings and fractions
		// must not be truncated into a different shared/hidden boundary.
		start, validStart := span["start"].(float64)
		end, validEnd := span["end"].(float64)
		if !validStart || !validEnd || start != float64(int(start)) || end != float64(int(end)) || span["mode"] == "forbidden" && policy["forbidden"] != true {
			return nil, true
		}
		lo, hi := int(start), int(end)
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
	if !reviewed && (pairOnly.MatchString(parts["shared"]) || noRecord.MatchString(parts["shared"])) {
		delete(parts, "shared")
	}
	if !reviewed && noRecord.MatchString(parts["pair:"+owner]) {
		delete(parts, "pair:"+owner)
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
		limited := restrictedRecord(m)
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
	return err == nil && restrictedRecord(row)
}

func protectedWork(row map[string]any) bool {
	if restrictedRecord(row) {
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
func correctMemory(s *storage.Session, command string, original memoryRecord, p map[string]any) (map[string]any, error) {
	body := strings.TrimSpace(str(p["body"]))
	mode := str(p["mode"])
	if mode == "" {
		mode = "correction"
	}
	if mode != "supplement" && mode != "correction" {
		return nil, errors.New("请选择补充或纠正")
	}
	if original.State != "ACTIVE" || number(p["revision"]) != original.Revision ||
		!liveMemory(s, original, 0) || memoryHistoryOnly(original) || body == "" || utf8.RuneCountInString(body) > memoryBriefLimit {
		return nil, errors.New("请核对当前记忆版本和补充内容")
	}
	replaced, err := s.Execute("SELECT 1 FROM collaboration WHERE kind=? AND json_extract(data,'$.supersedes')=? LIMIT 1", []any{memoryKind, original.ID})
	if err != nil || len(replaced.Rows) != 0 {
		return nil, errors.New("已有更新的纠正，请从当前记忆继续")
	}
	at := now()
	input := map[string]any{"id": command, "text": body, "role": "user", "private_partner": original.PrivatePartner, "at": at, "command_id": command}
	if err := putMemoryObject(s, "memory_user_input", command, input); err != nil {
		return nil, err
	}
	// The parent and user input are independent evidence. Never take scope,
	// links, ownership, record type or a replacement source from the caller.
	row := memoryRecord{
		ID: "memory:" + ID(), State: "ACTIVE", Annotation: mode, Author: "user", Occurred: at,
		Title: original.Title, Body: body, Reason: strings.TrimSpace(str(p["reason"])),
		Area: original.Area, Project: original.Project, Category: original.Category,
		PrivatePartner: original.PrivatePartner, AppliesTo: original.AppliesTo, Retained: original.Retained,
		Condition: original.Condition, Lifecycle: original.Lifecycle, TopicID: original.TopicID,
		Subject: original.Subject, Links: original.Links, WorkID: original.WorkID,
		RecordType: "user_note", Formation: "explicit", Status: original.Status,
		Sources: []memorySource{{Kind: "memory", ID: original.ID, Revision: original.Revision},
			{Kind: "user_input", ID: command, Hash: textMemoryHash(body), Revision: 1, Role: "user", At: at}},
	}
	if mode == "correction" {
		row.Supersedes = original.ID
	}
	if utf8.RuneCountInString(row.Reason) > 200 {
		return nil, errors.New("补充依据最多 200 字")
	}
	if p["status"] != nil {
		row.Status = str(p["status"])
	}
	if row.Category != "" {
		if err := validateEditorial(row); err != nil {
			return nil, err
		}
	}
	row.Sources, err = validateMemorySources(s, row.Project, row.Sources)
	if err != nil {
		return nil, err
	}
	if err := checkMemoryAudience(s, row); err != nil {
		return nil, err
	}
	if !liveMemory(s, row, 0) {
		return nil, errors.New("无法核对原记忆和本次补充的来源")
	}
	if err := writeMemory(s, &row, command); err != nil {
		return nil, err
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
