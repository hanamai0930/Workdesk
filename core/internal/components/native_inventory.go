package components

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
)

// PackagedCapabilities reports declarations in the managed release receipt.
// It never opens account configuration or runs code from an installed plugin.
func (m *Manager) PackagedCapabilities(id string) (map[string]any, error) {
	release, err := m.Get(id)
	if err != nil {
		return nil, err
	}
	if release.State != "AVAILABLE" {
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
	skills, mcp := map[string]bool{}, map[string]bool{}
	for _, f := range entries {
		dir, name := path.Split(f.Path)
		if name == "SKILL.md" {
			if strings.Contains(dir, "/examples/") || strings.Contains(dir, "/node_modules/.cache/") || strings.Contains(dir, "/design-resources/") {
				continue
			}
			skills[path.Base(dir)] = true
		}
		if name == ".mcp.json" {
			mcp[path.Base(dir)] = true
		}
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
