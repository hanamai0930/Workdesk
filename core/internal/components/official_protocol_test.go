package components

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"testing"
)

func TestOfficialAgentFixtureHandshake(t *testing.T) {
	if os.Getenv("WORKDESK_FIXTURE_INIT") != "only" {
		return
	}
	if os.Getenv("WORKDESK_FIXTURE_CREDENTIAL") != "" {
		os.Exit(3)
	}
	line, err := bufio.NewReader(os.Stdin).ReadString('\n')
	var msg struct {
		Method string `json:"method"`
		ID     int    `json:"id"`
	}
	if err != nil || json.Unmarshal([]byte(line), &msg) != nil || msg.Method != "initialize" || msg.ID != 1 {
		os.Exit(4)
	}
	fmt.Println(`{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true,"mcpCapabilities":{"http":true}}}}`)
	io.Copy(io.Discard, os.Stdin)
	os.Exit(0)
}
func TestOfficialAgentOwnedHandshake(t *testing.T) {
	home := t.TempDir()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("WORKDESK_FIXTURE_CREDENTIAL", "host-only")
	env := environment(home, map[string]string{"WORKDESK_FIXTURE_INIT": "only"})
	err = initializeProtocol(context.Background(), []string{exe, "-test.run=^TestOfficialAgentFixtureHandshake$"}, home, env,
		`{"method":"initialize","id":1}`, func(r io.Reader) error {
			receipt, e := readACPReply(r)
			if e == nil && (!receipt.HTTP || !receipt.LoadSession) {
				t.Errorf("incomplete declaration %+v", receipt)
			}
			return e
		})
	if err != nil {
		t.Fatal(err)
	}
}
func TestOfficialAgentExportedContract(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "protocol.json")
	body := func(kind, doc string) []byte {
		return []byte(fmt.Sprintf(`{"description":%q,"enum":["thread/start","thread/resume","turn/start","mcpServerStatus/list"],"type":%q}`, doc, kind))
	}
	write := func(raw []byte) string {
		if err := os.WriteFile(path, raw, 0600); err != nil {
			t.Fatal(err)
		}
		content, err := exportedSchemas(dir)
		if err != nil {
			t.Fatal(err)
		}
		return content["protocol.json"]
	}
	prior := write(body("string", "before"))
	if next := write(body("string", "updated description")); next != prior {
		t.Fatal("documentation invalidated wire schema")
	}
	if next := write(body("object", "updated description")); next == prior {
		t.Fatal("wire change passed")
	}
}

func TestCodexSessionCompatibility(t *testing.T) {
	old, next := map[string]string{}, map[string]string{}
	for _, key := range codexSessionFiles {
		old[key] = "{}"
		next[key] = "{}"
	}
	key := "v2/ThreadResumeParams.json"
	old["v2/FeedbackUploadParams.json"] = "before"
	next["v2/FeedbackUploadParams.json"] = "after"
	old[key] = `{"properties":{"threadId":{"type":"string"}},"required":["threadId"]}`
	next[key] = `{"properties":{"threadId":{"type":"string"},"extra":{"type":"boolean"}},"required":["threadId"]}`
	if !compatibleCodexSession(old, next) {
		t.Fatal("optional field blocked activation")
	}
	for _, bad := range []string{"", `{"properties":{"threadId":{"type":"integer"}},"required":["threadId"]}`,
		`{"properties":{"threadId":{"type":"string"},"extra":{"type":"boolean"}},"required":["threadId","extra"]}`,
		`{"properties":{},"required":["threadId"]}`,
		`{"properties":{"threadId":{"type":"string","enum":["x"]}},"required":["threadId"]}`} {
		next[key] = bad
		if compatibleCodexSession(old, next) {
			t.Errorf("unsafe change accepted: %s", bad)
		}
	}
}
