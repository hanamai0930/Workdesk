package app

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

func TestHandoffPreviewIsVersionBound(t *testing.T) {
	a := &App{UIToken: Token(24), UIOrigin: "http://127.0.0.1:18700"}
	q := url.Values{"chat_id": {"one"}, "channel": {"group"}, "reply_id": {"two"}, "version": {"v"}, "file": {"网页/index.html"}, "sha256": {"hash"}}
	data := map[string]any{"file": q.Get("file"), "sha256": "wrong"}
	a.addHandoffPage(q, data)
	if data["page_path"] != nil {
		t.Fatal("unexpected URL for mismatched version")
	}
	data["sha256"] = "hash"
	a.addHandoffPage(q, data)
	u := data["page_path"].(string)
	if strings.Contains(u, a.UIToken) || !strings.HasPrefix(u, handoffPrefix) {
		t.Fatal("invalid frame path")
	}
	ticket := strings.Split(strings.TrimPrefix(u, handoffPrefix), "/")[0]
	scope, ok := a.handoffScope(ticket)
	if !ok || scope.Get("version") != "v" || scope.Get("reply_id") != "two" || len(scope) != 4 {
		t.Fatal("lost scope")
	}
	if _, ok := a.handoffScope(ticket + "a"); ok {
		t.Fatal("accepted tampered ticket")
	}
	other := &App{UIToken: Token(24)}
	if _, ok := other.handoffScope(ticket); ok {
		t.Fatal("replayed on a different instance")
	}
	for _, test := range []struct{ path, dest string }{
		{u, "document"}, {u, "script"}, {handoffPrefix + ticket + "/../index.html", "iframe"},
		{handoffPrefix + ticket + "/data.pem", "image"}, {handoffPrefix + "invalid/style.css", "style"},
	} {
		r := httptest.NewRequest(http.MethodGet, a.UIOrigin+test.path, nil)
		r.Header.Set("Sec-Fetch-Dest", test.dest)
		w := httptest.NewRecorder()
		a.UIHandler(w, r)
		if w.Code != http.StatusNotFound {
			t.Fatalf("unexpected %d", w.Code)
		}
	}
}
