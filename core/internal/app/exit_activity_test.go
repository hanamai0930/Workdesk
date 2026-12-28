package app

import (
	"testing"
	"workdesk/core/internal/storage"
)

func TestExitCanCancelQueuedHandoffsAfterSourceChange(t *testing.T) {
	if !ownerControl("discussion.stop") || ownerControl("workspace-chat.message") || ownerControl("workspace-control.decide") {
		t.Fatal("only cancellation may pass the source fence")
	}
}

func TestExitActivityPrioritizesDispatchAndPreservesBoundJobs(t *testing.T) {
	a := partnerFixture(t)
	if err := a.write(func(s *storage.Session) error {
		for _, sql := range []string{
			`CREATE TABLE IF NOT EXISTS attempts(id TEXT PRIMARY KEY,state TEXT)`,
			`INSERT INTO attempts (id,state) VALUES ('parent','RUNNING')`,
			`INSERT INTO core_tool_jobs VALUES('t','project','QUEUED','{"owner_epoch":1}',0)`,
		} {
			if _, err := s.Execute(sql, nil); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	a.Epoch = 1
	putPartnerFixture(t, a, "run", map[string]any{"id": "standalone", "state": "QUEUED", "process_instance": a.Process})
	putPartnerFixture(t, a, "run", map[string]any{"id": "worker", "state": "QUEUED", "process_instance": a.Process, "parent_attempt_id": "parent"})
	putPartnerFixture(t, a, "run", map[string]any{"id": "remote-unknown", "state": "SEND_UNKNOWN", "local_exit_confirmed": true})
	peek := func(v exitActivity) exitActivity {
		t.Helper()
		r, err := a.coreExitActivity(v)
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	gates := peek(exitActivity{Actions: []exitAction{{Kind: "discussion.stop", Key: "room"}}})
	if !gates.Active || len(gates.Actions) != 1 || gates.Actions[0].Key != "room" {
		t.Fatal(gates)
	}
	for i := 0; i < 2; i++ {
		leaf := peek(exitActivity{})
		if len(leaf.Actions) != 2 || leaf.Actions[0].Key != "tool.cancel:t" || leaf.Actions[1].Key != "partner.stop:standalone" || len(leaf.Waiting) != 1 {
			t.Fatal(leaf)
		}
	}
	if readPartnerObject(t, a, "run", "standalone")["state"] != "QUEUED" {
		t.Fatal("probe changed the run")
	}
}
