package app

import (
	"encoding/json"
	"strings"

	"workdesk/core/internal/components"
	"workdesk/core/internal/storage"
)

func shortInboxLabel(value string, limit int) string {
	text := strings.TrimSpace(value)
	if strings.Contains(strings.ToUpper(text), "WORKDESK_") || strings.ContainsAny(text, "\r\n") {
		return ""
	}
	if chars := []rune(text); len(chars) > limit {
		return string(chars[:limit-1]) + "…"
	}
	return text
}

func inboxPartner(id string) string {
	for _, partner := range components.Catalog() {
		if partner.ID == partnerName(id) {
			return partner.Name
		}
	}
	return ""
}

// Old tasks store the actual prompt in tasks.title. Resolve only the current
// page using display metadata. Neither user prompts nor internal templates
// should become titles, including for previously handled notices.
func inboxTaskTitles(s *storage.Session, items []map[string]any) error {
	var keys [][2]string
	var dest []map[string]any
	for _, item := range items {
		switch str(item["source_kind"]) {
		case "attempt", "approval", "native_request", "partner_request":
			keys = append(keys, [2]string{str(item["task_id"]), str(item["attempt_id"])})
			dest = append(dest, item)
		case "partner_failure":
			if name := inboxPartner(strings.Split(str(item["title"]), " · ")[0]); name != "" {
				item["title"] = name + " · 独立工作未完成"
			}
		case "chat_failure":
			title := shortInboxLabel(strings.TrimSuffix(str(item["title"]), " · 请求未完成"), 32)
			if title == "" {
				title = "独立聊天"
			}
			item["title"] = title + " · 请求未完成"
		}
	}
	if len(keys) == 0 {
		return nil
	}
	payload, _ := json.Marshal(keys)
	rows, err := s.Execute(`SELECT k.key,p.name,
    CASE WHEN coalesce(d.data->>'$.deleted',0)=0 THEN d.data->>'$.title' END,
    CASE WHEN coalesce(w.data->>'$.automatic_title',0)=0 AND w.data->>'$.memory_privacy' IS NULL
       AND coalesce(w.data->>'$.privacy_review','')!='pending' THEN w.data->>'$.title' END,
    CASE WHEN coalesce(c.data->>'$.deleted',0)=0 AND coalesce(c.data->>'$.state','')!='DELETED'
      AND (c.data->>'$.title_source_command' IS NULL OR c.data->>'$.title_policy_version'=2)
      THEN c.data->>'$.title' END,
    coalesce(t.spec->>'$.partner_connection.partner_id',t.spec->>'$.provider'),
    t.spec->>'$.cooperative.room_id',a.result->>'$.delivery_report.title'
    FROM json_each(?) k LEFT JOIN tasks t ON t.id=k.value->>'$[0]'
    LEFT JOIN attempts a ON a.id=k.value->>'$[1]' AND a.task_id=t.id
    LEFT JOIN projects p ON p.id=t.project_id
    LEFT JOIN collaboration d ON d.kind='display' AND d.id='display:task:'||t.id
    LEFT JOIN collaboration w ON w.kind='workspace_work' AND w.id='workspace-work:'||t.id
    LEFT JOIN collaboration r ON r.kind='discussion_room' AND r.id=t.spec->>'$.cooperative.room_id'
    LEFT JOIN collaboration c ON c.kind='workspace_chat' AND c.id=coalesce(r.data->>'$.location.chat_id',w.data->>'$.origin.chat_id')`, []any{string(payload)})
	if err != nil {
		return err
	}
	for _, r := range rows.Rows {
		item := dest[number(r[0])]
		parts := []string{}
		if project := shortInboxLabel(str(r[1]), 16); project != "" {
			parts = append(parts, project)
		}
		for _, label := range []any{r[2], r[3], r[4], r[7]} {
			if text := shortInboxLabel(str(label), 22); text != "" && (len(parts) == 0 || parts[0] != text) {
				parts = append(parts, text)
				break
			}
		}
		if len(parts) == 0 {
			name := "独立工作"
			if str(r[6]) != "" {
				name = "独立聊天"
			}
			parts = append(parts, name)
		}
		if partner := inboxPartner(str(r[5])); partner != "" {
			parts = append(parts, partner)
		}
		suffix := map[string]string{"approval": "审批请求", "native_request": "原生请求", "partner_request": "原生处理请求"}[str(item["source_kind"])]
		if suffix == "" {
			suffix = map[string]string{"failure": "未完成", "review": "待核对", "completion": "已完成"}[str(item["category"])]
		}
		if suffix != "" {
			parts = append(parts, suffix)
		}
		item["title"] = strings.Join(parts, " · ")
	}
	return nil
}
