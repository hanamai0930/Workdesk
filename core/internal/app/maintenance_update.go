package app

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"workdesk/core/internal/instance"
	"workdesk/core/internal/storage"
)

type maintenanceUpdateStatus struct {
	Operation string `json:"operation_id"`
	Build     string `json:"build_id"`
	Digest    string `json:"digest"`
	PlanHash  string `json:"plan_sha256,omitempty"`
	State     string `json:"state"`
	Message   string `json:"message"`
	Process   string `json:"process_instance"`
}

type maintenanceUpdateJob struct {
	Action         string                  `json:"action"`
	Request        maintenanceRequest      `json:"request"`
	Profile        *instance.Profile       `json:"profile"`
	Implementation string                  `json:"implementation"`
	Status         maintenanceUpdateStatus `json:"status"`
}

func (a *App) updateReceiptPath(id, op string) string {
	return filepath.Join(a.Profile.UserRoot, "runtime", "maintenance-updates", id, op, "result.json")
}
func (a *App) maintenanceUpdateStatus(s *storage.Session, id string) (maintenanceUpdateStatus, error) {
	var status maintenanceUpdateStatus
	if !uuidPattern.MatchString(id) {
		return status, errors.New("维护请求编号无效")
	}
	ok, err := budgetRow(s, "maintenance_update/1/"+id, &status)
	if err != nil {
		return status, err
	}
	if !ok {
		status.State = "NONE"
		return status, nil
	}
	if !uuidPattern.MatchString(status.Operation) {
		return status, errors.New("更新回执编号无效")
	}
	path := a.updateReceiptPath(id, status.Operation)
	content, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		if status.Process != a.Process {
			status.State = "FAILED"
			status.Message = "维护助手启动回执缺失，请重新构建候选。"
		}
		return status, nil
	}
	if err != nil {
		return status, err
	}
	var result struct {
		Operation string `json:"operation_id"`
		State     string `json:"state"`
		Message   string `json:"message"`
		PlanHash  string `json:"plan_sha256"`
	}
	if err = json.Unmarshal(content, &result); err != nil || result.Operation != status.Operation {
		return status, errors.New("更新助手回执与原操作不一致")
	}
	if (result.State == "BUILDING" || result.State == "INSTALLING" || result.State == "ROLLING_BACK") &&
		instance.LockAvailable(filepath.Join(filepath.Dir(path), "worker.lock")) {
		// A worker can publish its final receipt between our first read and its exit.
		last, readErr := os.ReadFile(path)
		if readErr != nil || json.Unmarshal(last, &result) != nil || result.Operation != status.Operation {
			return status, errors.New("维护助手已退出，结果回执待核对")
		}
		if result.State == "BUILDING" || result.State == "INSTALLING" || result.State == "ROLLING_BACK" {
			result.State = "FAILED"
			result.Message = "维护助手中断。请核对候选的切换记录，使用离线恢复入口后再试。"
		}
	}
	status.State, status.Message = result.State, result.Message
	if result.PlanHash != "" {
		status.PlanHash = result.PlanHash
	}
	return status, nil
}
func (a *App) maintenanceUpdateView(id string) (any, error) {
	s, err := a.DB.OpenSession(false)
	if err != nil {
		return nil, err
	}
	defer s.Rollback()
	return a.maintenanceUpdateStatus(s, id)
}

func (a *App) queueMaintenanceUpdate(s *storage.Session, op, kind string, p map[string]any, access int) (*maintenanceUpdateJob, error) {
	if access != memoryUIAccess {
		return nil, errors.New("请在维护中心操作当前实例的程序更新")
	}
	if busy, err := a.officialUpdateInProgress(s); err != nil || busy {
		if err != nil {
			return nil, err
		}
		return nil, errors.New("官方更新操作正在运行，请稍后再维护程序")
	}
	id := str(p["request_id"])
	if !uuidPattern.MatchString(id) {
		return nil, errors.New("请选择已核对的维护请求")
	}
	var row maintenanceRequest
	ok, err := budgetRow(s, "maintenance_request/1/"+id, &row)
	if err != nil {
		return nil, err
	}
	if !ok || row.ID != id || row.Digest == "" || row.Digest != str(p["digest"]) {
		return nil, errors.New("补丁版本已变化，请刷新维护请求")
	}
	sum := sha256.Sum256([]byte(row.Patch))
	if hex.EncodeToString(sum[:]) != row.Digest {
		return nil, errors.New("候选补丁摘要不一致")
	}
	status, err := a.maintenanceUpdateStatus(s, id)
	if err != nil {
		return nil, err
	}
	if kind == "maintenance.install" || kind == "maintenance.rollback" {
		if !uuidPattern.MatchString(status.Build) || str(p["build_id"]) != status.Build {
			return nil, errors.New("候选版本已经变化，请重新检查安装条件")
		}
	}
	switch kind {
	case "maintenance.build":
		if row.State != "APPLIED" || (status.State != "NONE" && status.State != "FAILED" && status.State != "ROLLED_BACK" && status.State != "READY") {
			return nil, errors.New("请先应用已审阅的补丁并等待原维护操作结束")
		}
		status.Build, status.State, status.PlanHash = op, "BUILDING", ""
	case "maintenance.install":
		if row.State != "APPLIED" || p["confirmed"] != true || status.State != "READY" || status.Digest != row.Digest || len(status.PlanHash) != 64 {
			return nil, errors.New("请先完成候选构建，确认安装这个版本")
		}
		status.State = "INSTALLING"
	case "maintenance.rollback":
		if p["confirmed"] != true || status.State != "INSTALLED" || status.Digest != row.Digest || len(status.PlanHash) != 64 {
			return nil, errors.New("请选择本次安装的版本并确认恢复")
		}
		status.State = "ROLLING_BACK"
	}
	status.Operation, status.Process, status.Digest, status.Message = op, a.Process, row.Digest, ""
	if e := putBudgetRow(s, "maintenance_update/1/"+id, status); e != nil {
		return nil, e
	}
	return &maintenanceUpdateJob{Action: strings.TrimPrefix(kind, "maintenance."), Request: row, Profile: a.Profile, Implementation: a.Implementation, Status: status}, nil
}

func (a *App) launchMaintenanceUpdate(j *maintenanceUpdateJob) {
	out := a.updateReceiptPath(j.Request.ID, j.Status.Operation)
	fail := func(message string) {
		_ = os.MkdirAll(filepath.Dir(out), 0700)
		raw, _ := json.Marshal(map[string]string{"operation_id": j.Status.Operation, "state": "FAILED", "message": message})
		if os.WriteFile(out+".tmp", raw, 0600) == nil {
			_ = os.Rename(out+".tmp", out)
		}
	}
	helper := filepath.Join(a.Profile.ProgramRoot, "src", "researchos", "workdesk", "maintenance_update.py")
	cmd := exec.Command(a.Profile.PythonExecutable, "-I", "-B", "-X", "utf8", helper)
	quietCommand(cmd)
	cmd.Dir = a.Profile.ProgramRoot
	raw, err := json.Marshal(j)
	if err != nil {
		fail("无法传递候选版本")
		return
	}
	cmd.Stdin = bytes.NewReader(raw)
	if err = cmd.Start(); err != nil {
		fail("无法启动本机维护助手：" + err.Error())
		return
	}
	go func() {
		if err := cmd.Wait(); err != nil {
			fail("维护助手异常退出。请检查候选目录中的切换记录和离线恢复工具。")
		}
	}()
}

func (a *App) localMaintenanceSource() (string, error) {
	raw, e := os.ReadFile(filepath.Join(a.Profile.UserRoot, "config", "maintenance-source.json"))
	if errors.Is(e, os.ErrNotExist) {
		return "", nil
	}
	if e != nil {
		return "", e
	}
	var v struct {
		Revision string `json:"implementation_revision"`
		Root     string `json:"root"`
		Commit   string `json:"commit"`
	}
	if e = json.Unmarshal(raw, &v); e != nil {
		return "", e
	}
	if v.Revision != a.Implementation {
		return "", nil
	}
	root, e := instance.ResolvePath(v.Root)
	if e != nil || !instance.Within(root, filepath.Join(a.Profile.UserRoot, "runtime", "maintenance-updates")) {
		return "", errors.New("当前修复版本的源码位置无效")
	}
	ref, e := maintenanceGit(root, "", "rev-parse", "HEAD^{commit}")
	if e != nil || strings.TrimSpace(ref) != v.Commit {
		return "", errors.New("修复源码版本与已安装版本不一致")
	}
	return root, nil
}
