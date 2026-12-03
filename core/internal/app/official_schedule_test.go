package app

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"

	"workdesk/core/internal/storage"
)

func officialScheduleFixture(t *testing.T) *App {
	t.Helper()
	a := toolFixture(t)
	a.startedAt = 2000
	runScheduleSQL(t, a,
		"CREATE TABLE attempts(state TEXT)",
		"CREATE TABLE collaboration(kind TEXT,id TEXT PRIMARY KEY,data TEXT,updated REAL)",
		"CREATE TABLE core_partner_objects(kind TEXT,data TEXT)")
	return a
}

func runScheduleSQL(t *testing.T, a *App, queries ...string) {
	t.Helper()
	if err := a.write(func(s *storage.Session) error {
		for _, q := range queries {
			if _, err := s.Execute(q, nil); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func TestOfficialUpdateScheduleReservations(t *testing.T) {
	a := officialScheduleFixture(t)
	var starts atomic.Int32
	start := func(officialUpdateRecord) { starts.Add(1) }
	cmd := map[string]any{"action": "check", "id": ID()}
	const workers = 12
	var wg sync.WaitGroup
	for range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			v, e := a.reserveOfficialCommand(cmd, 2000, start)
			if e != nil || v.State != "CHECKING" {
				t.Errorf("replay %v %s", e, v.State)
			}
		}()
	}
	wg.Wait()
	if starts.Load() != 1 {
		t.Fatalf("duplicate checks %d", starts.Load())
	}
	if _, e := a.reserveOfficialCommand(map[string]any{"action": "check", "id": ID()}, 2000, start); e == nil {
		t.Fatal("accepted conflicting check")
	}
	if _, e := a.reserveOfficialCommand(map[string]any{"action": "apply", "id": cmd["id"]}, 2000, start); e == nil {
		t.Fatal("rebound existing receipt")
	}
	// The surviving store still contains the original process ID and command receipt.
	a.Process = ID()
	v, e := a.officialUpdatesView()
	if e != nil || v.State != "INTERRUPTED" || v.NextCheck != 0 || v.LastCheckID != "" {
		t.Fatalf("restart: %+v %v", v, e)
	}
	if e = a.tickOfficialUpdates(300000, start); e != nil {
		t.Fatal(e)
	}
	v, e = a.reserveOfficialCommand(cmd, 300000, start)
	if e != nil || v.State != "INTERRUPTED" || starts.Load() != 1 {
		t.Fatalf("redispatched on restart: %+v %v", v, e)
	}
	if _, e = a.reserveOfficialCommand(map[string]any{"action": "check", "id": ID()}, 300000, start); e != nil || starts.Load() != 2 {
		t.Fatalf("explicit check: %v", e)
	}
}

func TestOfficialUpdateSchedulePolicy(t *testing.T) {
	a := officialScheduleFixture(t)
	var jobs []officialUpdateRecord
	start := func(job officialUpdateRecord) { jobs = append(jobs, job) }
	tick := func(at int64) {
		t.Helper()
		if err := a.tickOfficialUpdates(at, start); err != nil {
			t.Fatal(err)
		}
	}
	command := func(p map[string]any, at int64) officialUpdateView {
		t.Helper()
		v, e := a.reserveOfficialCommand(p, at, start)
		if e != nil {
			t.Fatal(e)
		}
		return v
	}
	policy := func(enabled bool, mode string, revision, at int64) officialUpdateView {
		return command(map[string]any{"action": "policy", "enabled": enabled, "mode": mode, "revision": revision, "interval_minutes": 2}, at)
	}
	finish := func(job officialUpdateRecord, at int64) {
		t.Helper()
		err := a.finishOfficialCheck(job, []officialAgentUpdate{{PartnerID: "test", State: "AVAILABLE"}}, nil, nil, nil, at, start)
		if err != nil {
			t.Fatal(err)
		}
	}
	tick(2000)
	v, e := a.officialUpdatesView()
	if e != nil || !v.Policy.Enabled || v.Policy.Mode != "notify" || v.NextCheck != 2000+86400 || len(jobs) != 0 {
		t.Fatalf("initial state %+v %v", v, e)
	}
	tick(v.NextCheck - 1)
	if len(jobs) != 0 {
		t.Fatal("early check")
	}
	a.Process = ID()
	tick(v.NextCheck)
	tick(v.NextCheck + 1)
	if len(jobs) != 1 || jobs[0].State != "CHECKING" {
		t.Fatal("expected one scheduled check")
	}
	finish(jobs[0], 90000)
	if len(jobs) != 1 {
		t.Fatal("notification installed an update")
	}

	v = policy(true, "auto", 1, 90100)
	if v.NextCheck != 90220 || len(jobs) != 1 {
		t.Fatalf("saving policy should only schedule %+v", v)
	}
	if _, e = a.reserveOfficialCommand(map[string]any{"action": "policy", "enabled": false, "mode": "notify", "interval_minutes": 1, "revision": 1}, 90101, start); e == nil {
		t.Fatal("stale policy accepted")
	}
	command(map[string]any{"action": "check", "id": ID()}, 90101)
	finish(jobs[1], 90102)
	if len(jobs) != 2 {
		t.Fatal("manual check caused an automatic install")
	}
	tick(90222)
	if len(jobs) != 3 {
		t.Fatal("scheduled check missing")
	}
	finish(jobs[2], 90225)
	if len(jobs) != 4 || jobs[3].State != "APPLYING" {
		t.Fatal("automatic apply missing")
	}
	policy(false, "auto", 2, 90226)
	if err := a.executeOfficialApply(context.Background(), jobs[3]); err != nil {
		t.Fatal(err)
	}
	v, e = a.officialUpdatesView()
	if e != nil || v.State != "READY" || v.NextCheck != 0 || v.Agents[0].State != "AVAILABLE" {
		t.Fatalf("revoked policy: %+v %v", v, e)
	}
	command(map[string]any{"action": "apply", "check_id": v.LastCheckID, "id": ID()}, 90230)
	if len(jobs) != 5 || jobs[4].Scheduled || jobs[4].State != "APPLYING" {
		t.Fatal("explicit install unavailable with checks disabled")
	}
}

func TestOfficialUpdateScheduleIdle(t *testing.T) {
	a := officialScheduleFixture(t)
	var jobs []officialUpdateRecord
	start := func(job officialUpdateRecord) { jobs = append(jobs, job) }
	tick := func(at int64) {
		t.Helper()
		if e := a.tickOfficialUpdates(at, start); e != nil {
			t.Fatal(e)
		}
	}
	v, e := a.reserveOfficialCommand(map[string]any{"action": "policy", "enabled": true, "interval_minutes": 1, "mode": "idle", "revision": 1}, 2000, start)
	if e != nil || v.NextCheck != 2060 {
		t.Fatal(e)
	}
	runScheduleSQL(t, a, "INSERT INTO attempts VALUES('FAILED')", "INSERT INTO collaboration(kind,id,data) VALUES('native_control','old','{\"state\":\"DELIVERY_UNKNOWN\"}')")
	tick(2060)
	if len(jobs) != 0 {
		t.Fatal("ignored unknown native operation")
	}
	runScheduleSQL(t, a, "UPDATE collaboration SET data='{\"state\":\"COMPLETED\"}'")
	tick(2061)
	err := a.finishOfficialCheck(jobs[0], []officialAgentUpdate{{PartnerID: "test", State: "AVAILABLE"}}, nil, nil, nil, 2062, start)
	if err != nil {
		t.Fatal(err)
	}
	runScheduleSQL(t, a, "INSERT INTO core_partner_objects VALUES('run','{\"state\":\"ORPHANED_UNKNOWN\"}')")
	tick(2063)
	if len(jobs) != 1 {
		t.Fatal("applied during unknown partner work")
	}
	runScheduleSQL(t, a, "UPDATE core_partner_objects SET data='{\"state\":\"FAILED_NO_SEND\"}'")
	tick(2064)
	if len(jobs) != 2 || jobs[1].State != "APPLYING" {
		t.Fatal("idle work not started")
	}
	runScheduleSQL(t, a, "INSERT INTO attempts VALUES('RUNNING')")
	ctx := context.WithValue(context.Background(), officialActivationContext{}, jobs[1])
	if err := a.write(func(s *storage.Session) error { return a.officialActivationAllowed(ctx, s) }); !errors.Is(err, errOfficialWaitingIdle) {
		t.Fatalf("activation ignored new work: %v", err)
	}
	if err := a.executeOfficialApply(context.Background(), jobs[1]); err != nil {
		t.Fatal(err)
	}
	v, e = a.officialUpdatesView()
	if e != nil || v.State != "WAITING_IDLE" || v.Agents[0].State != "AVAILABLE" {
		t.Fatalf("deferred item %+v %v", v, e)
	}
	_, e = a.reserveOfficialCommand(map[string]any{"action": "policy", "enabled": true, "interval_minutes": 1, "mode": "notify", "revision": 2}, 2065, start)
	if e != nil {
		t.Fatal(e)
	}
	runScheduleSQL(t, a, "DELETE FROM attempts")
	tick(2066)
	if len(jobs) != 2 {
		t.Fatal("revoked pending install was submitted")
	}
	tick(2125)
	if len(jobs) != 3 || jobs[2].State != "CHECKING" {
		t.Fatal("new policy lost next check")
	}
}

func TestOfficialUpdateScheduleInbox(t *testing.T) {
	a := officialScheduleFixture(t)
	var job officialUpdateRecord
	start := func(j officialUpdateRecord) { job = j }
	check := func(at int64, version string) {
		t.Helper()
		if err := a.tickOfficialUpdates(at, start); err != nil {
			t.Fatal(err)
		}
		if job.Operation == "" || job.State != "CHECKING" {
			t.Fatalf("missing check %+v", job)
		}
		candidates := []officialAgentUpdate{{PartnerID: "one", Name: "示例伙伴", LatestVersion: version, State: "AVAILABLE"}, {PartnerID: "other", LatestVersion: "9", State: "CURRENT"}}
		if err := a.finishOfficialCheck(job, candidates, nil, nil, nil, at+1, start); err != nil {
			t.Fatal(err)
		}
		job = officialUpdateRecord{}
	}
	check(90000, "2.3")
	id := "notice:official-update:one:2.3"
	err := a.write(func(s *storage.Session) error {
		return putMemoryObject(s, "inbox_state_v1", "inbox-state:"+id, map[string]any{"state": "HANDLED", "revision": 1})
	})
	if err != nil {
		t.Fatal(err)
	}
	check(180000, "2.3")
	check(270000, "2.4")
	s, err := a.DB.OpenSession(false)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Rollback()
	r, err := s.Execute("SELECT n.id,json_extract(n.data,'$.href'),json_extract(n.data,'$.at'),coalesce(json_extract(m.data,'$.state'),'OPEN') FROM collaboration n LEFT JOIN collaboration m ON m.kind='inbox_state_v1' AND m.id='inbox-state:'||n.id WHERE n.kind='inbox_notice_v1' ORDER BY n.id", nil)
	if err != nil || len(r.Rows) != 2 || r.Rows[0][0] != id || r.Rows[0][1] != "#maintenance/updates" || number(r.Rows[0][2]) != 90001 || r.Rows[0][3] != "HANDLED" || r.Rows[1][3] != "OPEN" {
		t.Fatalf("unexpected notices %+v %v", r, err)
	}
}

func TestOfficialUpdateScheduleMaintenanceExclusion(t *testing.T) {
	a := officialScheduleFixture(t)
	p := map[string]any{"action": "check", "id": ID()}
	var job officialUpdateRecord
	start := func(j officialUpdateRecord) { job = j }
	setBackup := func(state string) {
		t.Helper()
		if err := a.write(func(s *storage.Session) error {
			return putBudgetRow(s, a.backupPlanKey(), backupPlan{State: state, Enabled: true, Next: 1})
		}); err != nil {
			t.Fatal(err)
		}
	}
	setBackup("RUNNING")
	if _, err := a.reserveOfficialCommand(p, 2000, start); !errors.Is(err, errOfficialMaintenanceBusy) || job.Operation != "" {
		t.Fatalf("started during backup: %v", err)
	}
	setBackup("READY")
	if _, err := a.reserveOfficialCommand(p, 2000, start); err != nil {
		t.Fatal(err)
	}
	if !a.partnerBusy() {
		t.Fatal("could reload workspace during update")
	}
	n := 0
	create := func(string) (string, string) { n++; return "READY", ID() }
	if err := a.runDueBackup(2001, create); err != nil || n != 0 {
		t.Fatalf("backup overlapped active check: %d %v", n, err)
	}
	if err := a.finishOfficialCheck(job, nil, nil, nil, nil, 2002, start); err != nil {
		t.Fatal(err)
	}
	if err := a.runDueBackup(2003, create); err != nil || n != 1 {
		t.Fatalf("deferred backup did not resume: %d %v", n, err)
	}
}
