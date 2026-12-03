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
		}
	}
	return matching, nil
}
