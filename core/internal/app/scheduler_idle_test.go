package app

import (
	"testing"
	"workdesk/core/internal/storage"
)

func TestSchedulerIdleOnlyForKnownInactiveHistory(t *testing.T) {
	a := toolFixture(t)
	exec := func(sql string, args ...any) {
		t.Helper()
		if err := a.write(func(s *storage.Session) error {
			_, err := s.Execute(sql, args)
			return err
		}); err != nil {
			t.Fatal(err)
		}
	}
	if a.schedulerIdle() {
		t.Fatal("missing input table suppressed tick")
	}
	exec("CREATE TABLE collaboration(kind TEXT, data TEXT)")
	exec("INSERT INTO collaboration VALUES('discussion_room','{}'), ('work_cooperation_conversation','{}')")
	if !a.schedulerIdle() {
		t.Fatal("settled history kept scheduler polling")
	}
	for _, candidate := range [][2]string{
		{"discussion_room", `{"pending":{"attempt_id":"a"}}`},
		{"work_cooperation_conversation", `{"queued_followup":{"proposal":{"id":"p"}}}`},
		{"tool_schedule", "{}"},
		{"future_record", "{}"},
	} {
		exec("INSERT INTO collaboration VALUES(?,?)", candidate[0], candidate[1])
		if a.schedulerIdle() {
			t.Fatalf("%s suppressed", candidate[0])
		}
		exec("DELETE FROM collaboration WHERE kind=? AND data=?", candidate[0], candidate[1])
	}
	exec("INSERT INTO core_meta(key,value) VALUES('coordination/1/example','{}')")
	if a.schedulerIdle() {
		t.Fatal("project coordination suppressed")
	}
}
