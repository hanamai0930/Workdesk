package app

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"unicode"

	"workdesk/core/internal/storage"
)

// Access comes from a private HTTP context, never a header or model payload.
type memoryUIKey struct{}

const memoryUIAccess = 1
const memoryConfirmAccess = 2

type memoryLinkRef struct {
	Kind string `json:"kind"`
	ID   string `json:"id"`
}
type memoryPolicy struct {
	IdlePartner    string         `json:"idle_partner"`
	IdleAllowed    bool           `json:"idle_allowed"`
	IdleMinutes    int64          `json:"idle_minutes"`
	IdleConnection string         `json:"idle_connection_revision,omitempty"`
	IdleModel      string         `json:"idle_model,omitempty"`
	LastReview     map[string]any `json:"last_review,omitempty"`
	Revision       int64          `json:"revision"`
	Automatic      bool           `json:"automatic"`
	Recall         bool           `json:"recall"`
}
type memoryChange struct {
	ID         string           `json:"proposal_id"`
	Hash       string           `json:"proposal_hash"`
	Operation  string           `json:"operation"`
	Parameters map[string]any   `json:"parameters"`
	Targets    []map[string]any `json:"targets"`
	Effects    []string         `json:"effects"`
	State      string           `json:"state"`
	Created    float64          `json:"created"`
}

func memoryUIRequest(r *http.Request) bool { v, _ := r.Context().Value(memoryUIKey{}).(bool); return v }
func withMemoryUI(r *http.Request) *http.Request {
	return r.WithContext(context.WithValue(r.Context(), memoryUIKey{}, true))
}
func memoryHash(v any) string {
	raw, _ := json.Marshal(v)
	return fmt.Sprintf("%x", sha256.Sum256(raw))
}
func textMemoryHash(v string) string { return fmt.Sprintf("%x", sha256.Sum256([]byte(v))) }
func memorySourceKey(ref memorySource) string {
	id := ref.ID
	if ref.Segment != "" {
		id += "/" + ref.Segment
	}
	if ref.Version != nil {
		id = ref.Version.Source + "/" + ref.Version.Entry
	}
	if ref.Citation != nil {
		id = ref.Citation.Source + "/" + ref.Citation.Locator
	}
	return memoryHash([]string{ref.Kind, ref.Room, id})
}
func blockedMemorySource(s *storage.Session, ref memorySource) bool {
	if ref.Segment != "" {
		whole := ref
		whole.Segment = ""
		if blockedMemorySource(s, whole) {
			return true
		}
	}
	rows, e := s.Execute("SELECT id FROM collaboration WHERE kind='memory_source_suppression' AND id=?", []any{"memory-source:" + memorySourceKey(ref)})
	return e != nil || len(rows.Rows) > 0
}
func memoryMetadata(row *memoryRecord, p map[string]any) error {
	for key, target := range map[string]*string{"record_type": &row.RecordType, "formation": &row.Formation, "condition": &row.Condition, "lifecycle": &row.Lifecycle, "source_quote": &row.SourceQuote} {
		if v, exists := p[key]; exists {
			*target = str(v)
		}
	}
	if row.RecordType == "" {
		row.RecordType = "user_note"
	}
	if row.Formation == "" {
		row.Formation = "explicit"
	}
	if row.Lifecycle == "" {
		row.Lifecycle = "active"
	}
	if !strings.Contains("|user_note|user_instruction|historical_fact|observation|inference|project_short_term|project_long_term|conversation|", "|"+row.RecordType+"|") {
		return errors.New("记忆内容类型无效")
	}
	if !strings.Contains("|explicit|observed|automatic|", "|"+row.Formation+"|") {
		return errors.New("记忆形成方式无效")
	}
	if !strings.Contains("|active|deferred|abandoned|", "|"+row.Lifecycle+"|") || len([]rune(row.Condition)) > 2000 {
		return errors.New("适用条件或暂缓状态无效")
	}
	if raw, exists := p["links"]; exists {
		b, _ := json.Marshal(raw)
		var links []memoryLinkRef
		if json.Unmarshal(b, &links) != nil || len(links) > 32 {
			return errors.New("记忆关联过多或无效")
		}
		seen := map[string]bool{}
		row.Links = nil
		for _, l := range links {
			if l.ID == "" || len(l.ID) > 256 || !strings.Contains("|project|partner|room|dialogue|", "|"+l.Kind+"|") {
				return errors.New("记忆关联须为准确项目、伙伴、房间或对话")
			}
			key := l.Kind + ":" + l.ID
			if !seen[key] {
				seen[key] = true
				row.Links = append(row.Links, l)
			}
		}
	}
	return nil
}
func readMemoryPolicy(s *storage.Session) (memoryPolicy, error) {
	policy := memoryPolicy{Automatic: true, Recall: true, IdleMinutes: 30}
	rows, e := s.Execute("SELECT data FROM collaboration WHERE kind='memory_policy' AND id='memory-policy'", nil)
	if e != nil {
		return policy, e
	}
	if len(rows.Rows) > 0 {
		e = json.Unmarshal([]byte(str(rows.Rows[0][0])), &policy)
	}
	return policy, e
}
func memoryJSON(s *storage.Session, kind, id string) (map[string]any, error) {
	rows, e := s.Execute("SELECT data FROM collaboration WHERE kind=? AND id=?", []any{kind, id})
	if e != nil {
		return nil, e
	}
	if len(rows.Rows) != 1 {
		return nil, errors.New("本机来源不存在或已删除")
	}
	var v map[string]any
	e = json.Unmarshal([]byte(str(rows.Rows[0][0])), &v)
	return v, e
}
func anyRows(v any) []map[string]any {
	raw, _ := json.Marshal(v)
	var rows []map[string]any
	_ = json.Unmarshal(raw, &rows)
	return rows
}

func memoryChatProject(s *storage.Session, id string, chat map[string]any) string {
	rows, err := s.Execute("SELECT project_id FROM record_scopes WHERE kind='chat' AND record_id=?", []any{id})
	if err == nil && len(rows.Rows) == 1 {
		return str(rows.Rows[0][0])
	}
	if project := str(chat["project_id"]); project != "" {
		return project
	}
	return str(chat["project"])
}
func resolveLocalMemorySource(s *storage.Session, project string, ref memorySource) (memorySource, error) {
	return newMemoryWalk(s).resolve(project, ref, 0)
}
func (walk *memoryWalk) resolve(project string, ref memorySource, depth int) (memorySource, error) {
	s := walk.session
	if depth > 16 {
		return ref, errors.New("来源血缘过深，停止自动提炼")
	}
	var text, role, title, href string
	var at float64
	var revision int64 = 1
	switch ref.Kind {
	case "discussion_message":
		room, e := walk.discussion(ref.Room)
		if e != nil {
			return ref, e
		}
		if room.deleted {
			return ref, errors.New("讨论来源已删除")
		}
		if project != "" && room.project != project {
			return ref, errors.New("讨论来源不属于当前项目")
		}
		m, found := room.messages[ref.ID]
		if !found {
			return ref, errors.New("讨论消息已不存在")
		}
		text = str(m["text"])
		if e := restrictSource(&ref, m, text, room.channel); e != nil {
			return ref, e
		}
		role = str(m["role"])
		if role == "assistant" {
			if source, ok := m["source"].(map[string]any); ok {
				if e := walk.references(append(anyRows(source["memory_references"]), anyRows(source["knowledge_references"])...), depth+1); e != nil {
					return ref, e
				}
				if str(source["task_id"]) != "" {
					if e := walk.derived(str(source["task_id"]), str(source["attempt_id"]), depth+1); e != nil {
						return ref, e
					}
				}
			}
		}
		member, _ := m["member"].(map[string]any)
		ref.Partner = str(member["provider"])
		revision = number(m["revision"])
		if revision < 1 {
			revision = 1
		}
		at, _ = m["at"].(float64)
		title = room.title
		href = "#discussion/" + url.PathEscape(ref.Room)
		if room.path != "" {
			side := "chat"
			if loc, ok := m["location"].(map[string]any); ok && str(loc["side"]) == "work" {
				side = "work"
			}
			href = room.path + side + "/message/" + url.PathEscape(ref.ID)
		}
	case "chat_message", "dialogue_message":
		kind := "ui_chat"
		if ref.Kind == "dialogue_message" {
			kind = "dialogue"
		}
		chat, e := memoryJSON(s, kind, ref.Room)
		if e != nil {
			return ref, e
		}
		if chat["deleted"] == true {
			return ref, errors.New("对话来源已删除")
		}
		owner := str(chat["project_id"])
		if kind == "ui_chat" {
			owner = memoryChatProject(s, ref.Room, chat)
		} else if owner == "" {
			owner = str(chat["project"])
		}
		if project != "" && owner != project {
			return ref, errors.New("对话不属于当前项目")
		}
		ref.Partner = str(chat["provider"])
		messages := anyRows(chat["messages"])
		if markLegacyReplies(messages, partnerName(ref.Partner)) {
			chat["title"] = "对话原文"
		}
		if kind == "ui_chat" {
			messages = append(messages, anyRows(chat["saved_openings"])...)
			if opening, ok := chat["saved_opening"].(map[string]any); ok {
				messages = append(messages, opening)
			}
		}
		found := false
		for i, m := range messages {
			if str(m["id"]) == ref.ID {
				text = str(m["content"])
				if e := restrictSource(&ref, m, text, partnerName(ref.Partner)); e != nil {
					return ref, e
				}
				role = str(m["role"])
				if kind == "ui_chat" && role == "assistant" {
					if chat["route"] == "api" && str(m["state"]) != "" && str(m["state"]) != "COMPLETED" {
						return ref, errors.New("API 聊天回复尚未完整交付")
					}
					// The request carries earlier completed chat messages. Their
					// saved references also constrain re-extracting this reply.
					for _, prior := range messages[:i+1] {
						if str(prior["role"]) != "assistant" {
							continue
						}
						if e := walk.references(anyRows(prior["memory_references"]), depth+1); e != nil {
							return ref, e
						}
					}
				}
				at, _ = m["at"].(float64)
				if at == 0 {
					at, _ = m["created"].(float64)
				}
				found = true
				break
			}
		}
		if !found {
			return ref, errors.New("本机未保存该条对话正文")
		}
		if role == "human" {
			role = "user"
		}
		title = str(chat["title"])
		href = "#chat/" + url.PathEscape(ref.Room)
		if kind == "dialogue" {
			href = "#work/dialogue/" + url.PathEscape(ref.Room)
		}
	case "task_prompt", "task_reply":
		rows, e := s.Execute("SELECT title,project_id,spec FROM tasks WHERE id=? AND NOT EXISTS(SELECT 1 FROM collaboration WHERE kind='display' AND id='display:task:'||tasks.id AND json_extract(data,'$.deleted'))", []any{ref.Room})
		if e != nil {
			return ref, e
		}
		if len(rows.Rows) != 1 || (project != "" && str(rows.Rows[0][1]) != project) {
			return ref, errors.New("本机工作来源已删除或范围不符")
		}
		var authority map[string]any
		if json.Unmarshal([]byte(str(rows.Rows[0][2])), &authority) != nil {
			return ref, errRestricted
		}
		meta, _ := authority["cooperative"].(map[string]any)
		// Discussion prompts contain selected history and instructions. The
		// original room is the only safe locator for their input and reply.
		if restrictedRecord(meta) || str(meta["room_id"]) != "" {
			return ref, errRestricted
		}
		title = str(rows.Rows[0][0])
		href = "#work/task/" + url.PathEscape(ref.Room)
		work, workErr := memoryJSON(s, "workspace_work", "workspace-work:"+ref.Room)
		if workErr == nil {
			if protectedWork(work) {
				return ref, errRestricted
			}
			origin, _ := work["origin"].(map[string]any)
			if str(origin["chat_id"]) != "" && str(origin["channel"]) != "" && str(work["id"]) != "" {
				href = "#workspace/" + url.PathEscape(str(origin["chat_id"])) + "/" + url.PathEscape(str(origin["channel"])) + "/work/task/" + url.PathEscape(str(work["id"]))
				if ref.Kind == "task_reply" {
					href += "/activity/" + url.PathEscape(ref.ID)
				}
			}
		}
		if work["privacy_review"] != "resolved" && (noRecord.MatchString(str(authority["goal"])) || pairOnly.MatchString(str(authority["goal"]))) {
			return ref, errRestricted
		}
		if id := str(meta["item_id"]); id != "" {
			if protectedItem(s, id) {
				return ref, errRestricted
			}
			href = "#work-items/item/" + url.PathEscape(id) + "/record"
		}
		role = "system"
		if ref.Kind == "task_prompt" {
			if ref.ID != ref.Room {
				return ref, errors.New("工作输入来源身份不符")
			}
			var spec map[string]any
			_ = json.Unmarshal([]byte(str(rows.Rows[0][2])), &spec)
			text = str(spec["goal"])
		} else {
			if e := walk.derived(ref.Room, ref.ID, depth+1); e != nil {
				return ref, e
			}
			r, e := s.Execute("SELECT result,started FROM attempts WHERE id=? AND task_id=?", []any{ref.ID, ref.Room})
			if e != nil {
				return ref, e
			}
			if len(r.Rows) != 1 {
				return ref, errors.New("工作回复来源不存在")
			}
			var result map[string]any
			_ = json.Unmarshal([]byte(str(r.Rows[0][0])), &result)
			if restrictedRecord(result) {
				return ref, errRestricted
			}
			text = str(result["answer"])
			at, _ = r.Rows[0][1].(float64)
			role = "assistant"
			if text == "" {
				events, e := s.Execute("SELECT json_extract(payload,'$.text') FROM events WHERE task_id=? AND attempt_id=? AND kind='model_delta' ORDER BY seq", []any{ref.Room, ref.ID})
				if e != nil {
					return ref, e
				}
				for _, event := range events.Rows {
					text += str(event[0])
				}
			}
		}
	case "user_input":
		input, e := memoryJSON(s, "memory_user_input", ref.ID)
		if e != nil {
			return ref, e
		}
		text = str(input["text"])
		role = "user"
		at, _ = input["at"].(float64)
		title = "用户在记忆库中保存的原文"
		href = "#resources/memory"
	case "project_snapshot":
		if project == "" || ref.ID != project {
			return ref, errors.New("项目快照范围无效")
		}
		rows, e := s.Execute("SELECT name,root FROM projects WHERE id=?", []any{project})
		if e != nil {
			return ref, e
		}
		if len(rows.Rows) != 1 {
			return ref, errors.New("项目已不存在")
		}
		text = "项目：" + str(rows.Rows[0][0]) + "\n目录：" + str(rows.Rows[0][1])
		role = "system"
		title = str(rows.Rows[0][0])
		href = "#projects/" + url.PathEscape(project)
	case "work_item_snapshot":
		if protectedItem(s, ref.ID) {
			return ref, errRestricted
		}
		rows, e := s.Execute("SELECT project_id FROM work_items WHERE id=? AND NOT EXISTS(SELECT 1 FROM collaboration WHERE kind='display' AND id='display:item:'||work_items.id AND json_extract(data,'$.deleted'))", []any{ref.ID})
		if e != nil {
			return ref, e
		}
		if len(rows.Rows) != 1 || (project != "" && str(rows.Rows[0][0]) != project) {
			return ref, errors.New("工作来源已删除或不属于当前项目")
		}
		snapshot, e := memoryJSON(s, "memory_source_snapshot", memorySnapshotKey(ref))
		if e != nil {
			return ref, e
		}
		if snapshot["pointer_only"] == true {
			if str(snapshot["text_sha256"]) != ref.Hash || number(snapshot["revision"]) != ref.Revision || str(snapshot["source_id"]) != ref.ID {
				return ref, errors.New("工作来源修订不符")
			}
			ref.Title = str(snapshot["title"])
			ref.Href = "#work-items/item/" + url.PathEscape(ref.ID)
			ref.Role = "system"
			ref.Quote = ""
			return ref, nil
		}
		text = str(snapshot["text"])
		role = "system"
		revision = number(snapshot["revision"])
		title = str(snapshot["title"])
		at, _ = snapshot["at"].(float64)
		href = "#work-items/item/" + url.PathEscape(ref.ID)
	default:
		return ref, errors.New("本地来源类型不支持")
	}
	if strings.TrimSpace(text) == "" || ref.Revision != revision || ref.Hash == "" || ref.Hash != textMemoryHash(text) {
		return ref, errors.New("来源修订、原文或摘要不符，请重新选择本机来源")
	}
	if ref.Segment == "" {
		ref.Quote = text
	} else {
		title = "原消息选段"
	}
	ref.Role = role
	ref.At = at
	ref.Title = title
	ref.Href = href
	return ref, nil
}
func liveMemory(s *storage.Session, row memoryRecord, depth int) bool {
	return newMemoryWalk(s).live(row, depth)
}
func (walk *memoryWalk) live(row memoryRecord, depth int) bool {
	s := walk.session
	if row.State == "DELETED" || depth > 12 {
		return false
	}
	if row.ID != "" {
		prior := walk.versions[row.ID]
		walk.versions[row.ID] = row.Revision
		defer func() { walk.versions[row.ID] = prior }()
	}
	for _, ref := range row.Sources {
		if blockedMemorySource(s, ref) {
			return false
		}
		if ref.Kind == "memory" {
			source, e := getMemory(s, row.Project, ref.ID, ref.Revision, true)
			if e != nil || source.PrivatePartner != "" && source.PrivatePartner != row.PrivatePartner || !walk.checkSaved(source, depth+1, true) {
				return false
			}
		} else if ref.Kind == "discussion_message" || ref.Kind == "chat_message" || ref.Kind == "dialogue_message" || ref.Kind == "task_prompt" || ref.Kind == "task_reply" || ref.Kind == "user_input" || ref.Kind == "project_snapshot" || ref.Kind == "work_item_snapshot" {
			if _, e := walk.resolve(row.Project, ref, depth+1); e != nil {
				return false
			}
		} else {
			// A missing file does not revoke a written account. Keep a locator
			// for verification, never a guessed replacement file or parameters.
			if row.Category != "" && ref.Kind == "material" && ref.Version != nil {
				// A missing artifact can have a valid written account. A
				// newly private source must retract that account as well.
				if ref.Version.Kind != "selection" {
					if _, e := validateMemorySources(s, row.Project, []memorySource{ref}); e == errRestricted {
						return false
					}
				}
				continue
			}
			if _, e := validateMemorySources(s, row.Project, []memorySource{ref}); e != nil {
				return false
			}
		}
	}
	return true
}

// A result may repeat text received before a withdrawal. Only persisted exact
// references establish ancestry; original task and room transcripts stay intact.
func memoryDerivedAncestry(s *storage.Session, task, attempt string, depth int) error {
	return newMemoryWalk(s).derived(task, attempt, depth)
}
func (walk *memoryWalk) derived(task, attempt string, depth int) error {
	s := walk.session
	if depth > 16 {
		return errors.New("记忆来源血缘过深，停止自动提炼")
	}
	query := "SELECT t.spec,a.baseline,a.result FROM tasks t JOIN attempts a ON a.task_id=t.id WHERE t.id=?"
	args := []any{task}
	if attempt != "" {
		query += " AND a.id=?"
		args = append(args, attempt)
	} else {
		query += " ORDER BY a.started DESC LIMIT 1"
	}
	rows, e := s.Execute(query, args)
	if e != nil {
		return e
	}
	if len(rows.Rows) != 1 {
		return errors.New("派生回复的准确工作来源不存在")
	}
	var spec, baseline map[string]any
	if json.Unmarshal([]byte(str(rows.Rows[0][0])), &spec) != nil {
		return errors.New("工作来源配置不可核对")
	}
	if str(rows.Rows[0][1]) != "" && json.Unmarshal([]byte(str(rows.Rows[0][1])), &baseline) != nil {
		return errors.New("工作来源的记忆基线不可核对")
	}
	context, _ := baseline["memory_context"].(map[string]any)
	cooperative, _ := spec["cooperative"].(map[string]any)
	refs := append(anyRows(context["memories"]), anyRows(cooperative["memory_references"])...)
	// A completed send may have lost access to a page between reservation
	// and dispatch. An explicit empty list is distinct from a legacy result.
	var result map[string]any
	if raw := str(rows.Rows[0][2]); raw != "" && json.Unmarshal([]byte(raw), &result) != nil {
		return errors.New("工作回复的实际引用不可核对")
	}
	if used, ok := result["knowledge_used"]; ok {
		list, valid := used.([]any)
		if !valid {
			return errors.New("工作回复的知识引用格式无效")
		}
		for _, item := range list {
			ref, valid := item.(map[string]any)
			if !valid || ref["record_type"] != "knowledge" {
				return errors.New("工作回复的知识引用身份不完整")
			}
			refs = append(refs, ref)
		}
	} else {
		refs = append(refs, anyRows(context["knowledge"])...)
		refs = append(refs, anyRows(cooperative["knowledge_references"])...)
	}
	return walk.references(refs, depth)
}
func memoryReferencesAvailable(s *storage.Session, refs []map[string]any, depth int) error {
	return newMemoryWalk(s).references(refs, depth)
}
func (walk *memoryWalk) references(refs []map[string]any, depth int) error {
	s := walk.session
	for _, ref := range refs {
		id, revision := str(ref["id"]), number(ref["revision"])
		if id == "" || revision < 1 {
			return errors.New("派生来源的记忆引用身份不完整")
		}
		if strings.HasPrefix(id, "knowledge:") || ref["record_type"] == "knowledge" {
			if !walk.knowledgeAvailable(str(ref["project_id"]), ref) {
				return errors.New("派生回复引用的项目知识已撤回或变更")
			}
			continue
		}
		raw, e := memoryJSON(s, memoryKind, id)
		if e != nil {
			return errors.New("派生回复引用的记忆已撤回")
		}
		b, _ := json.Marshal(raw)
		var memory memoryRecord
		if json.Unmarshal(b, &memory) != nil {
			return errors.New("派生记忆无法核对")
		}
		// A Work result may update the very record included in its baseline.
		// Only a strictly earlier revision on this same path may be used.
		if newer := walk.versions[id]; newer > revision && memory.State == "ACTIVE" && memory.PrivatePartner == "" {
			memory, e = getMemory(s, memory.Project, id, revision, true)
			if e != nil || memory.State != "ACTIVE" {
				return errors.New("工作依据的早期修订已失效")
			}
		}
		if memory.PrivatePartner != "" || memory.State == "DELETED" || memory.Revision != revision || blockedMemorySource(s, memorySource{Kind: "memory", ID: id}) || !walk.checkSaved(memory, depth+1, false) {
			return errors.New("派生回复引用的记忆已撤回或变更，不能重新提炼")
		}
		if project, ok := ref["project_id"]; ok && str(project) != memory.Project {
			return errors.New("派生记忆引用范围不符")
		}
	}
	return nil
}
func memoryCommand(s *storage.Session, command, kind string, p map[string]any, access int) (map[string]any, error) {
	switch kind {
	case "memory.policy-save":
		if access < memoryUIAccess {
			return nil, errors.New("记忆开关只能在产品界面设置")
		}
		policy, e := readMemoryPolicy(s)
		if e != nil {
			return nil, e
		}
		automatic, ok := p["automatic"].(bool)
		recall, ok2 := p["recall"].(bool)
		if !ok || !ok2 || number(p["revision"]) != policy.Revision {
			return nil, errors.New("记忆设置已变化，请刷新")
		}
		if e = configureReview(&policy, p); e != nil {
			return nil, e
		}
		policy.Revision++
		policy.Automatic = automatic
		policy.Recall = recall
		e = putMemoryObject(s, "memory_policy", "memory-policy", policy)
		return map[string]any{"policy": policy}, e
	case "memory.refresh":
		return refreshMemory(s, command, str(p["project_id"]), str(p["room_id"]))
	case "memory.change-prepare":
		if access < memoryUIAccess {
			params, _ := p["parameters"].(map[string]any)
			refs, _ := sourceList(params["sources"])
			refs = append(refs, memorySource{Kind: "memory", ID: str(params["id"])})
			for _, ref := range refs {
				if ref.Kind == "memory" && ref.ID != "" {
					r, e := getMemory(s, str(params["project_id"]), ref.ID, 0, false)
					if e == nil && r.PrivatePartner != "" {
						return nil, errRestricted
					}
				}
			}
		}
		return prepareMemoryChange(s, command, p)
	case "memory.change-confirm":
		if access != memoryConfirmAccess {
			return nil, errors.New("须在记忆库的高权限确认界面完成操作")
		}
		return confirmMemoryChange(s, command, p)
	case "memory.append-correction":
		if access < memoryUIAccess {
			return nil, errors.New("用户更正须在记忆界面提交；伙伴可追加观察")
		}
		old, e := getMemory(s, str(p["project_id"]), str(p["id"]), number(p["revision"]), false)
		if e != nil {
			return nil, e
		}
		if old.Category != "" {
			return correctMemory(s, command, old, p)
		}
		next := map[string]any{}
		for k, v := range p {
			next[k] = v
		}
		delete(next, "id")
		delete(next, "revision")
		next["title"] = old.Title + " · 用户补充"
		next["area"] = old.Area
		next["record_type"] = "user_note"
		next["formation"] = "explicit"
		next["links"] = old.Links
		next["sources"] = []memorySource{{Kind: "memory", ID: old.ID, Revision: old.Revision}}
		return memoryCommand(s, command, "memory.save", next, access)
	case "memory.observe":
		policy, e := readMemoryPolicy(s)
		if e != nil {
			return nil, e
		}
		if !policy.Automatic {
			return nil, errors.New("自动记忆已暂停；用户可在记忆库显式保存")
		}
		p2 := map[string]any{}
		for k, v := range p {
			p2[k] = v
		}
		p2["formation"] = "observed"
		if str(p2["record_type"]) != "inference" {
			p2["record_type"] = "observation"
		}
		delete(p2, "id")
		delete(p2, "revision")
		delete(p2, "source_quote")
		return createSharedMemory(s, command, p2, 0)
	case "memory.save":
		if str(p["id"]) != "" {
			return nil, errors.New("覆盖记忆须先预览范围并在界面确认")
		}
		return createSharedMemory(s, command, p, access)
	case "memory.archive", "memory.delete", "memory.merge":
		return nil, errors.New("此操作会改变已有记忆，须先预览并在记忆库确认")
	case "project.handoff-create":
		return applyMemory(s, command, kind, p)
	}
	return nil, errors.New("记忆操作无效")
}
func createSharedMemory(s *storage.Session, command string, p map[string]any, access int) (map[string]any, error) {
	copy := map[string]any{}
	for k, v := range p {
		copy[k] = v
	}
	p = copy
	refs, e := sourceList(p["sources"])
	if e != nil {
		return nil, e
	}
	if access < memoryUIAccess {
		if p["category"] != nil || p["private_partner"] != nil {
			return nil, errors.New("伙伴写作须绑定实际回合")
		}
		policy, e := readMemoryPolicy(s)
		if e != nil {
			return nil, e
		}
		if !policy.Automatic {
			return nil, errors.New("自动记忆已暂停")
		}
		if len(refs) == 0 {
			return nil, errors.New("伙伴观察必须引用已保存的本机来源")
		}
		if str(p["record_type"]) != "inference" {
			p["record_type"] = "observation"
		}
		p["formation"] = "observed"
		delete(p, "source_quote")
	} else {
		if str(p["formation"]) == "" {
			p["formation"] = "explicit"
		}
		if len(refs) == 0 {
			text := strings.TrimSpace(str(p["body"]))
			input := map[string]any{"id": command, "text": text, "private_partner": str(p["private_partner"]), "role": "user", "at": now(), "command_id": command}
			if e = putMemoryObject(s, "memory_user_input", command, input); e != nil {
				return nil, e
			}
			refs = []memorySource{{Kind: "user_input", ID: command, Revision: 1, Hash: textMemoryHash(text)}}
		}
	}
	resolved, e := validateMemorySources(s, str(p["project_id"]), refs)
	if e != nil {
		return nil, e
	}
	p["sources"] = resolved
	if str(p["record_type"]) == "user_instruction" {
		if access < memoryUIAccess || str(p["formation"]) != "explicit" {
			return nil, errors.New("用户指令必须由用户显式保存")
		}
		quote := str(p["source_quote"])
		if quote == "" && len(resolved) == 1 && resolved[0].Kind == "user_input" {
			quote = resolved[0].Quote
			p["source_quote"] = quote
		}
		verified := false
		for _, ref := range resolved {
			if ref.Role == "user" && quote != "" && ref.Quote == quote {
				verified = true
			}
		}
		if !verified {
			return nil, errors.New("用户原话须与已保存的用户消息一致；伙伴发言不能成为用户指令")
		}
	}
	return applyMemory(s, command, "memory.save", p)
}
func prepareMemoryChange(s *storage.Session, command string, p map[string]any) (map[string]any, error) {
	operation := str(p["operation"])
	params, ok := p["parameters"].(map[string]any)
	if !ok {
		return nil, errors.New("请提供具体变更内容")
	}
	if !strings.Contains("|memory.save|memory.delete|memory.archive|memory.merge|", "|"+operation+"|") {
		return nil, errors.New("该操作不支持高权限确认")
	}
	project := str(params["project_id"])
	if e := memoryScope(s, str(params["scope"]), project); e != nil {
		return nil, e
	}
	targets := []map[string]any{}
	refs, e := sourceList(params["sources"])
	if e != nil {
		return nil, e
	}
	if operation != "memory.merge" {
		refs = []memorySource{{Kind: "memory", ID: str(params["id"]), Revision: number(params["revision"])}}
	}
	if operation == "memory.merge" && len(refs) < 2 {
		return nil, errors.New("合并须选择至少两条记忆")
	}
	for _, ref := range refs {
		if ref.Kind != "memory" {
			return nil, errors.New("请选择准确的当前记忆")
		}
		row, e := getMemory(s, project, ref.ID, ref.Revision, false)
		if e != nil {
			return nil, e
		}
		if !liveMemory(s, row, 0) {
			return nil, errors.New("来源已撤回，不能改变或重新整理")
		}
		targets = append(targets, map[string]any{"id": row.ID, "title": row.Title, "revision": row.Revision, "project_id": row.Project, "record_type": row.RecordType})
	}
	effects := []string{"保留可查回的操作命令与修订依据。"}
	switch operation {
	case "memory.delete":
		effects = append(effects, "删除所选记忆及其历史正文和记忆库独占输入；抑制相同来源再次自动整理。", "引用这些来源的派生记忆、合并和项目接续将停止提供正文；相关待确认变更撤销，仅保留无正文的命令与摘要审计。", "原始本机任务或谈话、已经发送给官方工作端的内容仍保留；删除记忆不会清除已有会话上下文。")
	case "memory.save":
		effects = append(effects, "覆盖所选记忆的当前文本，旧修订保留；已有来源引用须仍有效。")
	case "memory.merge":
		effects = append(effects, "新增合并记忆并归档所选来源；保留原修订和来源关系。")
	case "memory.archive":
		effects = append(effects, "改变所选记忆在话题取用中的有效状态。")
	}
	proposal := memoryChange{ID: "memory-change:" + ID(), Operation: operation, Parameters: params, Targets: targets, Effects: effects, State: "PREPARED", Created: now()}
	proposal.Hash = memoryHash([]any{proposal.Operation, proposal.Parameters, proposal.Targets, proposal.Effects})
	if e = putMemoryObject(s, "memory_change", proposal.ID, proposal); e != nil {
		return nil, e
	}
	return map[string]any{"proposal_id": proposal.ID, "proposal_hash": proposal.Hash, "operation": operation, "targets": targets, "effects": effects}, nil
}
func confirmMemoryChange(s *storage.Session, command string, p map[string]any) (map[string]any, error) {
	raw, e := memoryJSON(s, "memory_change", str(p["proposal_id"]))
	if e != nil {
		return nil, e
	}
	b, _ := json.Marshal(raw)
	var proposal memoryChange
	_ = json.Unmarshal(b, &proposal)
	if p["confirm"] != true || proposal.State != "PREPARED" || str(p["proposal_hash"]) != proposal.Hash {
		return nil, errors.New("确认内容已变化或已经执行，请刷新预览")
	}
	params := proposal.Parameters
	project := str(params["project_id"])
	for _, target := range proposal.Targets {
		row, e := getMemory(s, project, str(target["id"]), number(target["revision"]), false)
		if e != nil {
			return nil, e
		}
		if !liveMemory(s, row, 0) {
			return nil, errors.New("预览后来源已撤回或变更，请重新核对")
		}
	}
	if proposal.Operation == "memory.save" {
		old, e := getMemory(s, project, str(params["id"]), number(params["revision"]), false)
		if e != nil {
			return nil, e
		}
		if str(params["record_type"]) == "" {
			params["record_type"] = old.RecordType
		}
		params["formation"] = "explicit"
		params["source_quote"] = ""
		// Confirmation is a new direct user input. Preserve earlier evidence and
		// bind the edited instruction to the exact text approved in this UI step.
		text := strings.TrimSpace(str(params["body"]))
		input := map[string]any{"id": command, "text": text, "private_partner": old.PrivatePartner, "role": "user", "at": now(), "command_id": command}
		if e = putMemoryObject(s, "memory_user_input", command, input); e != nil {
			return nil, e
		}
		refs := old.Sources
		if selected, ok := params["sources"]; ok {
			refs, e = sourceList(selected)
			if e != nil {
				return nil, e
			}
		}
		refs = append(refs, memorySource{Kind: "user_input", ID: command, Revision: 1, Hash: textMemoryHash(text)})
		params["sources"] = refs
		if str(params["record_type"]) == "user_instruction" {
			params["source_quote"] = text
		}
	}
	if proposal.Operation == "memory.merge" {
		params["record_type"] = "user_note"
		params["formation"] = "explicit"
		params["source_quote"] = ""
	}
	if proposal.Operation == "memory.delete" {
		row, e := getMemory(s, project, str(params["id"]), number(params["revision"]), false)
		if e != nil {
			return nil, e
		}
		refs, e := memoryRemovalSources(s, row)
		if e != nil {
			return nil, e
		}
		for _, ref := range refs {
			if e = putMemoryObject(s, "memory_source_suppression", "memory-source:"+memorySourceKey(ref), map[string]any{"source_kind": ref.Kind, "source_id": ref.ID, "room_id": ref.Room, "source_hash": ref.Hash, "command_id": command, "at": now()}); e != nil {
				return nil, e
			}
			if ref.Kind == "user_input" {
				if _, e = s.Execute("DELETE FROM collaboration WHERE kind='memory_user_input' AND id=?", []any{ref.ID}); e != nil {
					return nil, e
				}
			}
			if ref.Kind == "work_item_snapshot" {
				if _, e = s.Execute("DELETE FROM collaboration WHERE kind='memory_source_snapshot' AND json_extract(data,'$.source_id')=?", []any{ref.ID}); e != nil {
					return nil, e
				}
			}
		}
		if e = scrubMemoryDependents(s, row, command); e != nil {
			return nil, e
		}
		params["confirm"] = true
	}
	receipt, e := applyMemory(s, command, proposal.Operation, params)
	if e != nil {
		return nil, e
	}
	proposal.State = "CONFIRMED"
	if proposal.Operation == "memory.delete" {
		proposal.Parameters = map[string]any{"id": params["id"], "project_id": project, "scope": params["scope"], "revision": params["revision"]}
		for _, target := range proposal.Targets {
			delete(target, "title")
		}
	}
	if e = putMemoryObject(s, "memory_change", proposal.ID, proposal); e != nil {
		return nil, e
	}
	receipt["proposal_id"] = proposal.ID
	return receipt, nil
}

func (a *App) memoryRead(path string, q url.Values) (any, error) {
	s, e := a.DB.OpenSession(false)
	if e != nil {
		return nil, e
	}
	defer s.Rollback()
	policy, e := readMemoryPolicy(s)
	if e != nil {
		return nil, e
	}
	for key := range q {
		if strings.HasPrefix(key, "named:") {
			q.Del(key)
		}
	}
	q.Del("pair")
	q.Del("outbound")
	if path == "/api/v2/memory-policy" {
		return policy, nil
	}
	if path == "/api/v2/memory-change" {
		return memoryJSON(s, "memory_change", q.Get("id"))
	}
	if path == "/api/v2/memory-sources" {
		refs, e := localMemorySources(s, q.Get("project_id"), q.Get("room_id"))
		return map[string]any{"sources": refs}, e
	}
	result, err := memoryContext(s, q, policy)
	if err == nil && q.Get("view") == "topics" {
		// Only group the matches the caller can read. A topic must never
		// pull in a second source outside the selected project or room.
		matches, _ := result["memories"].([]memoryRecord)
		result["topics"], result["materials"] = memoryTopics(matches)
	}
	return result, err
}
func (a *App) memoryCallback(method string, p map[string]any) (any, error) {
	if method == "memory.room-action" {
		return a.roomMemoryAction(str(p["room_id"]), str(p["action_id"]))
	}
	if method == "memory.review" || method == "memory.idle-plan" || method == "memory.idle-check" || method == "memory.idle-finish" {
		return a.reviewCallback(method, p)
	}
	if method == "memory.ingest" {
		var receipt map[string]any
		e := a.write(func(s *storage.Session) error {
			var e error
			receipt, e = enqueueReview(s, str(p["room_id"]), str(p["message_id"]))
			return e
		})
		return receipt, e
	}
	q := url.Values{}
	for _, key := range []string{"project_id", "topic", "partner_id", "room_id", "dialogue_id", "limit", "strict_project"} {
		if v, ok := p[key]; ok {
			q.Set(key, fmt.Sprint(v))
		}
	}
	for _, ref := range anyRows(p["frozen_refs"]) {
		if id, revision := str(ref["id"]), number(ref["revision"]); id != "" && revision > 0 {
			q.Add("frozen_ref", memoryKey(id, revision))
		}
	}
	var s *storage.Session
	if id := str(p["session"]); id != "" {
		a.mu.Lock()
		s = a.sessions[id]
		a.mu.Unlock()
		if s == nil {
			return nil, errors.New("记忆读取事务已结束")
		}
	} else {
		var e error
		s, e = a.DB.OpenSession(false)
		if e != nil {
			return nil, e
		}
		defer s.Rollback()
	}
	policy, e := readMemoryPolicy(s)
	if e != nil {
		return nil, e
	}
	if p["multi"] != true && authorizedPair(s, q) {
		q.Set("pair", q.Get("partner_id"))
	}
	q.Set("outbound", "true")
	result, e := memoryContext(s, q, policy)
	if e == nil && policy.Automatic && policy.Recall && p["multi"] != true && q.Get("pair") != "" {
		if question := followupQuestion(s, q); question != "" {
			result["question"] = question
		}
	}
	if e == nil && policy.Recall && p["include_knowledge"] == true {
		project := q.Get("project_id")
		walk := newMemoryWalk(s)
		lookup, _ := p["knowledge_lookup"].(map[string]any)
		result["knowledge"] = walk.lookupKnowledge(project, q.Get("topic"), lookup)
		valid := []string{}
		for i, ref := range anyRows(p["check_knowledge"]) {
			if i >= 32 {
				break
			}
			if walk.knowledgeAvailable(project, ref) {
				valid = append(valid, str(ref["id"]))
			}
		}
		result["valid_knowledge"] = valid
	}
	return result, e
}
func memoryContext(s *storage.Session, q url.Values, policy memoryPolicy) (map[string]any, error) {
	result := map[string]any{"memories": []memoryRecord{}, "policy": policy, "usage": "context_only; recall_history_only_if_user_asks"}
	if q.Get("outbound") == "true" {
		result["policy"] = map[string]any{"automatic": policy.Automatic, "recall": policy.Recall}
	}
	if !policy.Recall {
		return result, nil
	}
	limit, _ := strconv.Atoi(q.Get("limit"))
	if limit < 1 {
		limit = 6
	}
	if limit > 12 {
		limit = 12
	}
	topic := strings.TrimSpace(q.Get("topic"))
	project := q.Get("project_id")
	partner := q.Get("partner_id")
	room := q.Get("room_id")
	dialogue := q.Get("dialogue_id")

	frozen := map[string]bool{}
	for _, key := range q["frozen_ref"] {
		frozen[key] = true
	}
	rows, e := s.Execute("SELECT data FROM collaboration WHERE kind=? ORDER BY updated DESC LIMIT 2000", []any{memoryKind})
	if e != nil {
		return nil, e
	}
	type hit struct {
		row   memoryRecord
		score int
	}
	hits := []hit{}
	globalCount := 0
	walk := newMemoryWalk(s)
	parsed, superseded := memoryTimeline(rows.Rows)
	for _, row := range parsed {
		if len(frozen) > 0 && !frozen[memoryKey(row.ID, row.Revision)] {
			continue
		}
		if row.PrivatePartner != "" && row.PrivatePartner != q.Get("pair") || expiredRecent(row, now()) || memoryHistoryOnly(row) || !readingScope(s, row, project, partner, room, dialogue, topic, q) {
			continue
		}
		if row.State != "ACTIVE" || superseded[row.ID] {
			continue
		}
		globalInstruction := row.RecordType == "user_instruction" && row.Formation == "explicit" && row.Project == ""
		for _, link := range row.Links {
			if link.Kind == "project" || link.Kind == "room" || link.Kind == "dialogue" || link.Kind == "partner" {
				globalInstruction = false
			}
		}
		relevance := memoryRelevance(topic, row.Title+" "+row.Body+" "+row.Condition+" "+row.Subject)
		if row.Category != "" && row.Project != "" && row.Project != project {
			relevance += 8
		}
		if globalInstruction && globalCount >= 2 && relevance == 0 {
			continue
		}
		score := relevance
		sameProject := project != "" && row.Project == project
		matchedLink := false
		if sameProject {
			score += 5
		}
		for _, link := range row.Links {
			if link.Kind == "project" && link.ID == project && project != "" {
				sameProject = true
				score += 5
			}
			if link.Kind == "partner" && link.ID == partner && partner != "" {
				score += 3
				matchedLink = true
			}
			if link.Kind == "room" && link.ID == room && room != "" {
				score += 3
				matchedLink = true
			}
			if link.Kind == "dialogue" && link.ID == dialogue && dialogue != "" {
				score += 3
				matchedLink = true
			}
		}
		if topic != "" && relevance == 0 && !globalInstruction && !(row.RecordType == "user_instruction" && (sameProject || matchedLink)) {
			continue
		}
		if topic == "" && !sameProject && !matchedLink && !globalInstruction {
			continue
		}
		if _, ok := memoryReading(row); !ok {
			continue
		}
		if row.RecordType == "user_instruction" {
			score += 2
		}
		if globalInstruction {
			score += 20
			globalCount++
		}
		hits = append(hits, hit{row, score})
	}
	sort.SliceStable(hits, func(i, j int) bool {
		if hits[i].score != hits[j].score {
			return hits[i].score > hits[j].score
		}
		return hits[i].row.Updated > hits[j].row.Updated
	})
	selected := []memoryRecord{}
	seen := map[string]bool{}
	runes := 0
	for _, h := range hits {
		if len(selected) >= limit {
			break
		}
		size := len([]rune(h.row.Body))
		key := memoryIdentity(h.row)
		if seen[key] || runes+size > 2000 || !walk.live(h.row, 0) {
			continue
		}
		seen[key] = true
		runes += size
		memoryPointers(&h.row)
		compactRecent(&h.row, now())
		if q.Get("outbound") == "true" {
			attachEvidence(walk, &h.row, topic, room, partner)
		}
		if len(h.row.Sources) > 4 {
			h.row.Sources = h.row.Sources[:4]
		}
		if len(h.row.Links) > 8 {
			h.row.Links = h.row.Links[:8]
		}
		selected = append(selected, h.row)
	}
	result["memories"] = selected
	return result, nil
}
func memoryRelevance(topic, text string) int {
	topic = strings.ToLower(topic)
	text = strings.ToLower(text)
	if topic == "" {
		return 0
	}
	score := 0
	for _, word := range strings.FieldsFunc(topic, func(r rune) bool { return !unicode.IsLetter(r) && !unicode.IsDigit(r) }) {
		if strings.Contains(text, word) {
			score += 8
		}
		chars := []rune(word)
		if len(chars) > 2 {
			for i := 0; i+1 < len(chars); i++ {
				if strings.Contains(text, string(chars[i:i+2])) {
					score++
				}
			}
		}
	}
	// A follow-up often asks for the category, while the decision only
	// mentions a concrete measure. Rank such hits below any literal match.
	if score == 0 && memoryContains(topic, "统计量", "统计指标", "统计口径", "统计方法") &&
		memoryContains(text, "均值", "平均数", "中位数", "众数", "极差", "分位数", "方差", "标准差", "百分位") {
		return 1
	}
	return score
}
func memoryExcerpt(body, topic string, limit int) string {
	chars := []rune(body)
	if len(chars) <= limit {
		return body
	}
	at := 0
	lower := strings.ToLower(body)
	for _, word := range strings.FieldsFunc(strings.ToLower(topic), func(r rune) bool { return !unicode.IsLetter(r) && !unicode.IsDigit(r) }) {
		index := strings.Index(lower, word)
		if index >= 0 && (len(word) == 2 || len(word) == 3) && strings.Trim(word, "abcdefghijklmnopqrstuvwxyz0123456789") == "" {
			alnum := func(c byte) bool { return c >= 'a' && c <= 'z' || c >= '0' && c <= '9' }
			for index >= 0 && (index > 0 && alnum(lower[index-1]) || index+len(word) < len(lower) && alnum(lower[index+len(word)])) {
				next := strings.Index(lower[index+1:], word)
				if next < 0 {
					index = -1
					break
				}
				index += next + 1
			}
			if index < 0 {
				continue
			}
		}
		if index < 0 {
			r := []rune(word)
			if len(r) > 2 {
				index = strings.Index(lower, string(r[:2]))
			}
		}
		if index >= 0 {
			at = len([]rune(body[:index])) - limit/3
			if at < 0 {
				at = 0
			}
			break
		}
	}
	limit -= 2
	end := at + limit
	if end > len(chars) {
		end = len(chars)
	}
	prefix, suffix := "", ""
	if at > 0 {
		prefix = "…"
	}
	if end < len(chars) {
		suffix = "…"
	}
	return prefix + string(chars[at:end]) + suffix
}
func memorySourceOwner(s *storage.Session, ref memorySource) string {
	switch ref.Kind {
	case "discussion_message", "chat_message", "dialogue_message":
		kind := map[string]string{"discussion_message": "discussion_room", "chat_message": "ui_chat", "dialogue_message": "dialogue"}[ref.Kind]
		if obj, e := memoryJSON(s, kind, ref.Room); e == nil {
			if kind == "ui_chat" {
				return memoryChatProject(s, ref.Room, obj)
			}
			owner := str(obj["project_id"])
			if owner == "" {
				owner = str(obj["project"])
			}
			return owner
		}
	case "task_prompt", "task_reply":
		rows, e := s.Execute("SELECT project_id FROM tasks WHERE id=?", []any{ref.Room})
		if e == nil && len(rows.Rows) == 1 {
			return str(rows.Rows[0][0])
		}
	}
	return ""
}
func memorySnapshotKey(ref memorySource) string {
	return "memory-snapshot:" + memoryHash([]any{ref.Kind, ref.ID, ref.Revision, ref.Hash})
}
func projectWorkMemorySource(s *storage.Session, project string, r []any) (memorySource, error) {
	text := "目标：" + str(r[3]) + "\n下一步：" + str(r[4]) + "\n约束：" + str(r[5]) + "\n进展：" + str(r[6]) + "\n状态：" + str(r[7])
	ref := memorySource{Kind: "work_item_snapshot", ID: str(r[0]), Revision: number(r[2]), Hash: textMemoryHash(text)}
	ref.At, _ = r[8].(float64)
	if ref.At == 0 {
		ref.At = float64(number(r[8]))
	}
	ref.Quote = text
	ref.Title = str(r[1])
	ref.Role = "system"
	if protectedItem(s, ref.ID) || pairOnly.MatchString(text) || noRecord.MatchString(text) {
		return memorySource{}, errRestricted
	}
	if blockedMemorySource(s, ref) {
		return ref, nil
	}
	snapshot := map[string]any{"source_id": ref.ID, "revision": ref.Revision, "text_sha256": ref.Hash, "title": str(r[1]), "at": r[8], "project_id": project}
	containsMaterial := false
	for _, field := range r[3:7] {
		if memoryMainText(str(field)) != strings.TrimSpace(str(field)) {
			containsMaterial = true
			break
		}
	}
	if !containsMaterial && len([]rune(text)) <= memoryBriefLimit {
		snapshot["text"] = text
	} else {
		snapshot["pointer_only"] = true
	}
	e := putMemoryObject(s, "memory_source_snapshot", memorySnapshotKey(ref), snapshot)
	return ref, e
}
func redactMemoryHandoff(s *storage.Session, project string, raw []byte) (json.RawMessage, error) {
	var handoff map[string]any
	if e := json.Unmarshal(raw, &handoff); e != nil {
		return nil, e
	}
	sections, _ := handoff["sections"].(map[string]any)
	removed := 0
	for key, value := range sections {
		lines := []map[string]any{}
		for _, line := range anyRows(value) {
			refs, e := sourceList([]any{line["source"]})
			if e != nil || !liveMemory(s, memoryRecord{Project: project, Sources: refs}, 0) {
				removed++
				continue
			}
			lines = append(lines, line)
		}
		sections[key] = lines
	}
	refs, _ := sourceList(handoff["sources"])
	kept := []memorySource{}
	for _, ref := range refs {
		if liveMemory(s, memoryRecord{Project: project, Sources: []memorySource{ref}}, 0) {
			kept = append(kept, ref)
		}
	}
	handoff["sources"] = kept
	handoff["withdrawn_sources"] = removed
	b, e := json.Marshal(handoff)
	return b, e
}
func scrubMemoryDependents(s *storage.Session, deleted memoryRecord, command string) error {
	// Invalidate proposals and queued copies from every withdrawn revision
	// in the same transaction as suppression. Original conversations remain.
	deps, e := s.Execute("SELECT id,kind,data FROM collaboration WHERE kind IN ('memory_question','memory_pending','memory_advice')", nil)
	if e != nil {
		return e
	}
	for _, dep := range deps.Rows {
		var data struct {
			Source memorySource `json:"source"`
		}
		if json.Unmarshal([]byte(str(dep[2])), &data) == nil && data.Source.ID != "" && blockedMemorySource(s, data.Source) {
			if _, e = s.Execute("DELETE FROM collaboration WHERE id=? AND kind=?", []any{dep[0], dep[1]}); e != nil {
				return e
			}
		}
	}
	rows, e := s.Execute("SELECT id,data FROM collaboration WHERE kind='memory_change'", nil)
	if e != nil {
		return e
	}
	for _, raw := range rows.Rows {
		var proposal memoryChange
		if json.Unmarshal([]byte(str(raw[1])), &proposal) != nil {
			continue
		}
		affected := false
		for _, target := range proposal.Targets {
			if str(target["id"]) == deleted.ID {
				affected = true
			}
		}
		refs, _ := sourceList(proposal.Parameters["sources"])
		for _, ref := range refs {
			if blockedMemorySource(s, ref) {
				affected = true
			}
		}
		if affected {
			proposal.State = "REVOKED"
			proposal.Parameters = map[string]any{"redacted": true, "withdrawn_by": command}
			for _, target := range proposal.Targets {
				delete(target, "title")
			}
			if e = putMemoryObject(s, "memory_change", str(raw[0]), proposal); e != nil {
				return e
			}
			clean, _ := json.Marshal(map[string]any{"proposal_id": proposal.ID, "state": "REVOKED", "withdrawn_by": command})
			if _, e = s.Execute("UPDATE commands SET receipt=? WHERE kind='memory.change-prepare' AND json_extract(receipt,'$.proposal_id')=?", []any{string(clean), proposal.ID}); e != nil {
				return e
			}
			if _, e = s.Execute("UPDATE events SET payload=json_set(payload,'$.receipt',json(?)) WHERE kind='memory.change-prepare' AND json_extract(payload,'$.receipt.proposal_id')=?", []any{string(clean), proposal.ID}); e != nil {
				return e
			}
		}
	}
	return nil
}
func memoryRemovalSources(s *storage.Session, row memoryRecord) ([]memorySource, error) {
	refs := append([]memorySource{{Kind: "memory", ID: row.ID}}, row.Sources...)
	versions, e := s.Execute("SELECT data FROM collaboration WHERE kind=? AND json_extract(data,'$.id')=?", []any{memoryHistory, row.ID})
	if e != nil {
		return nil, e
	}
	for _, raw := range versions.Rows {
		var old memoryRecord
		if json.Unmarshal([]byte(str(raw[0])), &old) == nil {
			refs = append(refs, old.Sources...)
		}
	}
	seen := map[string]bool{}
	unique := []memorySource{}
	for _, ref := range refs {
		key := memorySourceKey(ref)
		if !seen[key] {
			seen[key] = true
			unique = append(unique, ref)
		}
	}
	return unique, nil
}
func explicitMemoryRequest(ref memorySource) bool {
	if ref.Role != "user" {
		return false
	}
	text := strings.TrimSpace(ref.Quote)
	for _, prefix := range []string{"请记住：", "请记住:", "记住：", "记住:", "请保存为记忆：", "请保存为记忆:"} {
		if strings.HasPrefix(text, prefix) && strings.TrimSpace(strings.TrimPrefix(text, prefix)) != "" {
			return true
		}
	}
	if strings.ContainsAny(text, "？?「」“”\"") {
		return false
	}
	text = strings.TrimRight(text, "。！! \n")
	for _, prefix := range []string{"请帮我记住", "帮我记住", "请记住"} {
		if strings.HasPrefix(text, prefix) {
			body := strings.TrimSpace(strings.TrimPrefix(text, prefix))
			return strings.HasPrefix(body, "我") || strings.HasPrefix(body, "以后") || strings.HasPrefix(body, "今后")
		}
	}
	end := strings.LastIndexAny(text, "，,。；;\n")
	if end >= 0 && strings.TrimSpace(text[:end]) != "" {
		request := strings.TrimLeft(text[end:], "，,。；; \n")
		switch request {
		case "请记住这条", "请记住这个偏好", "请记住这一点", "请帮我记住", "帮我记住这个偏好", "请把这条存为记忆":
			return true
		}
	}
	return false
}

func localMemorySources(s *storage.Session, project, room string) ([]memorySource, error) {
	walk := newMemoryWalk(s)
	refs := []memorySource{}
	kinds := []string{"discussion_room", "ui_chat", "dialogue"}
	for _, kind := range kinds {
		rows, e := s.Execute("SELECT data FROM collaboration WHERE kind=? ORDER BY updated DESC LIMIT 300", []any{kind})
		if e != nil {
			return nil, e
		}
		for _, raw := range rows.Rows {
			var obj map[string]any
			if json.Unmarshal([]byte(str(raw[0])), &obj) != nil || obj["deleted"] == true || str(obj["state"]) == "DELETED" {
				continue
			}
			id := str(obj["id"])
			if room != "" && room != id {
				continue
			}
			owner := str(obj["project_id"])
			if owner == "" {
				owner = str(obj["project"])
			}
			if kind == "ui_chat" {
				owner = memoryChatProject(s, id, obj)
			}
			if project != "" && owner != project {
				continue
			}
			messages := anyRows(obj["messages"])
			if kind == "ui_chat" {
				messages = append(messages, anyRows(obj["saved_openings"])...)
				if opening, ok := obj["saved_opening"].(map[string]any); ok {
					messages = append(messages, opening)
				}
			}
			for _, m := range messages {
				if kind == "ui_chat" && str(m["role"]) == "assistant" {
					if state, has := m["state"]; has && str(state) != "COMPLETED" && str(state) != "COMPLETE" {
						continue
					}
				}
				text := str(m["text"])
				refKind := "discussion_message"
				if kind == "ui_chat" || kind == "dialogue" {
					text = str(m["content"])
					refKind = "chat_message"
					if kind == "dialogue" {
						refKind = "dialogue_message"
					}
				}
				if text == "" || str(m["id"]) == "" {
					continue
				}
				ref := memorySource{Kind: refKind, ID: str(m["id"]), Room: id, Revision: 1, Hash: textMemoryHash(text)}
				if blockedMemorySource(s, ref) {
					continue
				}
				resolved, e := walk.resolve(project, ref, 0)
				if e == nil {
					refs = append(refs, resolved)
				}
			}
		}
	}
	if room == "" {
		exists, e := s.Execute("SELECT name FROM sqlite_master WHERE type='table' AND name='tasks'", nil)
		if e != nil {
			return nil, e
		}
		if len(exists.Rows) > 0 {
			query := "SELECT id,spec FROM tasks WHERE NOT EXISTS(SELECT 1 FROM collaboration WHERE kind='display' AND id='display:task:'||tasks.id AND json_extract(data,'$.deleted'))"
			args := []any{}
			if project != "" {
				query += " AND project_id=?"
				args = append(args, project)
			}
			tasks, e := s.Execute(query+" ORDER BY updated DESC LIMIT 200", args)
			if e != nil {
				return nil, e
			}
			for _, task := range tasks.Rows {
				id := str(task[0])
				var spec map[string]any
				_ = json.Unmarshal([]byte(str(task[1])), &spec)
				prompt := str(spec["goal"])
				if prompt != "" {
					ref := memorySource{Kind: "task_prompt", ID: id, Room: id, Revision: 1, Hash: textMemoryHash(prompt)}
					if !blockedMemorySource(s, ref) {
						if source, e := walk.resolve(project, ref, 0); e == nil {
							refs = append(refs, source)
						}
					}
				}
				attempts, e := s.Execute("SELECT id,result FROM attempts WHERE task_id=? ORDER BY started", []any{id})
				if e != nil {
					return nil, e
				}
				for _, attempt := range attempts.Rows {
					var result map[string]any
					_ = json.Unmarshal([]byte(str(attempt[1])), &result)
					answer := str(result["answer"])
					if answer == "" {
						events, e := s.Execute("SELECT json_extract(payload,'$.text') FROM events WHERE task_id=? AND attempt_id=? AND kind='model_delta' ORDER BY seq", []any{id, attempt[0]})
						if e != nil {
							return nil, e
						}
						for _, event := range events.Rows {
							answer += str(event[0])
						}
					}
					if answer == "" {
						continue
					}
					ref := memorySource{Kind: "task_reply", ID: str(attempt[0]), Room: id, Revision: 1, Hash: textMemoryHash(answer)}
					if !blockedMemorySource(s, ref) {
						if source, e := walk.resolve(project, ref, 0); e == nil {
							refs = append(refs, source)
						}
					}
				}
			}
		}
	}
	return refs, nil
}
func autoMemory(s *storage.Session, command string, row memoryRecord) (bool, error) {
	if len(row.Sources) == 0 {
		return false, errors.New("自动记忆缺少来源")
	}
	for _, ref := range row.Sources {
		if blockedMemorySource(s, ref) {
			return false, nil
		}
	}
	if memoryHistoryOnly(row) || strings.TrimSpace(row.Body) == "" {
		return false, nil
	}
	if row.Formation == "" {
		row.Formation = "automatic"
	}
	if row.Lifecycle == "" {
		row.Lifecycle = "active"
	}
	memoryPointers(&row)
	setting := memorySettingKey(row)
	if setting != "" {
		row.AutoKey = setting
	}
	key := row.AutoKey
	rows, e := s.Execute("SELECT data FROM collaboration WHERE kind=? AND json_extract(data,'$.auto_key')=? ORDER BY json_extract(data,'$.sources[0].at') DESC, updated DESC LIMIT 1", []any{memoryKind, key})
	if e != nil {
		return false, e
	}
	if len(rows.Rows) > 0 {
		var prior memoryRecord
		_ = json.Unmarshal([]byte(str(rows.Rows[0][0])), &prior)
		if setting != "" {
			// A refresh can enumerate rooms in any order. Never re-activate
			// an older value just because its source was scanned last.
			if semanticSourceTime(prior) > semanticSourceTime(row) ||
				(semanticSourceTime(prior) == semanticSourceTime(row) && len(prior.Sources) > 0 && memorySourceKey(row.Sources[0]) == memorySourceKey(prior.Sources[0])) {
				return false, nil
			}
			if prior.State == "ACTIVE" && memorySettingKey(prior) == setting {
				if prior.Body == row.Body && liveMemory(s, prior, 0) {
					return false, nil
				}
				if semanticSourceTime(prior) < semanticSourceTime(row) {
					row.Supersedes = prior.ID
				}
			}
		} else {
			if prior.State == "DELETED" || memoryHash(prior.Sources) == memoryHash(row.Sources) && prior.Body == row.Body || prior.Formation == "explicit" && key != "" && prior.RecordType == "user_instruction" {
				return false, nil
			}
			row.Supersedes = prior.ID
		}
	}
	if row.Supersedes == "" && row.Formation == "explicit" {
		prior, err := alreadyRemembered(s, row)
		if err != nil || prior != nil {
			return false, err
		}
	}
	row.ID = "memory:" + ID()
	row.State = "ACTIVE"
	if row.Area == "" {
		row.Area = "note"
	}
	if e = writeMemory(s, &row, command); e != nil {
		return false, e
	}
	return true, nil
}
func refreshMemory(s *storage.Session, command, project, room string) (map[string]any, error) {
	policy, e := readMemoryPolicy(s)
	if e != nil {
		return nil, e
	}
	count, skipped := 0, 0
	if project != "" && policy.Automatic {
		if e = memoryScope(s, "project", project); e != nil {
			return nil, e
		}
		rows, e := s.Execute("SELECT id,title,revision,goal,next_step,constraints_text,progress,state,updated FROM work_items WHERE project_id=? AND NOT EXISTS(SELECT 1 FROM collaboration WHERE kind='display' AND id='display:item:'||work_items.id AND json_extract(data,'$.deleted')) ORDER BY updated DESC LIMIT 100", []any{project})
		if e != nil {
			return nil, e
		}
		for _, r := range rows.Rows {
			ref, e := projectWorkMemorySource(s, project, r)
			if e != nil {
				return nil, e
			}
			for _, item := range projectSemanticRecords(project, r, ref) {
				created, e := autoMemory(s, command, item)
				if e != nil {
					return nil, e
				}
				if created {
					count++
				}
			}
		}
	}
	refs, e := localMemorySources(s, project, room)
	if e != nil {
		return nil, e
	}
	// Different rooms are fetched by last activity, not message time.
	sort.SliceStable(refs, func(i, j int) bool { return refs[i].At < refs[j].At })
	for _, ref := range refs {
		if memoryContains(ref.Quote, "不要记住", "不要保存为记忆", "不要写入记忆", "不必记住", "别记住", "不需要记住", "无需记住", "不要形成记忆") {
			continue
		}
		ref.Quote = memoryMainText(ref.Quote)
		explicit := explicitMemoryRequest(ref)
		if !policy.Automatic && !explicit {
			continue
		}
		links := []memoryLinkRef{{"room", ref.Room}, {"dialogue", ref.Room}}
		if ref.Partner != "" {
			links = append(links, memoryLinkRef{"partner", ref.Partner})
		}
		if ref.Kind == "discussion_message" {
			if r, e := memoryJSON(s, "discussion_room", ref.Room); e == nil {
				for _, member := range anyRows(r["participants"]) {
					if partner := str(member["provider"]); partner != "" {
						links = append(links, memoryLinkRef{"partner", partner})
					}
				}
			}
		}
		if project != "" {
			links = append(links, memoryLinkRef{"project", project})
		}
		owner := project
		if owner == "" {
			owner = memorySourceOwner(s, ref)
		}
		if explicit {
			row := memoryExplicitRecord(owner, ref)
			if row.Body == "" {
				skipped++
				continue
			}
			made, e := autoMemory(s, command, row)
			if e != nil {
				return nil, e
			}
			if made {
				count++
			}
			continue
		}
		if project == "" && owner != "" {
			links = append(links, memoryLinkRef{"project", owner})
		}
		n, e := rememberConversationSemantics(s, command, owner, ref, links)
		if e != nil {
			return nil, e
		}
		count += n
	}
	return map[string]any{"created": count, "skipped": skipped, "paused": !policy.Automatic, "policy": policy, "source_scope": "local_records_only", "semantics": memorySemanticLimits()}, nil
}
