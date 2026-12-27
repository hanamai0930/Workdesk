package components

import (
	"context"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

const antigravityManifestURL = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/windows_amd64.json"
const antigravityBinaryBase = "https://storage.googleapis.com/antigravity-public/antigravity-cli/"
const grokUnifiedBase = "https://storage.googleapis.com/grok-build-public-artifacts/cli/unified/"

type antigravityManifest struct {
	Version string `json:"version"`
	URL     string `json:"url"`
	SHA512  string `json:"sha512"`
}

// Preserve access to the exact migration release after Google's manifest advances.
var antigravityMigrationRelease = antigravityManifest{
	Version: "1.5.25",
	URL:     antigravityBinaryBase + "1.5.25-4542227695927296/windows-x64/cli_windows_x64.exe",
	SHA512:  "e1fed5a7e87a1235822a3714f898481bffa0597be98fa72bc6b1fce7e31930daf1b0d47c1d6ba949202d8853862551b3c9ab382d7c935a7af0e1d0bbc646f2e5",
}

var antigravityWindowsObject = regexp.MustCompile(`^[0-9]+/windows-x64/cli_windows_x64\.exe$`)

func majorAtLeast(version, major string) bool {
	parts := versionParts(version)
	return parts != nil && compareNumber(parts[1], major) >= 0
}

func (m *Manager) antigravityRelease(ctx context.Context) (antigravityManifest, error) {
	raw, err := m.get(ctx, antigravityManifestURL, 32<<10)
	if err != nil {
		return antigravityManifest{}, err
	}
	var manifest antigravityManifest
	if err = json.Unmarshal(raw, &manifest); err != nil {
		return antigravityManifest{}, err
	}
	return manifest, nil
}

func (manifest antigravityManifest) verifiedHash() ([]byte, error) {
	object, validURL := strings.CutPrefix(manifest.URL, antigravityBinaryBase+manifest.Version+"-")
	hash, err := hex.DecodeString(manifest.SHA512)
	if !majorAtLeast(manifest.Version, "1") || !validURL || !antigravityWindowsObject.MatchString(object) || err != nil || len(hash) != 64 {
		return nil, errors.New("Antigravity 官方 Windows 清单的版本、发布件或 SHA-512 无效")
	}
	return hash, nil
}

func (m *Manager) prepareAntigravity(ctx context.Context, version, program string, r *Release) error {
	manifest := antigravityMigrationRelease
	if version != manifest.Version {
		var err error
		manifest, err = m.antigravityRelease(ctx)
		if err != nil {
			return err
		}
	}
	if version != "" && version != "latest" && version != manifest.Version {
		return errors.New("Antigravity 官方 Windows 清单未列出所选版本")
	}
	hash, err := manifest.verifiedHash()
	if err != nil {
		return err
	}
	archive, proof, err := m.download(ctx, manifest.URL, "", "sha512-"+base64.StdEncoding.EncodeToString(hash))
	if err != nil {
		return err
	}
	proof.Verification = "PUBLISHED_SHA512"
	target := filepath.Join(program, "agy.exe")
	if err = copyFile(archive, target, 0755); err != nil {
		return err
	}
	r.Version = manifest.Version
	r.Source = antigravityManifestURL
	r.Sources = append(r.Sources, proof)
	r.Entry = []string{target}
	return nil
}

func (m *Manager) unifiedGrokVersion(ctx context.Context) (string, string, error) {
	source := grokUnifiedBase + "latest-windows"
	raw, err := m.get(ctx, source, 4096)
	if err != nil {
		return "", source, err
	}
	version := strings.TrimSpace(string(raw))
	if !majorAtLeast(version, "2") {
		return "", source, errors.New("Grok Build Windows 官方新版指针无效")
	}
	return version, source, nil
}

func (m *Manager) unifiedGrokBinary(ctx context.Context, version string) (string, string, error) {
	url := grokUnifiedBase + "agent-host-" + version + "-windows-x86_64.exe"
	raw, err := m.get(ctx, url+".sha256", 4096)
	if err != nil {
		return "", "", err
	}
	fields := strings.Fields(string(raw))
	if len(fields) == 0 || !digestPattern.MatchString(fields[0]) {
		return "", "", errors.New("Grok Build Windows 官方 SHA-256 无效")
	}
	return url, fields[0], nil
}

func (m *Manager) prepareUnifiedGrok(ctx context.Context, version, program string, r *Release) error {
	url, hash, err := m.unifiedGrokBinary(ctx, version)
	if err != nil {
		return err
	}
	archive, proof, err := m.download(ctx, url, hash, "")
	if err != nil {
		return err
	}
	target := filepath.Join(program, "grok.exe")
	if err = copyFile(archive, target, 0755); err != nil {
		return err
	}
	if err = verifyGrokWindowsSigner(ctx, target); err != nil {
		return err
	}
	proof.Verification = "PUBLISHED_SHA256_AND_TIMESTAMPED_X_CORP_AUTHENTICODE"
	r.Version = version
	r.Source = "https://x.ai/cli/unified/install.ps1"
	r.Sources = append(r.Sources, proof)
	r.Entry = []string{target}
	return nil
}

func verifyGrokWindowsSigner(ctx context.Context, target string) error {
	const check = `
$signature = Get-AuthenticodeSignature -LiteralPath $env:WORKDESK_GROK_SIGNATURE_TARGET
$subject = ($signature.SignerCertificate.Subject -split ',\s*' | ForEach-Object { $_ -replace '^S=', 'ST=' } | Sort-Object) -join ', '
$expected = ('C=US, ST=Texas, L=Bastrop, O=X Corp., CN=X Corp.' -split ', ' | Sort-Object) -join ', '
if ($signature.Status -ne 'Valid' -or -not $signature.TimeStamperCertificate -or $subject -cne $expected) {
    Write-Output ('Authenticode: ' + $signature.Status)
    exit 1
}
`
	program := filepath.Join(os.Getenv("SystemRoot"), "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
	if !filepath.IsAbs(program) {
		return errors.New("未找到用于 Grok Build 签名检查的系统 PowerShell")
	}
	dir := filepath.Dir(filepath.Dir(target))
	output, err := run(ctx, []string{program, "-NoProfile", "-NonInteractive", "-Command", check}, dir,
		environment(dir, map[string]string{"WORKDESK_GROK_SIGNATURE_TARGET": target}))
	if err != nil {
		return fmt.Errorf("Grok Build 官方签名检查失败：%s: %w", strings.TrimSpace(output), err)
	}
	return nil
}
