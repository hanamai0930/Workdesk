package components

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"strings"
)

var semanticVersion = regexp.MustCompile(`^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$`)
var numericPart = regexp.MustCompile(`^[0-9]+$`)

func versionParts(v string) []string {
	if len(v) > 128 {
		return nil
	}
	parts := semanticVersion.FindStringSubmatch(v)
	if parts != nil {
		for _, p := range strings.Split(parts[4], ".") {
			if len(p) > 1 && p[0] == '0' && numericPart.MatchString(p) {
				return nil
			}
		}
	}
	return parts
}
func compareNumber(a, b string) int {
	if len(a) < len(b) {
		return -1
	}
	if len(a) > len(b) {
		return 1
	}
	return strings.Compare(a, b)
}

// CompareVersions compares official semantic versions, including the release
// candidates shipped on some publishers' default channel.
func CompareVersions(a, b string) (int, bool) {
	x, y := versionParts(a), versionParts(b)
	if x == nil || y == nil {
		return 0, false
	}
	for i := 1; i <= 3; i++ {
		if n := compareNumber(x[i], y[i]); n != 0 {
			return n, true
		}
	}
	if x[4] == y[4] {
		return 0, true
	}
	if x[4] == "" {
		return 1, true
	}
	if y[4] == "" {
		return -1, true
	}
	ax, by := strings.Split(x[4], "."), strings.Split(y[4], ".")
	for i := 0; i < min(len(ax), len(by)); i++ {
		if ax[i] == by[i] {
			continue
		}
		an, bn := numericPart.MatchString(ax[i]), numericPart.MatchString(by[i])
		if an && bn {
			return compareNumber(ax[i], by[i]), true
		}
		if an {
			return -1, true
		}
		if bn {
			return 1, true
		}
		return strings.Compare(ax[i], by[i]), true
	}
	if len(ax) < len(by) {
		return -1, true
	}
	return 1, true
}

func (m *Manager) OfficialVersion(ctx context.Context, id string) (version, source string, err error) {
	p, ok := partner(id)
	if !ok {
		return "", "", errors.New("未知官方组件")
	}
	switch id {
	case "grok", "kimi":
		if id == "grok" && platform() == "windows-amd64" {
			return m.unifiedGrokVersion(ctx)
		}
		source = "https://code.kimi.com/kimi-code/latest"
		if id == "grok" {
			source = "https://x.ai/cli/stable"
		}
		var b []byte
		b, err = m.get(ctx, source, 4096)
		if err != nil && id == "grok" && ctx.Err() == nil {
			source = "https://storage.googleapis.com/grok-build-public-artifacts/cli/stable"
			b, err = m.get(ctx, source, 4096)
		}
		version = strings.TrimSpace(string(b))
	case "glm":
		source = "https://api.github.com/repos/zai-org/ZCode/releases/latest"
		var raw []byte
		raw, err = m.get(ctx, source, 2<<20)
		if err == nil {
			var tag struct {
				Tag        string `json:"tag_name"`
				Draft      bool   `json:"draft"`
				Prerelease bool   `json:"prerelease"`
			}
			err = json.Unmarshal(raw, &tag)
			version = strings.TrimPrefix(tag.Tag, "v")
			if tag.Draft || tag.Prerelease {
				err = errors.New("官方发布尚未进入稳定通道")
			}
		}
	default:
		if id == "gemini" && platform() == "windows-amd64" {
			source = antigravityManifestURL
			var manifest antigravityManifest
			manifest, err = m.antigravityRelease(ctx)
			version = manifest.Version
		} else {
			source = "https://registry.npmjs.org/" + p.Package + "/latest"
			var meta npmMetadata
			meta, err = m.metadata(ctx, p.Package, "latest")
			version = meta.Version
		}
	}
	if err == nil && versionParts(version) == nil {
		err = errors.New("官方版本指针无效")
	}
	if err != nil {
		return "", source, err
	}
	return version, source, nil
}
