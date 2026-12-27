package components

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"runtime"
	"slices"
	"strings"
	"testing"
)

func TestOfficialTargetsUsePublishedPlatformPackages(t *testing.T) {
	m := New(t.TempDir())
	p, _ := partner("claude")
	os := map[string]string{"windows": "win32", "darwin": "darwin", "linux": "linux"}[runtime.GOOS]
	native := p.Package + "-" + os + "-" + map[string]string{"amd64": "x64", "arm64": "arm64"}[runtime.GOARCH]
	calls := 0
	m.Client = &http.Client{Transport: transportFunc(func(r *http.Request) (*http.Response, error) {
		calls++
		if r.Method != "GET" || r.URL.Host != "registry.npmjs.org" || r.Header.Get("Accept") != "application/vnd.npm.install-v1+json" {
			t.Fatal(r.URL)
		}
		name := strings.TrimPrefix(r.URL.Path, "/")
		if name != native && name != p.Package {
			t.Fatal(name)
		}
		values := map[string]any{}
		for _, v := range []string{"0.9.0", "1.0.0", "1.0.1", "1.0.2", "1.1.0-beta.1", "1.1.0", "1.1.2", "1.2.0", "1.2.1", "1.3.0-rc.2"} {
			if name == native && v == "1.0.2" {
				continue
			}
			url := "https://registry.npmjs.org/" + name + "/-/package-" + v + ".tgz"
			if v == "1.1.2" {
				url = "https://registry.npmjs.org/another/-/package.tgz"
			}
			digest := "sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
			if v == "1.1.0" {
				digest = "unusable"
			}
			values[v] = map[string]any{"name": name, "version": v, "optionalDependencies": map[string]string{native: v}, "dist": map[string]string{"tarball": url, "integrity": digest}}
		}
		raw, _ := json.Marshal(map[string]any{"name": name, "versions": values})
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(string(raw)))}, nil
	})}
	versions, err := m.OfficialTargets(context.Background(), p.ID, "1.0.0", "1.2.0")
	if err != nil || !slices.Equal(versions, []string{"1.2.0", "1.0.1"}) || calls != 2 {
		t.Fatal(err, versions, calls)
	}
	versions, err = m.OfficialTargets(context.Background(), p.ID, "1.2.0", "1.3.0-rc.2")
	if err != nil || !slices.Equal(versions, []string{"1.3.0-rc.2", "1.2.1"}) || calls != 4 {
		t.Fatal(err, versions, calls)
	}
	if _, e := m.OfficialTargets(context.Background(), p.ID, "1.0.0", "latest"); e == nil || calls != 4 {
		t.Fatal("accepted an unbound target")
	}
}

func TestOfficialTargetsRequireKimiManifest(t *testing.T) {
	m := New(t.TempDir())
	host := map[string]string{"windows": "win32", "darwin": "darwin", "linux": "linux"}[runtime.GOOS]
	host += "-" + map[string]string{"amd64": "x64", "arm64": "arm64"}[runtime.GOARCH]
	filename := "kimi.exe"
	m.Client = &http.Client{Transport: transportFunc(func(r *http.Request) (*http.Response, error) {
		if r.URL.String() != "https://code.kimi.com/kimi-code/binaries/2.0.0/manifest.json" {
			t.Fatal(r.URL)
		}
		raw, _ := json.Marshal(map[string]any{"version": "2.0.0", "platforms": map[string]any{host: map[string]string{"filename": filename, "checksum": strings.Repeat("a", 64)}}})
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(string(raw)))}, nil
	})}
	versions, err := m.OfficialTargets(context.Background(), "kimi", "1.2.0", "2.0.0")
	if err != nil || !slices.Equal(versions, []string{"2.0.0"}) {
		t.Fatal(versions, err)
	}
	filename = "../kimi.exe"
	if _, err = m.OfficialTargets(context.Background(), "kimi", "1.2.0", "2.0.0"); err == nil {
		t.Fatal("accepted invalid manifest")
	}
}
