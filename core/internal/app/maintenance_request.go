package app

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"time"
	"workdesk/core/internal/instance"
	"workdesk/core/internal/storage"
)

type maintenanceRequest struct {
	ID        string `json:"id"`
	Request   string `json:"request"`
	Base      string `json:"base"`
	Draft     string `json:"draft"`
	Candidate string `json:"candidate"`
	State     string `json:"state"`
	Digest    string `json:"digest"`
	Patch     string `json:"patch"`
	Files     string `json:"files"`
}

func maintenanceGit(root, input string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "git", append([]string{"-c", "core.hooksPath=NUL", "-c", "diff.external=", "-c", "core.quotepath=false", "-C", root}, args...)...)
	cmd.Stdin = strings.NewReader(input)
	var out, stderr strings.Builder
	cmd.Stdout = &out
	cmd.Stderr = &stderr
	if e := cmd.Run(); e != nil {
		return "", fmt.Errorf("Git 操作失败: %.800s (%w)", strings.TrimSpace(stderr.String()), e)
	}
	return out.String(), nil
}
func (a *App) maintenanceCommand(s *storage.Session, id, kind string, p map[string]any) (map[string]any, error) {

	root := a.Profile.ProgramRoot
	parent := filepath.Join(a.Profile.UserRoot, "maintenance-candidates")
	var row maintenanceRequest
	if kind == "maintenance.prepare" {
		request := strings.TrimSpace(str(p["request"]))
		if request == "" || len([]rune(request)) > 4000 {
			return nil, errors.New("请填写明确的维护要求（最多 4000 字）")
		}
		if a.Profile.Channel == "release" {
			projectID := str(p["source_project_id"])
			projects, e := s.Execute("SELECT root FROM projects WHERE id=?", []any{projectID})
			if e != nil || len(projects.Rows) != 1 {
				return nil, errors.New("请选择已登记的对应 Workdesk 源码项目")
			}
			root, e = instance.ResolvePath(str(projects.Rows[0][0]))
			if e != nil {
				return nil, e
			}
			for _, protected := range append(append([]string{}, a.Profile.ProtectedRoots...), a.Profile.ProgramRoot, a.Profile.UserRoot) {
				if instance.SamePath(root, protected) || instance.Within(root, protected) || instance.Within(protected, root) {
					return nil, errors.New("请选择独立源码副本，避开受保护的程序和资料位置")
				}
			}
			top, e := maintenanceGit(root, "", "rev-parse", "--show-toplevel")
			if e != nil || !strings.EqualFold(filepath.Clean(filepath.FromSlash(strings.TrimSpace(top))), filepath.Clean(root)) {
				return nil, errors.New("登记位置须为所选源码仓库的根目录")
			}
			var marker struct {
				Source string `json:"maintenance_source_sha256"`
				Public string `json:"maintenance_public_sha256"`
			}
			data, e := os.ReadFile(filepath.Join(a.Profile.ProgramRoot, "release.json"))
			if e != nil || json.Unmarshal(data, &marker) != nil || marker.Source == "" {
				return nil, errors.New("此安装版本缺少对应的源码指纹")
			}
			if _, e = maintenanceGit(root, "", "diff", "--quiet", "HEAD", "--", "core", "src/researchos", "contracts", "workdesk-ui/frontend", "workdesk-ui/static"); e != nil {
				return nil, errors.New("所选源码有未提交变更")
			}
			extra, e := maintenanceGit(root, "", "ls-files", "--others", "--exclude-standard", "--", "core", "src/researchos", "contracts", "workdesk-ui/frontend", "workdesk-ui/static")
			if e != nil || extra != "" {
				return nil, errors.New("所选源码有未登记文件")
			}
			digest, e := maintenanceSourceHash(root)
			if e != nil || (digest != marker.Source && digest != marker.Public) {
				return nil, errors.New("所选源码与此安装版的来源指纹不符")
			}
		}
		base, e := maintenanceGit(root, "", "rev-parse", "HEAD^{commit}")
		if e != nil {
			return nil, e
		}
		row = maintenanceRequest{ID: id, Request: request, Base: strings.TrimSpace(base), State: "DRAFT", Draft: filepath.Join(parent, id, "edit"), Candidate: filepath.Join(parent, id, "candidate")}
		if e = os.MkdirAll(filepath.Dir(row.Draft), 0700); e != nil {
			return nil, e
		}
		for _, dest := range []string{row.Draft, row.Candidate} {
			if _, err := os.Lstat(dest); err == nil {
				head, e := maintenanceGit(dest, "", "rev-parse", "HEAD")
				status, e2 := maintenanceGit(dest, "", "status", "--porcelain")
				if e != nil || e2 != nil || strings.TrimSpace(head) != row.Base || status != "" {
					return nil, errors.New("原候选已经存在，请核对其状态")
				}
				continue
			}
			if _, e = maintenanceGit(root, "", "worktree", "add", "--detach", dest, row.Base); e != nil {
				return nil, e
			}
		}
	} else {
		key := str(p["request_id"])
		if !uuidPattern.MatchString(key) {
			return nil, errors.New("维护请求无效")
		}
		ok, e := budgetRow(s, "maintenance_request/1/"+key, &row)
		if e != nil || !ok {
			return nil, errors.New("找不到原维护请求")
		}
		check := []string{"apply", "--check", "--whitespace=error", "-"}
		switch kind {
		case "maintenance.review":
			if row.State == "APPLIED" {
				return nil, errors.New("已有应用的候选，请先撤回或建立新请求")
			}
			untracked, e := maintenanceGit(row.Draft, "", "ls-files", "--others", "--exclude-standard")
			if e != nil {
				return nil, e
			}
			if untracked != "" {
				return nil, errors.New("请在维护副本暂存需要交付的新文件，再核对差异")
			}
			args := []string{"diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color"}
			size, e := maintenanceGit(row.Draft, "", "diff", "--shortstat", row.Base)
			if e != nil {
				return nil, e
			}
			stat, e := maintenanceGit(row.Draft, "", "diff", "--numstat", "--no-renames", row.Base)
			if e != nil {
				return nil, e
			}
			for _, l := range strings.Split(strings.TrimSpace(stat), "\n") {
				if strings.HasPrefix(l, "-\t") {
					return nil, errors.New("维护补丁支持文本源文件；二进制交付请走分发流程")
				}
			}
			patch, e := maintenanceGit(row.Draft, "", append(args, row.Base, "--")...)
			if e != nil {
				return nil, e
			}
			if patch == "" || len(patch) > 512*1024 {
				return nil, errors.New("需要 1 B–512 KiB 的文本差异")
			}
			if _, e = maintenanceGit(row.Candidate, patch, check...); e != nil {
				return nil, e
			}
			row.Patch = patch
			row.Files = strings.TrimSpace(size) + "\n" + stat
			row.Digest = fmt.Sprintf("%x", sha256.Sum256([]byte(patch)))
			row.State = "REVIEWED"
		case "maintenance.apply", "maintenance.undo":
			if row.Digest == "" || str(p["digest"]) != row.Digest {
				return nil, errors.New("请选择已核对的补丁摘要")
			}
			action := []string{"apply", "--whitespace=error"}
			if kind == "maintenance.undo" {
				if row.State != "APPLIED" {
					return nil, errors.New("此候选没有已应用的补丁")
				}
				action = append(action, "--reverse")
			} else if row.State != "REVIEWED" && row.State != "REVERTED" {
				return nil, errors.New("请先检查差异")
			}
			if _, e = maintenanceGit(row.Candidate, row.Patch, append(action, "--check", "-")...); e != nil {
				return nil, e
			}
			if _, e = maintenanceGit(row.Candidate, row.Patch, append(action, "-")...); e != nil {
				return nil, e
			}
			if kind == "maintenance.undo" {
				row.State = "REVERTED"
			} else {
				row.State = "APPLIED"
			}
		default:
			return nil, errors.New("未知的维护操作")
		}
	}
	if e := putBudgetRow(s, "maintenance_request/1/"+row.ID, row); e != nil {
		return nil, e
	}
	return map[string]any{"request_id": row.ID, "base": row.Base, "draft": row.Draft, "candidate": row.Candidate, "state": row.State, "digest": row.Digest}, nil
}
func (a *App) maintenanceView(id string) (any, error) {
	if !uuidPattern.MatchString(id) {
		return nil, errors.New("维护请求无效")
	}
	s, e := a.DB.OpenSession(false)
	if e != nil {
		return nil, e
	}
	defer s.Rollback()
	var row maintenanceRequest
	ok, e := budgetRow(s, "maintenance_request/1/"+id, &row)
	if e != nil {
		return nil, e
	}
	if !ok {
		return nil, errors.New("找不到维护请求")
	}
	return row, nil
}

func maintenanceSourceHash(root string) (string, error) {
	suffix := map[string]bool{".go": true, ".mod": true, ".sum": true, ".py": true, ".json": true, ".ts": true, ".tsx": true, ".css": true, ".js": true}
	names := []string{}
	for _, part := range []string{"core", "src/researchos", "contracts", "workdesk-ui/frontend", "workdesk-ui/static"} {
		err := filepath.WalkDir(filepath.Join(root, part), func(p string, d fs.DirEntry, e error) error {
			if e != nil {
				return e
			}
			if d.IsDir() {
				if d.Name() == "__pycache__" {
					return filepath.SkipDir
				}
				return nil
			}
			if !d.Type().IsRegular() || !suffix[filepath.Ext(p)] || strings.HasSuffix(p, "_test.go") {
				return nil
			}
			rel, e := filepath.Rel(root, p)
			if e != nil {
				return e
			}
			names = append(names, filepath.ToSlash(rel))
			return nil
		})
		if err != nil {
			return "", err
		}
	}
	sort.Strings(names)
	h := sha256.New()
	for _, name := range names {
		data, e := os.ReadFile(filepath.Join(root, filepath.FromSlash(name)))
		if e != nil {
			return "", e
		}
		sum := sha256.Sum256(bytes.ReplaceAll(data, []byte("\r\n"), []byte("\n")))
		h.Write([]byte(name))
		h.Write([]byte{0})
		h.Write(sum[:])
	}
	return fmt.Sprintf("%x", h.Sum(nil)), nil
}
