//go:build !windows

package app

import (
	"crypto/sha256"
	"encoding/hex"
	"io"
	"os"
)

func (file workspaceFile) matchesHandle(f *os.File) bool {
	digest := sha256.New()
	if _, err := io.Copy(digest, f); err != nil || hex.EncodeToString(digest.Sum(nil)) != file.SHA256 {
		return false
	}
	_, err := f.Seek(0, io.SeekStart)
	return err == nil
}
