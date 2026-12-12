package app

import "testing"

func TestWorkspaceProgressShowsWhatTheCommandActuallyRan(t *testing.T) {
	run := map[string]any{}
	event := func(method, command, status string, exit any) string {
		item := map[string]any{"type": "commandExecution", "command": command, "exitCode": exit, "status": status}
		return workspaceAction(map[string]any{"kind": "native_event", "native": map[string]any{"method": method, "params": map[string]any{"item": item}}})
	}
	command := `"C:\Program Files\PowerShell\pwsh.exe" -Command 'powershell -ExecutionPolicy Bypass -File build.ps1'`
	cases := []struct {
		method, command, status string
		exit                    any
		want                    string
	}{
		{"item/started", command, "inProgress", nil, "开始运行构建脚本"},
		{"item/completed", command, "completed", 0, "构建脚本正常退出"},
		{"item/completed", command, "completed", nil, "命令已结束 · 运行构建脚本"},
		{"item/completed", command, "completed", "unknown", "命令已结束 · 运行构建脚本"},
		{"item/completed", command, "completed", 1, "执行失败 · 运行构建脚本"},
		{"item/completed", command, "declined", nil, "操作已中断"},
		{"item/completed", "Get-Content build.ps1", "completed", 0, "已完成 · 读取项目文件"},
		{"item/completed", "go test ./...", "completed", 0, "测试命令正常退出"},
		{"item/completed", "cmake --build output --parallel", "failed", 2, "执行失败 · 运行构建命令"},
		{"item/completed", "Write-Output 'verify.ps1'", "completed", 0, "已完成 · 运行命令"},
		{"item/completed", "./build.ps1; echo private", "completed", 0, "已完成 · 运行命令"},
		{"item/started", "Get-Content repo.txt | Select-Object -Last 5; ./build.ps1", "inProgress", nil, "开始读取文件等操作"},
		{"item/completed", "rg --files; echo verify.ps1", "completed", 1, "执行失败 · 列出文件等操作"},
		{"item/completed", "Get-ChildItem\n./verify.ps1", "completed", 0, "已完成 · 列出文件等操作"},
		{"item/completed", "./verify.ps1", "completed", 0, "验证脚本正常退出"},
	}
	for i, c := range cases {
		got := event(c.method, c.command, c.status, c.exit)
		if got != c.want {
			t.Fatalf("case %d: got %q, want %q", i, got, c.want)
		}
	}
	retry := map[string]any{"method": "error", "params": map[string]any{"willRetry": true, "error": "private"}}
	if got := workspaceAction(map[string]any{"kind": "native_event", "native": retry}); got != "工作端遇到错误，正在重试" {
		t.Fatal(got)
	}
	recordWorkspaceAction(run, "构建脚本正常退出", 1)
	recordWorkspaceAction(run, "开始运行验证脚本", 2)
	if activityObject(run["workspace_progress"])["label"] != "此前构建脚本正常退出 · 开始运行验证脚本" {
		t.Fatal(run)
	}
	item := map[string]any{"type": "fileChange", "changes": []any{map[string]any{"path": "private_name.cs", "diff": "sensitive"}}}
	if got := workspaceItemAction(item); got != "修改 C# 源码" {
		t.Fatal(got)
	}
	item["changes"] = append(item["changes"].([]any), map[string]any{"path": "private_name.md"})
	if got := workspaceItemAction(item); got != "" {
		t.Fatal(got)
	}
}

func TestWorkspaceProgressKeepsLastVerifiableAction(t *testing.T) {
	a := partnerFixture(t)
	id := ID()
	putPartnerFixture(t, a, "run", map[string]any{"id": id, "mode": "run", "state": "RUNNING", "parent_attempt_id": "attempt"})
	item := map[string]any{"type": "commandExecution", "exitCode": 1, "command": "sensitive command"}
	native := map[string]any{"method": "item/completed", "params": map[string]any{"item": item}}
	for _, event := range []map[string]any{
		{"kind": "native_process_started"},
		{"kind": "native_event", "native": native},
		{"kind": "native_event", "native": map[string]any{"method": "item/reasoning/textDelta", "params": map[string]any{"delta": "private text"}}},
	} {
		if err := a.partnerEvent(id, event); err != nil {
			t.Fatal(err)
		}
	}
	observed := activityObject(readPartnerObject(t, a, "run", id)["workspace_progress"])
	if observed["label"] != "执行失败 · 运行命令" || number(observed["at"]) <= 0 || len(observed) != 2 {
		t.Fatalf("wrong persisted projection: %v", observed)
	}
}

func TestWorkspaceStepsAreBoundedAndPlansCountOnlyReportedStates(t *testing.T) {
	run := map[string]any{}
	for i := 0; i < 8; i++ {
		recordWorkspaceAction(run, string(rune('A'+i)), float64(i))
	}
	recordWorkspaceAction(run, "H", 10)
	steps := run["workspace_steps"].([]any)
	if len(steps) != 6 || activityObject(steps[0])["label"] != "C" || activityObject(steps[5])["at"] != float64(10) {
		t.Fatal(steps)
	}
	plan := []any{map[string]any{"status": "completed", "step": "private"}, map[string]any{"status": "in_progress"}, map[string]any{"status": "pending"}}
	if got := workspacePlan(plan); got != "计划已完成 1/3 步" {
		t.Fatal(got)
	}
	if got := workspacePlan([]any{map[string]any{"status": "unknown"}}); got != "" {
		t.Fatal(got)
	}
}
