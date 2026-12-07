package components

import (
	"context"
	"crypto/sha512"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestOfficialAgentPublisherVersions(t *testing.T) {
	m := New(t.TempDir())
	for _, p := range Catalog() {
		t.Run(p.ID, func(t *testing.T) {
			m.Client = &http.Client{Transport: transportFunc(func(r *http.Request) (*http.Response, error) {
				body := "2.12.0"
				switch p.ID {
				case "grok", "kimi":
					if p.ID == "grok" && platform() == "windows-amd64" {
						if r.URL.String() != grokUnifiedBase+"latest-windows" {
							t.Fatal(r.URL)
						}
					} else if !strings.HasSuffix(r.URL.Path, "/stable") && !strings.HasSuffix(r.URL.Path, "/latest") {
						t.Fatal(r.URL)
					}
				case "glm":
					body = `{"tag_name":"v2.12.0"}`
				default:
					if p.ID == "gemini" && platform() == "windows-amd64" {
						if r.URL.String() != antigravityManifestURL {
							t.Fatal(r.URL)
						}
						body = `{"version":"2.12.0"}`
					} else {
						body = fmt.Sprintf(`{"name":%q,"version":"2.12.0","dist":{"tarball":"https://registry.npmjs.org/x.tgz","integrity":"sha512-test"}}`, p.Package)
					}
				}
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body)), Header: http.Header{}}, nil
			})}
			v, src, err := m.OfficialVersion(context.Background(), p.ID)
			if err != nil || v != "2.12.0" || !allowedURL(src) {
				t.Fatal(v, src, err)
			}
		})
	}
	for _, pair := range [][2]string{{"1.9.99", "1.10.0"}, {"1.2.3-rc.9", "1.2.3-rc.11"}, {"1.2.3-rc.11", "1.2.3"}} {
		if n, ok := CompareVersions(pair[0], pair[1]); !ok || n >= 0 {
			t.Fatal(pair, n, ok)
		}
	}
	if _, ok := CompareVersions("1.0.1-rc.01", "1.0.1"); ok {
		t.Fatal("invalid version accepted")
	}
	if _, err := m.ProbeACP(context.Background(), Release{ComponentID: "codex"}); err != nil {
		t.Fatal(err)
	}
}

func TestOfficialAgentACPDeclaration(t *testing.T) {
	proof, err := readACPReply(strings.NewReader("{\"jsonrpc\":\"2.0\",\"method\":\"notify\"}\n" + `{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true,"mcpCapabilities":{"http":true},"sessionCapabilities":{"fork":{},"delete":false}},"authMethods":[{"id":"oauth-personal","name":"Google"}]}}`))
	if err != nil || proof.Protocol != 1 || !proof.LoadSession || !proof.HTTP || len(proof.SessionExtensions) != 1 || proof.SessionExtensions[0] != "session/fork" || len(proof.AuthMethodIDs) != 1 || proof.AuthMethodIDs[0] != "oauth-personal" {
		t.Fatal(proof, err)
	}
	if _, err = readACPReply(strings.NewReader(`{"jsonrpc":"2.0","id":99,"result":{"protocolVersion":1}}`)); err == nil {
		t.Fatal("accepted mismatched reply")
	}
}

func TestAntigravityUsesPublisherDigest(t *testing.T) {
	const payload = "Antigravity test fixture"
	const binary = antigravityBinaryBase + "1.5.26-111/windows-x64/cli_windows_x64.exe"
	m := New(filepath.Join(t.TempDir(), "components"))
	for _, supplied := range []string{"modified fixture", payload} {
		m.Client = &http.Client{Transport: transportFunc(func(req *http.Request) (*http.Response, error) {
			var body string
			switch req.URL.String() {
			case antigravityManifestURL:
				body = fmt.Sprintf(`{"version":"1.5.26","url":%q,"sha512":"%x"}`, binary, sha512.Sum512([]byte(payload)))
			case binary:
				body = supplied
			default:
				t.Fatal(req.URL)
			}
			return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body))}, nil
		})}
		program := t.TempDir()
		var release Release
		err := m.prepareAntigravity(context.Background(), "1.5.26", program, &release)
		if supplied != payload {
			if err == nil || len(release.Entry) != 0 {
				t.Fatal("published SHA-512 did not reject modified content")
			}
			continue
		}
		if err != nil || release.Version != "1.5.26" || len(release.Entry) != 1 || release.Sources[0].Verification != "PUBLISHED_SHA512" {
			t.Fatal(release, err)
		}
		installed, err := os.ReadFile(filepath.Join(program, "agy.exe"))
		if err != nil || string(installed) != payload {
			t.Fatal(string(installed), err)
		}
	}
}
