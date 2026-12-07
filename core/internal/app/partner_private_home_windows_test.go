//go:build windows

package app

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/windows"
)

func TestMigratedPartnerHomeIsPrivate(t *testing.T) {
	home := filepath.Join(t.TempDir(), "provider", "account")
	if err := preparePrivateNativeHome(home); err != nil {
		t.Fatal(err)
	}
	if err := preparePrivateNativeHome(home); err != nil {
		t.Fatalf("existing private profile rejected: %v", err)
	}
	child := filepath.Join(home, "fixture")
	if err := os.WriteFile(child, []byte("not a credential"), 0600); err != nil {
		t.Fatal(err)
	}
	acl, err := windows.GetNamedSecurityInfo(child, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		t.Fatal(err)
	}
	for _, group := range []string{";;;BU)", ";;;AU)", ";;;WD)"} {
		if strings.Contains(acl.String(), group) {
			t.Fatalf("native profile child inherited a broad access group: %s", group)
		}
	}
}
