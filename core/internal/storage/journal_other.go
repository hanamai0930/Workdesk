//go:build !windows

package storage

// Only change the journal where the system can verify a local fixed drive.
func (s *Store) ConfigureLocalJournal() error { return nil }

func fixedDrive(string) (bool, error) { return false, nil }
