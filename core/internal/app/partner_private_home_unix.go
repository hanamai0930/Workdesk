//go:build !windows

package app

import (
	"errors"
	"os"
)

func preparePrivateNativeHome(home string) error {
	if err := os.MkdirAll(home, 0700); err != nil {
		return err
	}
	info, err := os.Lstat(home)
	if err != nil {
		return err
	}
	if !info.IsDir() || info.Mode().Perm()&0077 != 0 {
		return errors.New("原生账号目录缺少私有访问权限")
	}
	return nil
}
