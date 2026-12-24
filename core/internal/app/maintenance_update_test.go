package app

import (
	"crypto/sha256"
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"workdesk/core/internal/storage"
)

func TestMaintenanceInstallRequiresReviewedDigestAndUIConfirmation(t *testing.T) {
	a := toolFixture(t)
	row := maintenanceRequest{ID: ID(), State: "APPLIED", Patch: "reviewed change"}
	row.Digest = fmt.Sprintf("%x", sha256.Sum256([]byte(row.Patch)))
	payload := map[string]any{"request_id": row.ID, "digest": row.Digest}
	err := a.write(func(s *storage.Session) error {
		return putBudgetRow(s, "maintenance_request/1/"+row.ID, row)
	})
	if err != nil {
		t.Fatal(err)
	}
	queue := func(kind string, access int) (*maintenanceUpdateJob, error) {
		var job *maintenanceUpdateJob
		err := a.write(func(s *storage.Session) error {
			var err error
			job, err = a.queueMaintenanceUpdate(s, ID(), kind, payload, access)
			return err
		})
		return job, err
	}
	if _, err := queue("maintenance.build", 0); err == nil {
		t.Fatal("non-UI build")
	}
	payload["digest"] = "changed"
	if _, err := queue("maintenance.build", memoryUIAccess); err == nil {
		t.Fatal("stale candidate accepted")
	}
	payload["digest"] = row.Digest
	built, err := queue("maintenance.build", memoryUIAccess)
	if err != nil {
		t.Fatal(err)
	}
	path := a.updateReceiptPath(row.ID, built.Status.Operation)
	if err = os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	plan := fmt.Sprintf("%x", sha256.Sum256([]byte("frozen plan")))
	receipt := fmt.Sprintf(`{"operation_id":%q,"state":"READY","plan_sha256":%q}`, built.Status.Operation, plan)
	if err = os.WriteFile(path, []byte(receipt), 0600); err != nil {
		t.Fatal(err)
	}
	payload["build_id"] = built.Status.Build
	if _, err = queue("maintenance.install", memoryUIAccess); err == nil {
		t.Fatal("installation without confirmation")
	}
	payload["confirmed"] = true
	payload["build_id"] = ID()
	if _, err = queue("maintenance.install", memoryUIAccess); err == nil {
		t.Fatal("accepted confirmation for another build with the same patch")
	}
	payload["build_id"] = built.Status.Build
	install, err := queue("maintenance.install", memoryUIAccess)
	if err != nil || install.Status.State != "INSTALLING" || install.Status.PlanHash != plan {
		t.Fatalf("incorrect installation receipt: %+v %v", install, err)
	}
	if _, err = queue("maintenance.install", memoryUIAccess); err == nil {
		t.Fatal("repeated installation")
	}
}
