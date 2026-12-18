package app

import (
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"workdesk/core/internal/instance"
)

func TestUIAssetHeadersAndEntryBoundary(t *testing.T) {
	a := &App{Profile: &instance.Profile{DataRoot: t.TempDir(), Channel: "development"},
		UIOrigin: "http://127.0.0.1:12180", UIToken: "fixture", Implementation: "build"}
	root := filepath.Join(a.Profile.DataRoot, "implementations", a.Implementation, "workdesk-ui")
	for name, body := range map[string]string{
		"dist/index.html":       "<html><head></head></html>",
		"dist/assets/main.js":   strings.Repeat("let a;", 1000),
		"dist/assets/style.css": "body {}",
		"static/private.json":   "{}",
	} {
		path := filepath.Join(root, name)
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	for route, mime := range map[string]string{
		"":                 "text/html; charset=utf-8",
		"assets/main.js":   "text/javascript; charset=utf-8",
		"assets/style.css": "text/css; charset=utf-8",
	} {
		w := httptest.NewRecorder()
		a.UIHandler(w, httptest.NewRequest("GET", a.UIOrigin+"/s/fixture/"+route, nil))
		if w.Code != 200 || w.Header().Get("Content-Type") != mime ||
			w.Header().Get("Content-Length") != strconv.Itoa(w.Body.Len()) ||
			w.Header().Get("Cache-Control") != "no-store" || w.Header().Get("X-Content-Type-Options") != "nosniff" {
			t.Fatalf("%q: status=%d headers=%v", route, w.Code, w.Header())
		}
		if route == "" && !strings.Contains(w.Body.String(), `data-workdesk-channel="development"`) {
			t.Fatal("missing profile marker")
		}
	}
	for route, code := range map[string]int{
		"/s/other/assets/main.js":      403,
		"/s/fixture/private.json":      404,
		"/s/fixture/assets/../main.js": 404,
	} {
		w := httptest.NewRecorder()
		a.UIHandler(w, httptest.NewRequest("GET", a.UIOrigin+route, nil))
		if w.Code != code {
			t.Fatalf("%s: status=%d", route, w.Code)
		}
	}
}
