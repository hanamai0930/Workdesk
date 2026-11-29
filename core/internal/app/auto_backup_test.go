package app

import (
	"testing"
	"workdesk/core/internal/storage"
)

func TestAutomaticBackupClaimsOnceAndReconcilesOriginal(t *testing.T) {
	a := toolFixture(t)
	plan, err := a.readBackupPlan()
	if err != nil || plan.Enabled {
		t.Fatal(plan, err)
	}
	configure := map[string]any{"kind": "maintenance.backup-plan", "id": ID(), "payload": map[string]any{"enabled": true, "days": int64(1), "revision": int64(0)}}
	for i := 0; i < 2; i++ {
		if _, err = a.toolCommand(configure); err != nil {
			t.Fatal(err)
		}
	}
	plan, _ = a.readBackupPlan()
	id := ID()
	runs := 0
	create := func(string) (string, string) { runs++; return "READY", id }
	for _, at := range []int64{plan.Next - 1, plan.Next, plan.Next + 10} {
		if err = a.runDueBackup(at, create); err != nil {
			t.Fatal(err)
		}
	}
	plan, _ = a.readBackupPlan()
	if runs != 1 || plan.Backup != id || plan.State != "READY" {
		t.Fatal(runs, plan)
	}
	// A previous owner claimed the next round but lost the outcome. Do not send it again.
	if err = a.write(func(s *storage.Session) error {
		plan.Owner = "retired"
		plan.Command = ID()
		plan.State = "RUNNING"
		return putBudgetRow(s, a.backupPlanKey(), plan)
	}); err != nil {
		t.Fatal(err)
	}
	if err = a.runDueBackup(plan.Next, create); err != nil {
		t.Fatal(err)
	}
	plan, _ = a.readBackupPlan()
	if plan.Enabled || plan.State != "UNKNOWN" || runs != 1 {
		t.Fatal(plan, runs)
	}
	// A staged library at a new path does not inherit a timed action.
	a.Profile.DataRoot += ".restored"
	plan, err = a.readBackupPlan()
	if err != nil || plan.Revision != 0 || plan.Enabled {
		t.Fatal(plan, err)
	}
}
