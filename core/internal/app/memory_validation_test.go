package app

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"workdesk/core/internal/storage"
)

// Long-running edits cite the same earlier observations both directly and
// through the saved task. Several paths can converge on one earlier answer.
func TestMemoryRepeatedRoomReferences(t *testing.T) {
	a := memoryFixture(t)
	const n = 12
	messages := make([]map[string]any, 0, n)
	var refs []map[string]any
	var first memoryRecord
	if err := a.write(func(s *storage.Session) error {
		for i := 0; i < n; i++ {
			id := fmt.Sprintf("message-%d", i)
			text := fmt.Sprintf("修订%d ", i) + strings.Repeat("guide ", 300)
			msg := semanticMessage(id, "assistant", text, float64(i+1))
			msg["source"] = map[string]any{"memory_references": append(append([]map[string]any{}, refs...), refs...)}
			if i == 0 {
				msg["role"] = "user"
			}
			messages = append(messages, msg)
			row := memoryRecord{ID: fmt.Sprintf("memory:%d", i), Revision: 1, State: "ACTIVE", Sources: []memorySource{
				{Kind: "discussion_message", ID: id, Room: "semantic-room", Hash: textMemoryHash(text), Revision: 1},
			}}
			if i == 0 {
				first = row
			}
			if err := putMemoryObject(s, memoryKind, row.ID, row); err != nil {
				return err
			}
			// A shallow graph with many distinct paths and repeated sources.
			if i < 3 || i == 6 || i == 9 {
				refs = append(refs, map[string]any{"id": row.ID, "revision": 1, "project_id": ""})
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	semanticRoom(t, a, messages)
	if err := a.write(func(s *storage.Session) error {
		started := time.Now()
		sources, e := localMemorySources(s, "", "semantic-room")
		if e != nil {
			return e
		}
		t.Logf("room source verification: %s, %d live", time.Since(started), len(sources))
		if len(sources) != 10 {
			t.Fatal("lost accessible sources", len(sources))
		}
		last := messages[3]
		ref := memorySource{Kind: "discussion_message", ID: str(last["id"]), Room: "semantic-room", Revision: 1, Hash: textMemoryHash(str(last["text"]))}
		if _, err := resolveLocalMemorySource(s, "", ref); err != nil {
			return err
		}
		if _, err := resolveLocalMemorySource(s, memoryTestProject, ref); err == nil {
			t.Fatal("cross-project access")
		}
		if err := memoryReferencesAvailable(s, []map[string]any{refs[0], {"id": first.ID, "revision": 1, "project_id": "other"}}, 0); err == nil {
			t.Fatal("wrong project")
		}
		if err := memoryReferencesAvailable(s, []map[string]any{refs[0], {"id": first.ID, "revision": 2}}, 0); err == nil {
			t.Fatal("wrong revision")
		}
		first.State = "DELETED"
		if err := putMemoryObject(s, memoryKind, first.ID, first); err != nil {
			return err
		}
		if _, err := resolveLocalMemorySource(s, "", ref); err == nil {
			t.Fatal("withdrawn source reused")
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func TestMemoryWalkDepthAndRecheck(t *testing.T) {
	a := memoryFixture(t)
	msg := semanticMessage("answer", "assistant", "范围核对", 5)
	msg["source"] = map[string]any{"memory_references": []map[string]any{{"id": "memory:before", "revision": 1}}}
	semanticRoom(t, a, []map[string]any{msg})
	if err := a.write(func(s *storage.Session) error {
		one := memoryRecord{ID: "memory:before", State: "ACTIVE", Revision: 1}
		two := memoryRecord{ID: "memory:after", State: "ACTIVE", Revision: 1, Sources: []memorySource{
			{Kind: "discussion_message", ID: "answer", Room: "semantic-room", Revision: 1, Hash: textMemoryHash("范围核对")},
		}}
		for _, row := range []memoryRecord{one, two} {
			if err := putMemoryObject(s, memoryKind, row.ID, row); err != nil {
				return err
			}
		}
		walk := newMemoryWalk(s)
		refs := []map[string]any{{"id": two.ID, "revision": 1}}
		if err := walk.references(refs, 0); err != nil {
			return err
		}
		if err := walk.references(refs, 11); err == nil {
			t.Fatal("cached shallow check bypassed the ancestry limit")
		}
		if len(walk.verified) != 2 || len(walk.rooms) != 1 {
			t.Fatal("unexpected memoization scope", len(walk.verified), len(walk.rooms))
		}
		msg["text"] = "已改写"
		if err := putMemoryObject(s, "discussion_room", "semantic-room", map[string]any{"id": "semantic-room", "project_id": "", "messages": []map[string]any{msg}}); err != nil {
			return err
		}
		if err := memoryReferencesAvailable(s, refs, 0); err == nil {
			t.Fatal("stale digest after room change")
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}
