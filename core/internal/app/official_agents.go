package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"workdesk/core/internal/components"
	"workdesk/core/internal/storage"
)

type officialAgentTarget struct {
	Version   string `json:"version"`
	ReleaseID string `json:"release_id,omitempty"`
}

type officialAgentUpdate struct {
	reminder          bool
	ManualTarget      bool                  `json:"manual_target,omitempty"`
	Targets           []officialAgentTarget `json:"targets,omitempty"`
	Pending           bool                  `json:"pending"`
	PartnerID         string                `json:"partner_id"`
	Name              string                `json:"name"`
	CurrentVersion    string                `json:"current_version,omitempty"`
	InstalledVersions []string              `json:"installed_versions"`
	LatestVersion     string                `json:"latest_version,omitempty"`
	Source            string                `json:"source"`
	State             string                `json:"state"`
	Message           string                `json:"message,omitempty"`
	Baseline          string                `json:"baseline,omitempty"`
	ReleaseID         string                `json:"release_id,omitempty"`
	UpgradeID         string                `json:"upgrade_id,omitempty"`
	ManualOnly        bool                  `json:"manual_only,omitempty"`
}

const activeAgentConnections = `SELECT c.data, account.revision FROM core_partner_objects c
 LEFT JOIN core_partner_objects account ON account.kind='account' AND account.id=json_extract(c.data,'$.account_id')
 WHERE c.kind='connection' AND json_extract(c.data,'$.partner_id')=? AND json_extract(c.data,'$.superseded_by') IS NULL
 AND coalesce(json_extract(c.data,'$.state'),'') NOT IN ('DISABLED','REMOVED','DISCONNECTED') ORDER BY c.id`

func agentConnections(s *storage.Session, partner string) ([]map[string]any, error) {
	result, err := s.Execute(activeAgentConnections, []any{partner})
	if err != nil {
		return nil, err
	}
	out := make([]map[string]any, 0, len(result.Rows))
	for _, r := range result.Rows {
		var c map[string]any
		if err = json.Unmarshal([]byte(str(r[0])), &c); err != nil {
			return nil, err
		}
		c["update_account_revision"] = r[1]
		out = append(out, c)
	}
	return out, nil
}
func agentBaseline(conns []map[string]any) string {
	h := sha256.New()
	for _, c := range conns {
		fmt.Fprintf(h, "%s\x00%v\x00%s\x00%v\n", c["id"], c["revision"], c["release_id"], c["update_account_revision"])
	}
	return hex.EncodeToString(h.Sum(nil))
}

func sortVersions(values []string) []string {
	slices.SortFunc(values, func(a, b string) int {
		if n, ok := components.CompareVersions(a, b); ok && n != 0 {
			return n
		}
		return strings.Compare(a, b)
	})
	return slices.Compact(values)
}

// An update changes existing, compatible connections only. A different
// generation or an unsupported API belongs in connection setup, never here.
func (target officialAgentTarget) compatible(agent *officialAgentUpdate, conns []map[string]any) bool {
	partner := agent.PartnerID
	if len(conns) == 0 {
		n, ok := components.CompareVersions(agent.CurrentVersion, target.Version)
		return ok && n < 0 && partnerWorkEndpoint(partner, agent.CurrentVersion) == partnerWorkEndpoint(partner, target.Version)
	}
	release := components.Release{ComponentID: partner, Version: target.Version}
	for _, c := range conns {
		snapshot, _ := c["release_snapshot"].(map[string]any)
		if n, ok := components.CompareVersions(str(snapshot["version"]), target.Version); ok && n < 0 && workEndpointAllowsUpgrade(release, c) {
			return true
		}
	}
	return false
}

func (row officialAgentUpdate) selected(version string) (officialAgentUpdate, error) {
	if row.State == "AVAILABLE" && validPartner(row.PartnerID) && len(row.Baseline) == 64 {
		for _, t := range row.Targets {
			if t.Version != version {
				continue
			}
			if n, ok := components.CompareVersions(version, row.LatestVersion); !ok || n > 0 {
				break
			}
			canAdvance := false
			for _, current := range strings.Split(row.CurrentVersion, "、") {
				if n, ok := components.CompareVersions(current, version); ok && n < 0 {
					canAdvance = true
					break
				}
			}
			if !canAdvance {
				break
			}
			row.LatestVersion, row.ReleaseID = version, t.ReleaseID
			return row, nil
		}
	}
	return row, errors.New("所选工作端版本不在本次可用清单，请重新检查")
}

func (agent officialAgentUpdate) adaptationMessage(conns []map[string]any) string {
	if len(conns) == 0 && agent.LatestVersion != "" && partnerWorkEndpoint(agent.PartnerID, agent.CurrentVersion) != partnerWorkEndpoint(agent.PartnerID, agent.LatestVersion) {
		return agent.CurrentVersion + " 与 " + agent.LatestVersion + " 使用不同的工作端。请在版本管理中单独安装对应版本，再新建连接。"
	}
	for _, c := range conns {
		snap, _ := c["release_snapshot"].(map[string]any)
		current := str(snap["version"])
		if agent.LatestVersion == "" {
			break
		}
		if n, ok := components.CompareVersions(current, agent.LatestVersion); !ok || n >= 0 {
			continue
		}
		if partnerWorkEndpoint(agent.PartnerID, current) != partnerWorkEndpoint(agent.PartnerID, agent.LatestVersion) {
			return current + " 与 " + agent.LatestVersion + " 使用不同的工作端。请保留现有连接，在伙伴连接中新建对应版本的连接。"
		}
		if str(c["route"]) == "api" && !workEndpointAllowsAPI(agent.PartnerID, agent.LatestVersion, connectionAPIProvider(c)) {
			provider := connectionAPIProvider(c)
			if provider == "deepseek" {
				provider = "DeepSeek"
			}
			return agent.LatestVersion + " 尚未适配 " + provider + " API。可继续使用 " + current + "，或在伙伴连接中选择已适配的版本。"
		}
	}
	if agent.Message != "" {
		return agent.Message
	}
	return "本次未找到兼容当前连接的官方升级包。请保留现有版本，或在伙伴连接中查看可用版本。"
}

func (a *App) checkOfficialAgents(ctx context.Context) ([]officialAgentUpdate, error) {
	m := a.componentManager()
	all, err := m.List()
	if err != nil {
		return nil, err
	}
	catalog := components.Catalog()
	rows := make([]officialAgentUpdate, len(catalog))
	session, err := a.DB.OpenSession(false)
	if err != nil {
		return nil, err
	}
	defer session.Rollback()
	current := make([][]string, len(catalog))
	connections := make([][]map[string]any, len(catalog))
	held := make([]officialAgentUpdate, len(catalog))
	disabled, err := disabledOfficialReleases(session)
	if err != nil {
		return nil, err
	}
	for i, p := range catalog {
		if _, e := budgetRow(session, "official_agent_gap/1/"+a.Implementation+"/"+p.ID, &held[i]); e != nil {
			return nil, e
		}
		conns, err := agentConnections(session, p.ID)
		if err != nil {
			return nil, err
		}
		connections[i] = conns
		r := officialAgentUpdate{PartnerID: p.ID, Name: p.Name, Baseline: agentBaseline(conns), InstalledVersions: []string{}}
		if !r.localState(all, disabled, conns) {
			continue
		}
		current[i] = strings.Split(r.CurrentVersion, "、")
		rows[i] = r
	}
	// Release the database snapshot before contacting any publisher.
	session.Rollback()
	var wg sync.WaitGroup
	for i := range rows {
		if rows[i].PartnerID == "" || rows[i].State != "" {
			continue
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			timer, cancel := context.WithTimeout(ctx, 30*time.Second)
			defer cancel()
			row := &rows[i]
			latest, source, err := m.OfficialVersion(timer, row.PartnerID)
			row.Source = source
			if err != nil {
				row.State = "FAILED"
				row.Message = err.Error()
				return
			}
			row.LatestVersion = latest
			if len(row.InstalledVersions) == 0 {
				row.State, row.Message = "NOT_INSTALLED", "本机尚未准备官方组件"
				return
			}
			row.State = "CURRENT"
			for _, v := range current[i] {
				n, ok := components.CompareVersions(v, latest)
				if !ok {
					row.State, row.Message = "FAILED", "无法比较本机连接的准确版本"
					return
				}
				if n > 0 {
					row.State, row.Message = "AHEAD", "本机使用较新版本"
				}
			}
			minimum := current[i][0]
			if n, _ := components.CompareVersions(minimum, latest); n >= 0 {
				return
			}
			versions, err := m.OfficialTargets(timer, row.PartnerID, minimum, latest)
			if err != nil {
				row.State, row.Message = "FAILED", err.Error()
				return
			}
			row.State, row.Message = "NEEDS_ADAPTATION", row.adaptationMessage(connections[i])
			for _, v := range versions {
				target := officialAgentTarget{Version: v}
				matches := 0
				for _, local := range all {
					if local.ComponentID == row.PartnerID && local.State == "AVAILABLE" && local.Version == v {
						target.ReleaseID = local.ID
						matches++
					}
				}
				if disabled[target.ReleaseID] {
					row.Message = "本机已停用该发布版本，请在伙伴连接中核对。"
					continue
				}
				if matches > 1 {
					row.Message = "本机有多个同版发布包，请从历史版本选择准确的发布。"
					continue
				}
				if !target.compatible(row, connections[i]) {
					continue
				}
				if prior := held[i]; prior.Baseline == row.Baseline && prior.LatestVersion == v && target.ReleaseID != "" && prior.ReleaseID == target.ReleaseID {
					row.Message, row.UpgradeID = prior.Message, prior.UpgradeID
					continue
				}
				row.Targets = append(row.Targets, target)
			}
			if len(row.Targets) > 0 {
				row.State, row.Message = "AVAILABLE", ""
				row.LatestVersion, row.ReleaseID = row.Targets[0].Version, row.Targets[0].ReleaseID
				row.ManualTarget = row.LatestVersion != latest
			}
		}()
	}
	wg.Wait()
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	return slices.DeleteFunc(rows, func(r officialAgentUpdate) bool { return r.PartnerID == "" }), nil
}

// New work is routed through the current connection. Historical work keeps
// the original ID, revision, release snapshot and stored native session.
func replaceAgentConnection(s *storage.Session, old map[string]any, release components.Release) error {
	next := map[string]any{}
	for _, k := range []string{"partner_id", "route", "account_id", "model", "options", "driver_provider", "api_provider", "api_provider_snapshot", "api_catalog_sha256"} {
		if v, ok := old[k]; ok {
			next[k] = v
		}
	}
	next["id"], next["state"], next["release_id"], next["release_snapshot"] = ID(), "SAVED_UNVERIFIED", release.ID, partnerReleaseView(release)
	return saveReplacementConnection(s, old, next)
}

// Manual version switches and official updates preserve the same task history.
func saveReplacementConnection(s *storage.Session, old, next map[string]any) error {
	next["previous_connection_id"] = old["id"]
	if err := putPartner(s, "connection", next); err != nil {
		return err
	}
	if _, err := s.Execute(`UPDATE core_partner_objects SET data=json_set(data,'$.superseded_by',?) WHERE kind='connection' AND id=?`, []any{next["id"], old["id"]}); err != nil {
		return err
	}
	exists, err := s.Execute(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='collaboration'`, nil)
	if err != nil || len(exists.Rows) == 0 {
		return err
	}
	for _, prefix := range []string{"model-defaults:", "model-defaults:chat:"} {
		id := prefix + str(next["id"])
		_, err = s.Execute(`INSERT INTO collaboration(kind,id,data,updated) SELECT kind,?,json_set(data,'$.id',?,'$.connection_id',?,'$.revision',?),? FROM collaboration
        WHERE kind='partner_model_defaults' AND id=? AND CAST(json_extract(data,'$.revision') AS TEXT)=?`,
			[]any{id, id, next["id"], fmt.Sprint(next["revision"]), now(), prefix + str(old["id"]), fmt.Sprint(old["revision"])})
		if err != nil {
			return err
		}
	}
	return nil
}

func (a *App) agentUpdateConnections(s *storage.Session, row officialAgentUpdate) ([]map[string]any, error) {
	conns, err := agentConnections(s, row.PartnerID)
	if err != nil {
		return nil, err
	}
	if agentBaseline(conns) != row.Baseline {
		return nil, errors.New("伙伴连接已变化，请重新检查更新")
	}
	inFlight, err := s.Execute(`SELECT id FROM core_partner_objects WHERE kind IN ('run','operation') AND json_extract(data,'$.partner_id')=?
        AND coalesce(json_extract(data,'$.state'),'') NOT IN ('COMPLETED','FAILED','CANCELLED','STOPPED_RUNTIME','FAILED_NO_SEND') LIMIT 1`, []any{row.PartnerID})
	if err != nil {
		return nil, err
	}
	if len(inFlight.Rows) > 0 {
		return nil, errors.New("伙伴有在途操作或待核对回执，当前版本继续使用")
	}
	a.mu.Lock()
	liveIDs := make([]string, 0, len(a.partnerProcesses))
	for id := range a.partnerProcesses {
		liveIDs = append(liveIDs, id)
	}
	a.mu.Unlock()
	for _, id := range liveIDs {
		run, e := partnerObject(s, "run", id)
		if e != nil {
			return nil, e
		}
		if run["partner_id"] == row.PartnerID {
			return nil, errors.New("伙伴进程尚未退出，当前版本继续使用")
		}
	}
	tables, err := s.Execute(`SELECT count(*) FROM sqlite_master WHERE type='table' AND name IN ('tasks','attempts')`, nil)
	if err != nil {
		return nil, err
	}
	if number(tables.Rows[0][0]) == 2 {
		pending, e := s.Execute(`SELECT 1 FROM attempts a JOIN tasks t ON t.id=a.task_id
			WHERE a.state IN ('RESERVED','SEND_INTENT','RUNNING','STOP_REQUESTED','WAITING_APPROVAL','WAITING_INPUT','SEND_UNKNOWN','STOP_UNKNOWN','ORPHANED_UNKNOWN')
			AND coalesce(json_extract(t.spec,'$.partner_connection.partner_id'),json_extract(t.spec,'$.partner_connection.provider'),json_extract(t.spec,'$.execution_connection.partner_id'),json_extract(t.spec,'$.execution_connection.provider'),json_extract(t.spec,'$.provider'))=?
			AND NOT `+queuedCancellationForUpdate+` LIMIT 1`, []any{row.PartnerID, a.Process})
		if e != nil {
			return nil, e
		}
		if len(pending.Rows) > 0 {
			return nil, errors.New("伙伴任务仍在运行或等待核对原回执，当前版本继续使用")
		}
	}
	return conns, nil
}

func releaseBinding(id, version string, c map[string]any) map[string]any {
	return map[string]any{"release_id": id, "provider": c["partner_id"], "version": version, "route": c["route"], "api_provider": connectionAPIProvider(c)}
}

func (a *App) nativeUpdateGap(s *storage.Session, old map[string]any, release components.Release, proof *components.ACPProbe, contract string) (string, *partnerNativeRelease, error) {
	snap, _ := old["release_snapshot"].(map[string]any)
	prior := releaseBinding(str(old["release_id"]), str(snap["version"]), old)
	next := releaseBinding(release.ID, release.Version, old)
	before, err := a.partnerNativeReleaseIn(s, prior)
	if err != nil {
		return "", nil, err
	}
	after, err := a.partnerNativeReleaseIn(s, next)
	if err != nil {
		return "", nil, err
	}
	var adapted *partnerNativeRelease
	if after.Partner == "" {
		if negotiated, ok := negotiatedACP(before, release, proof); ok {
			after = negotiated
			adapted = &negotiated
		} else if contract != "" && before.Partner == release.ComponentID {
			after = partnerNativeRelease{Partner: before.Partner, Version: release.Version, Resume: before.Resume, MCP: before.MCP}
			adapted = &after
		}
	}
	gaps := []string{}
	if before.Resume.supports(prior, "") && (!after.Resume.supports(next, "") || (before.Resume.Automatic && !after.Resume.Automatic)) {
		gaps = append(gaps, "原生续作 "+before.Resume.Method)
	}
	if before.MCP.supports(prior, "") {
		for _, transport := range before.MCP.Transports {
			if !after.MCP.supports(next, "") || !slices.Contains(after.MCP.Transports, transport) {
				gaps = append(gaps, "MCP "+transport)
			}
		}
	}
	if after.Partner == "" && len(gaps) == 0 && (proof == nil || proof.Protocol != 1) && contract == "" {
		gaps = append(gaps, "官方工作协议初始化与现用适配的兼容性")
	}
	if len(gaps) == 0 {
		return "", adapted, nil
	}
	return fmt.Sprintf("%s 路线尚缺少新版本的已验证适配（%s）", str(old["route"]), strings.Join(gaps, "、")), nil, nil
}

func (a *App) activateOfficialAgent(ctx context.Context, row officialAgentUpdate, release components.Release, probe *components.ACPProbe, contracts map[string]string) (officialAgentUpdate, error) {
	a.admission.Lock()
	defer a.admission.Unlock()
	err := a.write(func(s *storage.Session) error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if e := a.officialActivationAllowed(ctx, s); e != nil {
			return e
		}
		conns, e := a.agentUpdateConnections(s, row)
		if e != nil {
			return e
		}
		if e = releaseEnabled(s, release.ID); e != nil {
			return e
		}
		current, e := a.componentManager().Get(release.ID)
		if e != nil || current.State != "AVAILABLE" || current.SHA256 != release.SHA256 {
			return errors.New("候选组件已变化，请重新检查")
		}
		targets := []map[string]any{}
		retained := 0
		gaps := []string{}
		oldIDs := []string{}
		var adapted *partnerNativeRelease
		if probe != nil && probe.Protocol != 1 {
			gaps = append(gaps, fmt.Sprintf("官方 ACP 协议版本 %d，当前工作端支持版本 1", probe.Protocol))
		}
		for _, c := range conns {
			snap, _ := c["release_snapshot"].(map[string]any)
			version := str(snap["version"])
			n, valid := components.CompareVersions(version, release.Version)
			if !valid {
				return errors.New("本机连接版本无法比较，已保留原连接")
			}
			if n >= 0 {
				continue
			}
			if !workEndpointAllowsUpgrade(release, c) {
				retained++
				continue
			}
			if e = releaseEnabled(s, str(c["release_id"])); e != nil {
				return e
			}
			gap, next, e := a.nativeUpdateGap(s, c, release, probe, contracts[str(c["release_id"])])
			if e != nil {
				return e
			}
			if gap != "" {
				gaps = append(gaps, gap)
				oldIDs = append(oldIDs, str(c["release_id"]))
			}
			if next != nil {
				if adapted != nil && !reflect.DeepEqual(*adapted, *next) {
					gaps = append(gaps, "原连接的已验证能力规则不同，需逐路线适配")
				}
				adapted = next
			}
			targets = append(targets, c)
		}
		row.ReleaseID = release.ID
		if len(gaps) > 0 {
			slices.Sort(gaps)
			slices.Sort(oldIDs)
			gap := strings.Join(slices.Compact(gaps), "；")
			evidence := fmt.Sprintf("原组件 %s。候选 %s 的托管文件完整性与本机 --version 检查已通过。", strings.Join(slices.Compact(oldIDs), "、"), release.ID)
			if probe != nil {
				evidence += fmt.Sprintf("ACP initialize 声明 protocol=%d, loadSession=%t, mcp.http=%t。", probe.Protocol, probe.LoadSession, probe.HTTP)
			}
			row.UpgradeID, e = ensureCapabilityUpgrade(s, row.PartnerID, release.ID, gap, evidence)
			if e != nil {
				return e
			}
			row.State, row.Message = "NEEDS_ADAPTATION", gap
			return putBudgetRow(s, "official_agent_gap/1/"+a.Implementation+"/"+row.PartnerID, row)
		}
		if adapted != nil {
			if e = registerNativeAdapter(s, release, *adapted, map[string]any{"acp": probe, "contracts": contracts}); e != nil {
				return e
			}
		}
		for _, c := range targets {
			if e = replaceAgentConnection(s, c, release); e != nil {
				return e
			}
		}
		row.State = "INSTALLED"
		if len(row.Targets) > 0 {
			row.ManualOnly = release.Version != row.Targets[0].Version
		} else {
			row.ManualOnly = false
		}
		versions := []string{release.Version}
		for _, c := range conns {
			snap, _ := c["release_snapshot"].(map[string]any)
			version := str(snap["version"])
			if n, _ := components.CompareVersions(version, release.Version); n > 0 || !workEndpointAllowsUpgrade(release, c) {
				versions = append(versions, version)
			}
		}
		row.CurrentVersion = strings.Join(sortVersions(versions), "、")
		row.InstalledVersions = sortVersions(append(row.InstalledVersions, release.Version))
		row.Message = fmt.Sprintf("已验证本机版本并更新 %d 个连接，保留旧版本和原回合绑定", len(targets))
		if retained > 0 {
			row.Message += fmt.Sprintf("。%d 个旧工作端连接仍可用，请在伙伴连接中单独配置新版。", retained)
		}
		if probe != nil && len(probe.SessionExtensions) > 0 {
			methods := strings.Join(probe.SessionExtensions, "、")
			row.UpgradeID, e = ensureCapabilityUpgrade(s, row.PartnerID, release.ID, "接入官方 ACP 会话管理 "+methods, "候选 "+release.ID+" 在 initialize 的 agentCapabilities.sessionCapabilities 中声明了 "+methods+"。当前 ACP 执行器未调度这些方法。")
			if e != nil {
				return e
			}
		}
		return nil
	})
	return row, err
}

func (a *App) applyOfficialAgent(ctx context.Context, row officialAgentUpdate) (officialAgentUpdate, error) {
	if !validPartner(row.PartnerID) || row.State != "AVAILABLE" || len(row.Baseline) != 64 {
		return row, errors.New("请选择本次检查中可更新的官方组件")
	}
	if _, valid := components.CompareVersions(row.LatestVersion, row.LatestVersion); !valid {
		return row, errors.New("缺少准确官方版本")
	}
	s, err := a.DB.OpenSession(false)
	if err != nil {
		return row, err
	}
	conns, err := a.agentUpdateConnections(s, row)
	disabled, policyErr := disabledOfficialReleases(s)
	if err == nil {
		err = policyErr
	}
	if err == nil && row.ReleaseID != "" {
		err = releaseEnabled(s, row.ReleaseID)
	}
	s.Rollback()
	if err != nil {
		return row, err
	}
	m := a.componentManager()
	releases, err := m.List()
	if err != nil {
		return row, err
	}
	if !row.localState(releases, disabled, conns) || row.State != "AVAILABLE" {
		return row, errors.New("本机工作端已变化，请重新检查")
	}
	if selected, checkErr := row.selected(row.LatestVersion); checkErr != nil || selected.ReleaseID != row.ReleaseID {
		return row, errors.New("缺少有效的官方版本清单，请重新检查")
	}
	if !(officialAgentTarget{Version: row.LatestVersion}).compatible(&row, conns) {
		return row, errors.New("目标版本不适用于当前连接，已保留现有版本")
	}
	var candidate components.Release
	for _, r := range releases {
		if r.ComponentID != row.PartnerID || r.Version != row.LatestVersion || r.State != "AVAILABLE" {
			continue
		}
		if row.ReleaseID == "" {
			return row, errors.New("本机已安装包发生变化，请重新检查")
		}
		if row.ReleaseID != "" && r.ID != row.ReleaseID {
			continue
		}
		if candidate.ID != "" {
			return row, errors.New("本机存在多个同版本发布摘要，请在组件管理中选择准确版本")
		}
		candidate = r
	}
	if candidate.ID == "" {
		if row.ReleaseID != "" {
			return row, errors.New("已选组件发布摘要缺失，请重新检查")
		}
		m.OperationID = ID()
		candidate, err = m.PrepareSelected(ctx, row.PartnerID, row.LatestVersion, "", "")
		if err != nil {
			return row, err
		}
	}
	if candidate.ComponentID != row.PartnerID || candidate.Version != row.LatestVersion {
		return row, errors.New("实际组件与所选官方版本不符")
	}
	row.ReleaseID = candidate.ID
	diagCtx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	proof, err := m.Inspect(diagCtx, candidate.ID)
	if err != nil {
		return row, err
	}
	versionOutput := regexp.MustCompile(`(^|[^0-9A-Za-z.+-])v?` + regexp.QuoteMeta(candidate.Version) + `($|[^0-9A-Za-z.+-])`)
	if proof["state"] != "LOCAL_READY" || !versionOutput.MatchString(str(proof["version_output"])) {
		return row, errors.New("本机官方程序的版本输出与目标准确版本不符，保留当前连接")
	}
	probe, err := m.ProbeACP(diagCtx, candidate)
	if err != nil {
		return row, fmt.Errorf("官方端最小协议握手失败，保留当前连接：%w", err)
	}
	ids := []string{}
	for _, c := range conns {
		snap, _ := c["release_snapshot"].(map[string]any)
		version := str(snap["version"])
		if n, ok := components.CompareVersions(version, candidate.Version); ok && n < 0 && workEndpointAllowsUpgrade(candidate, c) {
			ids = append(ids, str(c["release_id"]))
		}
	}
	slices.Sort(ids)
	contracts, err := m.MatchingHostContracts(ctx, candidate, slices.Compact(ids))
	if err != nil {
		return row, err
	}
	return a.activateOfficialAgent(ctx, row, candidate, probe, contracts)
}
