package app

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestMaintenanceSourceBundle(t *testing.T) {
	a := toolFixture(t)
	manifest := filepath.Join(a.Profile.ProgramRoot, "release.json")
	write := func(path string, data []byte) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	write(manifest, []byte(`{"product":"Workdesk"}`))
	if root, err := a.bundledMaintenanceSource(); err != nil || root != "" {
		t.Fatal(root, err)
	}

	src := t.TempDir()
	for _, name := range []string{"core/mod.go", "src/researchos/app.py", "contracts/a.json", "workdesk-ui/frontend/app.tsx", "workdesk-ui/static/app.js"} {
		write(filepath.Join(src, name), []byte("source\n"))
	}
	git := func(args ...string) string {
		t.Helper()
		out, err := bundleGit(src, args...)
		if err != nil {
			t.Fatal(err)
		}
		return out
	}
	git("init", "-q", "-b", "workdesk-source")
	git("add", ".")
	git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "snapshot")
	bundle := filepath.Join(a.Profile.ProgramRoot, "runtime", "maintenance-source.bundle")
	if err := os.MkdirAll(filepath.Dir(bundle), 0700); err != nil {
		t.Fatal(err)
	}
	git("bundle", "create", bundle, "HEAD", "refs/heads/workdesk-source")
	payload, err := os.ReadFile(bundle)
	if err != nil {
		t.Fatal(err)
	}
	public, err := maintenanceSourceHash(src)
	if err != nil {
		t.Fatal(err)
	}
	marker := maintenanceBundleMarker{Digest: fmt.Sprintf("%x", sha256.Sum256(payload)), Public: public, Head: git("rev-parse", "HEAD")}
	setMarker := func(m maintenanceBundleMarker) {
		raw, err := json.Marshal(m)
		if err != nil {
			t.Fatal(err)
		}
		write(manifest, raw)
	}
	setMarker(marker)
	write(bundle, []byte("corrupt"))
	if _, err := a.bundledMaintenanceSource(); err == nil {
		t.Fatal("accepted corrupt bundle")
	}
	write(bundle, payload)
	bad := marker
	bad.Public = strings.Repeat("0", 64)
	setMarker(bad)
	if _, err := a.bundledMaintenanceSource(); err == nil {
		t.Fatal("accepted wrong source fingerprint")
	}
	setMarker(marker)
	expected := filepath.Join(a.Profile.UserRoot, "maintenance-sources", marker.Digest)
	for i := 0; i < 2; i++ {
		got, err := a.bundledMaintenanceSource()
		if err != nil || got != expected {
			t.Fatal(got, err)
		}
	}
	if remote, err := bundleGit(expected, "remote"); err != nil || remote != "" {
		t.Fatal(remote, err)
	}
	write(filepath.Join(expected, "core/mod.go"), []byte("modified\n"))
	if _, err := a.bundledMaintenanceSource(); err == nil {
		t.Fatal("used modified cache")
	}
}
