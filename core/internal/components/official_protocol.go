package components

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"workdesk/core/internal/processowner"
)

// ACPProbe is a bounded declaration receipt. The probe can only initialize a
// native endpoint. It cannot authenticate, open a session or send a prompt.
type ACPProbe struct {
	Protocol          int      `json:"protocol"`
	LoadSession       bool     `json:"load_session"`
	HTTP              bool     `json:"http"`
	AgentVersion      string   `json:"agent_version,omitempty"`
	SessionExtensions []string `json:"session_extensions,omitempty"`
	AuthMethodIDs     []string `json:"auth_method_ids,omitempty"`
}

func acpEntry(verified Release) []string {
	switch verified.ComponentID {
	case "qwen":
		return []string{"--acp"}
	case "grok":
		if strings.HasPrefix(verified.Version, "2.") {
			return []string{"--no-auto-update", "acp"}
		}
		return []string{"agent", "--no-leader", "stdio"}
	case "gemini":
		if len(verified.Entry) > 0 && antigravityEntry(verified.Entry[0]) {
			return []string{"acp", "--disable-telemetry", "--process-per-session"}
		}
		return []string{"--experimental-acp"}
	case "kimi":
		return []string{"acp"}
	}
	return nil
}

func antigravityEntry(executable string) bool {
	name := filepath.Base(executable)
	return strings.EqualFold(name, "agy.exe") || strings.EqualFold(name, "agy")
}

func readACPReply(r io.Reader) (ACPProbe, error) {
	lines := bufio.NewScanner(io.LimitReader(r, 2<<20))
	lines.Buffer(make([]byte, 4096), 512<<10)
	for lines.Scan() {
		var row struct {
			ID     int    `json:"id"`
			RPC    string `json:"jsonrpc"`
			Result *struct {
				Protocol     int `json:"protocolVersion"`
				Capabilities struct {
					LoadSession bool `json:"loadSession"`
					MCP         struct {
						HTTP bool `json:"http"`
					} `json:"mcpCapabilities"`
					Sessions map[string]json.RawMessage `json:"sessionCapabilities"`
				} `json:"agentCapabilities"`
				Agent struct {
					Version string `json:"version"`
				} `json:"agentInfo"`
				AuthMethods []struct {
					ID string `json:"id"`
				} `json:"authMethods"`
			} `json:"result"`
		}
		if json.Unmarshal(lines.Bytes(), &row) != nil || row.ID != 1 || row.RPC != "2.0" {
			continue
		}
		if row.Result == nil {
			return ACPProbe{}, errors.New("官方程序未接受 ACP initialize")
		}
		v := row.Result
		proof := ACPProbe{Protocol: v.Protocol, LoadSession: v.Capabilities.LoadSession, HTTP: v.Capabilities.MCP.HTTP}
		if versionParts(v.Agent.Version) != nil {
			proof.AgentVersion = v.Agent.Version
		}
		for _, method := range v.AuthMethods {
			if method.ID != "" && len(method.ID) <= 80 && len(proof.AuthMethodIDs) < 32 {
				proof.AuthMethodIDs = append(proof.AuthMethodIDs, method.ID)
			}
		}
		for _, name := range []string{"fork", "list", "delete"} {
			if value := v.Capabilities.Sessions[name]; len(value) > 0 && (value[0] == '{' || string(value) == "true") {
				proof.SessionExtensions = append(proof.SessionExtensions, "session/"+name)
			}
		}
		return proof, nil
	}
	return ACPProbe{}, errors.New("没有收到有效的 ACP initialize 声明")
}

func (m *Manager) ProbeACP(ctx context.Context, verified Release) (*ACPProbe, error) {
	flags := acpEntry(verified)
	if flags == nil {
		return nil, nil
	}
	if len(verified.Entry) == 0 || !filepath.IsAbs(verified.Entry[0]) {
		return nil, errors.New("缺少准确官方入口")
	}
	if e := m.validate(verified); e != nil {
		return nil, e
	}
	home, e := os.MkdirTemp(filepath.Join(m.Root, ".staging"), "acp-probe-")
	if e != nil {
		return nil, e
	}
	defer m.safeRemoveStage(home)
	for _, dir := range []string{".gemini", ".qwen", ".grok", ".kimi-code", "AppData/Local", "AppData/Roaming"} {
		if e = os.MkdirAll(filepath.Join(home, dir), 0700); e != nil {
			return nil, e
		}
	}
	argv := append(append([]string{}, verified.Entry...), flags...)
	options := map[string]string{"GROK_HOME": filepath.Join(home, ".grok"), "KIMI_CODE_HOME": filepath.Join(home, ".kimi-code"), "GEMINI_CLI_HOME": home, "DISABLE_AUTOUPDATER": "1", "DISABLE_TELEMETRY": "1"}
	if verified.ComponentID == "gemini" && antigravityEntry(verified.Entry[0]) {
		geminiDir := filepath.Join(home, ".gemini")
		argv = append(argv, "--gemini-dir", geminiDir, "--app-data-dir", "antigravity-cli")
		options["GEMINI_HOME"] = geminiDir
		options["AGY_CLI_FORCE_FILE_TOKEN_STORAGE"] = "1"
		options["AGY_CLI_DISABLE_AUTO_UPDATE"] = "true"
	}
	var proof ACPProbe
	e = initializeProtocol(ctx, argv, home, environment(home, options), `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientInfo":{"name":"workdesk","version":"2.0"},"clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false}}}`, func(output io.Reader) error {
		var err error
		proof, err = readACPReply(output)
		return err
	})
	if e != nil {
		return nil, e
	}
	return &proof, nil
}

func initializeProtocol(ctx context.Context, argv []string, home string, env []string, request string, receive func(io.Reader) error) error {
	probeCtx, cancel := context.WithTimeout(ctx, 40*time.Second)
	defer cancel()
	cmd := exec.CommandContext(probeCtx, argv[0], argv[1:]...)
	cmd.Dir = home
	cmd.Env = env
	input, e := cmd.StdinPipe()
	if e != nil {
		return e
	}
	output, e := cmd.StdoutPipe()
	if e != nil {
		input.Close()
		return e
	}
	cmd.Stderr = io.Discard
	owned, e := processowner.Start(cmd)
	if e != nil {
		input.Close()
		output.Close()
		return e
	}
	defer owned.Close()
	_, sendErr := fmt.Fprintln(input, request)
	if sendErr == nil {
		e = receive(output)
	} else {
		e = sendErr
	}
	input.Close()
	// The handshake has no further work; explicitly end the whole owned tree.
	_ = owned.Terminate()
	_ = owned.Wait()
	if !owned.ExitConfirmed() {
		return errors.New("官方诊断进程退出待核对")
	}
	if err := probeCtx.Err(); err != nil {
		return err
	}
	return e
}
