package components

import (
	"context"
	"fmt"
	"io"
	"net/http"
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
					if !strings.HasSuffix(r.URL.Path, "/stable") && !strings.HasSuffix(r.URL.Path, "/latest") {
						t.Fatal(r.URL)
					}
				case "glm":
					body = `{"tag_name":"v2.12.0"}`
				default:
					body = fmt.Sprintf(`{"name":%q,"version":"2.12.0","dist":{"tarball":"https://registry.npmjs.org/x.tgz","integrity":"sha512-test"}}`, p.Package)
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
	proof, err := readACPReply(strings.NewReader("{\"jsonrpc\":\"2.0\",\"method\":\"notify\"}\n" + `{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true,"mcpCapabilities":{"http":true},"sessionCapabilities":{"fork":{},"delete":false}}}}`))
	if err != nil || proof.Protocol != 1 || !proof.LoadSession || !proof.HTTP || len(proof.SessionExtensions) != 1 || proof.SessionExtensions[0] != "session/fork" {
		t.Fatal(proof, err)
	}
	if _, err = readACPReply(strings.NewReader(`{"jsonrpc":"2.0","id":99,"result":{"protocolVersion":1}}`)); err == nil {
		t.Fatal("accepted mismatched reply")
	}
}
