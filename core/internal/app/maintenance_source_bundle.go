package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"workdesk/core/internal/instance"
)

type maintenanceBundleMarker struct {
	Digest string `json:"maintenance_bundle_sha256"`
	Public string `json:"maintenance_public_sha256"`
	Head   string `json:"maintenance_bundle_head"`
}

func bundleHex(value string, size int) bool {
	_, err := hex.DecodeString(value)
	return err == nil && len(value) == size && strings.ToLower(value) == value
}

func bundlePlainPath(base string, parts ...string) (string, error) {
	path := filepath.Join(append([]string{base}, parts...)...)
	resolved, err := instance.ResolvePath(path)
	if err != nil || !instance.SamePath(path, resolved) {
		return "", errors.New("安装源码或缓存位置包含目录链接")
	}
	return path, nil
}

func bundleGit(root string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	options := []string{"-c", "core.longpaths=true", "-c", "core.hooksPath=" + os.DevNull, "-c", "core.attributesFile=" + os.DevNull, "-c", "init.templateDir=",
		"-c", "protocol.allow=never", "-c", "protocol.file.allow=always", "-C", root}
	cmd := exec.CommandContext(ctx, "git", append(options, args...)...)
	quietCommand(cmd)
	for _, kv := range os.Environ() {
		if !strings.HasPrefix(strings.ToUpper(kv), "GIT_") {
			cmd.Env = append(cmd.Env, kv)
		}
	}
	cmd.Env = append(cmd.Env, "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL="+os.DevNull, "GIT_ATTR_NOSYSTEM=1", "GIT_TERMINAL_PROMPT=0")
	out, err := cmd.Output()
	if err != nil {
		return "", fmt.Errorf("无法读取安装版的 Git 源码副本：%w", err)
	}
	return strings.TrimSpace(string(out)), nil
}

func verifyMaintenanceBundleTree(root string, marker maintenanceBundleMarker) error {
	if _, err := bundlePlainPath(root, ".git"); err != nil {
		return err
	}
	head, err := bundleGit(root, "rev-parse", "HEAD^{commit}")
	if err != nil || head != marker.Head {
		return errors.New("安装源码版本与清单不符")
	}
	state, err := bundleGit(root, "status", "--porcelain=v1", "--untracked-files=all")
	if err != nil || state != "" {
		return errors.New("安装源码副本含未提交的变更")
	}
	digest, err := maintenanceSourceHash(root)
	if err != nil || digest != marker.Public {
		return errors.New("安装源码内容与公开来源指纹不符")
	}
	return nil
}

// Clone only the verified byte stream, even if an installer replaces its bundle during this operation.
func copyMaintenanceBundle(source, target, expected string) error {
	in, err := os.Open(source)
	if err != nil {
		return fmt.Errorf("无法读取安装源码包：%w", err)
	}
	defer in.Close()
	out, err := os.OpenFile(target, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	hash := sha256.New()
	_, err = io.Copy(io.MultiWriter(out, hash), in)
	closeErr := out.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	if hex.EncodeToString(hash.Sum(nil)) != expected {
		return errors.New("安装源码包校验失败")
	}
	return nil
}

// Older release manifests have no bundled source and may still select a registered source project.
func (a *App) bundledMaintenanceSource() (string, error) {
	path, err := bundlePlainPath(a.Profile.ProgramRoot, "release.json")
	if err != nil {
		return "", err
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	var marker maintenanceBundleMarker
	if err = json.Unmarshal(raw, &marker); err != nil {
		return "", err
	}
	if marker.Digest == "" {
		return "", nil
	}
	if !bundleHex(marker.Digest, 64) || !bundleHex(marker.Public, 64) || !bundleHex(marker.Head, 40) {
		return "", errors.New("安装源码清单指纹无效")
	}
	cache, err := bundlePlainPath(a.Profile.UserRoot, "maintenance-sources")
	if err != nil {
		return "", err
	}
	dest, err := bundlePlainPath(cache, marker.Digest)
	if err != nil {
		return "", err
	}
	if _, err := os.Stat(dest); err == nil {
		if err := verifyMaintenanceBundleTree(dest, marker); err != nil {
			return "", err
		}
		return dest, nil
	} else if !os.IsNotExist(err) {
		return "", err
	}
	bundle, err := bundlePlainPath(a.Profile.ProgramRoot, "runtime", "maintenance-source.bundle")
	if err != nil {
		return "", err
	}
	if err = os.MkdirAll(cache, 0700); err != nil {
		return "", err
	}
	stage, err := os.MkdirTemp(cache, ".opening-")
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(stage)
	snapshot := filepath.Join(stage, "public.bundle")
	if err = copyMaintenanceBundle(bundle, snapshot, marker.Digest); err != nil {
		return "", err
	}
	tree := filepath.Join(stage, "source")
	if _, err = bundleGit(stage, "clone", "--quiet", "--branch", "workdesk-source", "--", snapshot, tree); err != nil {
		return "", err
	}
	if _, err = bundleGit(tree, "remote", "remove", "origin"); err != nil {
		return "", err
	}
	if err = verifyMaintenanceBundleTree(tree, marker); err != nil {
		return "", err
	}
	if err = os.Rename(tree, dest); err != nil {
		// A concurrent reader may already have published the identical complete checkout.
		if _, pathErr := bundlePlainPath(cache, marker.Digest); pathErr != nil {
			return "", pathErr
		}
		if checkErr := verifyMaintenanceBundleTree(dest, marker); checkErr != nil {
			return "", err
		}
	}
	return dest, nil
}
