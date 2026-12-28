package app

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"workdesk/core/internal/storage"
)

const updateTestTasks = "CREATE TABLE tasks(id TEXT PRIMARY KEY,spec TEXT,spec_hash TEXT)"
const updateTestAttempts = "CREATE TABLE attempts(id TEXT,task_id TEXT,state TEXT,pid INTEGER,turn_id TEXT,worker_instance TEXT,result TEXT)"

func officialScheduleFixture(t *testing.T) *App {
	t.Helper()
	a := partnerFixture(t)
	a.startedAt = 2000
	runScheduleSQL(t, a,
		updateTestTasks, updateTestAttempts,
		"CREATE TABLE collaboration(kind TEXT,id TEXT PRIMARY KEY,data TEXT,updated REAL)")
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

// Keep the native binaries inert and the publisher lookup entirely offline.
type officialVersionFixture struct{}

func (officialVersionFixture) RoundTrip(r *http.Request) (*http.Response, error) {
	pkg := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/"), "/latest")
	if pkg != "@openai/codex" && pkg != "@deepseek-ai/dsh" {
		return nil, errors.New("unexpected version lookup")
	}
	os := map[string]string{"windows": "win32", "darwin": "darwin", "linux": "linux"}[runtime.GOOS]
	tag := os + "-" + map[string]string{"amd64": "x64", "arm64": "arm64"}[runtime.GOARCH]
	dist := map[string]string{"tarball": "https://registry.npmjs.org/" + pkg + "/-/test.tgz", "integrity": "sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="}
	meta := map[string]any{"name": pkg, "version": "2.0.0", "dist": dist, "bin": map[string]string{"dsh": "bin/dsh"}, "optionalDependencies": map[string]string{"@openai/codex-" + tag: "npm:@openai/codex@2.0.0-" + tag}}
	var result any = meta
	if !strings.HasSuffix(r.URL.Path, "/latest") {
		result = map[string]any{"name": pkg, "versions": map[string]any{"2.0.0": meta, "2.0.0-" + tag: map[string]any{"name": pkg, "version": "2.0.0-" + tag, "dist": dist}}}
	}
	body, _ := json.Marshal(result)
	return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(string(body)))}, nil
}

func TestOfficialCheckSnapshotsAfterAccountInspection(t *testing.T) {
	original := http.DefaultTransport
	http.DefaultTransport = officialVersionFixture{}
	t.Cleanup(func() { http.DefaultTransport = original })
	for _, partner := range []string{"codex", "deepseek"} {
		t.Run(partner, func(t *testing.T) {
			a := officialScheduleFixture(t)
			old := localPartnerRelease(t, a, partner)
			id := newPartnerAccount(t, a, partner, "official_login", "test")
			putPartnerFixture(t, a, "connection", map[string]any{"id": ID(), "partner_id": partner, "account_id": id,
				"route": "account", "release_id": old.ID, "release_snapshot": partnerReleaseView(old)})
			var job officialUpdateRecord
			_, err := a.reserveOfficialCommand(map[string]any{"action": "check", "id": ID()}, 2000, func(j officialUpdateRecord) { job = j })
			if err != nil {
				t.Fatal(err)
			}
			err = a.executeOfficialCheck(context.Background(), job, func(context.Context) ([]officialModelUpdate, error) {
				// Persist the same inspection states as a real model catalog refresh.
				run := map[string]any{"id": ID(), "mode": "inspect", "partner_id": partner, "account_id": id, "release_id": old.ID}
				for _, state := range []string{"QUEUED", "RUNNING", "COMPLETED"} {
					run["state"] = state
					putPartnerFixture(t, a, "run", run)
				}
				return []officialModelUpdate{{Provider: partner, State: "REFRESHED"}}, nil
			})
			if err != nil {
				t.Fatal(err)
			}
			view, err := a.reserveOfficialCommand(map[string]any{"action": "apply", "id": ID(), "check_id": job.Operation, "partner_id": partner, "target_version": "2.0.0"}, 2001, func(officialUpdateRecord) {})
			if err != nil {
				t.Fatal(err)
			}
			var row officialAgentUpdate
			for _, r := range view.Agents {
				if r.PartnerID == partner {
					row = r
				}
			}
			if row.State != "AVAILABLE" || len(view.Models) != 1 {
				t.Fatal("missing version or model result", row)
			}
			validate := func() error {
				return a.write(func(s *storage.Session) error {
					_, e := a.agentUpdateConnections(s, row)
					return e
				})
			}
			if err = validate(); err != nil {
				t.Fatal("the check invalidated its own account", err)
			}
			account := readPartnerObject(t, a, "account", id)
			account["auth_generation"] = ID()
			putPartnerFixture(t, a, "account", account)
			if err = validate(); err == nil || !strings.Contains(err.Error(), "伙伴连接已变化") {
				t.Fatal("a subsequent account change must invalidate the check", err)
			}
		})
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
	localPartnerReleaseVersion(t, a, "claude", "1.0.0")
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
		err := a.finishOfficialCheck(job, []officialAgentUpdate{{PartnerID: "claude", Name: "Claude", State: "AVAILABLE", CurrentVersion: "1.0.0", Baseline: agentBaseline(nil), LatestVersion: "1.3.0", Targets: []officialAgentTarget{{Version: "1.3.0"}}}}, nil, nil, nil, at, start)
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
	s, e := a.DB.OpenSession(false)
	if e != nil {
		t.Fatal(e)
	}
	saved, e := a.visibleOfficialSchedule(s, 90230)
	s.Rollback()
	v = saved.officialUpdateView
	if e != nil || v.State != "READY" || v.NextCheck != 0 || v.Agents[0].State != "AVAILABLE" {
		t.Fatalf("revoked policy: %+v %v", v, e)
	}
	command(map[string]any{"action": "apply", "check_id": v.LastCheckID, "id": ID(), "partner_id": "claude", "target_version": "1.3.0"}, 90230)
	if len(jobs) != 5 || jobs[4].Scheduled || jobs[4].State != "APPLYING" {
		t.Fatal("explicit install unavailable with checks disabled")
	}
}

func TestOfficialUpdateScheduleIdle(t *testing.T) {
	a := officialScheduleFixture(t)
	localPartnerReleaseVersion(t, a, "claude", "1.0.0")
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
	runScheduleSQL(t, a, "INSERT INTO attempts(state) VALUES('FAILED')", "INSERT INTO collaboration(kind,id,data) VALUES('native_control','old','{\"state\":\"DELIVERY_UNKNOWN\"}')")
	tick(2060)
	if len(jobs) != 0 {
		t.Fatal("ignored unknown native operation")
	}
	runScheduleSQL(t, a, "UPDATE collaboration SET data='{\"state\":\"COMPLETED\"}'")
	tick(2061)
	err := a.finishOfficialCheck(jobs[0], []officialAgentUpdate{checkedAgent("claude", "1.3.0")}, nil, nil, nil, 2062, start)
	if err != nil {
		t.Fatal(err)
	}
	putPartnerFixture(t, a, "run", map[string]any{"id": "pending", "state": "ORPHANED_UNKNOWN"})
	tick(2063)
	if len(jobs) != 1 {
		t.Fatal("applied during unknown partner work")
	}
	runScheduleSQL(t, a, "UPDATE core_partner_objects SET data='{\"state\":\"FAILED_NO_SEND\"}'")
	tick(2064)
	if len(jobs) != 2 || jobs[1].State != "APPLYING" {
		t.Fatal("idle work not started")
	}
	runScheduleSQL(t, a, "INSERT INTO attempts(state) VALUES('RUNNING')")
	ctx := context.WithValue(context.Background(), officialActivationContext{}, jobs[1])
	if err := a.write(func(s *storage.Session) error { return a.officialActivationAllowed(ctx, s) }); !errors.Is(err, errOfficialWaitingIdle) {
		t.Fatalf("activation ignored new work: %v", err)
	}
	if err := a.executeOfficialApply(context.Background(), jobs[1]); err != nil {
		t.Fatal(err)
	}
	s, e := a.DB.OpenSession(false)
	if e != nil {
		t.Fatal(e)
	}
	saved, e := a.visibleOfficialSchedule(s, 2064)
	s.Rollback()
	v = saved.officialUpdateView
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

func TestOfficialUpdateOldCancelledQueueEntry(t *testing.T) {
	for _, tc := range []struct {
		name, change string
		allowed      bool
	}{
		{"cancelled before launch", "", true},
		{"still queued", `UPDATE core_partner_objects SET data=json_set(data,'$.state','QUEUED')`, false},
		{"live worker", `UPDATE attempts SET pid=123`, false},
		{"uncertain remote turn", `UPDATE attempts SET turn_id='turn'`, false},
		{"not stopped", `UPDATE core_partner_objects SET data=json_remove(data,'$.stop_requested')`, false},
		{"different connection", `UPDATE core_partner_objects SET data=json_set(data,'$.connection_revision',2)`, false},
		{"newer task", `UPDATE tasks SET spec_hash='different'`, false},
		{"missing receipt", `UPDATE attempts SET result=NULL`, false},
		{"different parent", `UPDATE attempts SET result=json_set(result,'$.attempt_id','wrong')`, false},
		{"worker emitted events", `INSERT INTO core_partner_events(run_id,at,data) VALUES('r',1,'{}')`, false},
		{"active process", "", false},
		{"other unknown work", `INSERT INTO attempts(id,task_id,state) VALUES('b','t','SEND_UNKNOWN')`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a := officialScheduleFixture(t)
			a.Process = "current"
			runScheduleSQL(t, a,
				`INSERT INTO tasks VALUES('t','{"provider":"codex","partner_connection":{"provider":"codex","partner_id":"codex","id":"connection","revision":"1","account_id":"account","release_id":"release"}}','hash')`,
				`INSERT INTO attempts(id,task_id,state,worker_instance,result) VALUES('a','t','SEND_UNKNOWN','previous','{"state":"SEND_UNKNOWN","execution":"partner_native","partner_run_id":"r","attempt_id":"a","task_id":"t"}')`)
			putPartnerFixture(t, a, "run", map[string]any{"id": "r", "state": "CANCELLED", "mode": "run", "stop_requested": true, "partner_id": "codex", "process_instance": "previous", "parent_attempt_id": "a", "parent_task_id": "t", "parent_spec_hash": "hash", "connection_id": "connection", "account_id": "account", "connection_revision": 1, "release_id": "release"})
			if tc.name == "active process" {
				a.Process = "previous"
			} else if tc.change != "" {
				runScheduleSQL(t, a, tc.change)
			}
			started := false
			if err := a.tickOfficialUpdates(90000, func(j officialUpdateRecord) { started = j.Scheduled && j.State == "CHECKING" }); err != nil {
				t.Fatal(err)
			}
			if started != tc.allowed {
				t.Fatalf("unexpected check start %v", started)
			}
			s, err := a.DB.OpenSession(false)
			if err != nil {
				t.Fatal(err)
			}
			defer s.Rollback()
			_, err = a.agentUpdateConnections(s, officialAgentUpdate{PartnerID: "codex", Baseline: agentBaseline(nil)})
			if (err == nil) != tc.allowed {
				t.Fatalf("activation eligibility: %v", err)
			}
			res, err := s.Execute("SELECT state FROM attempts WHERE id='a'", nil)
			if err != nil || len(res.Rows) != 1 || res.Rows[0][0] != "SEND_UNKNOWN" {
				t.Fatal("parent request was changed")
			}
		})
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
	if err != nil || len(r.Rows) != 2 || r.Rows[0][0] != id || r.Rows[0][1] != "#maintenance/updates/one" || number(r.Rows[0][2]) != 90001 || r.Rows[0][3] != "HANDLED" || r.Rows[1][3] != "OPEN" {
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
