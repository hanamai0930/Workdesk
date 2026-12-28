package app

import (
	"errors"
	"slices"
	"strings"

	"workdesk/core/internal/components"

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

// Only current local releases count as installed. A disabled release is
// still present but cannot be the basis for a recommendation.
func (agent *officialAgentUpdate) localState(all []components.Release, disabled map[string]bool, conns []map[string]any) bool {
	enabled := map[string]bool{}
	var versions, usable, current []string
	for _, r := range all {
		if r.ComponentID != agent.PartnerID || r.State != "AVAILABLE" {
			continue
		}
		versions = append(versions, r.Version)
		if !disabled[r.ID] {
			enabled[r.ID] = true
			usable = append(usable, r.Version)
		}
	}
	if len(versions) == 0 {
		return false
	}
	versions = sortVersions(versions)
	before := agent.InstalledVersions
	agent.InstalledVersions = versions
	if len(usable) == 0 {
		agent.State, agent.Message, agent.Targets = "DISABLED", "本机版本均已停用。请在伙伴连接中管理版本。", nil
		agent.CurrentVersion = strings.Join(versions, "、")
		return true
	}
	for _, conn := range conns {
		snap, _ := conn["release_snapshot"].(map[string]any)
		if !enabled[str(conn["release_id"])] || !slices.Contains(usable, str(snap["version"])) {
			agent.State, agent.Message, agent.Targets = "NEEDS_ADAPTATION", "当前连接使用的版本已停用或不在本机。请先在伙伴连接中切换到已安装的可用版本。", nil
			return true
		}
		current = append(current, str(snap["version"]))
	}
	if len(current) == 0 {
		usable = sortVersions(usable)
		current = []string{usable[len(usable)-1]}
	}
	actual := strings.Join(sortVersions(current), "、")
	if agent.State != "" && (agent.CurrentVersion != "" && agent.CurrentVersion != actual ||
		len(before) > 0 && !slices.Equal(before, versions) ||
		(agent.State == "AVAILABLE" && len(agent.Targets) > 0 || agent.State == "RECHECK") && agent.Baseline != "" && agent.Baseline != agentBaseline(conns)) {
		agent.State, agent.Message, agent.Targets = "EXPIRED", "本机版本或连接已变化，请重新检查。", nil
	}
	agent.CurrentVersion = actual
	return true
}

// The rail and inbox project the same saved check. Only already discovered
// newer versions can produce a reminder. An old check never grants install rights.
func (a *App) visibleOfficialSchedule(s *storage.Session, at int64) (officialUpdateRecord, error) {
	row, _, err := a.readOfficialSchedule(s, at)
	if err != nil {
		return row, err
	}
	expired := !row.validCheck(at)
	if expired {
		row.LastCheckID = ""
	}
	if len(row.Agents) == 0 {
		return row, nil
	}
	all, err := a.componentManager().List()
	if err != nil {
		// A broken installation record must not hide approvals or other notifications.
		row.LastCheckID, row.Agents, row.Message = "", []officialAgentUpdate{}, "无法核对本机工作端，请检查伙伴连接。"
		return row, nil
	}
	disabled, err := disabledOfficialReleases(s)
	if err != nil {
		return row, err
	}
	visible := make([]officialAgentUpdate, 0, len(row.Agents))
	seen := map[string]int{}
	for _, agent := range row.Agents {
		conns, e := agentConnections(s, agent.PartnerID)
		if e != nil {
			return row, e
		}
		agent.Pending = false
		if !agent.localState(all, disabled, conns) {
			continue
		}
		if agent.State == "INSTALLED" {
			// Some connections may intentionally stay on the old generation
			// or the last release supporting their API provider.
			for _, version := range strings.Split(agent.CurrentVersion, "、") {
				if cmp, ok := components.CompareVersions(version, agent.LatestVersion); ok && cmp < 0 {
					agent.State = "NEEDS_ADAPTATION"
					break
				}
			}
			if agent.UpgradeID != "" {
				agent.State = "NEEDS_ADAPTATION"
			}
		}
		if agent.State == "NEEDS_ADAPTATION" {
			agent.Message = agent.adaptationMessage(conns)
		}
		if agent.State == "AVAILABLE" || agent.State == "RECHECK" {
			if e = agent.projectUpdate(s, conns, all, disabled, expired, &row); e != nil {
				return row, e
			}
		}
		if i, ok := seen[agent.PartnerID]; ok {
			if cmp, valid := components.CompareVersions(agent.LatestVersion, visible[i].LatestVersion); valid && cmp > 0 {
				visible[i] = agent
			}
			continue
		}
		seen[agent.PartnerID] = len(visible)
		visible = append(visible, agent)
	}
	row.Agents = visible
	return row, nil
}

func (agent *officialAgentUpdate) projectUpdate(s *storage.Session, conns []map[string]any, all []components.Release, disabled map[string]bool, expired bool, row *officialUpdateRecord) error {
	latest := agent.LatestVersion
	n, ok := components.CompareVersions(strings.Split(agent.CurrentVersion, "、")[0], latest)
	if !ok || n >= 0 || disabled[agent.ReleaseID] {
		agent.State, agent.Message, agent.Targets = "EXPIRED", "当前版本或来源已变化，请重新检查。", nil
		return nil
	}
	if !(officialAgentTarget{Version: latest}).compatible(agent, conns) {
		agent.State, agent.Message, agent.Targets = "NEEDS_ADAPTATION", agent.adaptationMessage(conns), nil
		return nil
	}
	agent.Targets = slices.DeleteFunc(agent.Targets, func(t officialAgentTarget) bool {
		n, ok := components.CompareVersions(t.Version, latest)
		return !ok || n > 0 || !t.compatible(agent, conns)
	})
	for _, target := range agent.Targets {
		if target.ReleaseID != "" && (disabled[target.ReleaseID] || !slices.ContainsFunc(all, func(r components.Release) bool {
			return r.ID == target.ReleaseID && r.ComponentID == agent.PartnerID && r.Version == target.Version && r.State == "AVAILABLE"
		})) {
			agent.State, agent.Message, agent.Targets = "EXPIRED", "可用版本已变化，请重新检查。", nil
			return nil
		}
	}
	if expired || agent.State == "RECHECK" || len(agent.Targets) == 0 || agent.Targets[0].Version != latest || len(agent.Baseline) != 64 {
		agent.State, agent.Message, agent.Targets = "EXPIRED", "上次发现 "+latest+"，请重新检查可用版本。", nil
	}
	if row.State == "CHECKING" || row.State == "APPLYING" && (row.Target == nil || row.Target.Partner == agent.PartnerID) {
		return nil
	}
	result, e := s.Execute(`SELECT (SELECT json_extract(data,'$.state') FROM collaboration WHERE kind='inbox_state_v1' AND id='inbox-state:'||?),
    EXISTS(SELECT 1 FROM collaboration WHERE kind='inbox_notice_v1' AND id=?)`, []any{agent.noticeID(), agent.noticeID()})
	if e != nil {
		return e
	}
	stored := number(result.Rows[0][1]) != 0
	agent.reminder = stored || row.LastChecked > 0 && (!row.Scheduled || row.Policy.Mode == "notify" || agent.ManualOnly || agent.ManualTarget)
	agent.Pending = agent.reminder && str(result.Rows[0][0]) != "HANDLED"
	return nil
}
