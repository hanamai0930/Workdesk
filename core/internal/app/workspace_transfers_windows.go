package app

import (
	"os"
	"strconv"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Compare the open handle to the identity and NTFS change time verified by
// the service. A replacement with the same name/length/last-write still fails.
func (file workspaceFile) matchesHandle(f *os.File) bool {
	handle := windows.Handle(f.Fd())
	var id windows.ByHandleFileInformation
	if windows.GetFileInformationByHandle(handle, &id) != nil || id.NumberOfLinks != 1 ||
		id.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 ||
		strconv.FormatUint(uint64(id.FileIndexHigh)<<32|uint64(id.FileIndexLow), 10) != file.Inode {
		return false
	}
	var basic struct {
		Creation, Access, Write, Change int64
		Attributes, Padding             uint32
	}
	if windows.GetFileInformationByHandleEx(handle, windows.FileBasicInfo, (*byte)(unsafe.Pointer(&basic)), uint32(unsafe.Sizeof(basic))) != nil {
		return false
	}
	return (basic.Change-116444736000000000)*100 == file.Changed
}
