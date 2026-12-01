package app

import (
	"context"
	"testing"
	"time"

	"workdesk/core/internal/storage"
)

func TestSelectWindowInRunningWork(t *testing.T) {
	for _, mode := range []string{"select", "reject", "stop"} {
		t.Run(mode, func(t *testing.T) {
			a, p, rid := taskPartnerFixture(t)
			run := map[string]any{"id": rid, "state": "RUNNING", "mode": "run", "computer_mcp": true, "project_id": "project", "parent_task_id": p["task_id"], "parent_attempt_id": p["attempt_id"], "parent_spec_hash": p["spec_hash"], "process_instance": a.Process}
			putPartnerFixture(t, a, "run", run)
			target := map[string]any{"hwnd": 12, "pid": 23, "title": "Window", "class_name": "Fixture", "process_start": "456"}
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			type outcome struct {
				window map[string]any
				err    error
			}
			done := make(chan outcome, 1)
			go func() { win, err := a.awaitSurfaceTarget(ctx, ctx, run); done <- outcome{win, err} }()
			var q map[string]any
			for q == nil && ctx.Err() == nil {
				rows, err := a.documentRequests(str(p["task_id"]), "")
				if err != nil {
					t.Fatal(err)
				}
				if len(rows) == 1 {
					q = rows[0]
					break
				}
				time.Sleep(10 * time.Millisecond)
			}
			if q == nil || q["state"] != "PENDING" {
				t.Fatal("missing choice", q)
			}
			cmd := map[string]any{"id": q["command_id"], "kind": "tool.select-window", "payload": map[string]any{"request_id": q["id"], "computer_window": target}}
			switch mode {
			case "select":
				for i := 0; i < 2; i++ {
					if _, err := a.toolCommand(cmd); err != nil {
						t.Fatal(err)
					}
				}
			case "reject":
				if _, err := a.toolCommand(map[string]any{"id": ID(), "kind": "document.reject", "payload": map[string]any{"request_id": q["id"]}}); err != nil {
					t.Fatal(err)
				}
				if _, err := a.toolCommand(cmd); err == nil {
					t.Fatal("bound rejected choice")
				}
			case "stop":
				if err := a.write(func(s *storage.Session) error {
					_, err := s.Execute("UPDATE attempts SET stop_requested=1 WHERE id=?", []any{p["attempt_id"]})
					return err
				}); err != nil {
					t.Fatal(err)
				}
				if _, err := a.toolCommand(cmd); err == nil {
					t.Fatal("bound stopped turn")
				}
			}
			result := <-done
			if mode == "select" {
				if result.err != nil || !sameDocumentValue(result.window, target) {
					t.Fatal(result)
				}
				rows, err := a.query("SELECT json_extract(baseline,'$.computer_window.title') AS title FROM attempts WHERE id=?", p["attempt_id"])
				if err != nil || len(rows) != 1 || rows[0]["title"] != "Window" {
					t.Fatal(rows, err)
				}
				recovered, err := a.awaitSurfaceTarget(ctx, ctx, run)
				if err != nil || !sameDocumentValue(recovered, target) {
					t.Fatal("repeat", recovered, err)
				}
			} else if result.err == nil {
				t.Fatal("selection unexpectedly succeeded")
			}
		})
	}
}
