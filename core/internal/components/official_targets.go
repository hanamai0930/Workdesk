package components

import (
	"context"
	"encoding/json"
	"errors"
	"runtime"
	"slices"
	"strings"
)

// Only the publisher's default channel can nominate a preview. Platform
// variants and other tags in the same npm registry are not user choices.
func updateCandidate(version, current, latest string) bool {
	parts := versionParts(version)
	if parts == nil || !versionPattern.MatchString(version) || (version != latest && (parts[4] != "" || strings.Contains(version, "+"))) {
		return false
	}
	cmp, ok := CompareVersions(version, current)
	maxCmp, reliable := CompareVersions(version, latest)
	return ok && reliable && cmp > 0 && (maxCmp < 0 || version == latest)
}

// OfficialTargets reads small publisher metadata only, never a component or
// installation script. PrepareSelected reads the exact version again and
// verifies the payload before any connection can change.
func (m *Manager) OfficialTargets(ctx context.Context, id, current, latest string) ([]string, error) {
	p, ok := partner(id)
	if !ok || !updateCandidate(latest, current, latest) {
		return nil, errors.New("官方版本与当前版本无法比较")
	}
	var versions []string
	var err error
	switch {
	case id == "kimi":
		_, _, err = m.kimiBinary(ctx, latest)
	case id == "grok" && platform() == "windows-amd64":
		if !majorAtLeast(latest, "2") {
			return nil, errors.New("当前平台未发布此版 Grok 工作端")
		}
		_, _, err = m.unifiedGrokBinary(ctx, latest)
	case id == "grok":
		// The original CLI publishes only its official stable version.
	case id == "gemini" && platform() == "windows-amd64":
		var release antigravityManifest
		release, err = m.antigravityRelease(ctx)
		if err == nil && release.Version != latest {
			return nil, errors.New("官方版本已变化，请重新检查")
		}
		if err == nil {
			_, err = release.verifiedHash()
		}
	case id == "glm":
		if runtime.GOOS != "windows" {
			return nil, errors.New("当前平台不支持 ZCode")
		}
		versions, err = m.zcodeTargets(ctx, current, latest)
	default:
		versions, err = m.npmTargets(ctx, p, current, latest)
	}
	if err != nil {
		return nil, err
	}
	if versions == nil {
		return []string{latest}, nil
	}
	slices.SortFunc(versions, func(a, b string) int { cmp, _ := CompareVersions(b, a); return cmp })
	if len(versions) == 0 {
		return nil, errors.New("未找到可校验的当前平台官方发布包")
	}
	return slices.Compact(versions), nil
}

func (m *Manager) zcodeTargets(ctx context.Context, current, latest string) ([]string, error) {
	const endpoint = "https://api.github.com/repos/zai-org/ZCode/releases"
	out := []string{}
	var releases []githubRelease
	if raw, err := m.get(ctx, endpoint+"?per_page=30", 8<<20); err == nil && json.Unmarshal(raw, &releases) == nil {
		for _, r := range releases {
			v, ok := strings.CutPrefix(r.Tag, "v")
			if ok && updateCandidate(v, current, latest) {
				if _, _, e := r.windowsBinary(v); e == nil {
					out = append(out, v)
				}
			}
		}
	}
	if !slices.Contains(out, latest) {
		raw, err := m.get(ctx, endpoint+"/tags/v"+latest, 2<<20)
		var r githubRelease
		if err == nil && json.Unmarshal(raw, &r) == nil && r.Tag == "v"+latest {
			if _, _, e := r.windowsBinary(latest); e == nil {
				out = append(out, latest)
			}
		}
	}
	return out, ctx.Err()
}

func (m *Manager) packageIndex(ctx context.Context, pkg string) map[string]npmMetadata {
	raw, err := m.getMetadata(ctx, "https://registry.npmjs.org/"+pkg, 12<<20, "application/vnd.npm.install-v1+json")
	var index struct {
		Name     string
		Versions map[string]npmMetadata
	}
	if err != nil || json.Unmarshal(raw, &index) != nil || index.Name != pkg {
		return nil
	}
	return index.Versions
}

func publishedPackage(meta npmMetadata, name, version string) bool {
	if meta.Name != name || meta.Version != version || !allowedURL(meta.Dist.Tarball) || !strings.HasPrefix(meta.Dist.Tarball, "https://registry.npmjs.org/"+name+"/-/") {
		return false
	}
	_, _, err := integrityHasher(meta.Dist.Integrity)
	return err == nil
}

func (m *Manager) npmTargets(ctx context.Context, p Partner, current, latest string) ([]string, error) {
	index := m.packageIndex(ctx, p.Package)
	if index == nil {
		index = make(map[string]npmMetadata)
	}
	if _, ok := index[latest]; !ok {
		if meta, e := m.metadata(ctx, p.Package, latest); e == nil {
			index[latest] = meta
		}
	}
	out := []string{}
	// A platform companion is indexed once, never one request per old version.
	packages := map[string]map[string]npmMetadata{p.Package: index}
	for v, meta := range index {
		if !updateCandidate(v, current, latest) || !publishedPackage(meta, p.Package, v) {
			continue
		}
		name, native, e := nativePackage(p, meta)
		if e != nil {
			continue
		}
		if p.ID == "claude" && name == p.Package {
			continue
		}
		if p.ID == "codex" || p.ID == "claude" {
			if _, ok := packages[name]; !ok {
				packages[name] = m.packageIndex(ctx, name)
			}
			selected, ok := packages[name][native]
			if !ok && v == latest {
				selected, _ = m.metadata(ctx, name, native)
			}
			if !publishedPackage(selected, name, native) {
				continue
			}
		} else {
			cmd := map[string]string{"qwen": "qwen", "deepseek": "dsh", "gemini": "gemini"}[p.ID]
			var bins map[string]string
			var path string
			if json.Unmarshal(meta.Bin, &bins) == nil {
				path = bins[cmd]
			} else if cmd == p.ID {
				_ = json.Unmarshal(meta.Bin, &path)
			}
			if cmd == "" || path == "" {
				continue
			}
		}
		out = append(out, v)
	}
	return out, ctx.Err()
}
