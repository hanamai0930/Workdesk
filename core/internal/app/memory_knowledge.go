package app

import (
	"encoding/json"
	"net/url"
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
				if end-i >= 3 && end-i <= 48 && strings.Trim(word, "0123456789") != "" &&
					!strings.Contains(" the how why are can and for you that what this with please about ", " "+word+" ") {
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

func knowledgePointer(project string, row []any) map[string]any {
	source := str(row[0])
	return map[string]any{
		"record_type": "knowledge", "id": "knowledge:" + memoryHash([]any{project, source, row[1], row[2], row[5], row[6], textMemoryHash(str(row[4]))}),
		"project_id": project, "source_id": source, "revision": number(row[1]), "collection_id": str(row[2]),
		"scope_revision": number(row[5]), "authorization_id": str(row[6]), "href": "#resources/item/" + url.PathEscape(source),
	}
}

func authorizedKnowledge(s *storage.Session, project, topic string) []map[string]any {
	result := []map[string]any{}
	if project == "" {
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
    WHERE instr(lower(p.title),t.key)>0 OR instr(lower(p.body),t.key)>0
    GROUP BY p.id HAVING SUM(t.value)>=2 ORDER BY score DESC,p.id LIMIT 5`
	rows, e := s.Execute(query, []any{project, string(jsonTerms)})
	if e != nil {
		return result
	}
	seen := map[string]bool{}
	for _, row := range rows.Rows {
		body := memoryExcerpt(str(row[4]), str(row[8]), 300)
		if seen[body] {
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

func knowledgeAvailable(s *storage.Session, project string, ref map[string]any) bool {
	if project == "" || str(ref["project_id"]) != project || ref["record_type"] != "knowledge" || str(ref["source_id"]) == "" {
		return false
	}
	rows, e := s.Execute(knowledgePagesSQL+" AND r.id=?", []any{project, str(ref["source_id"])})
	if e != nil || len(rows.Rows) != 1 {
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
