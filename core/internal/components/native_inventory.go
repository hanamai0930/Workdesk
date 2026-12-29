package components

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"unicode/utf8"
)

// PackagedCapabilities reports declarations in the managed release receipt.
// It never opens account configuration or runs code from an installed plugin.
func (m *Manager) PackagedCapabilities(id string) (map[string]any, error) {
	return m.packaged(id, "")
}

// A UI-selected skill is resolved by its name in this release's verified manifest.
// Neither a client-provided path nor a similarly named personal skill is used.
func (m *Manager) PackagedSkill(id, name string) (map[string]any, error) {
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, "/\\:") {
		return nil, errors.New("请选择安装包中的一项技能")
	}
	return m.packaged(id, name)
}

func (m *Manager) packaged(id, selected string) (map[string]any, error) {
	release, err := m.Get(id)
	if err != nil {
		return nil, err
	}
	if release.ID != id || release.State != "AVAILABLE" {
		return nil, errors.New("所选组件版本未就绪")
	}
	if info, e := os.Stat(release.Path); e != nil || !info.IsDir() {
		return nil, errors.New("所选组件目录不存在")
	}
	file := filepath.Join(m.Root, ".records", id+".files.json")
	info, err := os.Stat(file)
	if err != nil || info.Size() > 64<<20 {
		return nil, errors.New("组件文件清单缺失或过大")
	}
	var entries []File
	if err = readJSON(file, &entries); err != nil {
		return nil, err
	}
	canonical, err := json.Marshal(entries)
	if err != nil {
		return nil, err
	}
	digest := sha256.Sum256(canonical)
	if hex.EncodeToString(digest[:]) != release.SHA256 {
		return nil, errors.New("组件清单与所选版本摘要不符")
	}
	var guide File
	skills, mcp := map[string]bool{}, map[string]bool{}
	for _, f := range entries {
		dir, name := path.Split(f.Path)
		if name == "SKILL.md" {
			if strings.Contains(dir, "/examples/") || strings.Contains(dir, "/node_modules/.cache/") || strings.Contains(dir, "/design-resources/") {
				continue
			}
			if selected != "" && path.Base(dir) == selected {
				if guide.Path != "" {
					return nil, errors.New("安装包中有多项同名技能，无法确定说明")
				}
				guide = f
			}
			skills[path.Base(dir)] = true
		}
		if name == ".mcp.json" {
			mcp[path.Base(dir)] = true
		}
	}
	if selected != "" {
		body, err := verifiedSkillText(release.Path, guide)
		if err != nil {
			return nil, err
		}
		return map[string]any{"release_id": id, "name": selected, "body": body}, nil
	}
	names := func(values map[string]bool) []string {
		sorted := make([]string, 0, len(values))
		for key := range values {
			sorted = append(sorted, key)
		}
		slices.Sort(sorted)
		return sorted
	}
	return map[string]any{"release_id": id, "partner_id": release.ComponentID, "version": release.Version, "skills": names(skills), "mcp_manifests": names(mcp)}, nil
}

func verifiedSkillText(root string, entry File) (string, error) {
	const maximum = 256 << 10
	if path.Base(entry.Path) != "SKILL.md" || entry.Bytes < 1 || entry.Bytes > maximum {
		return "", errors.New("该版本没有可读取的技能说明，或说明超过 256 KiB")
	}
	filename, err := child(root, entry.Path)
	if err != nil {
		return "", err
	}
	info, err := os.Lstat(filename)
	if err != nil || !info.Mode().IsRegular() || info.Size() != entry.Bytes {
		return "", errors.New("技能说明已变化，请检查安装项")
	}
	f, err := os.Open(filename)
	if err != nil {
		return "", errors.New("无法打开技能说明")
	}
	defer f.Close()
	raw, err := io.ReadAll(io.LimitReader(f, maximum+1))
	sum := sha256.Sum256(raw)
	if err != nil || int64(len(raw)) != entry.Bytes || hex.EncodeToString(sum[:]) != entry.SHA256 || !utf8.Valid(raw) {
		return "", errors.New("技能说明与安装记录不符，或文件不是 UTF-8 文本")
	}
	return strings.TrimPrefix(string(raw), "\ufeff"), nil
}
