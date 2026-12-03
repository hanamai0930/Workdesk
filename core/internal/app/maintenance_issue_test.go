package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os/exec"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"workdesk/core/internal/storage"
)

func issueFixture(t *testing.T) (*App, string, map[string]any) {
	t.Helper()
	a := toolFixture(t)
	id := ID()
	a.Source = "123456789abcdef0123456789abcdef012345678"
	row := maintenanceRequest{ID: id, Request: "计费报错 EACCES private.user@example.invalid", Draft: "private-home", Resolution: "unresolved",
		State: "REVIEWED", Turn: 2, Answer: "内部客户项目发生 HTTP 429，来自 C:\\private\\foo"}
	if err := a.write(func(s *storage.Session) error { return putBudgetRow(s, "maintenance_request/1/"+id, row) }); err != nil {
		t.Fatal(err)
	}
	preview, err := a.maintenanceIssueView(id)
	if err != nil || preview.State != "READY" || !strings.Contains(preview.Body, "用量统计") ||
		!strings.Contains(preview.Body, "123456789abc") || strings.Contains(preview.Body, "private") ||
		strings.Contains(preview.Body, id) || strings.Contains(preview.Body, "客户项目") {
		t.Fatal(preview, err)
	}
	for _, field := range []string{"复现步骤", "实际结果", "预期结果", "EACCES", "HTTP 429", "已检查候选改动", "2 轮"} {
		if !strings.Contains(preview.Body, field) {
			t.Fatal("missing public diagnostic", field)
		}
	}
	payload := map[string]any{"request_id": id, "title": preview.Title, "body": preview.Body, "confirm_public": true}
	return a, id, payload
}

func TestMaintenanceIssueConcurrentAndUnknownNoResend(t *testing.T) {
	a, id, p := issueFixture(t)
	var wg sync.WaitGroup
	started := make(chan maintenanceIssue, 4)
	for range 4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			row, start, err := a.reserveMaintenanceIssue(p)
			if err != nil || row.State != "SENDING" {
				t.Errorf("reserve: %+v %v", row, err)
			}
			if start {
				started <- row
			}
		}()
	}
	wg.Wait()
	close(started)
	if len(started) != 1 {
		t.Fatalf("outbound requests admitted: %d", len(started))
	}
	issue := <-started
	priorProcess := a.Process
	a.Process = ID()
	unknown, start, err := a.reserveMaintenanceIssue(p)
	if err != nil || start || unknown.State != "UNKNOWN" || !strings.Contains(unknown.URL, issueMarker(id)) {
		t.Fatal(unknown, start, err)
	}
	a.Process = priorProcess
	if err := a.finishMaintenanceIssue(id, issue, issueOutcome{}); err != nil {
		t.Fatal(err)
	}
	p["body"] = "different"
	if row, start, err := a.reserveMaintenanceIssue(p); start || err != nil || row.State != "UNKNOWN" || row.Body != issue.Body {
		t.Fatal(row, start, err)
	}
}

func TestMaintenanceIssueUnresolvedAndActualPreview(t *testing.T) {
	a, id, p := issueFixture(t)
	p["confirm_public"] = false
	if _, start, err := a.reserveMaintenanceIssue(p); err == nil || start {
		t.Fatal("accepted unconfirmed submission")
	}
	p["confirm_public"] = true
	prior := p["body"]
	p["body"] = "missing public marker"
	if _, start, err := a.reserveMaintenanceIssue(p); err == nil || start {
		t.Fatal("accepted body without tracking marker")
	}
	p["body"] = strings.Replace(prior.(string), "（填写使用的入口与操作，可用示例数据）", "打开示例任务，再点用量。", 1)
	p["title"] = "合计显示错误"
	row, start, err := a.reserveMaintenanceIssue(p)
	if err != nil || !start {
		t.Fatal(err)
	}
	if err = a.finishMaintenanceIssue(id, row, issueOutcome{number: 31}); err != nil {
		t.Fatal(err)
	}
	receipt, _, err := a.reserveMaintenanceIssue(p)
	if err != nil || receipt.URL != issueBaseURL+"/31" || receipt.State != "SUBMITTED" || receipt.Title != p["title"] || receipt.Body != p["body"] {
		t.Fatal(receipt, err)
	}
	p["request_id"] = ID()
	if err := a.write(func(s *storage.Session) error {
		return putBudgetRow(s, "maintenance_request/1/"+str(p["request_id"]), maintenanceRequest{ID: str(p["request_id"]), Resolution: "resolved"})
	}); err != nil {
		t.Fatal(err)
	}
	if _, start, err := a.reserveMaintenanceIssue(p); err == nil || start {
		t.Fatal("offered public submission for resolved repair")
	}
}

type issueLookupTransport func(*http.Request) (*http.Response, error)

func (f issueLookupTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestMaintenanceIssueReconcileUsesPublicMarkerOnly(t *testing.T) {
	a, id, p := issueFixture(t)
	issue, _, err := a.reserveMaintenanceIssue(p)
	if err != nil {
		t.Fatal(err)
	}
	if err = a.finishMaintenanceIssue(id, issue, issueOutcome{}); err != nil {
		t.Fatal(err)
	}
	marker := issueMarker(id)
	if hasIssueMarker("another:"+marker+"99", marker) || hasIssueMarker("prefix-"+marker, marker) {
		t.Fatal("matched a different feedback identifier")
	}
	client := &http.Client{Transport: issueLookupTransport(func(r *http.Request) (*http.Response, error) {
		if r.Method != http.MethodGet || r.URL.Host != "api.github.com" || r.URL.Path != "/search/issues" || r.Header.Get("Authorization") != "" ||
			r.URL.Query().Get("q") != "repo:"+issueRepository+" is:issue in:body \""+marker+"\"" {
			return nil, errors.New("unexpected query")
		}
		payload, _ := json.Marshal(map[string]any{"total_count": 1, "items": []any{map[string]any{"number": 47, "body": marker, "repository_url": "https://api.github.com/repos/" + issueRepository}}})
		return &http.Response{StatusCode: 200, Body: io.NopCloser(bytes.NewReader(payload)), Header: make(http.Header)}, nil
	})}
	check := func(ctx context.Context, key string) (int, error) { return findMaintenanceIssue(ctx, client, key) }
	row, err := a.checkMaintenanceIssue(id, check)
	if err != nil || row.State != "SENDING" {
		t.Fatal(row, err)
	}
	for deadline := time.Now().Add(3 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		row, err = a.maintenanceIssueView(id)
		if err != nil {
			t.Fatal(err)
		}
		if row.State == "SUBMITTED" {
			if row.URL != issueBaseURL+"/47" || row.Body != p["body"] {
				t.Fatal(row)
			}
			return
		}
	}
	t.Fatal("no reconciled receipt", row)
}

func TestMaintenanceIssueUIAndPersonalAccountFallback(t *testing.T) {
	a, id, p := issueFixture(t)
	a.UIOrigin, a.UIToken = "http://127.0.0.1:18791", Token(24)
	// This test exercises only the no-CLI branch; no network operation runs.
	t.Setenv("PATH", t.TempDir())
	t.Setenv("GH_CONFIG_DIR", "private-maintainer")
	t.Setenv("GH_TOKEN", "private-maintainer")
	if strings.Contains(strings.Join(issueCLIEnvironment(), "\n"), "private-maintainer") {
		t.Fatal("inherited sync credentials")
	}
	preview := httptest.NewRequest(http.MethodGet, a.UIOrigin+"/s/"+a.UIToken+"/api/v2/maintenance-issue?id="+id, nil)
	view := httptest.NewRecorder()
	a.UIHandler(view, preview)
	var draft maintenanceIssue
	if view.Code != 200 || json.Unmarshal(view.Body.Bytes(), &draft) != nil || draft.State != "READY" || draft.Title == "" {
		t.Fatal("missing UI preview", view.Code, view.Body.String())
	}
	raw, _ := json.Marshal(p)
	request := httptest.NewRequest(http.MethodPost, a.UIOrigin+"/api/v2/maintenance-issue", bytes.NewReader(raw))
	request.Header.Set("Authorization", "Bearer "+a.Control)
	request.Header.Set("Origin", a.UIOrigin)
	request.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	a.BindPort("18791").ServeHTTP(w, request)
	if w.Code != 403 {
		t.Fatal("non-UI submission", w.Code, w.Body.String())
	}
	request = httptest.NewRequest(http.MethodPost, a.UIOrigin+"/s/"+a.UIToken+"/api/v2/maintenance-issue", bytes.NewReader(raw))
	request.Header.Set("Origin", a.UIOrigin)
	request.Header.Set("Content-Type", "application/json")
	w = httptest.NewRecorder()
	a.UIHandler(w, request)
	if w.Code != 200 {
		t.Fatal(w.Code, w.Body.String())
	}
	for deadline := time.Now().Add(3 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		row, err := a.maintenanceIssueView(id)
		if err != nil {
			t.Fatal(err)
		}
		if row.State == "WEB" {
			u, err := url.Parse(row.WebURL)
			if err != nil || u.Host != "github.com" || u.Path != "/"+issueRepository+"/issues/new" || u.Query().Get("body") != p["body"] ||
				u.Query().Get("title") != p["title"] {
				t.Fatal(row.WebURL, err)
			}
			return
		}
	}
	t.Fatal("browser fallback was not recorded")
}

func TestMaintenanceIssuePersonalCLIRequest(t *testing.T) {
	issue := maintenanceIssue{Title: "测试显示问题", Body: "换行\n文字 & 引号 \""}
	for _, tc := range []struct {
		name      string
		output    string
		sendError error
		want      issueOutcome
	}{
		{"received", "48\n", nil, issueOutcome{number: 48}},
		{"invalid receipt", "invalid", nil, issueOutcome{}},
		{"unknown", "", errors.New("connection closed"), issueOutcome{}},
		{"explicit rejection", "", &exec.ExitError{Stderr: []byte("gh: Forbidden (HTTP 403)")}, issueOutcome{web: true}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			result := submitIssueCLI(issue, func(body io.Reader, args ...string) ([]byte, error) {
				calls++
				if calls == 1 {
					if body != nil || !slices.Equal(args, []string{"auth", "status", "--hostname", "github.com", "--active"}) {
						t.Fatal("unexpected auth arguments", args)
					}
					return nil, nil
				}
				if !slices.Equal(args, []string{"api", "--hostname", "github.com", "--method", "POST", "repos/hanamai0930/Workdesk/issues", "--input", "-", "--jq", ".number"}) {
					t.Fatal("unexpected submission arguments", args)
				}
				var payload map[string]string
				if err := json.NewDecoder(body).Decode(&payload); err != nil || len(payload) != 2 || payload["body"] != issue.Body || payload["title"] != issue.Title {
					t.Fatal(payload, err)
				}
				return []byte(tc.output), tc.sendError
			})
			if calls != 2 || result != tc.want {
				t.Fatal(calls, result)
			}
		})
	}
}
