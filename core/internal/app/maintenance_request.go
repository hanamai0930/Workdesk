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
	"regexp"
	"sort"
	"strings"
	"time"
	"workdesk/core/internal/instance"
	"workdesk/core/internal/storage"
)

type maintenancePendingRun struct {
	ID       string          `json:"id"`
	State    string          `json:"state"`
	Requests json.RawMessage `json:"pending_requests"`
}

type maintenanceRequest struct {
	RunAccess      string                 `json:"run_access,omitempty"`
	PendingRun     *maintenancePendingRun `json:"pending_run,omitempty"`
	RequestType    string                 `json:"request_type,omitempty"`
	Acceptance     string                 `json:"acceptance,omitempty"`
	Context        map[string]any         `json:"context,omitempty"`
	Implementation string                 `json:"implementation,omitempty"`
	Resolution     string                 `json:"resolution,omitempty"`
	SourceRoute    string                 `json:"source_route,omitempty"`
	SourceLabel    string                 `json:"source_label,omitempty"`
	Updated        int64                  `json:"updated,omitempty"`
	TaskID         string                 `json:"task_id,omitempty"`
	AttemptID      string                 `json:"attempt_id,omitempty"`
	Turn           int                    `json:"turn,omitempty"`
	Provider       string                 `json:"provider,omitempty"`
	Model          string                 `json:"model,omitempty"`
	Connection     string                 `json:"connection,omitempty"`
	TaskState      string                 `json:"task_state,omitempty"`
	Answer         string                 `json:"answer,omitempty"`
	ID             string                 `json:"id"`
	Request        string                 `json:"request"`
	Base           string                 `json:"base"`
	Draft          string                 `json:"draft"`
	Candidate      string                 `json:"candidate"`
	State          string                 `json:"state"`
	Digest         string                 `json:"digest"`
	Patch          string                 `json:"patch"`
	Files          string                 `json:"files"`
}

func maintenanceGit(root, input string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "git", append([]string{"-c", "core.longpaths=true", "-c", "core.hooksPath=NUL", "-c", "diff.external=", "-c", "core.quotepath=false", "-C", root}, args...)...)
	quietCommand(cmd)
	cmd.Stdin = strings.NewReader(input)
	var out, stderr strings.Builder
	cmd.Stdout = &out
	cmd.Stderr = &stderr
	if e := cmd.Run(); e != nil {
		return "", fmt.Errorf("Git 操作失败: %.800s (%w)", strings.TrimSpace(stderr.String()), e)
	}
	return out.String(), nil
}

var maintenanceRoute = regexp.MustCompile(`^#(?:chat|work|work-items|discussion|collab|control|results|settings|operations|projects|resources|monitor|records)(?:/[a-zA-Z0-9_.%~-]+)*$`)

// The main workspace links only to a group pane or its generic entry.
// Never accept private channels, individual messages, tasks or selections.
func maintenanceWorkspaceRoute(route string) bool {
	if route == "#workspace" {
		return true
	}
	parts := strings.Split(route, "/")
	return len(parts) == 4 && parts[0] == "#workspace" && uuidPattern.MatchString(parts[1]) &&
		parts[2] == "group" && (parts[3] == "chat" || parts[3] == "work")
}

func (a *App) maintenanceCommand(s *storage.Session, id, kind string, p map[string]any) (map[string]any, error) {

	root := a.Profile.ProgramRoot
	parent := filepath.Join(a.Profile.UserRoot, "maintenance-candidates")
	var row maintenanceRequest
	key := str(p["request_id"])
	if key != "" || (kind != "maintenance.report" && kind != "maintenance.propose" && kind != "maintenance.prepare") {
		if !uuidPattern.MatchString(key) {
			return nil, errors.New("维护记录编号无效")
		}
		ok, err := budgetRow(s, "maintenance_request/1/"+key, &row)
		if err != nil || !ok {
			return nil, errors.New("找不到维护记录")
		}
		if row.Resolution == "" {
			row.Resolution = "open"
		}
	}
	if kind == "maintenance.report" || kind == "maintenance.propose" {
		request := strings.TrimSpace(str(p["request"]))
		route, label := str(p["source_route"]), strings.TrimSpace(str(p["source_label"]))
		if request == "" || len([]rune(request)) > 4000 {
			return nil, errors.New("请填写具体需求（最多 4000 字）")
		}
		if key != "" || (route != "" && (len(route) > 512 || strings.Contains(route, "..") || !(maintenanceRoute.MatchString(route) || maintenanceWorkspaceRoute(route)))) || len([]rune(label)) > 160 {
			return nil, errors.New("维护来源无效")
		}
		row = maintenanceRequest{ID: id, Request: request, State: "REPORTED", Resolution: "open", SourceRoute: route, SourceLabel: label}
		if kind == "maintenance.propose" {
			if err := fillUpgradeProposal(&row, p); err != nil {
				return nil, err
			}
		}
	} else if kind == "maintenance.resolve" {
		resolution := str(p["resolution"])
		if resolution != "open" && resolution != "unresolved" && resolution != "resolved" {
			return nil, errors.New("维护结论无效")
		}
		row.Resolution = resolution
	} else if kind == "maintenance.prepare" {
		request := strings.TrimSpace(str(p["request"]))
		if key != "" {
			if row.Resolution != "open" {
				return nil, errors.New("请先重新打开维护记录")
			}
			if row.State != "REPORTED" {
				return map[string]any{"request_id": row.ID, "state": row.State}, nil
			}
			id, request = key, row.Request
		}
		if request == "" || len([]rune(request)) > 4000 {
			return nil, errors.New("请填写明确的维护要求（最多 4000 字）")
		}
		current, e := a.localMaintenanceSource()
		if e != nil {
			return nil, e
		}
		if current == "" && a.Profile.Channel == "release" && str(p["source_project_id"]) == "" {
			current, e = a.bundledMaintenanceSource()
			if e != nil {
				return nil, e
			}
		}
		if current != "" {
			root = current
		} else if a.Profile.Channel == "release" {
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
		row.ID, row.Request, row.Base, row.State, row.Resolution = id, request, strings.TrimSpace(base), "DRAFT", "open"
		row.Implementation = a.Implementation
		row.Draft, row.Candidate = filepath.Join(parent, id, "edit"), filepath.Join(parent, id, "candidate")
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
		if row.Resolution != "open" || row.Draft == "" {
			return nil, errors.New("请打开维护记录并准备源码副本")
		}
		if row.TaskID != "" {
			runs, err := s.Execute("SELECT state FROM tasks WHERE id=?", []any{row.TaskID})
			if err != nil || len(runs.Rows) != 1 || !maintenanceTurnFinished(str(runs.Rows[0][0])) {
				return nil, errors.New("维护伙伴仍在处理或状态待核对")
			}
		}
		status, err := a.maintenanceUpdateStatus(s, row.ID)
		if err != nil {
			return nil, err
		}
		switch status.State {
		case "BUILDING", "INSTALLING", "INSTALLED", "ROLLING_BACK":
			return nil, errors.New("当前版本正在构建、安装或已启用，请先完成更新或恢复上一版")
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
			if _, e := maintenanceGit(row.Candidate, row.Patch, append(action, "--check", "-")...); e != nil {
				return nil, e
			}
			if _, e := maintenanceGit(row.Candidate, row.Patch, append(action, "-")...); e != nil {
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
	row.Updated = time.Now().UnixMilli()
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
	if row.Resolution == "" {
		row.Resolution = "open"
	}
	if row.RequestType == "" {
		row.RequestType = "repair"
	}
	if err := populateMaintenanceTask(s, &row); err != nil {
		return nil, err
	}
	return row, nil
}

func populateMaintenanceTask(s *storage.Session, row *maintenanceRequest) error {
	if row.TaskID != "" {
		result, err := s.Execute(`SELECT t.state,a.id,COALESCE(json_extract(a.result,'$.answer'),json_extract(a.result,'$.errors[0].message'),'')
            FROM tasks t JOIN attempts a ON a.task_id=t.id WHERE t.id=? ORDER BY a.started DESC,a.rowid DESC LIMIT 1`, []any{row.TaskID})
		if err != nil {
			return err
		}
		if len(result.Rows) > 0 {
			row.TaskState = str(result.Rows[0][0])
			row.Answer = str(result.Rows[0][2])
			if row.AttemptID != "" && row.AttemptID == str(result.Rows[0][1]) && !maintenanceTurnFinished(row.TaskState) {
				// Only the exact attempt owned by this maintenance ticket can receive a response.
				runs, e := s.Execute(`SELECT id,json_extract(data,'$.state'),json_extract(data,'$.pending_requests'),json_extract(data,'$.resolved_permission.value')
                   FROM core_partner_objects WHERE kind='run' AND json_extract(data,'$.parent_task_id')=?
                   AND json_extract(data,'$.parent_attempt_id')=? LIMIT 2`, []any{row.TaskID, row.AttemptID})
				if e != nil {
					return e
				}
				if len(runs.Rows) == 1 {
					run := runs.Rows[0]
					row.RunAccess = str(run[3])
					switch state := str(run[1]); state {
					case "WAITING_APPROVAL", "WAITING_INPUT", "WAITING_USER", "RUNNING":
						if pending := str(run[2]); pending != "" && pending != "null" && pending != "[]" {
							row.PendingRun = &maintenancePendingRun{str(run[0]), state, json.RawMessage(pending)}
						}
					}
				}
			}
		}
	}
	return nil
}
func maintenanceTurnFinished(state string) bool {
	switch state {
	case "COMPLETED", "FAILED", "FAILED_NO_SEND", "INTERRUPTED", "STOPPED", "STOPPED_RUNTIME", "CANCELLED":
		return true
	}
	return false
}
func (a *App) maintenanceRequests() (any, error) {
	rows, err := a.query(`SELECT json_extract(value,'$.id') AS id,substr(json_extract(value,'$.request'),1,120) AS request,
        COALESCE(json_extract(value,'$.request_type'),'repair') AS request_type,json_extract(value,'$.state') AS state,COALESCE(json_extract(value,'$.resolution'),'open') AS resolution,
        COALESCE(json_extract(value,'$.updated'),0) AS updated FROM core_meta WHERE key GLOB 'maintenance_request/1/*'
        ORDER BY updated DESC, rowid DESC`)
	return map[string]any{"requests": rows}, err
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
