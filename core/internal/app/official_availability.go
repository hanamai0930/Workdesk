package app

import (
	"errors"

	"workdesk/core/internal/storage"
)

func disabledOfficialReleases(s *storage.Session) (map[string]bool, error) {
	rows, err := s.Execute("SELECT id FROM core_partner_objects WHERE kind='release-policy' AND json_extract(data,'$.state')='DISABLED'", nil)
	if err != nil {
		return nil, err
	}
	disabled := map[string]bool{}
	for _, row := range rows.Rows {
		disabled[str(row[0])] = true
	}
	return disabled, nil
}

func (agent officialAgentUpdate) noticeID() string {
	return "notice:official-update:" + agent.PartnerID + ":" + agent.LatestVersion
}

func (r officialUpdateRecord) selectedAgent(target officialSelection) (officialAgentUpdate, error) {
	for _, agent := range r.Agents {
		if agent.PartnerID == target.Partner {
			return agent.selected(target.Version)
		}
	}
	return officialAgentUpdate{}, errors.New("未找到本次检查的工作端，请重新检查")
}

// The rail and inbox use the same saved, instance-scoped check. The state of
// a notice affects only the reminder, never the ability to update manually.
func (a *App) visibleOfficialSchedule(s *storage.Session, at int64) (officialUpdateRecord, error) {
	row, _, err := a.readOfficialSchedule(s, at)
	if err != nil {
		return row, err
	}
	expired := !row.validCheck(at)
	if expired {
		row.LastCheckID = ""
	}
	if !row.available(false) {
		return row, nil
	}
	disabled, err := disabledOfficialReleases(s)
	if err != nil {
		return row, err
	}
	for i := range row.Agents {
		agent := &row.Agents[i]
		agent.Pending = false
		if agent.State != "AVAILABLE" {
			continue
		}
		stale := expired || len(agent.Targets) == 0
		for _, target := range agent.Targets {
			if disabled[target.ReleaseID] {
				stale = true
				break
			}
		}
		if stale {
			agent.Targets = nil
			if !row.running() {
				agent.State, agent.Message = "EXPIRED", "上次检查已失效，请重新检查。"
			}
			continue
		}
		conns, e := agentConnections(s, agent.PartnerID)
		if e != nil {
			return row, e
		}
		if agentBaseline(conns) != agent.Baseline {
			agent.State, agent.Message, agent.Targets = "EXPIRED", "连接已变化，请重新检查。", nil
			continue
		}
		if row.State == "CHECKING" || (row.State == "APPLYING" && (row.Target == nil || row.Target.Partner == agent.PartnerID)) {
			continue
		}
		id := agent.noticeID()
		n, e := s.Execute(`SELECT 1 FROM collaboration notice LEFT JOIN collaboration m
			ON m.kind='inbox_state_v1' AND m.id='inbox-state:'||notice.id
			WHERE notice.kind='inbox_notice_v1' AND notice.id=?
			AND coalesce(json_extract(m.data,'$.state'),'OPEN')='OPEN'`, []any{id})
		if e != nil {
			return row, e
		}
		agent.Pending = len(n.Rows) != 0
	}
	return row, nil
}
