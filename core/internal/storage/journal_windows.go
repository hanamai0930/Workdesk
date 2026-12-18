package storage

import (
	"fmt"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows"
)

func fixedDrive(name string) (bool, error) {
	path, err := filepath.EvalSymlinks(name)
	if err != nil {
		return false, err
	}
	file, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return false, err
	}
	volume := make([]uint16, 32768)
	return windows.GetVolumePathName(file, &volume[0], uint32(len(volume))) == nil &&
		windows.GetDriveType(&volume[0]) == windows.DRIVE_FIXED, nil
}

// ConfigureLocalJournal runs once after validation under the owner's lock,
// before any bridge sessions exist. Long transcript reads must not hold up
// commits from the native worker. Keep migrations and network disks untouched.
func (s *Store) ConfigureLocalJournal() error {
	if local, err := fixedDrive(s.path); !local {
		return err
	}
	conn, err := s.db.Conn(s.ctx)
	if err != nil {
		return dbError(err)
	}
	defer conn.Close()
	if _, err = conn.ExecContext(s.ctx, "PRAGMA query_only=OFF"); err != nil {
		return dbError(err)
	}
	var mode string
	if err = conn.QueryRowContext(s.ctx, "PRAGMA journal_mode=WAL").Scan(&mode); err != nil {
		return dbError(err)
	}
	if !strings.EqualFold(mode, "wal") {
		return fmt.Errorf("expected WAL on local database, got %q", mode)
	}
	return nil
}
