package components

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"
)

func readClaudeInitialize(r io.Reader) error {
	lines := bufio.NewScanner(io.LimitReader(r, 2<<20))
	lines.Buffer(make([]byte, 4096), 512<<10)
	for lines.Scan() {
		var msg struct {
			Type     string `json:"type"`
			Response struct {
				ID      string `json:"request_id"`
				Subtype string `json:"subtype"`
			} `json:"response"`
		}
		if json.Unmarshal(lines.Bytes(), &msg) == nil && msg.Type == "control_response" && msg.Response.ID == "workdesk-initialize" && msg.Response.Subtype == "success" {
			return nil
		}
	}
	return errors.New("Claude Code 未确认 stream-json initialize")
}

func (m *Manager) claudeContract(ctx context.Context, r Release) error {
	home, err := os.MkdirTemp(filepath.Join(m.Root, ".staging"), "claude-protocol-")
	if err != nil {
		return err
	}
	defer m.safeRemoveStage(home)
	cfg := filepath.Join(home, ".claude")
	if err = os.Mkdir(cfg, 0700); err != nil {
		return err
	}
	env := environment(home, map[string]string{"CLAUDE_CONFIG_DIR": cfg, "DISABLE_AUTOUPDATER": "1", "DISABLE_TELEMETRY": "1"})
	probe, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	args := func(tail ...string) []string { return append(append([]string{}, r.Entry...), tail...) }
	root, err := run(probe, args("--help"), home, env)
	if err != nil {
		return err
	}
	for _, flag := range []string{"--resume", "--session-id", "--mcp-config", "--permission-mode", "--permission-prompts", "--allow-dangerously-skip-permissions", "--effort"} {
		if !strings.Contains(root, flag) {
			return errors.New("Claude Code 缺少工作台使用的命令选项 " + flag)
		}
	}
	transports, err := run(probe, args("mcp", "add", "--help"), home, env)
	if err != nil {
		return err
	}
	for _, value := range []string{"--transport", "http", "stdio"} {
		if !strings.Contains(transports, value) {
			return errors.New("Claude Code 未声明已接入的 MCP 传输方式")
		}
	}
	argv := args("--print", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--permission-prompt-tool", "stdio", "--permission-prompts", "host")
	return initializeProtocol(probe, argv, home, env, `{"type":"control_request","request_id":"workdesk-initialize","request":{"subtype":"initialize"}}`, readClaudeInitialize)
}
