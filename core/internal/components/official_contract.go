package components

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"time"
)

// Codex exports its own app-server wire schemas without opening a thread. Keep
// the old, exercised protocol whenever a release still exports the same
// declarations. Changes to field types, requirements and enums require review.
func stripSchemaDocumentation(v any) {
	switch node := v.(type) {
	case map[string]any:
		for k, value := range node {
			if _, isText := value.(string); isText && (k == "description" || k == "$comment" || k == "title") {
				delete(node, k)
				continue
			}
			stripSchemaDocumentation(value)
		}
	case []any:
		for _, item := range node {
			stripSchemaDocumentation(item)
		}
	}
}

// The combined protocol also includes unrelated commands, e.g. feedback and
// experimental flags. Negotiate the session, turn and MCP interfaces the
// adapter uses. Each exported definition includes its transitive dependencies.
var codexSessionFiles = []string{
	"v1/InitializeParams.json", "v1/InitializeResponse.json",
	"v2/ThreadStartParams.json", "v2/ThreadStartResponse.json",
	"v2/ThreadResumeParams.json", "v2/ThreadResumeResponse.json",
	"v2/TurnStartParams.json", "v2/TurnStartResponse.json",
	"v2/TurnSteerParams.json", "v2/TurnSteerResponse.json",
	"v2/TurnInterruptParams.json", "v2/TurnInterruptResponse.json",
	"v2/ListMcpServerStatusParams.json", "v2/ListMcpServerStatusResponse.json",
	"v2/ThreadStartedNotification.json", "v2/TurnStartedNotification.json",
	"v2/TurnCompletedNotification.json", "v2/ItemStartedNotification.json",
	"v2/ItemCompletedNotification.json", "v2/AgentMessageDeltaNotification.json",
}

// Compare existing wire fields recursively. Only optional properties and new
// definitions may appear. Keep required lists, types and constraints exact.
// Codex can add error codes; an unknown code still follows the error path.
func compatibleSchema(old, next any, key string, errorInfo bool) bool {
	switch v := old.(type) {
	case map[string]any:
		w, ok := next.(map[string]any)
		if !ok || len(w) != len(v) && key != "properties" && key != "definitions" {
			return false
		}
		for k, value := range v {
			updated, exists := w[k]
			if !exists || !compatibleSchema(value, updated, k, errorInfo || key == "definitions" && k == "CodexErrorInfo") {
				return false
			}
		}
		return true
	case []any:
		w, ok := next.([]any)
		if !ok {
			return false
		}
		if errorInfo && key == "enum" {
			for _, value := range v {
				code, ok := value.(string)
				if !ok || !slices.Contains(w, any(code)) {
					return false
				}
			}
			return true
		}
		if len(w) != len(v) {
			return false
		}
		for i, value := range v {
			if !compatibleSchema(value, w[i], key, errorInfo) {
				return false
			}
		}
		return true
	default:
		return old == next
	}
}

// Two names for an unformatted JSON string are interchangeable only while
// both declarations are present and have no other constraints.
func normalizeCodexPaths(schema any) {
	root, _ := schema.(map[string]any)
	defs, _ := root["definitions"].(map[string]any)
	plain := map[string]any{"type": "string"}
	if !reflect.DeepEqual(defs["AbsolutePathBuf"], plain) || !reflect.DeepEqual(defs["LegacyAppPathString"], plain) {
		return
	}
	image, _ := defs["ImageGenerationInputImage"].(map[string]any)
	properties, _ := image["properties"].(map[string]any)
	path, _ := properties["path"].(map[string]any)
	if path["$ref"] == "#/definitions/LegacyAppPathString" {
		path["$ref"] = "#/definitions/AbsolutePathBuf"
	}
}

func compatibleCodexSession(previous, candidate map[string]string) bool {
	for _, name := range codexSessionFiles {
		old, next := previous[name], candidate[name]
		if old == "" || next == "" {
			return false
		}
		if old == next {
			continue
		}
		var a, b any
		if json.Unmarshal([]byte(old), &a) != nil || json.Unmarshal([]byte(next), &b) != nil {
			return false
		}
		normalizeCodexPaths(a)
		normalizeCodexPaths(b)
		if !compatibleSchema(a, b, "", false) {
			return false
		}
	}
	return true
}

func exportedSchemas(dir string) (map[string]string, error) {
	files := map[string]string{}
	var total int64
	required := map[string]bool{"thread/start": false, "thread/resume": false, "turn/start": false, "mcpServerStatus/list": false}
	err := filepath.WalkDir(dir, func(name string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.Type()&os.ModeSymlink != 0 {
			return errors.New("官方协议导出中出现链接")
		}
		if entry.IsDir() || filepath.Ext(name) != ".json" {
			return nil
		}
		stat, err := entry.Info()
		if err != nil {
			return err
		}
		total += stat.Size()
		if !stat.Mode().IsRegular() || stat.Size() > 32<<20 || total > 128<<20 || len(files) >= 4096 {
			return errors.New("官方协议清单超过核对范围")
		}
		data, err := os.ReadFile(name)
		if err != nil {
			return err
		}
		var value any
		if err = json.Unmarshal(data, &value); err != nil {
			return err
		}
		stripSchemaDocumentation(value)
		canonical, err := json.Marshal(value)
		if err != nil {
			return err
		}
		body := string(canonical)
		for method := range required {
			if strings.Contains(body, `"`+method+`"`) {
				required[method] = true
			}
		}
		rel, err := filepath.Rel(dir, name)
		if err != nil {
			return err
		}
		if slices.Contains(codexSessionFiles, filepath.ToSlash(rel)) {
			files[filepath.ToSlash(rel)] = body
			return nil
		}
		sum := sha256.Sum256(canonical)
		files[filepath.ToSlash(rel)] = hex.EncodeToString(sum[:])
		return nil
	})
	if err != nil {
		return nil, err
	}
	for _, seen := range required {
		if !seen {
			return nil, errors.New("官方协议导出未列出工作台当前使用的会话或 MCP 方法")
		}
	}
	return files, nil
}
func (m *Manager) codexContract(ctx context.Context, r Release) (map[string]string, error) {
	home, err := os.MkdirTemp(filepath.Join(m.Root, ".staging"), "codex-protocol-")
	if err != nil {
		return nil, err
	}
	defer m.safeRemoveStage(home)
	dir := filepath.Join(home, "schema")
	if err = os.Mkdir(dir, 0700); err != nil {
		return nil, err
	}
	cfg := filepath.Join(home, ".codex")
	if err = os.Mkdir(cfg, 0700); err != nil {
		return nil, err
	}
	args := append(append([]string{}, r.Entry...), "app-server", "generate-json-schema", "--out", dir)
	probe, cancel := context.WithTimeout(ctx, 40*time.Second)
	defer cancel()
	if _, err = run(probe, args, home, environment(home, map[string]string{"CODEX_HOME": cfg, "DISABLE_TELEMETRY": "1", "DISABLE_AUTOUPDATER": "1"})); err != nil {
		return nil, err
	}
	return exportedSchemas(dir)
}
func (m *Manager) MatchingHostContracts(ctx context.Context, target Release, ids []string) (map[string]string, error) {
	matching := map[string]string{}
	if target.ComponentID == "claude" && len(ids) > 0 {
		if err := m.claudeContract(ctx, target); err == nil {
			for _, id := range ids {
				matching[id] = "Claude Code stream-json initialize 回执成功，继续会话、权限选项和 HTTP/stdio MCP 声明已核对。"
			}
		}
		return matching, ctx.Err()
	}
	if target.ComponentID != "codex" || len(ids) == 0 {
		return matching, nil
	}
	candidate, err := m.codexContract(ctx, target)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return matching, nil
	}
	for _, id := range ids {
		old, err := m.Verify(ctx, id)
		if err != nil {
			return nil, err
		}
		if old.ComponentID != "codex" {
			return nil, errors.New("前一发布不属于 Codex")
		}
		previous, err := m.codexContract(ctx, old)
		if err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			continue
		}
		same := true
		for k, v := range previous {
			if candidate[k] != v {
				same = false
				break
			}
		}
		if same {
			matching[id] = fmt.Sprintf("Codex app-server generate-json-schema：原版本公开的 %d 个协议文件语义摘要完全相同。", len(previous))
		} else if compatibleCodexSession(previous, candidate) {
			matching[id] = fmt.Sprintf("Codex app-server 已核对 %d 项会话、回合和 MCP 协议，现用字段兼容。", len(codexSessionFiles))
		}
	}
	return matching, nil
}
