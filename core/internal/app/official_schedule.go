package app

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"strings"
	"time"

	"workdesk/core/internal/storage"
)

type officialUpdatePolicy struct {
	Enabled  bool   `json:"enabled"`
	Interval int64  `json:"interval_minutes"`
	Mode     string `json:"mode"`
	Revision int64  `json:"revision"`
}

type officialUpdateView struct {
	Policy      officialUpdatePolicy  `json:"policy"`
	State       string                `json:"state"`
	Message     string                `json:"message"`
	LastChecked int64                 `json:"last_checked_at"`
	NextCheck   int64                 `json:"next_check_at"`
	LastCheckID string                `json:"last_check_id"`
	Agents      []officialAgentUpdate `json:"agents"`
	Models      []officialModelUpdate `json:"models,omitempty"`
}

type officialSelection struct {
	Partner string `json:"partner_id"`
	Version string `json:"target_version"`
}

type officialUpdateRecord struct {
	CheckedUntil int64              `json:"checked_until,omitempty"`
	Target       *officialSelection `json:"target,omitempty"`
	officialUpdateView
	Operation      string                 `json:"operation,omitempty"`
	Process        string                 `json:"process,omitempty"`
	Scheduled      bool                   `json:"scheduled,omitempty"`
	PolicyRevision int64                  `json:"policy_revision,omitempty"`
	Switch         *officialVersionSwitch `json:"version_switch,omitempty"`
}

// Settings travel with an active library, but restoring a copy to another instance/location
// must not also grant permission to activate updates in the destination.
func (a *App) officialScheduleKey() string {
	return fmt.Sprintf("official_updates/1/%x", sha256.Sum256([]byte(a.Profile.InstanceID+"\x00"+a.Profile.DataRoot)))
}
func (a *App) readOfficialSchedule(s *storage.Session, at int64) (officialUpdateRecord, bool, error) {
	boot := a.startedAt
	if boot == 0 {
		boot = at
	}
	row := officialUpdateRecord{officialUpdateView: officialUpdateView{Policy: officialUpdatePolicy{true, 1440, "notify", 1}, State: "READY", NextCheck: boot + 86400,
		Agents: []officialAgentUpdate{}, Models: []officialModelUpdate{}}}
	exists, err := budgetRow(s, a.officialScheduleKey(), &row)
	if err == nil && row.Process != "" && row.Process != a.Process && row.running() {
		row.State = "INTERRUPTED"
		row.Message = "上次更新流程已中断。请先核对现有组件，再手动检查一次。"
		row.LastCheckID = ""
		row.NextCheck = 0
		row.Operation = ""
		row.Process = ""
	}
	return row, exists, err
}
func (r officialUpdateRecord) running() bool {
	return r.State == "CHECKING" || r.State == "APPLYING" || r.State == "WAITING_IDLE"
}

// A new check, a restart during an update, or the end of the checked
// interval invalidates a selection. A stale result must never fall back to latest.
func (r officialUpdateRecord) validCheck(at int64) bool {
	return r.LastCheckID != "" && r.LastChecked > 0 && at < r.CheckedUntil
}

func (r officialUpdateRecord) available(automatic bool) bool {
	for _, agent := range r.Agents {
		if agent.State == "AVAILABLE" && !(automatic && (agent.ManualOnly || agent.ManualTarget || len(agent.Targets) == 0)) {
			return true
		}
	}
	return false
}

const historyVerification = "正在校验历史版本和原连接"

func (a *App) officialUpdatesView() (officialUpdateView, error) {
	s, err := a.DB.OpenSession(false)
	if err != nil {
		return officialUpdateView{}, err
	}
	defer s.Rollback()
	row, err := a.visibleOfficialSchedule(s, time.Now().Unix())
	if row.State == "READY" && row.Message == historyVerification && row.Switch == nil {
		// Older local switches could finish before the first update check.
		row.Message = "上次校验已结束，请在历史版本中核对当前连接。"
	}
	row.Models = nil
	return row.officialUpdateView, err
}

func (a *App) officialUpdatesCommand(p map[string]any) (officialUpdateView, error) {
	if _, err := a.reserveOfficialCommand(p, time.Now().Unix(), a.launchOfficialUpdate); err != nil {
		return officialUpdateView{}, err
	}
	return a.officialUpdatesView()
}

func (a *App) launchOfficialUpdate(job officialUpdateRecord) { go a.doOfficialUpdate(job) }

func (a *App) reserveOfficialCommand(p map[string]any, at int64, start func(officialUpdateRecord)) (officialUpdateView, error) {
	var result officialUpdateRecord
	launch := false
	err := a.write(func(s *storage.Session) error {
		row, _, err := a.readOfficialSchedule(s, at)
		if err != nil {
			return err
		}
		action := str(p["action"])
		switch action {
		case "policy":
			enabled, ok := p["enabled"].(bool)
			minutes, mode := number(p["interval_minutes"]), str(p["mode"])
			if !ok || minutes < 1 || minutes > 525600 || (mode != "notify" && mode != "idle" && mode != "auto") {
				return errors.New("请设置有效的检查间隔和更新方式")
			}
			if number(p["revision"]) != row.Policy.Revision {
				return errors.New("更新设置已经变化，请刷新后保存")
			}
			if row.State == "WAITING_IDLE" {
				row.State = "READY"
				row.Message = "已取消原策略排队的更新"
				row.Operation = ""
			}
			row.Policy = officialUpdatePolicy{enabled, minutes, mode, row.Policy.Revision + 1}
			row.NextCheck = 0
			if enabled && row.State != "INTERRUPTED" {
				row.NextCheck = at + minutes*60
			}
		case "check", "apply", "switch":
			id := str(p["id"])
			if !uuidPattern.MatchString(id) {
				return errors.New("更新操作需要准确的编号")
			}
			// A lost UI response or a stale browser tab must not launch the job again.
			receiptKey := a.officialScheduleKey() + "/command/" + id
			fingerprint := action + "/" + str(p["check_id"])
			var target *officialSelection
			if action == "apply" {
				for key := range p {
					switch key {
					case "id", "action", "partner_id", "target_version", "check_id":
					default:
						return errors.New("更新只接受本次检查中的伙伴及版本")
					}
				}
				target = &officialSelection{str(p["partner_id"]), str(p["target_version"])}
				if !validPartner(target.Partner) || target.Version == "" || len(target.Version) > 128 {
					return errors.New("请选择要更新的伙伴和准确版本")
				}
				fingerprint = strings.Join([]string{action, str(p["check_id"]), target.Partner, target.Version}, "\x00")
			}
			var change *officialVersionSwitch
			if action == "switch" {
				change = &officialVersionSwitch{Partner: str(p["partner_id"]), Release: str(p["release_id"]), Snapshot: str(p["snapshot"])}
				if !validPartner(change.Partner) || change.Release == "" || len(change.Snapshot) != 64 {
					return errors.New("请在历史版本中选择确切的工作端")
				}
				fingerprint = strings.Join([]string{action, change.Partner, change.Release, change.Snapshot}, "\x00")
			}
			var prior string
			found, err := budgetRow(s, receiptKey, &prior)
			if err != nil {
				return err
			}
			if found {
				if prior != fingerprint {
					return errors.New("更新操作编号已用于其他内容")
				}
				result = row
				return nil
			}
			if row.running() && (row.State != "WAITING_IDLE" || change != nil) {
				return errors.New("已有更新操作正在进行")
			}
			if available, err := a.officialMaintenanceIdle(s); err != nil || !available {
				if err != nil {
					return err
				}
				return errOfficialMaintenanceBusy
			}
			if target != nil {
				if !row.validCheck(at) || str(p["check_id"]) != row.LastCheckID {
					return errors.New("本次更新检查已失效，请重新检查")
				}
				live, e := a.visibleOfficialSchedule(s, at)
				if e != nil {
					return e
				}
				selected, e := live.selectedAgent(*target)
				if e != nil {
					return e
				}
				conns, e := a.agentUpdateConnections(s, selected)
				if e != nil {
					return e
				}
				if !(officialAgentTarget{Version: target.Version}).compatible(&selected, conns) {
					return errors.New("目标版本不适用于当前连接，请重新检查")
				}
				if selected.ReleaseID != "" {
					if e = releaseEnabled(s, selected.ReleaseID); e != nil {
						return e
					}
				}
				row.Message = "正在更新 " + selected.Name + " 至 " + target.Version
			}
			row.Target = target
			row.Switch = change
			if change != nil {
				if _, _, err := a.versionSwitchPlan(s, *change); err != nil {
					return err
				}
				row.State = "APPLYING"
				row.Message = historyVerification
			} else if action == "apply" {
				row.State = "APPLYING"
			} else {
				row.State = "CHECKING"
				row.Message = "正在查询官方更新"
			}
			row.Process = a.Process
			row.Operation = id
			row.PolicyRevision = row.Policy.Revision
			row.Scheduled = false
			if err := putBudgetRow(s, receiptKey, fingerprint); err != nil {
				return err
			}
			launch = true
		default:
			return errors.New("未知的官方更新操作")
		}
		result = row
		return putBudgetRow(s, a.officialScheduleKey(), row)
	})
	if err == nil && launch {
		start(result)
	}
	return result.officialUpdateView, err
}

func (a *App) runOfficialUpdates() {
	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()
	for {
		if err := a.tickOfficialUpdates(time.Now().Unix(), a.launchOfficialUpdate); err != nil && a.Log != nil {
			fmt.Fprintln(a.Log, "official updates:", err)
		}
		select {
		case <-a.Stop:
			return
		case <-ticker.C:
		}
	}
}

// Tick reads the deadline before taking a write lock. The reservation is rechecked in
// the write transaction, so a concurrent manual check or settings save always wins.
func (a *App) tickOfficialUpdates(at int64, start func(officialUpdateRecord)) error {
	s, err := a.DB.OpenSession(false)
	if err != nil {
		return err
	}
	row, found, err := a.readOfficialSchedule(s, at)
	s.Rollback()
	if err != nil {
		return err
	}
	due := func(row officialUpdateRecord) bool {
		return row.Policy.Enabled && (row.State == "WAITING_IDLE" || (!row.running() && row.State != "INTERRUPTED" && row.NextCheck > 0 && row.NextCheck <= at))
	}
	if found && !due(row) {
		return nil
	}
	a.admission.Lock()
	defer a.admission.Unlock()
	var job officialUpdateRecord
	err = a.write(func(s *storage.Session) error {
		row, exists, err := a.readOfficialSchedule(s, at)
		if err != nil {
			return err
		}
		if !due(row) {
			if !exists {
				return putBudgetRow(s, a.officialScheduleKey(), row)
			}
			return nil
		}
		if a.retiring.Load() {
			return nil
		}
		if available, err := a.officialMaintenanceIdle(s); err != nil || !available {
			return err
		}
		if row.Policy.Mode != "auto" {
			idle, err := a.officialUpdateIdle(s)
			if err != nil || !idle {
				return err
			}
		}
		if row.State == "WAITING_IDLE" && row.validCheck(at) && row.available(true) {
			row.State = "APPLYING"
			row.Message = "已空闲，正在更新工作端"
		} else {
			row.State = "CHECKING"
			row.Switch = nil
			row.Target = nil
			row.Message = "正在定时检查官方更新"
			row.Operation = ID()
		}
		row.Process = a.Process
		row.Scheduled = true
		row.PolicyRevision = row.Policy.Revision
		job = row
		return putBudgetRow(s, a.officialScheduleKey(), row)
	})
	if err == nil && job.Operation != "" {
		start(job)
	}
	return err
}

// A controller can time out before it sees the receipt for a queued run.
// partner.stop can then cancel that exact queue entry before any worker starts.
// This is evidence of local idleness only. Never resolve, replay or rewrite the
// uncertain parent. Incomplete links, any worker event or a live owner still block.
const queuedCancellationForUpdate = `EXISTS (
  SELECT 1 FROM core_partner_objects r
  WHERE a.state='SEND_UNKNOWN' AND a.pid IS NULL AND a.turn_id IS NULL
    AND a.worker_instance<>? AND a.worker_instance<>''
    AND r.kind='run' AND r.id=json_extract(a.result,'$.partner_run_id')
    AND r.id=json_extract(r.data,'$.id') AND r.id<>''
    AND json_extract(a.result,'$.state')=a.state AND json_extract(a.result,'$.execution')='partner_native'
    AND json_extract(a.result,'$.attempt_id')=a.id AND json_extract(a.result,'$.task_id')=a.task_id
    AND json_extract(r.data,'$.mode')='run' AND json_extract(r.data,'$.state')='CANCELLED'
    AND json_extract(r.data,'$.stop_requested')=1 AND json_extract(r.data,'$.pid') IS NULL
    AND json_extract(r.data,'$.process_instance')=a.worker_instance
    AND json_extract(r.data,'$.parent_attempt_id')=a.id AND json_extract(r.data,'$.parent_task_id')=t.id
    AND json_extract(r.data,'$.parent_spec_hash')=t.spec_hash
    AND json_extract(r.data,'$.partner_id')=json_extract(t.spec,'$.partner_connection.partner_id')
    AND json_extract(r.data,'$.release_id')=json_extract(t.spec,'$.partner_connection.release_id')
    AND json_extract(r.data,'$.account_id')=json_extract(t.spec,'$.partner_connection.account_id')
    AND json_extract(r.data,'$.connection_id')=json_extract(t.spec,'$.partner_connection.id')
    AND CAST(json_extract(r.data,'$.connection_revision') AS TEXT)=CAST(json_extract(t.spec,'$.partner_connection.revision') AS TEXT)
    AND NOT EXISTS (SELECT 1 FROM core_partner_events e WHERE e.run_id=r.id)
)`

func (a *App) officialUpdateIdle(s *storage.Session) (bool, error) {
	if a.retiring.Load() {
		return false, nil
	}
	// Limit each lookup to one record. Never materialize model messages or tool logs.
	// Historic subscription rejection / usage uncertainty is not an active operation.
	pending, err := s.Execute(`SELECT 1 FROM attempts a LEFT JOIN tasks t ON t.id=a.task_id
		WHERE a.state NOT IN ('COMPLETED','FAILED','FAILED_NO_SEND','CANCELLED','INTERRUPTED','STOPPED_RUNTIME')
		AND NOT `+queuedCancellationForUpdate+` LIMIT 1`, []any{a.Process})
	if err != nil || len(pending.Rows) != 0 {
		return false, err
	}
	queries := []string{
		"SELECT 1 FROM core_partner_objects WHERE kind IN ('operation','run') AND json_extract(data,'$.state') NOT IN ('COMPLETED','FAILED','FAILED_NO_SEND','CANCELLED','STOPPED_RUNTIME') LIMIT 1",
		"SELECT 1 FROM core_tool_jobs WHERE state IN ('QUEUED','RUNNING','STOP_REQUESTED','ORPHANED_UNKNOWN','OUTCOME_UNKNOWN','SEND_UNKNOWN','STOP_UNKNOWN') LIMIT 1",
		"SELECT 1 FROM collaboration WHERE kind='discussion_room' AND json_extract(data,'$.pending.attempt_id') IS NOT NULL LIMIT 1",
		"SELECT 1 FROM collaboration WHERE kind IN ('ui_chat_turn','extension_run','native_control','work_driver') AND json_extract(data,'$.state') IN ('QUEUED','RESERVED','SEND_INTENT','RUNNING','STOP_REQUESTED','WAITING_APPROVAL','WAITING_INPUT','ORPHANED_UNKNOWN','SEND_UNKNOWN','STOP_UNKNOWN','DELIVERY_UNKNOWN','UNKNOWN_AFTER_RESTART') LIMIT 1",
	}
	for _, q := range queries {
		r, err := s.Execute(q, nil)
		if err != nil {
			return false, err
		}
		if len(r.Rows) > 0 {
			return false, nil
		}
	}
	return true, nil
}

func (a *App) officialUpdateInProgress(s *storage.Session) (bool, error) {
	row, _, err := a.readOfficialSchedule(s, time.Now().Unix())
	return row.State == "CHECKING" || row.State == "APPLYING", err
}

func (a *App) officialMaintenanceIdle(s *storage.Session) (bool, error) {
	backup, err := a.backupPlan(s)
	if err != nil || backup.State == "RUNNING" {
		return false, err
	}
	// Maintenance helper receipts may reach their terminal state outside SQLite while
	// the application is restarting; consult the same exact receipts as the UI.
	rs, err := s.Execute("SELECT substr(key,length('maintenance_update/1/')+1) FROM core_meta WHERE key GLOB 'maintenance_update/1/*' AND json_extract(value,'$.state') IN ('BUILDING','INSTALLING','ROLLING_BACK')", nil)
	if err != nil {
		return false, err
	}
	for _, r := range rs.Rows {
		u, err := a.maintenanceUpdateStatus(s, str(r[0]))
		if err != nil {
			return false, err
		}
		if u.State == "BUILDING" || u.State == "INSTALLING" || u.State == "ROLLING_BACK" {
			return false, nil
		}
	}
	return true, nil
}

func (a *App) changeOfficialJob(job officialUpdateRecord, fn func(*storage.Session, *officialUpdateRecord) error) error {
	return a.write(func(s *storage.Session) error {
		row, _, err := a.readOfficialSchedule(s, time.Now().Unix())
		if err != nil {
			return err
		}
		if row.Operation != job.Operation || row.Process != a.Process || row.State != job.State {
			return errors.New("原更新操作已结束或设置已变化")
		}
		if err := fn(s, &row); err != nil {
			return err
		}
		return putBudgetRow(s, a.officialScheduleKey(), row)
	})
}

// Workers own a single persisted operation. No network or installer calls are made
// while a SQLite write transaction is open.
func (a *App) doOfficialUpdate(job officialUpdateRecord) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Hour)
	defer cancel()
	go func() {
		select {
		case <-a.Stop:
			cancel()
		case <-ctx.Done():
		}
	}()
	var err error
	switch {
	case a.retiring.Load():
		err = errors.New("工作台正在停止")
	case a.verifySources() != nil:
		err = errors.New("当前程序文件已变化，请重启核对后再更新")
	case job.State == "CHECKING":
		err = a.executeOfficialCheck(ctx, job, a.checkOfficialModels)
	case job.State == "APPLYING" && job.Switch != nil:
		err = a.executeVersionSwitch(ctx, job)
	case job.State == "APPLYING":
		err = a.executeOfficialApply(ctx, job)
	}
	if err != nil && ctx.Err() == nil {
		saveErr := a.changeOfficialJob(job, func(_ *storage.Session, row *officialUpdateRecord) error {
			row.State = "INTERRUPTED"
			row.NextCheck = 0
			row.LastCheckID = ""
			row.Message = "更新流程需要核对：" + err.Error()
			return nil
		})
		if saveErr != nil && a.Log != nil {
			fmt.Fprintln(a.Log, "official update operation:", err, "receipt:", saveErr)
		}
	}
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		_ = a.changeOfficialJob(job, func(_ *storage.Session, row *officialUpdateRecord) error {
			row.State = "INTERRUPTED"
			row.LastCheckID = ""
			row.NextCheck = 0
			row.Message = "更新操作超时，请核对并重新检查"
			return nil
		})
	}
}

func (a *App) executeOfficialCheck(ctx context.Context, job officialUpdateRecord, refreshModels func(context.Context) ([]officialModelUpdate, error)) error {
	// account.inspect persists progress and authentication receipts, advancing the
	// account revision even when the same user is still signed in. Snapshot the
	// connections only after this check's own writes. Apply still compares the
	// full revision both before preparing the component and at activation.
	models, modelErr := refreshModels(ctx)
	if ctx.Err() != nil {
		return ctx.Err()
	}
	agents, agentErr := a.checkOfficialAgents(ctx)
	if ctx.Err() != nil {
		return ctx.Err()
	}
	return a.finishOfficialCheck(job, agents, models, agentErr, modelErr, time.Now().Unix(), a.launchOfficialUpdate)
}

func (a *App) finishOfficialCheck(job officialUpdateRecord, agents []officialAgentUpdate, models []officialModelUpdate, agentErr, modelErr error, at int64, start func(officialUpdateRecord)) error {
	var next officialUpdateRecord
	err := a.changeOfficialJob(job, func(s *storage.Session, row *officialUpdateRecord) error {
		row.State = "READY"
		row.Message = "官方更新检查已完成"
		row.LastChecked = at
		row.CheckedUntil = at + row.Policy.Interval*60
		row.LastCheckID = job.Operation
		if row.Policy.Enabled && row.Policy.Revision == job.PolicyRevision {
			row.NextCheck = at + row.Policy.Interval*60
		}
		var problems []string
		if agentErr == nil {
			for i := range agents {
				for _, prior := range row.Agents {
					if prior.PartnerID == agents[i].PartnerID {
						agent := &agents[i]
						agent.ManualOnly = prior.ManualOnly
						// A publisher timeout doesn't invalidate the last observed newer
						// version. It does invalidate every selectable target.
						if agent.State == "FAILED" && agent.LatestVersion == "" && (prior.State == "AVAILABLE" || prior.State == "RECHECK") && prior.LatestVersion != "" &&
							prior.CurrentVersion == agent.CurrentVersion && prior.Baseline == agent.Baseline {
							agent.State, agent.LatestVersion, agent.ReleaseID, agent.Targets = "RECHECK", prior.LatestVersion, prior.ReleaseID, nil
						}
						break
					}
				}
			}
			row.Agents = agents
		} else {
			problems = append(problems, "工作端检查："+agentErr.Error())
			row.LastCheckID = ""
		}
		// Model refresh belongs to the individual connections. Its failure
		// must not turn a successful work-endpoint check into a failure.
		row.Models = models
		if modelErr != nil {
			row.Models = nil
		}
		if row.Agents == nil {
			row.Agents = []officialAgentUpdate{}
		}
		if row.Models == nil {
			row.Models = []officialModelUpdate{}
		}
		if len(problems) > 0 {
			row.Message = strings.Join(problems, "；")
		}
		if agentErr == nil && row.available(false) && (!job.Scheduled || (row.Policy.Enabled && row.Policy.Revision == job.PolicyRevision)) {
			reminders := agents
			if job.Scheduled && row.Policy.Mode != "notify" {
				reminders = nil
				for _, agent := range agents {
					if agent.ManualOnly || agent.ManualTarget {
						reminders = append(reminders, agent)
					}
				}
			}
			if err := recordOfficialUpdateNotices(s, reminders, job.Operation, at); err != nil {
				return err
			}
		}
		if job.Scheduled && row.Policy.Enabled && row.Policy.Revision == job.PolicyRevision && row.Policy.Mode != "notify" && agentErr == nil && row.available(true) {
			if row.Policy.Mode == "idle" {
				row.State = "WAITING_IDLE"
				row.Message = "发现可用更新，等待工作台空闲"
			} else {
				row.State = "APPLYING"
				row.Message = "正在自动更新工作端"
				next = *row
			}
		}
		return nil
	})
	if err == nil && next.Operation != "" {
		start(next)
	}
	return err
}

func (agent officialAgentUpdate) notice(checkID string, at int64) map[string]any {
	name := agent.Name
	if name == "" {
		name = partnerName(agent.PartnerID)
	}
	title := name + " 可更新至 " + agent.LatestVersion
	if agent.State == "EXPIRED" {
		title, checkID = name+" 上次发现 "+agent.LatestVersion+" · 请重新检查", ""
	}
	return map[string]any{"id": agent.noticeID(), "category": "reminder", "title": title,
		"source_kind": "official_update", "source_state": agent.State, "partner_id": agent.PartnerID,
		"version": agent.LatestVersion, "check_id": checkID, "at": at, "href": "#maintenance/updates/" + agent.PartnerID}
}

func recordOfficialUpdateNotices(s *storage.Session, agents []officialAgentUpdate, checkID string, at int64) error {
	for _, agent := range agents {
		if agent.State != "AVAILABLE" || agent.LatestVersion == "" {
			continue
		}
		id := agent.noticeID()
		prior, err := s.Execute("SELECT 1 FROM collaboration WHERE kind='inbox_notice_v1' AND id=?", []any{id})
		if err != nil {
			return err
		}
		if len(prior.Rows) > 0 {
			continue
		}
		notice := agent.notice(checkID, at)
		if err := putMemoryObject(s, "inbox_notice_v1", id, notice); err != nil {
			return err
		}
	}
	return nil
}

type officialActivationContext struct{}

var errOfficialMaintenanceBusy = errors.New("应用维护或备份正在运行，请等待本次操作完成")
var errOfficialPolicyChanged = errors.New("设置已变化，后续组件留待下次检查")
var errOfficialWaitingIdle = errors.New("工作台正在使用，剩余更新等待空闲")

// Called inside the actual activation transaction as well as before each preparation.
// A component download can outlast the settings that originally authorized it.
func (a *App) officialActivationAllowed(ctx context.Context, s *storage.Session) error {
	job, ok := ctx.Value(officialActivationContext{}).(officialUpdateRecord)
	if !ok {
		return nil
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if a.retiring.Load() {
		return errors.New("工作台正在停止")
	}
	row, _, err := a.readOfficialSchedule(s, time.Now().Unix())
	if err != nil {
		return err
	}
	if row.State != "APPLYING" || row.Operation != job.Operation || row.Process != a.Process {
		return errOfficialPolicyChanged
	}
	available, err := a.officialMaintenanceIdle(s)
	if err != nil {
		return err
	}
	if !available {
		return errOfficialMaintenanceBusy
	}
	if !job.Scheduled {
		return nil
	}
	if !row.Policy.Enabled || row.Policy.Revision != job.PolicyRevision {
		return errOfficialPolicyChanged
	}
	if row.Policy.Mode == "idle" {
		idle, err := a.officialUpdateIdle(s)
		if err != nil {
			return err
		}
		if !idle {
			return errOfficialWaitingIdle
		}
	}
	return nil
}

func (a *App) executeOfficialApply(ctx context.Context, job officialUpdateRecord) error {
	return a.executeOfficialApplyWith(ctx, job, a.applyOfficialAgent)
}

func (a *App) executeOfficialApplyWith(ctx context.Context, job officialUpdateRecord, apply func(context.Context, officialAgentUpdate) (officialAgentUpdate, error)) error {
	ctx = context.WithValue(ctx, officialActivationContext{}, job)
	if !job.Scheduled && job.Target == nil {
		return errors.New("手动更新缺少伙伴和目标版本，请重新选择")
	}
	if job.Target != nil {
		if _, e := job.selectedAgent(*job.Target); e != nil {
			return e
		}
	}
	for index, item := range job.Agents {
		if item.State != "AVAILABLE" || (job.Scheduled && (item.ManualOnly || item.ManualTarget || len(item.Targets) == 0)) || (job.Target != nil && item.PartnerID != job.Target.Partner) {
			continue
		}
		if job.Target != nil {
			item, _ = item.selected(job.Target.Version)
		}
		session, err := a.DB.OpenSession(false)
		if err != nil {
			return err
		}
		err = a.officialActivationAllowed(ctx, session)
		session.Rollback()
		updated := item
		if err == nil {
			updated, err = apply(ctx, item)
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		held := errors.Is(err, errOfficialPolicyChanged) || errors.Is(err, errOfficialWaitingIdle) || errors.Is(err, errOfficialMaintenanceBusy)
		if err != nil && !held {
			updated.State = "FAILED"
			updated.Message = err.Error()
		}
		detail := err
		err = a.changeOfficialJob(job, func(_ *storage.Session, row *officialUpdateRecord) error {
			if !held {
				updated.Targets = nil
				row.Agents[index] = updated
			}
			if held {
				row.State = "READY"
				if job.Scheduled && (errors.Is(detail, errOfficialWaitingIdle) || errors.Is(detail, errOfficialMaintenanceBusy)) && row.Policy.Enabled && row.Policy.Revision == job.PolicyRevision {
					row.State = "WAITING_IDLE"
				}
				row.Message = detail.Error()
			}
			return nil
		})
		if held {
			return err
		}
		if err != nil {
			return err
		}
	}
	return a.changeOfficialJob(job, func(_ *storage.Session, row *officialUpdateRecord) error {
		row.State = "READY"
		row.Message = "工作端更新已结束，结果见各伙伴记录"
		row.Target = nil
		return nil
	})
}
