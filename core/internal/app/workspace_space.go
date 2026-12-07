package app

import (
	"context"
	"time"
)

func (a *App) guardWorkspaceSpace(project string, workspaceBytes, recordBytes int64) error {
	if a.Legacy == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	return a.Legacy.Call(ctx, "legacy.workspace-space.guard", map[string]any{
		"project_id": project, "workspace_growth": workspaceBytes, "record_growth": recordBytes,
	}, nil)
}

func (a *App) guardNewToolSpace(job *Job) error {
	var staged int64
	for _, input := range job.InputVersions {
		staged += input.Bytes
	}
	if job.ToolVersion != computerVersion {
		return a.guardWorkspaceSpace(job.ProjectID, 0, staged)
	}
	switch job.Action {
	case "file.copy", "file.edit", "browser.download", "git.worktree", "env.prepare", "terminal.run":
		return a.guardWorkspaceSpace(job.ProjectID, staged, 0)
	default:
		return nil
	}
}

func (a *App) guardChatCopies(project string, list []chatCopy) error {
	var total int64
	for _, file := range list {
		total += int64(len(file.bytes))
	}
	return a.guardWorkspaceSpace(project, total, 0)
}
