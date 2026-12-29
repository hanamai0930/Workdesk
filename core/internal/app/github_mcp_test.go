package app

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"
)

func TestGithubReadOnly(t *testing.T) {
	for _, input := range []string{`{"action":"write","repository":"one/two"}`, `{"action":"file","repository":"../two","path":"a"}`, `{"action":"file","repository":"one/two","path":"../a"}`, `{"action":"search","query":"abc","token":"test"}`, `{"action":"file","repository":"one/two","path":"C:/local"}`} {
		var args map[string]any
		json.Unmarshal([]byte(input), &args)
		if _, err := githubURL(args); err == nil {
			t.Fatal("accepted invalid request", input)
		}
	}
	args := map[string]any{"action": "file", "repository": "one/two", "path": "docs/中文.md", "ref": "work&x=1"}
	for _, code := range []int{200, 401, 403, 404, 429, 500} {
		client := &http.Client{Transport: issueLookupTransport(func(req *http.Request) (*http.Response, error) {
			if req.URL.Host != "api.github.com" || req.URL.Query().Get("ref") != "work&x=1" || len(req.URL.Query()) != 1 || req.Method != "GET" || req.Header.Get("Authorization") != "" {
				t.Fatal("request scope")
			}
			return &http.Response{StatusCode: code, Body: io.NopCloser(strings.NewReader(`{"path":"docs/中文.md","type":"file","sha":"0123456789012345678901234567890123456789","size":2,"encoding":"base64","content":"b2s="}`))}, nil
		})}
		r := readGithub(context.Background(), client, args)
		if code == 200 && r["text"] != "ok" || code != 200 && r["error"] == nil {
			t.Fatalf("response %d %v", code, r)
		}
	}
}

func TestGithubPublicRead(t *testing.T) {
	if os.Getenv("WORKDESK_TEST_PUBLIC_READ") != "1" {
		t.Skip("explicit network test")
	}
	result := readGithub(context.Background(), &http.Client{Timeout: 14 * time.Second}, map[string]any{"action": "file", "repository": "blader/humanizer", "path": "SKILL.md"})
	if !strings.Contains(str(result["text"]), "name: humanizer") {
		t.Fatal(result["error"])
	}
	t.Log("public file", result["path"], result["sha"], "size", result["size"], "truncated", result["truncated"])
}

func TestGithubReadNextPartPinsVersionAndUTF8(t *testing.T) {
	text := strings.Repeat("a", 24*1024-1) + "青柳"
	sha := strings.Repeat("1", 40)
	client := &http.Client{Transport: issueLookupTransport(func(req *http.Request) (*http.Response, error) {
		if req.URL.RawQuery != "" {
			t.Fatal("local cursor sent to upstream")
		}
		body, _ := json.Marshal(map[string]any{"type": "file", "sha": sha, "encoding": "base64", "path": "file.md",
			"size": len(text), "content": base64.StdEncoding.EncodeToString([]byte(text))})
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(string(body)))}, nil
	})}
	args := map[string]any{"action": "file", "repository": "one/two", "path": "file.md"}
	first := readGithub(context.Background(), client, args)
	if first["truncated"] != true || first["cursor"] == nil || len(str(first["text"])) != 24*1024-1 {
		t.Fatal("unexpected first page")
	}
	args["cursor"] = first["cursor"]
	second := readGithub(context.Background(), client, args)
	if second["cursor"] != nil || str(first["text"])+str(second["text"]) != text {
		t.Fatal("incomplete continuation")
	}
	for _, bad := range []string{strings.Repeat("b", 40) + ":24575", sha + ":24576", sha + ":0", sha + ":9999999"} {
		args["cursor"] = bad
		if result := readGithub(context.Background(), client, args); result["error"] == nil || result["text"] != nil {
			t.Fatal("accepted bad cursor")
		}
	}
}
