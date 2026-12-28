package app

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"

	"workdesk/core/internal/components"
	"workdesk/core/internal/storage"
)

type officialVersionSwitch struct {
	Partner  string `json:"partner_id"`
	Release  string `json:"release_id"`
	Snapshot string `json:"snapshot"`
}

type officialHistoryEntry struct {
	Release  string `json:"release_id"`
	Version  string `json:"version"`
	Prepared string `json:"prepared_at"`
	Current  int    `json:"current"`
	Accounts int    `json:"accounts"`
	APIs     int    `json:"apis"`
	Older    bool   `json:"older"`
	Reason   string `json:"reason,omitempty"`
	Snapshot string `json:"snapshot,omitempty"`
	pairs    []historicalConnection
}

type historicalConnection struct {
	from, to map[string]any
	distance int
}

// Follow the recorded replacement links back to a currently active connection.
// Sharing a provider or even an account does not make two connections related.
func historicalTarget(prior map[string]any, byID map[string]map[string]any) (map[string]any, int) {
	at := prior
	for depth := 1; depth <= len(byID); depth++ {
		at = byID[str(at["superseded_by"])]
		if at == nil || at["account_id"] != prior["account_id"] || at["route"] != prior["route"] ||
			(at["route"] == "api" && connectionAPIProvider(at) != connectionAPIProvider(prior)) {
			return nil, 0
		}
		if at["superseded_by"] == nil {
			return at, depth
		}
	}
	return nil, 0
}

// Older manual version selections replaced the connection in place. In that
// case there is no previous ID to restore. Move only the current connection's
// own settings to a verified, compatible local release, never another account's.
func (a *App) canRebindVersion(s *storage.Session, r components.Release, c map[string]any) (bool, error) {
	if c["release_id"] == r.ID || !workEndpointAllowsUpgrade(r, c) || (c["route"] != "api" && c["route"] != "account") {
		return false, nil
	}
	account, err := partnerObject(s, "account", str(c["account_id"]))
	if err != nil || account["partner_id"] != r.ComponentID || account["state"] == "DISCONNECTED" || account["state"] == "DISABLED" || account["state"] == "REMOVED" {
		return false, nil
	}
	if c["route"] == "api" && (connectionAPIProvider(c) == "" || connectionAPIProvider(c) != accountAPIProvider(account)) {
		return false, nil
	}
	if checkWorkEndpointRoute(partnerReleaseView(r), account, str(c["route"])) != nil || releaseEnabled(s, str(c["release_id"])) != nil {
		return false, nil
	}
	gap, _, err := a.nativeUpdateGap(s, c, r, nil, "")
	return gap == "" && err == nil, err
}

func (a *App) versionEntry(s *storage.Session, r components.Release, active, history []map[string]any) (officialHistoryEntry, error) {
	v := officialHistoryEntry{Release: r.ID, Version: r.Version, Prepared: r.PreparedAt}
	byID := map[string]map[string]any{}
	for _, c := range active {
		byID[str(c["id"])] = c
		if c["release_id"] == r.ID {
			v.Current++
		}
	}
	for _, c := range history {
		byID[str(c["id"])] = c
	}
	if r.State != "AVAILABLE" {
		v.Reason = "本机版本文件不可用"
		return v, nil
	}
	if err := releaseEnabled(s, r.ID); err != nil {
		v.Reason = "该版本已停用"
		return v, nil
	}
	// Repeated upgrades may have used the same release several times. Restore
	// the nearest matching predecessor for each active branch, once.
	best := map[string]historicalConnection{}
	for _, old := range history {
		if old["release_id"] != r.ID || old["state"] == "DISABLED" || old["state"] == "DISCONNECTED" || old["state"] == "REMOVED" {
			continue
		}
		prior, _ := old["release_snapshot"].(map[string]any)
		if prior["id"] != r.ID || prior["component_id"] != r.ComponentID || prior["version"] != r.Version || prior["sha256"] != r.SHA256 {
			continue
		}
		activeConn, n := historicalTarget(old, byID)
		if activeConn == nil || activeConn["release_id"] == r.ID || !workEndpointAllowsUpgrade(r, activeConn) {
			continue
		}
		key := str(activeConn["id"])
		if prev, ok := best[key]; ok && prev.distance <= n {
			continue
		}
		account, err := partnerObject(s, "account", str(old["account_id"]))
		if err != nil || account["partner_id"] != r.ComponentID || account["state"] == "DISCONNECTED" || account["state"] == "DISABLED" || account["state"] == "REMOVED" {
			continue
		}
		if old["route"] != "account" && old["route"] != "api" || checkWorkEndpointRoute(prior, account, str(old["route"])) != nil {
			continue
		}
		if old["route"] == "api" && (connectionAPIProvider(old) == "" || connectionAPIProvider(old) != accountAPIProvider(account)) {
			continue
		}
		best[key] = historicalConnection{activeConn, old, n}
	}
	h := sha256.New()
	fmt.Fprintf(h, "%s\x00%s\x00%s\x00%s\n", r.ComponentID, r.ID, r.SHA256, agentBaseline(active))
	for _, c := range active {
		pair, ok := best[str(c["id"])]
		if !ok {
			allowed, err := a.canRebindVersion(s, r, c)
			if err != nil {
				return v, err
			}
			if !allowed {
				continue
			}
			pair.from = c
		}
		snap, _ := c["release_snapshot"].(map[string]any)
		if cmp, ok := components.CompareVersions(str(snap["version"]), r.Version); ok && cmp > 0 {
			v.Older = true
		}
		if c["route"] == "account" {
			v.Accounts++
		} else {
			v.APIs++
		}
		v.pairs = append(v.pairs, pair)
		if pair.to == nil {
			fmt.Fprintf(h, "%s\x00rebind\n", c["id"])
		} else {
			fmt.Fprintf(h, "%s\x00%s\x00%v\x00%s\n", c["id"], pair.to["id"], pair.to["revision"], pair.to["superseded_by"])
		}
	}
	if len(v.pairs) > 0 {
		v.Snapshot = fmt.Sprintf("%x", h.Sum(nil))
	} else if v.Current == 0 {
		v.Reason = "没有可切换到此版本的兼容连接"
	}
	return v, nil
}

func historicalConnections(s *storage.Session, partner string) ([]map[string]any, error) {
	rows, err := s.Execute(`SELECT data FROM core_partner_objects WHERE kind='connection'
		AND json_extract(data,'$.partner_id')=? AND json_extract(data,'$.superseded_by') IS NOT NULL ORDER BY id`, []any{partner})
	if err != nil {
		return nil, err
	}
	out := make([]map[string]any, 0, len(rows.Rows))
	for _, r := range rows.Rows {
		var c map[string]any
		if err = json.Unmarshal([]byte(str(r[0])), &c); err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, nil
}

func (a *App) officialVersionHistory(partner string) ([]officialHistoryEntry, error) {
	if !validPartner(partner) {
		return nil, errors.New("请选择一位伙伴")
	}
	releases, err := a.componentManager().List()
	if err != nil {
		return nil, err
	}
	s, err := a.DB.OpenSession(false)
	if err != nil {
		return nil, err
	}
	defer s.Rollback()
	active, err := agentConnections(s, partner)
	if err != nil {
		return nil, err
	}
	history, err := historicalConnections(s, partner)
	if err != nil {
		return nil, err
	}
	out := []officialHistoryEntry{}
	for _, r := range releases {
		if r.ComponentID != partner || r.State == "REMOVED" {
			continue
		}
		item, err := a.versionEntry(s, r, active, history)
		if err != nil {
			return nil, err
		}
		out = append(out, item)
	}
	sort.SliceStable(out, func(i, j int) bool {
		if (out[i].Current > 0) != (out[j].Current > 0) {
			return out[i].Current > 0
		}
		return out[i].Prepared > out[j].Prepared
	})
	return out, nil
}

func (a *App) versionSwitchPlan(s *storage.Session, x officialVersionSwitch) (officialHistoryEntry, components.Release, error) {
	var item officialHistoryEntry
	r, err := a.componentManager().Get(x.Release)
	if err != nil || r.ID != x.Release || r.ComponentID != x.Partner || r.State != "AVAILABLE" {
		return item, r, errors.New("历史版本不可用，请重新查看这位伙伴的版本")
	}
	active, err := agentConnections(s, x.Partner)
	if err != nil {
		return item, r, err
	}
	history, err := historicalConnections(s, x.Partner)
	if err != nil {
		return item, r, err
	}
	item, err = a.versionEntry(s, r, active, history)
	if err != nil {
		return item, r, err
	}
	if len(item.pairs) == 0 || item.Snapshot != x.Snapshot {
		return item, r, errors.New("历史版本或原连接已变化，请重新打开历史版本")
	}
	_, err = a.agentUpdateConnections(s, officialAgentUpdate{PartnerID: x.Partner, Baseline: agentBaseline(active)})
	return item, r, err
}

func (a *App) executeVersionSwitch(ctx context.Context, job officialUpdateRecord) error {
	x := *job.Switch
	// Full program and dependency verification can be slow. Do it without a
	// database lock, then repeat the connection and activity checks at commit.
	verified, err := a.componentManager().Verify(ctx, x.Release)
	if err == nil {
		ctx = context.WithValue(ctx, officialActivationContext{}, job)
		a.admission.Lock()
		err = a.changeOfficialJob(job, func(s *storage.Session, row *officialUpdateRecord) error {
			if err := a.officialActivationAllowed(ctx, s); err != nil {
				return err
			}
			item, r, err := a.versionSwitchPlan(s, x)
			if err != nil {
				return err
			}
			if r.ID != verified.ID || r.SHA256 != verified.SHA256 {
				return errors.New("校验后工作端文件已变化")
			}
			for _, pair := range item.pairs {
				if pair.to == nil {
					if err = replaceAgentConnection(s, pair.from, r); err != nil {
						return err
					}
					continue
				}
				// Only the active pointer moves. Original IDs, revisions, defaults,
				// release snapshots and all task bindings stay on their own records.
				if _, err = s.Execute(`UPDATE core_partner_objects SET data=json_remove(data,'$.superseded_by') WHERE kind='connection' AND id=?`, []any{pair.to["id"]}); err != nil {
					return err
				}
				if _, err = s.Execute(`UPDATE core_partner_objects SET data=json_set(data,'$.superseded_by',?) WHERE kind='connection' AND id=?`, []any{pair.to["id"], pair.from["id"]}); err != nil {
					return err
				}
			}
			current, err := agentConnections(s, x.Partner)
			if err != nil {
				return err
			}
			var versions []string
			for _, c := range current {
				snap, _ := c["release_snapshot"].(map[string]any)
				versions = append(versions, str(snap["version"]))
			}
			agent := switchedAgent(row, x.Partner)
			agent.CurrentVersion = strings.Join(sortVersions(versions), "、")
			agent.State = "RESTORED"
			agent.Targets = nil
			agent.ReleaseID, agent.UpgradeID = "", ""
			agent.Baseline = agentBaseline(current)
			agent.ManualOnly = item.Older
			agent.Message = fmt.Sprintf("已切换到 %s，%d 个连接已生效。", r.Version, len(item.pairs))
			row.Message = agent.Name + " " + agent.Message
			row.State, row.Switch = "READY", nil
			return nil
		})
		a.admission.Unlock()
	}
	if err == nil || ctx.Err() != nil {
		return err
	}
	return a.changeOfficialJob(job, func(_ *storage.Session, row *officialUpdateRecord) error {
		row.State, row.Switch = "READY", nil
		row.Message = "版本切换失败，已保留原连接。" + err.Error()
		return nil
	})
}

// A local rollback must survive the first scheduled check, even on an offline installation.
func switchedAgent(row *officialUpdateRecord, id string) *officialAgentUpdate {
	for i := range row.Agents {
		if row.Agents[i].PartnerID == id {
			return &row.Agents[i]
		}
	}
	name := id
	for _, p := range components.Catalog() {
		if p.ID == id {
			name = p.Name
			break
		}
	}
	row.Agents = append(row.Agents, officialAgentUpdate{PartnerID: id, Name: name})
	return &row.Agents[len(row.Agents)-1]
}
