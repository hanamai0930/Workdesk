package app

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"regexp"
	"time"
	"workdesk/core/internal/storage"
)

type backupPlan struct {
	Enabled  bool   `json:"enabled"`
	Days     int64  `json:"days"`
	Next     int64  `json:"next_at"`
	Revision int64  `json:"revision"`
	State    string `json:"state"`
	Command  string `json:"command_id,omitempty"`
	Owner    string `json:"owner,omitempty"`
	Backup   string `json:"backup_id,omitempty"`
	At       int64  `json:"last_at,omitempty"`
}

// A staged restore must not inherit permission to start scheduled operations.
func (a *App) backupPlanKey() string {
	return fmt.Sprintf("auto_backup/1/%x", sha256.Sum256([]byte(a.Profile.InstanceID+"\x00"+a.Profile.DataRoot)))
}
func (a *App) backupPlan(s *storage.Session) (backupPlan, error) {
	plan := backupPlan{Days: 1, State: "OFF"}
	_, err := budgetRow(s, a.backupPlanKey(), &plan)
	return plan, err
}
func (a *App) readBackupPlan() (backupPlan, error) {
	s, err := a.DB.OpenSession(false)
	if err != nil {
		return backupPlan{}, err
	}
	defer s.Rollback()
	return a.backupPlan(s)
}
func (a *App) configureBackup(s *storage.Session, p map[string]any) (map[string]any, error) {
	plan, err := a.backupPlan(s)
	if err != nil {
		return nil, err
	}
	enabled, ok := p["enabled"].(bool)
	days := number(p["days"])
	if !ok || (days != 1 && days != 7) || p["revision"] == nil || number(p["revision"]) != plan.Revision {
		return nil, errors.New("备份计划已变化或周期无效，请刷新核对")
	}
	if plan.State == "RUNNING" {
		return nil, errors.New("原备份在途，请先核对原命令")
	}
	plan.Enabled = enabled
	plan.Days = days
	plan.Next = 0
	plan.State = "OFF"
	if enabled {
		plan.Next = time.Now().Unix() + days*86400
		plan.State = "SCHEDULED"
	}
	plan.Revision++
	return map[string]any{"revision": plan.Revision, "next_at": plan.Next, "enabled": enabled}, putBudgetRow(s, a.backupPlanKey(), plan)
}
func (a *App) autoBackups() {
	timer := time.NewTimer(0)
	defer timer.Stop()
	for {
		select {
		case <-a.Stop:
			return
		case tick := <-timer.C:
			if err := a.runDueBackup(tick.Unix(), a.createScheduledBackup); err != nil {
				fmt.Fprintln(a.Log, "auto backup:", err)
			}
			timer.Reset(time.Minute)
		}
	}
}
func (a *App) createScheduledBackup(id string) (string, string) {
	if a.retiring.Load() || a.verifySources() != nil || a.partnerBusy() {
		return "BLOCKED", ""
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	status, body, err := a.legacyRequest(ctx, "POST", "/api/v1/command", map[string]any{"id": id, "kind": "backup.create", "payload": map[string]any{}})
	if err != nil {
		return "UNKNOWN", ""
	}
	if status != 200 {
		return "FAILED", ""
	}
	result, _ := body.(map[string]any)
	receipt, _ := result["receipt"].(map[string]any)
	if receipt["state"] != "READY" || !uuidPattern.MatchString(str(receipt["backup_id"])) {
		return "UNKNOWN", ""
	}
	return "READY", str(receipt["backup_id"])
}
func (a *App) runDueBackup(at int64, create func(string) (string, string)) error {
	current, err := a.readBackupPlan()
	if err != nil {
		return err
	}
	key := a.backupPlanKey()
	if current.State == "RUNNING" && current.Owner != a.Process {
		return a.write(func(s *storage.Session) error {
			plan, e := a.backupPlan(s)
			if e != nil || plan.Command != current.Command || plan.State != "RUNNING" {
				return e
			}
			row, e := s.Execute("SELECT json_extract(receipt,'$.backup_id') FROM commands WHERE id=? AND kind='backup.create' AND json_extract(receipt,'$.state')='READY'", []any{plan.Command})
			if e != nil {
				return e
			}
			plan.State = "UNKNOWN"
			plan.Enabled = false
			plan.Next = 0
			if len(row.Rows) > 0 {
				plan.State = "READY"
				plan.Backup = str(row.Rows[0][0])
				plan.Enabled = true
				plan.Next = at + plan.Days*86400
			}
			plan.Revision++
			return putBudgetRow(s, key, plan)
		})
	}
	if !current.Enabled || current.Next == 0 || current.Next > at || current.State == "RUNNING" {
		return nil
	}
	id := ID()
	claimed := false
	err = a.write(func(s *storage.Session) error {
		plan, e := a.backupPlan(s)
		if e != nil || plan.Revision != current.Revision {
			return e
		}
		if busy, e := a.officialUpdateInProgress(s); e != nil || busy {
			return e
		}
		plan.State = "RUNNING"
		plan.Command = id
		plan.Owner = a.Process
		plan.At = at
		plan.Backup = ""
		plan.Revision++
		plan.Next = 0
		claimed = true
		return putBudgetRow(s, key, plan)
	})
	if err != nil || !claimed {
		return err
	}
	state, backup := create(id)
	return a.write(func(s *storage.Session) error {
		plan, e := a.backupPlan(s)
		if e != nil || plan.Command != id || plan.State != "RUNNING" {
			return e
		}
		plan.State = state
		plan.Backup = backup
		plan.Revision++
		plan.Next = at + plan.Days*86400
		if state == "UNKNOWN" {
			plan.Enabled = false
			plan.Next = 0
		}
		return putBudgetRow(s, key, plan)
	})
}

var safeRevision = regexp.MustCompile("^[0-9a-fA-F]{7,64}$")

func (a *App) diagnosticSummary() (map[string]any, error) {
	plan, err := a.readBackupPlan()
	if err != nil {
		return nil, err
	}
	schema, err := a.DB.Schema()
	if err != nil {
		return nil, err
	}
	revision := a.Implementation
	if !safeRevision.MatchString(revision) {
		revision = "unknown"
	}
	tasks, err := a.query("SELECT COUNT(*) AS count FROM core_tool_jobs WHERE state IN ('QUEUED','RUNNING','STOP_REQUESTED','ORPHANED_UNKNOWN','SEND_UNKNOWN','STOP_UNKNOWN')")
	if err != nil {
		return nil, err
	}
	return map[string]any{"format": "workdesk-diagnostics/1", "observed_at": time.Now().UTC(), "engine": "go", "control_protocol": 2, "storage_schema": schema, "implementation": revision, "pending_tool_jobs": tasks[0]["count"], "backup_state": plan.State}, nil
}
