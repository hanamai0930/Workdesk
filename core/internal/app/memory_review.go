package app

import (
	"encoding/json"
	"errors"
	"net/url"
	"strings"
	"unicode/utf8"

	"workdesk/core/internal/storage"
)

// A suggestion has no author, project, time or authority supplied by the model.
// Those come from the completed turn and the exact local evidence.
type memoryDraft struct {
	Category  string `json:"category"`
	Subject   string `json:"subject"`
	Title     string `json:"title"`
	Body      string `json:"body"`
	Detail    string `json:"detail"`
	Condition string `json:"condition"`
	Status    string `json:"status"`
	Lifecycle string `json:"lifecycle"`
	SourceID  string `json:"source_id"`
	ID        string `json:"id"`
	Revision  int64  `json:"revision"`
	TopicID   string `json:"topic_id"`
	Relation  bool   `json:"relation"`
	Private   bool   `json:"private"`

	Proposal bool     `json:"proposal"`
	Adopt    []string `json:"adopt"`
}
type memoryReview struct {
	Closing bool          `json:"closing"`
	Items   []memoryDraft `json:"items"`
}
type reviewOrigin struct {
	Partner, Project, Room, Message, Work, Item, Channel string
	Guest, Idle, Restricted, Reviewed, PendingControl    bool
	Evidence                                             memorySource
	RoomData                                             map[string]any
}

// A native completion attests the reply, not the outcome of the operations
// proposed in it. Room and plan settlement can still reject the entire action.
func hasControlText(text string) bool {
	return memoryContains(text, "WDPLAN/", "WDCTRL/", "WDREVIEW/", "WD/", "WD-DELIVERY/", "<workdesk-memory>", "</workdesk-memory>")
}

func readReview(raw string) (memoryReview, error) {
	var review memoryReview
	if len(raw) > 48000 || json.Unmarshal([]byte(raw), &review) != nil || review.Items == nil || len(review.Items) > 6 {
		return review, errors.New("未收到完整的伙伴整理结果")
	}
	return review, nil
}
func reviewFromTurn(s *storage.Session, p map[string]any) (reviewOrigin, error) {
	var o reviewOrigin
	raw := str(p["review"])
	invalid := errors.New("整理结果与已交付回合不一致")
	if id := str(p["api_turn_id"]); id != "" {
		turn, e := memoryJSON(s, "ui_chat_turn", id)
		if e != nil || turn["state"] != "COMPLETED" || turn["stop_requested"] == true || turn["memory_review_hash"] != textMemoryHash(raw) || awaitingPrivacy(turn) {
			return o, invalid
		}
		o.Partner = partnerName(str(turn["provider"]))
		o.PendingControl = hasControlText(str(turn["text"]))
		o.Room = str(turn["chat_id"])
		if turn["workspace_reply"] == true {
			o.Message = str(turn["memory_message_id"])
			o.Restricted = turn["memory_restricted"] == true
		} else {
			chat, e := memoryJSON(s, "ui_chat", o.Room)
			if e != nil || partnerName(str(chat["provider"])) != o.Partner || chat["route"] != "api" {
				return o, invalid
			}
			o.Channel = o.Partner
			o.Restricted = turn["memory_restricted"] == true
			o.Project = memoryChatProject(s, o.Room, chat)
			for _, m := range anyRows(chat["messages"]) {
				if m["turn_id"] == id && m["role"] == "human" {
					if awaitingPrivacy(m) {
						return o, errRestricted
					}
					o.Reviewed = m["privacy_review"] == "resolved"
					o.Evidence = memorySource{Kind: "chat_message", ID: str(m["id"]), Room: o.Room, Revision: 1, Hash: textMemoryHash(str(m["content"]))}
					o.Message = o.Evidence.ID
					return o, nil
				}

			}
			return o, invalid
		}
	} else {
		attempt := str(p["attempt_id"])
		r, e := s.Execute("SELECT t.id,t.project_id,t.spec,a.result,a.owner FROM tasks t JOIN attempts a ON a.task_id=t.id WHERE a.id=? AND a.state='COMPLETED' AND a.stop_requested=0", []any{attempt})
		if e != nil {
			return o, e
		}
		if len(r.Rows) != 1 {
			return o, invalid
		}
		data := r.Rows[0]
		var spec, result map[string]any
		if json.Unmarshal([]byte(str(data[2])), &spec) != nil || json.Unmarshal([]byte(str(data[3])), &result) != nil || result["memory_review_hash"] != textMemoryHash(raw) || result["attempt_id"] != attempt || result["task_id"] != data[0] || result["owner"] != data[4] || awaitingPrivacy(result) {
			return o, invalid
		}
		o.Project = str(data[1])
		o.PendingControl = hasControlText(str(result["answer"]))
		o.Partner = str(spec["provider"])
		meta, _ := spec["cooperative"].(map[string]any)
		o.Room = str(meta["room_id"])
		if o.Room != "" {
			ids, _ := meta["source_message_ids"].([]any)
			if len(ids) == 0 || meta["room_operation"] == "organize" || meta["room_delegation"] != nil {
				return o, invalid
			}
			o.Message = str(ids[0])
			o.Restricted = meta["memory_privacy"] != nil
			for _, ref := range anyRows(meta["memory_references"]) {
				row, err := memoryJSON(s, memoryKind, str(ref["id"]))
				if err != nil || str(row["private_partner"]) != "" {
					o.Restricted = true
				}
			}
			if e := memoryReferencesAvailable(s, anyRows(meta["memory_references"]), 0); e != nil && !o.Restricted {
				return o, e
			}
		} else {
			o.Work = str(data[0])
			if c, ok := meta["workspace_collaboration"].(map[string]any); ok {
				o.Item = str(c["item_id"])
				contract, e := memoryJSON(s, "workspace_collaboration", "workspace-collaboration:"+o.Item)
				if e != nil || restrictedRecord(contract) || contract["project_id"] != o.Project || c["provider"] != o.Partner || c["item_id"] != meta["item_id"] {
					return o, invalid
				}
				members := anyRows(contract["bindings"])
				leader := 0
				if contract["strategy"] == "fixed" {
					leader = 2
				} // delivery/integration is the final decision maker
				if len(members) <= leader {
					return o, invalid
				}
				o.Guest = c["unit_key"] != "deliver" || members[leader]["provider"] != o.Partner
			} else if str(meta["item_id"]) != "" {
				return o, invalid
			}
			if work, e := memoryJSON(s, "workspace_work", "workspace-work:"+o.Work); e == nil {
				if protectedWork(work) {
					return o, errRestricted
				}
				o.Reviewed = work["privacy_review"] == "resolved"
			}
			if !o.Reviewed && o.Item == "" && (pairOnly.MatchString(str(spec["goal"])) || noRecord.MatchString(str(spec["goal"]))) {
				return o, errRestricted
			}
			o.Evidence = memorySource{Kind: "task_reply", Room: o.Work, ID: attempt, Revision: 1, Hash: textMemoryHash(str(result["answer"]))}
			return o, nil
		}
	}
	room, e := memoryJSON(s, "discussion_room", o.Room)
	if e != nil {
		return o, e
	}
	o.RoomData = room
	o.Project = str(room["project_id"])
	loc, _ := room["location"].(map[string]any)
	o.Channel = str(loc["channel"])
	// The current source can become private after a turn was reserved. Check
	// it before the writer can select a different source or schedule idle work.
	for _, m := range anyRows(room["messages"]) {
		if m["id"] == o.Message && m["role"] == "user" {
			if awaitingPrivacy(m) || o.Channel != "" && o.Channel != "group" && o.Channel != o.Partner {
				return o, errRestricted
			}
			o.Reviewed = m["privacy_review"] == "resolved"
			_, limited := sourceSegments(m, str(m["text"]), o.Channel)
			o.Restricted = o.Restricted || limited
			return o, nil
		}
	}
	return o, invalid
}
func (o reviewOrigin) source(s *storage.Session, d memoryDraft, closing bool) (memorySource, error) {
	ref := o.Evidence
	if o.RoomData != nil {
		id := o.Message
		if d.SourceID != "" && d.SourceID != id {
			// A restricted writer must not attach a private summary to a
			// different, apparently public source when closing a topic.
			if o.Restricted || !closing && d.TopicID == "" {
				return ref, errRestricted
			}
			id = d.SourceID
		}
		messages := anyRows(o.RoomData["messages"])
		var m map[string]any
		current := -1
		index := -1
		for i, v := range messages {
			if v["id"] == o.Message {
				current = i
			}
			if v["id"] == id {
				m = v
				index = i
			}
		}
		if m == nil || m["forward_origin"] != nil || m["role"] != "user" || index > current || current-index > 40 && d.TopicID == "" || m["handoff"] != nil {
			return ref, errRestricted
		}
		text := str(m["text"])
		parts, limited := sourceSegments(m, text, o.Channel)
		ref = memorySource{Kind: "discussion_message", ID: id, Room: o.Room, Revision: max(1, number(m["revision"])), Hash: textMemoryHash(text)}
		if limited {
			ref.Segment = "shared"
			if d.Private {
				ref.Segment = "pair:" + o.Partner
			}
			if parts[ref.Segment] == "" {
				return ref, errRestricted
			}
		} else if d.Private || o.Restricted {
			return ref, errRestricted
		}
		if o.Channel != "" {
			if o.Channel != "group" && o.Channel != o.Partner {
				return ref, errRestricted
			}
		}
		if d.Private && (o.Channel != o.Partner || len(anyRows(m["mentions"])) > 1) {
			return ref, errRestricted
		}
	} else if ref.Kind == "chat_message" {
		chat, e := memoryJSON(s, "ui_chat", ref.Room)
		if e != nil {
			return ref, e
		}
		for _, m := range anyRows(chat["messages"]) {
			if m["id"] == ref.ID {
				parts, limited := sourceSegments(m, str(m["content"]), o.Channel)
				if limited {
					ref.Segment = "shared"
					if d.Private {
						ref.Segment = "pair:" + o.Partner
					}
					if parts[ref.Segment] == "" {
						return ref, errRestricted
					}
				} else if o.Restricted || d.Private {
					return ref, errRestricted
				}
			}
		}
	} else if d.Private {
		return ref, errRestricted
	}
	if blockedMemorySource(s, ref) {
		return ref, errRestricted
	}
	ref, e := resolveLocalMemorySource(s, o.Project, ref)
	if e != nil {
		return ref, e
	}
	if o.Work != "" && !o.Reviewed && (pairOnly.MatchString(ref.Quote) || noRecord.MatchString(ref.Quote)) {
		return ref, errRestricted
	}
	ref.Partner = o.Partner
	return ref, nil
}

func explicitTopic(text string) bool {
	return memoryContains(text, "长期话题", "持续跟进", "长期跟进", "持续关注") && memoryContains(text, "开启", "设为", "列为", "作为", "建立", "开始", "帮我", "请", "列入", "加入", "设成", "新增") && !memoryContains(text, "不要", "不想", "别", "暂不", "不开", "要不要", "是否", "假设", "如果", "？", "?")
}
func explicitlyKept(text string) bool {
	// The quote has already passed sourceSegments, including the legacy
	// fallback. Do not reclassify a partner-reviewed quote as forbidden.
	return memoryContains(text, "记住", "记一下", "记下来", "记下", "记着", "值得留", "值得保留", "请保留", "保存为记忆", "留着", "长期保留")
}

func (o reviewOrigin) maintain(s *storage.Session, d memoryDraft, ref memorySource, command string, policy memoryPolicy) (string, error) {
	skip := func() (string, error) { return "skipped", nil }
	d.Title = strings.TrimSpace(d.Title)
	d.Body = strings.TrimSpace(d.Body)
	d.Subject = strings.TrimSpace(d.Subject)
	if !knownReader(o.Partner) || d.Body == "" || d.Title == "" || utf8.RuneCountInString(d.Title) > 160 || utf8.RuneCountInString(d.Body) > 320 || utf8.RuneCountInString(d.Subject) > 120 || utf8.RuneCountInString(d.Condition) > 200 || ref.At <= 0 {
		return skip()
	}
	user := ref.Role == "user"
	explicit := user && (explicitlyKept(ref.Quote) || explicitTopic(ref.Quote))
	claim := strings.Join([]string{d.Subject, d.Title, d.Body, d.Detail, d.Condition}, "\n")
	if hasControlText(claim) {
		return skip()
	}
	// Preserve explicit user notes and ordinary preferences. A completion
	// proposed by the writer cannot certify the platform's own state, even
	// when the draft cites a real user request as its source.
	quoted := explicit && strings.Contains(ref.Quote, d.Title) && strings.Contains(ref.Quote, d.Body) &&
		strings.Contains(ref.Quote, d.Subject) && d.Detail == "" && d.Condition == ""
	unsettled := o.PendingControl && (d.Category == "project" || d.Category == "recent" ||
		d.Status == "done" || d.Status == "verified")
	claimed := memoryContains(claim, "计划", "预约", "邀请", "派发", "派工", "委托", "审批", "安装", "交付") &&
		(d.Status == "done" || memoryContains(claim, "已完成", "已执行", "已邀请", "已登记", "已采纳", "已取消", "已批准", "已安装", "已交付", "标记为完成"))
	if !quoted && (unsettled || claimed) {
		return skip()
	}
	if !policy.Automatic && !explicit {
		return skip()
	}
	if d.Subject == "" {
		d.Subject = d.Title
	}
	if d.Lifecycle == "" {
		d.Lifecycle = "active"
	}
	if d.Lifecycle != "active" && d.Lifecycle != "deferred" && d.Lifecycle != "abandoned" {
		return skip()
	}
	// The partner interprets the whole statement. Enforce authorship here,
	// without substituting a keyword for a decision or a test receipt.
	if d.Lifecycle == "abandoned" && !user {
		return skip()
	}
	if d.Status == "decided" && !user {
		d.Status = "idea"
	}
	if d.Status == "verified" && !user {
		d.Status = "reference"
	}
	row := memoryRecord{ID: "memory:" + ID(), State: "ACTIVE", Area: "note", Category: d.Category, Subject: d.Subject,
		Author: o.Partner, Title: d.Title, Body: d.Body, Detail: d.Detail, Condition: d.Condition, Status: d.Status,
		Lifecycle: d.Lifecycle, Formation: "observed", RecordType: "observation", Occurred: ref.At, Sources: []memorySource{ref}, WorkID: o.Item}
	if d.Private {
		if o.Idle || ref.Segment != "pair:"+o.Partner {
			return skip()
		}
		row.PrivatePartner = o.Partner
	}
	if ref.Segment != "" {
		// The writer saw mixed text. Persist only verifiable words from the
		// selected fragment, never an adjacent secret in a label or paraphrase.
		if !strings.Contains(ref.Quote, d.Title) || !strings.Contains(ref.Quote, d.Body) {
			return skip()
		}
		row.Subject = d.Title
		row.Detail = ""
		row.Condition = ""
	}
	if explicit {
		row.Formation = "explicit"
		row.RecordType = "user_note"
		row.Retained = true
	}
	if d.Category == "preference" && d.Relation {
		row.AppliesTo = o.Partner
	}
	if d.Category == "project" || d.Category == "experience" || d.Category == "recent" || o.Work != "" {
		row.Project = o.Project
	}
	if d.Category == "project" {
		if d.Lifecycle == "deferred" {
			row.Area = "blocker"
		} else if d.Status == "decided" {
			row.Area = "decision"
		} else if d.Status == "pending" {
			row.Area = "next_step"
		}
	}
	if o.Work != "" && d.Category != "project" && d.Category != "experience" && d.Category != "recent" {
		return skip()
	}
	if err := validateEditorial(row); err != nil {
		return skip()
	}
	if o.Guest || d.Proposal {
		// Leave the proposal with its originating party. A private or uncertain
		// observation never becomes shared context, a task or a popup.
		if o.Item != "" {
			key := "memory-advice:" + ref.ID
			return "proposed", putMemoryObject(s, "memory_advice", key, map[string]any{"item_id": o.Item, "source": memoryLocator(ref), "author": o.Partner, "body": row.Body})
		}
		if !o.Idle && row.PrivatePartner == "" && ref.Segment == "" {
			key := "memory-question:" + memoryHash([]string{o.Project, o.Partner, d.Subject})
			return "proposed", putMemoryObject(s, "memory_question", key, map[string]any{"project_id": o.Project, "source": memoryLocator(ref), "author": o.Partner, "subject": d.Subject, "question": d.Body})
		}
		return skip()
	}
	if d.Category == "topic" {
		if d.TopicID == "" {
			if !explicitTopic(ref.Quote) || !user || o.Idle {
				return skip()
			}
			row.TopicID = row.ID
		} else {
			root, e := getMemory(s, "", d.TopicID, 0, false)
			if e != nil || root.ID != root.TopicID || root.Category != "topic" || root.State != "ACTIVE" || root.PrivatePartner != row.PrivatePartner || !liveMemory(s, root, 0) {
				return skip()
			}
			row.TopicID = root.ID
			if d.ID != root.ID {
				row.Sources = append(row.Sources, memorySource{Kind: "memory", ID: root.ID, Revision: root.Revision, Title: root.Title, Href: memoryLink("", root.ID, root.Revision)})
			}
		}
	}
	if o.Item != "" {
		if d.Category == "project" {
			row.Subject = "work:" + o.Item
			row.Condition = ""
		}
		for _, id := range d.Adopt {
			advice, e := memoryJSON(s, "memory_advice", "memory-advice:"+id)
			if e != nil || advice["item_id"] != o.Item {
				return skip()
			}
			refs, e := sourceList([]any{advice["source"]})
			if e != nil {
				return skip()
			}
			checked, e := validateMemorySources(s, o.Project, refs)
			if e != nil {
				return skip()
			}
			row.Sources = append(row.Sources, checked...)
		}
	}
	if row.Project != "" {
		row.Links = append(row.Links, memoryLinkRef{"project", row.Project})
	}
	if o.Room != "" {
		row.Links = append(row.Links, memoryLinkRef{"room", o.Room})
	}
	row.Links = append(row.Links, memoryLinkRef{"partner", o.Partner})
	if row.Subject == "" {
		return skip()
	}
	by := row.AppliesTo
	if d.Category == "topic" && d.TopicID != "" {
		by = o.Partner
	}
	if o.Item != "" && row.Category == "project" {
		by = ""
	}
	row.AutoKey = "review:" + memoryHash([]string{row.Project, row.PrivatePartner, d.Category, row.Subject, row.Condition, by, d.TopicID})
	var old memoryRecord
	if d.ID != "" {
		existing, e := getMemory(s, row.Project, d.ID, d.Revision, false)
		if e != nil || d.Revision <= 0 || existing.Category != d.Category || existing.PrivatePartner != row.PrivatePartner || existing.AppliesTo != row.AppliesTo || existing.WorkID != row.WorkID || existing.Condition != row.Condition || existing.TopicID != row.TopicID || existing.Category == "topic" && existing.Author != o.Partner {
			return skip()
		}
		old = existing
	} else {
		matches, e := s.Execute("SELECT data FROM collaboration WHERE kind=? AND json_extract(data,'$.auto_key')=? LIMIT 1", []any{memoryKind, row.AutoKey})
		if e != nil {
			return "", e
		}
		if len(matches.Rows) > 0 {
			if e = json.Unmarshal([]byte(str(matches.Rows[0][0])), &old); e != nil {
				return "", e
			}
		}
	}
	if old.ID != "" {
		if old.State != "ACTIVE" || old.WorkID != row.WorkID || !liveMemory(s, old, 0) || old.Occurred > row.Occurred {
			return skip()
		}
		if old.Author == "user" && !explicit || row.Category == "preference" && old.AppliesTo != "" && old.AppliesTo != o.Partner {
			return skip()
		}
		if old.Author != o.Partner && (row.Category == "profile" || row.Category == "preference") && !explicit {
			return skip()
		}
		if len(old.Sources) > 0 && memorySourceKey(old.Sources[0]) == memorySourceKey(ref) || old.Occurred == row.Occurred {
			return skip()
		}
		if old.Body == row.Body && old.Detail == row.Detail && old.Status == row.Status && old.Lifecycle == row.Lifecycle && (!row.Retained || old.Retained) {
			return skip()
		}
		row.ID = old.ID
		row.AutoKey = old.AutoKey
		row.Revision = old.Revision
		row.Retained = old.Retained || row.Retained
		if d.Category == "topic" && d.TopicID == "" {
			row.TopicID = row.ID
		}
		// The latest account and its own evidence stay small. Prior evidence
		// remains addressable through its revision and participates in withdrawal.
	}
	if e := checkMemoryAudience(s, row); e != nil {
		return skip()
	}
	if e := writeMemory(s, &row, command); e != nil {
		return "", e
	}
	if row.Category == "preference" || row.Category == "profile" {
		_, e := s.Execute("DELETE FROM collaboration WHERE kind='memory_question' AND id=?", []any{"memory-question:" + memoryHash([]string{o.Project, o.Partner, d.Subject})})
		if e != nil {
			return "", e
		}
	}
	return "saved", nil
}
func memoryLocator(ref memorySource) memorySource { ref.Quote = ""; ref.Excerpt = ""; return ref }

func (a *App) reviewCallback(method string, p map[string]any) (any, error) {
	out := map[string]any{}
	e := a.write(func(s *storage.Session) error {
		select {
		case <-a.Stop:
			return errors.New("正在退出，已停止整理")
		default:
		}
		policy, e := readMemoryPolicy(s)
		if e != nil {
			return e
		}
		if method != "memory.review" {
			return idleReview(s, method, p, policy, out)
		}
		raw := str(p["review"])
		review, e := readReview(raw)
		if e != nil {
			return e
		}
		origin, e := reviewFromTurn(s, p)
		if e != nil {
			return e
		}
		command := "memory-turn:" + memoryHash([]string{str(p["api_turn_id"]), str(p["attempt_id"])})
		if prior, err := memoryJSON(s, "memory_turn", command); err == nil {
			out = prior
			return nil
		}
		count, proposed := 0, 0
		for _, draft := range review.Items {
			ref, e := origin.source(s, draft, review.Closing)
			if e != nil {
				continue
			}
			status, e := origin.maintain(s, draft, ref, command, policy)
			if e != nil {
				return e
			}
			if status == "saved" {
				count++
			} else if status == "proposed" {
				proposed++
			}
		}
		if origin.RoomData != nil && origin.Reviewed && !origin.Restricted && len(review.Items) == 0 {
			// Ingest skipped the pending turn. Only a confirmed public message
			// without a writing proposal can now join the ordinary idle queue.
			if _, e = enqueueReview(s, origin.Room, origin.Message); e != nil {
				return e
			}
		} else if origin.RoomData != nil {
			key := "idle-source:" + memorySourceKey(memorySource{Kind: "discussion_message", Room: origin.Room, ID: origin.Message})
			if _, e = s.Execute("DELETE FROM collaboration WHERE kind='memory_pending' AND id=?", []any{key}); e != nil {
				return e
			}
		}
		out["count"] = count
		out["proposed"] = proposed
		out["partner_id"] = origin.Partner
		out["at"] = now()
		if review.Closing {
			out["trigger"] = "closing"
		} else {
			out["trigger"] = "turn"
		}
		return putMemoryObject(s, "memory_turn", command, out)
	})
	return out, e
}

func followupQuestion(s *storage.Session, q url.Values) string {
	if q.Get("room_id") == "" || !memoryContains(q.Get("topic"), "复盘", "回顾", "聊聊偏好", "聊聊习惯") {
		return ""
	}
	rows, e := s.Execute("SELECT data FROM collaboration WHERE kind='memory_question' AND json_extract(data,'$.project_id')=? AND json_extract(data,'$.author')=? ORDER BY updated DESC LIMIT 8", []any{q.Get("project_id"), q.Get("partner_id")})
	if e != nil {
		return ""
	}
	for _, r := range rows.Rows {
		var question map[string]any
		if json.Unmarshal([]byte(str(r[0])), &question) != nil || memoryRelevance(q.Get("topic"), str(question["subject"])) == 0 {
			continue
		}
		refs, e := sourceList([]any{question["source"]})
		if e == nil && len(refs) == 1 && refs[0].Room == q.Get("room_id") && liveMemory(s, memoryRecord{Project: q.Get("project_id"), Sources: refs}, 0) {
			return str(question["question"])
		}
	}
	return ""
}
