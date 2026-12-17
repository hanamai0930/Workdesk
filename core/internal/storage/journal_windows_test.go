package storage

import (
	"os"
	"path/filepath"
	"testing"
)

func TestOwnedJournalReaderSnapshotBackupAndRestart(t *testing.T) {
	s := initializedStore(t)
	if err := s.ConfigureLocalJournal(); err != nil {
		t.Fatal(err)
	}
	count := func(tx *Session, expected int) {
		t.Helper()
		rows, err := tx.Execute("SELECT title FROM records", nil)
		if err != nil || len(rows.Rows) != expected {
			t.Fatalf("snapshot rows %d, want %d: %v", len(rows.Rows), expected, err)
		}
	}
	session := func(db *Store, write bool) *Session {
		t.Helper()
		tx, err := db.OpenSession(write)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = tx.Close() })
		return tx
	}
	original := session(s, false)
	count(original, 0)
	writer := session(s, true)
	if _, err := writer.Execute("INSERT INTO records(title) VALUES('one')", nil); err != nil {
		t.Fatal(err)
	}
	if err := writer.Commit(); err != nil {
		t.Fatal(err)
	}
	count(original, 0)
	current := session(s, false)
	count(current, 1)
	_ = current.Close()
	pending := session(s, true)
	if _, err := pending.Execute("INSERT INTO records(title) VALUES('pending')", nil); err != nil {
		t.Fatal(err)
	}
	snapshot := filepath.Join(t.TempDir(), "snapshot.sqlite3")
	if err := s.Backup(snapshot); err != nil {
		t.Fatal(err)
	}
	_ = pending.Rollback()
	_ = original.Close()
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	// Recovery must work from the backup file alone.
	copyPath := filepath.Join(t.TempDir(), "copy.sqlite3")
	data, err := os.ReadFile(snapshot)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(copyPath, data, 0600); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{s.Path(), copyPath} {
		reopened, err := Open(path, false)
		if err != nil {
			t.Fatal(err)
		}
		if err := reopened.ConfigureLocalJournal(); err != nil {
			t.Fatal(err)
		}
		read := session(reopened, false)
		count(read, 1)
		rows, err := read.Execute("PRAGMA integrity_check", nil)
		if err != nil || len(rows.Rows) != 1 || rows.Rows[0][0] != "ok" {
			t.Fatalf("integrity %v: %v", rows, err)
		}
		_ = read.Close()
		_ = reopened.Close()
	}
}
