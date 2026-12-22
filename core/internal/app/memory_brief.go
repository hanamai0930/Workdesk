package app

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"unicode/utf8"

	"workdesk/core/internal/storage"
)

// Keep source identities and hashes in memory. The transcript is resolved
// only on the detail route, subject to the usual withdrawal checks.
const memoryBriefLimit = 320

func memoryPointers(row *memoryRecord) {
	row.SourceQuote = ""
	for i := range row.Sources {
		row.Sources[i].Quote = ""
		row.Sources[i].Excerpt = ""
	}
}

func memoryHistoryOnly(row memoryRecord) bool {
	if row.Formation == "automatic" && (row.RecordType == "conversation" || strings.HasPrefix(row.Condition, "本机原文索引")) {
		return true
	}
	return utf8.RuneCountInString(row.Body) > memoryBriefLimit || utf8.RuneCountInString(row.Condition) > 200
}

// A catalog snapshot can remain after a file was moved. Only a detail
// request probes the path. The normal export verifies the full byte hash.
func (a *App) memoryFilePresent(s *storage.Session, project string, v *projectVersion) bool {
	if v == nil {
		return false
	}
	if v.Kind == "reply" {
		return true
	}
	rows, e := s.Execute(projectMaterialRows+" WHERE kind=? AND source=? AND CAST(entry AS TEXT)=? AND sha256=?", []any{project, project, project, project, v.Kind, v.Source, v.Entry, v.SHA256})
	if e != nil || len(rows.Rows) != 1 {
		return false
	}
	base := a.Profile.DataRoot
	rel := filepath.FromSlash(str(rows.Rows[0][6]))
	if !filepath.IsLocal(rel) {
		return false
	}
	if v.Kind == "selection" || v.Kind == "input" {
		base, e = projectRoot(s, project)
		if e != nil {
			return false
		}
	} else if !inside(filepath.Join(base, rel), filepath.Join(base, "results")) {
		return false
	}
	dir, e := os.OpenRoot(base)
	if e != nil {
		return false
	}
	defer dir.Close()
	info, e := dir.Stat(rel)
	return e == nil && info.Mode().IsRegular() && info.Size() == number(rows.Rows[0][5])
}

func (a *App) memoryDetailSources(s *storage.Session, row *memoryRecord) {
	walk := newMemoryWalk(s)
	walk.versions[row.ID] = row.Revision
	for i, source := range row.Sources {
		switch source.Kind {
		case "material":
			if _, e := validateMemorySources(s, row.Project, []memorySource{source}); e != nil || !a.memoryFilePresent(s, row.Project, source.Version) {
				row.Sources[i].Unavailable = true
				row.Sources[i].Href = ""
			}
		case "discussion_message", "dialogue_message", "chat_message", "task_prompt", "task_reply", "user_input", "work_item_snapshot", "project_snapshot":
			if ref, err := walk.resolve(row.Project, source, 0); err == nil {
				row.Sources[i] = ref
				if row.RecordType == "user_instruction" && ref.Role == "user" && row.SourceQuote == "" {
					row.SourceQuote = ref.Quote
				}
			}
		}
	}
}

// A project is a boundary even when the caller omitted strict_project.
// Links on explicit instructions are applicability limits, not topic hints.
// Several alternatives within a single dimension are allowed.
func memoryApplies(row memoryRecord, project, partner, room, dialogue string) bool {
	if row.Project != "" && row.Project != project {
		return false
	}
	if row.RecordType != "user_instruction" && row.Formation == "automatic" {
		// Partner and room links usually describe provenance. A conversation-
		// only instruction, however, must not follow a topic into another room.
		if restricted := memoryRoomBoundary(row); restricted != "" {
			return restricted == room || (room == "" && restricted == dialogue)
		}
		return true
	}
	for kind, id := range map[string]string{"project": project, "partner": partner, "room": room, "dialogue": dialogue} {
		if id == "" && kind == "room" {
			id = dialogue
		}
		if id == "" && kind == "dialogue" {
			id = room
		}
		limited, match := false, false
		for _, link := range row.Links {
			if link.Kind == kind {
				limited = true
				match = match || link.ID == id
			}
		}
		if limited && !match {
			return false
		}
	}
	return true
}

func memoryRoomBoundary(row memoryRecord) string {
	for _, link := range row.Links {
		if link.Kind == "room" && (row.Formation != "automatic" || memoryRoomOnly(row.Body) || (row.Project == "" && row.Area == "decision")) {
			return link.ID
		}
	}
	return ""
}

func memoryIdentity(row memoryRecord) string {
	links := []string{}
	if room := memoryRoomBoundary(row); row.Formation == "automatic" && room != "" {
		links = append(links, "room="+room)
	}
	if row.Formation != "automatic" {
		for _, link := range row.Links {
			links = append(links, link.Kind+"="+link.ID)
		}
	}
	sort.Strings(links)
	body := row.Body
	if row.Formation == "automatic" {
		body, _, _ = strings.Cut(body, "\n来源：")
		body = row.Title + "\n" + body
	}
	body = strings.TrimRight(strings.Join(strings.Fields(body), " "), "。！!.")
	return memoryHash([]any{row.Category, row.PrivatePartner, row.AppliesTo, row.TopicID, row.Project, row.RecordType, row.Lifecycle, row.Condition, links, body})
}

func alreadyRemembered(s *storage.Session, row memoryRecord) (*memoryRecord, error) {
	rows, err := s.Execute("SELECT data FROM collaboration WHERE kind=? AND json_extract(data,'$.state')='ACTIVE' AND json_extract(data,'$.project_id')=? AND json_extract(data,'$.record_type')=? AND id NOT IN (SELECT COALESCE(json_extract(data,'$.supersedes'),'') FROM collaboration WHERE kind=?)", []any{memoryKind, row.Project, row.RecordType, memoryKind})
	if err != nil {
		return nil, err
	}
	key := memoryIdentity(row)
	for _, raw := range rows.Rows {
		var old memoryRecord
		if json.Unmarshal([]byte(str(raw[0])), &old) == nil && memoryIdentity(old) == key && liveMemory(s, old, 0) {
			return &old, nil
		}
	}
	return nil, nil
}

// Only a labelled block on its own line or an actual code fence marks the
// end of the statement. Never trim an exception at a character limit.
func memoryMainText(text string) string {
	for start := 0; start < len(text); {
		line, _, _ := strings.Cut(text[start:], "\n")
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "```") || strings.HasPrefix(trimmed, "~~~") {
			return strings.TrimSpace(text[:start])
		}
		for _, label := range []string{"原文", "参考材料", "运行日志", "附件", "日志"} {
			if strings.HasPrefix(trimmed, label+"：") || strings.HasPrefix(trimmed, label+":") {
				return strings.TrimSpace(text[:start])
			}
		}
		start += len(line) + 1
	}
	return strings.TrimSpace(text)
}

func briefInstruction(text string) string {
	body := strings.TrimSpace(text)
	for _, prefix := range []string{"请保存为记忆", "请帮我记住", "帮我记住", "请记住", "记住"} {
		if strings.HasPrefix(body, prefix) {
			body = strings.TrimLeft(strings.TrimPrefix(body, prefix), "：:，, \n")
			break
		}
	}
	for _, suffix := range []string{"请记住这条", "请记住这个偏好", "请记住这一点", "请帮我记住", "帮我记住这个偏好", "请把这条存为记忆"} {
		if trimmed := strings.TrimRight(body, "。！! \n"); strings.HasSuffix(trimmed, suffix) {
			body = strings.TrimRight(strings.TrimSuffix(trimmed, suffix), "，,；; \n")
			break
		}
	}
	body = memoryMainText(body)
	if utf8.RuneCountInString(body) > memoryBriefLimit || strings.Contains(body, "~~~") || strings.Count(body, "\n") > 3 {
		return ""
	}
	return body
}

func durableMemory(p memoryProposition, ref memorySource) bool {
	if ref.Role != "user" {
		// A partner may report a concrete blocker, but cannot establish a
		// decision or preference on the user's behalf.
		return p.Availability != "" && p.Subject != "未指明对象"
	}
	return p.Description != "" || p.State != "" || p.Availability != "" || len(p.Decisions)+len(p.Preferences)+len(p.Instructions) > 0 ||
		(len(p.Next) > 0 && p.Subject != "未指明对象" && len(p.Reopen) > 0)
}

func memoryRoomOnly(text string) bool {
	return memoryContains(text, "这个对话", "本对话", "这个讨论室", "这个房间", "本次对话", "本轮", "当前会话", "这次聊天", "当前聊天")
}

func memoryPersonalIntent(text string) bool {
	if memoryRoomOnly(text) || memoryContains(text, "本项目", "这个项目", "本次", "当前项目", "仅限") {
		return false
	}
	return memoryContains(text, "所有项目", "跨项目", "个人偏好", "个人记忆", "所有对话", "任何项目", "我习惯", "我喜欢", "我更喜欢", "我偏好", "我更偏好")
}

func memoryExplicitRecord(owner string, ref memorySource) memoryRecord {
	body := memoryCurrentSetting(briefInstruction(ref.Quote))
	if memoryPersonalIntent(body) {
		owner = ""
	}
	links := []memoryLinkRef{}
	if owner != "" {
		links = append(links, memoryLinkRef{"project", owner})
	}
	if memoryRoomOnly(body) || (owner == "" && !memoryPersonalIntent(body)) {
		links = append(links, memoryLinkRef{"room", ref.Room})
	}
	subject := memorySettingName(body)
	if subject == "" {
		subject = memorySubject(body, "")
	}
	if subject == "" || subject == "未指明对象" {
		subject = "用户约定"
	}
	return memoryRecord{Project: owner, RecordType: "user_instruction", Formation: "explicit", Title: subject, Body: body,
		AutoKey: ref.Kind + ":" + ref.Room + ":" + ref.ID, Sources: []memorySource{ref}, Links: links}
}
