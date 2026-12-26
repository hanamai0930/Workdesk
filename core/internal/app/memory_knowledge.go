package app

import (
	"crypto/sha1"
	"encoding/json"
	"fmt"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"unicode"
	"workdesk/core/internal/storage"
)

// Only explicitly granted, live knowledge pages qualify. No reindex, network
// call, grant write, or fallback from an empty scope to the whole library.
const knowledgePagesSQL = `
SELECT r.id,r.revision,r.collection_id,r.title,r.body,
       json_extract(g.data,'$.revision'),json_extract(g.data,'$.authorization_id')
FROM projects p
JOIN collaboration g ON g.kind='knowledge_scope_v1' AND g.id='knowledge_scope_v1:'||p.id
JOIN json_each(g.data,'$.collection_ids') c
JOIN resource_space_collections a ON a.id=c.value
JOIN resource_space_items r ON r.collection_id=a.id
WHERE p.id=? AND json_extract(g.data,'$.project_id')=p.id
  AND json_type(g.data,'$.collection_ids')='array'
  AND json_extract(g.data,'$.revision')>0 AND json_extract(g.data,'$.authorization_id')<>''
  AND r.kind='page' AND r.trashed_at IS NULL AND r.revision>0 AND trim(r.body)<>''
  AND EXISTS (SELECT 1 FROM json_each(r.tags) WHERE value IN ('专业知识','长期共识')) `

// Match specific terms and adjacent Han characters even in unsegmented prose.
// Cap both query work and the number of page bodies crossing the SQL boundary.
func knowledgeTerms(topic string) map[string]int {
	terms := map[string]int{}
	for _, w := range strings.FieldsFunc(strings.ToLower(topic), func(r rune) bool { return !unicode.IsLetter(r) && !unicode.IsDigit(r) }) {
		if len(terms) >= 24 {
			break
		}
		chars := []rune(w)
		for i := 0; i < len(chars) && len(terms) < 24; {
			han := unicode.Is(unicode.Han, chars[i])
			end := i + 1
			for end < len(chars) && unicode.Is(unicode.Han, chars[end]) == han {
				end++
			}
			if !han {
				word := string(chars[i:end])
				if end-i >= 2 && end-i <= 48 && strings.Trim(word, "0123456789") != "" &&
					!strings.Contains(" an as at be by do he if in is it me my of on or so to up us we the how why are can and for you that what this with please about ", " "+word+" ") {
					terms[word] = 4
				}
			} else {
				for j := i; j < end-1 && len(terms) < 24; j++ {
					pair := string(chars[j : j+2])
					if strings.Contains(" 帮我 问下 请问 一下 当前 这个 这里 那个 是什 什么 怎么 如何 是否 有没 没有 为什 么的 你觉 觉得 可以 需要 我们 的是 使用 分析 看看 相关 继续 说说 问题 ", " "+pair+" ") {
						continue
					}
					weight := 1
					if end-i == 2 {
						weight = 3
					}
					terms[pair] = max(terms[pair], weight)
				}
			}
			i = end
		}
	}
	return terms
}

// Suppress a status-only message, never a follow-up request in the same turn.
var knowledgeStatus = regexp.MustCompile(
	`^我?(?:只是|仅仅|仅|就)?(?:通知你|告诉你|知会|告知|同步一下|报备|通知[：:，,])|仅供知悉|` +
		`(?:已经|已|刚刚|刚|现已)(?:完成|提交|上交|发送|发出|收到|送到|送达|到达|更新|上传|交付|签收|归档|发布|处理完|结束|办妥)(?:了|啦)?[。.!！\s]*$`)
var knowledgeRequest = regexp.MustCompile(
	`[?？吗]|如何|怎么|什么|是否|为何|多少|哪个|哪些|能否|要不要|帮我|麻烦|帮忙|需要你|能不能|记得|查一下|看一下|看看|检查一下|确认一下|` +
		`(?:^|[，,。；;：:\s])(?:再|也|顺便|还要|另外)?(?:请|按|把|查询|查找|检查|核对|找出|给我|补充|修改|整理|继续|对照|解释|分析|提供)`)

// Related vocabulary is weak evidence. Require two different facets plus
// independent subject evidence in the title, never a synonym alone.
var knowledgeWordGroups = [][]string{
	{"报告", "小结", "总结", "汇报"},
	{"格式", "写法", "体例", "版式"},
	{"步骤", "流程", "次序", "顺序"},
	{"移交", "交接", "交付"},
	{"要求", "规范", "标准", "准则"},
	{"核对", "复核", "校验", "检查"},
	{"期限", "时限", "截止"},
	{"存档", "归档", "留存"},
}

// For an explicit reference to a prior convention, allow a compact rewording
// retaining three distinct content characters in order within five positions.
// The same characters scattered around a page are not evidence of a phrase.
func knowledgePhrase(text string, terms map[string]int, visit func([3]rune, string) bool) bool {
	var window [5]rune
	for _, r := range text {
		if !unicode.Is(unicode.Han, r) {
			window = [5]rune{}
			continue
		}
		copy(window[:], window[1:])
		window[4] = r
		if _, ok := terms[string(r)]; !ok {
			continue
		}
		for j := 2; j <= 3; j++ {
			if _, ok := terms[string(window[j])]; !ok || window[j] == r {
				continue
			}
			for i := j - 2; i < j; i++ {
				if _, ok := terms[string(window[i])]; ok && window[i] != window[j] && window[i] != r &&
					visit([3]rune{window[i], window[j], r}, string(window[i:])) {
					return true
				}
			}
		}
	}
	return false
}

func knowledgeParaphrase(s *storage.Session, project, topic string) [][]any {
	if len(topic) > 512 {
		return nil
	}
	previous := memoryContains(topic, "记得", "上次", "之前", "以前", "原来", "说好", "约定", "惯例", "照旧")
	terms := map[string]int{}
	groups := 0
	for i, words := range knowledgeWordGroups {
		if memoryContains(topic, words...) {
			groups++
			for _, word := range words {
				terms[word] = i + 1
				topic = strings.ReplaceAll(topic, word, " ")
			}
		}
	}
	if !previous && groups < 2 {
		return nil
	}
	for _, r := range topic {
		if len(terms) >= 36 {
			break
		}
		if unicode.Is(unicode.Han, r) && !strings.ContainsRune("我们你他她它的了是把按将给对和在上下来去个吗么怎还就要再先后这那用请帮以之原前说好过次记得约定", r) {
			terms[string(r)] = 0
		}
	}
	patterns := map[[3]rune]bool{}
	if previous {
		knowledgePhrase(topic, terms, func(p [3]rune, _ string) bool { patterns[p] = true; return false })
	}
	if len(patterns) == 0 && groups < 2 {
		return nil
	}
	encoded, _ := json.Marshal(terms)
	query := `WITH pages AS (` + knowledgePagesSQL + `)
    SELECT p.*, COUNT(DISTINCT NULLIF(t.value,0)) facets,
           MAX(t.key) FILTER (WHERE t.value>0 AND instr(p.body,t.key)>0) anchor
    FROM pages p JOIN json_each(?) t
    WHERE instr(p.title,t.key)>0 OR instr(p.body,t.key)>0
    GROUP BY p.id
    HAVING MAX(t.value=0 AND instr(p.title,t.key)>0)
       AND (facets>=2 OR (? AND SUM(t.value=0)>=3))
    LIMIT 5`
	candidates, err := s.Execute(query, []any{project, string(encoded), len(patterns)})
	if err != nil || len(candidates.Rows) >= 5 {
		return nil // Cannot prove uniqueness when the candidate set was capped.
	}
	var selected [][]any
	for _, row := range candidates.Rows {
		if number(row[7]) < 2 && !knowledgePhrase(str(row[3])+" "+str(row[4]), terms, func(p [3]rune, phrase string) bool {
			if !patterns[p] {
				return false
			}
			row[8] = phrase
			return true
		}) {
			continue
		}
		if len(selected) > 0 {
			return nil
		}
		selected = append(selected, row)
	}
	return selected
}

func knowledgePointer(project string, row []any) map[string]any {
	source := str(row[0])
	return map[string]any{
		"record_type": "knowledge", "id": "knowledge:" + memoryHash([]any{project, source, row[1], row[2], row[5], row[6], textMemoryHash(str(row[4]))}),
		"project_id": project, "source_id": source, "revision": number(row[1]), "collection_id": str(row[2]),
		"scope_revision": number(row[5]), "authorization_id": str(row[6]), "href": "#resources/item/" + url.PathEscape(source),
	}
}

// WorkspaceChats._room uses UUIDv5(NAMESPACE_URL, ...). This is an
// existing database key, independent of authorization and document digests.
func workspaceRoomKey(chat, channel string) string {
	const namespaceURL = "\x6b\xa7\xb8\x11\x9d\xad\x11\xd1\x80\xb4\x00\xc0\x4f\xd4\x30\xc8"
	b := sha1.Sum([]byte(namespaceURL + "workdesk-workspace-chat:" + chat + ":" + channel))
	b[6] = b[6]&0x0f | 0x50
	b[8] = b[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

// A knowledge page belongs to its author. Sharing it with a partner still
// depends on the original turn, whose privacy can change without a new revision.
func (walk *memoryWalk) knowledgeShareable(id string) bool {
	rows, err := walk.session.Execute("SELECT data FROM collaboration WHERE kind='knowledge_origin_v1' AND id=?", []any{"knowledge_origin_v1:" + id})
	if err != nil {
		return false
	}
	if len(rows.Rows) == 0 {
		return true
	} // Independently written page.
	var src struct {
		Kind, Href string
		Revision   int64
		Digest     string `json:"text_sha256"`
		Start, End *int
	}
	if json.Unmarshal([]byte(str(rows.Rows[0][0])), &src) != nil {
		return false
	}
	if src.Kind == "memory" && strings.HasPrefix(src.Href, "#resources/memory?") {
		q, err := url.ParseQuery(strings.TrimPrefix(src.Href, "#resources/memory?"))
		if err != nil || len(q) != 3 || q.Get("id") == "" || q.Get("project_id") == "" {
			return false
		}
		revision, err := strconv.ParseInt(q.Get("revision"), 10, 64)
		if err != nil || revision <= 0 {
			return false
		}
		row, err := getMemory(walk.session, q.Get("project_id"), q.Get("id"), revision, false)
		if err != nil || row.ID != q.Get("id") || row.State != "ACTIVE" || row.PrivatePartner != "" ||
			memoryHistoryOnly(row) || blockedMemorySource(walk.session, memorySource{Kind: "memory", ID: row.ID}) {
			return false
		}
		superseded, err := walk.session.Execute("SELECT 1 FROM collaboration WHERE kind=? AND json_extract(data,'$.supersedes')=? AND json_extract(data,'$.state')='ACTIVE' LIMIT 1", []any{memoryKind, row.ID})
		return err == nil && len(superseded.Rows) == 0
	}
	if src.Kind != "message" {
		return false
	}
	path := strings.Split(src.Href, "/")
	if len(path) != 6 || path[0] != "#workspace" || (path[3] != "chat" && path[3] != "work") || path[4] != "message" {
		return false
	}
	room, err := walk.discussion(workspaceRoomKey(path[1], path[2]))
	if err != nil || room.deleted || room.path != strings.Join(path[:3], "/")+"/" {
		return false
	}
	messageID, err := url.PathUnescape(path[5])
	msg := room.messages[messageID]
	text := str(msg["text"])
	if err != nil || msg == nil || number(msg["revision"]) != src.Revision || textMemoryHash(text) != src.Digest {
		return false
	}
	segments, limited := sourceSegments(msg, text, room.channel)
	if !limited {
		return true
	}
	// A public selection in an otherwise restricted turn remains public.
	if segments["shared"] == "" || src.Start == nil || src.End == nil || *src.Start < 0 || *src.Start >= *src.End || *src.End > len([]rune(text)) {
		return false
	}
	policy, _ := msg["memory_privacy"].(map[string]any)
	for _, span := range anyRows(policy["spans"]) {
		if number(span["start"]) < int64(*src.End) && number(span["end"]) > int64(*src.Start) {
			return false
		}
	}
	return true
}

func (walk *memoryWalk) authorizedKnowledge(project, topic string) []map[string]any {
	return walk.lookupKnowledge(project, topic, nil)
}

// An explicit lookup can replace the query or focus one page. It uses the
// same grant, provenance, revision and withdrawal checks as initial recall.
func (walk *memoryWalk) lookupKnowledge(project, topic string, lookup map[string]any) []map[string]any {
	s := walk.session
	result := []map[string]any{}
	topic = strings.TrimSpace(topic)
	if project == "" {
		return result
	}
	limit := 300
	if lookup != nil {
		topic = strings.TrimSpace(str(lookup["query"]))
		if len([]rune(topic)) > 160 {
			return result
		}
		if source := str(lookup["source_id"]); source != "" {
			rows, err := s.Execute(knowledgePagesSQL+" AND r.id=?", []any{project, source})
			if err != nil || len(rows.Rows) != 1 || !walk.knowledgeShareable(source) {
				return result
			}
			page := knowledgePointer(project, rows.Rows[0])
			page["title"] = str(rows.Rows[0][3])
			page["body"] = memoryExcerpt(str(rows.Rows[0][4]), topic, 8192)
			return append(result, page)
		}
		limit = 1500
	} else if knowledgeStatus.MatchString(topic) && !knowledgeRequest.MatchString(topic) {
		return result
	}
	terms := knowledgeTerms(topic)
	if len(terms) == 0 {
		return result
	}
	jsonTerms, _ := json.Marshal(terms)
	query := `WITH pages AS (` + knowledgePagesSQL + `)
    SELECT p.*, SUM(t.value) score, MAX(t.key) FILTER (WHERE instr(lower(p.body),t.key)>0) anchor
    FROM pages p JOIN json_each(?) t
    WHERE CASE WHEN t.key GLOB '[a-z0-9][a-z0-9]' OR t.key GLOB '[a-z0-9][a-z0-9][a-z0-9]'
          THEN (' '||lower(p.title)||' '||lower(p.body)||' ') GLOB ('*[^a-z0-9]'||t.key||'[^a-z0-9]*')
          ELSE instr(lower(p.title),t.key)>0 OR instr(lower(p.body),t.key)>0 END
    GROUP BY p.id HAVING SUM(t.value)>=2 ORDER BY score DESC,p.id LIMIT 5`
	rows, e := s.Execute(query, []any{project, string(jsonTerms)})
	if e != nil {
		return result
	}
	if len(rows.Rows) == 0 {
		rows.Rows = knowledgeParaphrase(s, project, topic)
	}
	seen := map[string]bool{}
	for _, row := range rows.Rows {
		body := memoryExcerpt(str(row[4]), str(row[8]), limit)
		if seen[body] || !walk.knowledgeShareable(str(row[0])) {
			continue
		}
		seen[body] = true
		page := knowledgePointer(project, row)
		page["title"] = memoryExcerpt(str(row[3]), "", 80)
		page["body"] = body
		result = append(result, page)
		if len(result) == 2 {
			break
		}
	}
	return result
}

func (walk *memoryWalk) knowledgeAvailable(project string, ref map[string]any) bool {
	s := walk.session
	if project == "" || str(ref["project_id"]) != project || ref["record_type"] != "knowledge" || str(ref["source_id"]) == "" {
		return false
	}
	rows, e := s.Execute(knowledgePagesSQL+" AND r.id=?", []any{project, str(ref["source_id"])})
	if e != nil || len(rows.Rows) != 1 || !walk.knowledgeShareable(str(ref["source_id"])) {
		return false
	}
	current := knowledgePointer(project, rows.Rows[0])
	for _, key := range []string{"id", "collection_id", "authorization_id"} {
		if str(ref[key]) != str(current[key]) {
			return false
		}
	}
	return number(ref["revision"]) == number(current["revision"]) && number(ref["scope_revision"]) == number(current["scope_revision"])
}
