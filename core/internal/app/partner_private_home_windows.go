//go:build windows

package app

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Create a private profile before the native program can write its token.
// Apply the inheritable ACL at creation, so there is no public-write interval.
func preparePrivateNativeHome(home string) error {
	if err := os.MkdirAll(filepath.Dir(home), 0700); err != nil {
		return err
	}
	path, err := windows.UTF16PtrFromString(home)
	if err != nil {
		return err
	}
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return err
	}
	profileACL, err := windows.SecurityDescriptorFromString("D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;" + user.User.Sid.String() + ")")
	if err != nil {
		return err
	}
	attrs := windows.SecurityAttributes{SecurityDescriptor: profileACL}
	attrs.Length = uint32(unsafe.Sizeof(attrs))
	if err = windows.CreateDirectory(path, &attrs); !errors.Is(err, windows.ERROR_ALREADY_EXISTS) {
		return err
	}
	flags, err := windows.GetFileAttributes(path)
	if err != nil {
		return err
	}
	if flags&windows.FILE_ATTRIBUTE_DIRECTORY == 0 || flags&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return errors.New("原生账号目录必须是本机受管文件夹")
	}
	stored, err := windows.GetNamedSecurityInfo(home, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return err
	}
	control, _, err := stored.Control()
	if err != nil {
		return err
	}
	// Windows may add auto-inheritance flags to the DACL header; the ACEs
	// must still match exactly and the DACL must remain protected.
	_, actual, found := strings.Cut(stored.String(), "(")
	_, expected, _ := strings.Cut(profileACL.String(), "(")
	if !found || actual != expected || control&windows.SE_DACL_PROTECTED == 0 {
		return errors.New("原生账号目录缺少私有访问权限")
	}
	return nil
}
