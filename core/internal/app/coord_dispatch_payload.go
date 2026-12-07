package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"unicode/utf8"
)

func coordSelectFields(source map[string]any, keys ...string) map[string]any {
	out := map[string]any{}
	for _, key := range keys {
		if v := source[key]; v != nil {
			out[key] = v
		}
	}
	return out
}

func coordMemberRef(m map[string]any) (map[string]any, error) {
	if str(m["connection_id"]) == "" || m["connection_revision"] == nil || str(m["provider"]) == "" || str(m["model"]) == "" {
		return nil, errors.New("请为节点成员选择准确的官方连接、修订和模型")
	}
	return map[string]any{"connection_id": m["connection_id"], "connection_revision": fmt.Sprint(m["connection_revision"]), "provider": m["provider"], "model": m["model"], "effort": "default", "tier": "standard"}, nil
}

// Build only the fields needed by the normal user entry point. An editable
// preset cannot inject a parent task, grant, or previous native session.
func coordDispatchPayload(p *coordPlan, n *coordNode, inputs []map[string]any, files []string, attachments []map[string]string) (string, map[string]any, error) {
	cfg := n.Preset
	payload := coordSelectFields(cfg, "work_scene", "access", "plan_only")
	if payload["access"] == nil {
		payload["access"] = "workspace"
	}
	payload["project_id"] = p.ProjectID
	payload["files"] = files
	payload["attachments"] = attachments
	var b strings.Builder
	fmt.Fprintf(&b, "%s\n\n项目目标：%s\n本次交付条件：%s", n.Goal, p.Goal, n.Criteria)
	if p.Scope != "" {
		fmt.Fprintf(&b, "\n项目范围：%s", p.Scope)
	}
	if len(n.WritePaths) > 0 {
		fmt.Fprintf(&b, "\n声明写入范围：%s", strings.Join(n.WritePaths, "、"))
	}
	if len(p.Decisions) > 0 {
		data, _ := json.Marshal(p.Decisions)
		fmt.Fprintf(&b, "\n项目决定：%s", data)
	}
	if rework, ok := n.Dispatch["rework"].(map[string]any); ok {
		fmt.Fprintf(&b, "\n针对前一交付的返工意见：%s", str(rework["note"]))
	}
	for _, input := range inputs {
		method, _ := input["method"].(map[string]any)
		version, err := coordReadVersion(input["version"])
		if err != nil {
			return "", nil, err
		}
		fmt.Fprintf(&b, "\n上游材料 %s，文件 SHA-256：%s，场景方法快照摘要：%s。场景方法：%s，原输出要求：%s。成员执行遵循本次授权。", input["file"], version.SHA256, input["snapshot_hash"], str(method["prompt"]), str(method["output"]))
	}
	b.WriteString(coordReviewPrompt(n, inputs))
	if utf8.RuneCountInString(b.String()) > 16000 {
		return "", nil, errors.New("本任务说明和上游方法超过成员入口长度，请缩小输入或拆分任务")
	}
	payload["goal"] = b.String()
	if n.Mode == "independent" {
		ref, e := coordMemberRef(cfg)
		if e != nil {
			return "", nil, e
		}
		for k, v := range ref {
			payload[k] = v
		}
		payload["completion_criteria"] = n.Criteria
		if v := cfg["deliverable_files"]; v != nil {
			payload["deliverable_files"] = v
		}
		if v := cfg["scene_preset"]; v != nil {
			payload["scene_preset"] = v
		}
		return "independent.send", payload, nil
	}
	if n.Mode != "fixed" && n.Mode != "leader" && n.Mode != "host_experts" {
		return "", nil, errors.New("不支持的合作策略")
	}
	stages := map[string]any{}
	assigned, _ := cfg["stages"].(map[string]any)
	for _, stage := range []string{"plan", "do", "check", "act"} {
		m, _ := assigned[stage].(map[string]any)
		if m == nil {
			m = cfg
		}
		ref, e := coordMemberRef(m)
		if e != nil {
			return "", nil, e
		}
		stages[stage] = ref
	}
	payload["stages"] = stages
	payload["mode"] = n.Mode
	payload["acceptance"] = n.Criteria
	payload["rounds"] = 1
	for _, k := range []string{"rounds", "max_work_rounds", "dispatch_hours"} {
		if cfg[k] != nil {
			payload[k] = cfg[k]
		}
	}
	if n.Mode != "fixed" {
		m, _ := cfg["coordinator"].(map[string]any)
		if m == nil {
			m = cfg
		}
		ref, e := coordMemberRef(m)
		if e != nil {
			return "", nil, e
		}
		payload["coordinator"] = ref
	}
	if n.Mode == "host_experts" {
		experts := []map[string]any{}
		for _, m := range coordRows(cfg["discussion_experts"]) {
			ref, e := coordMemberRef(m)
			if e != nil {
				return "", nil, e
			}
			experts = append(experts, ref)
		}
		if len(experts) < 1 || len(experts) > 4 {
			return "", nil, errors.New("主持人模式需要选择 1 至 4 位专家")
		}
		payload["discussion_experts"] = experts
	}
	return "work-item.cooperation-open", payload, nil
}

// Resolve every input from the frozen source again before claiming a node.
// Keep the exact bytes and an immutable project-relative copy for the member.
func (a *App) coordInputs(p *coordPlan, n *coordNode, root, id string) ([]map[string]any, []string, []map[string]string, error) {
	refs := append([]map[string]any{}, n.Inputs...)
	for _, d := range n.Depends {
		dep := p.node(d)
		if dep == nil {
			return nil, nil, nil, errors.New("依赖节点不存在")
		}
		refs = append(refs, dep.Outputs...)
	}
	if rework, ok := n.Dispatch["rework"].(map[string]any); ok {
		refs = append(refs, coordRows(rework["prior_outputs"])...)
	}
	resolved := []map[string]any{}
	copies := []chatCopy{}
	totalBytes := 0
	seen := map[projectVersion]bool{}
	for _, r := range refs {
		v, e := coordReadVersion(r["version"])
		if e != nil {
			return nil, nil, nil, e
		}
		if seen[v] {
			continue
		}
		seen[v] = true
		item, bytes, e := a.projectVersionBytes(p.ProjectID, root, v, 8<<20)
		if e != nil {
			return nil, nil, nil, e
		}
		totalBytes += len(bytes)
		if totalBytes > 8<<20 {
			return nil, nil, nil, errors.New("交接材料合计超过 8 MiB")
		}
		if r["task_id"] != nil && r["task_id"] != item["task_id"] || r["attempt_id"] != nil && r["attempt_id"] != item["attempt_id"] {
			return nil, nil, nil, errors.New("输入版本与原回合不符")
		}
		source := coordNode{TaskID: str(item["task_id"]), AttemptID: str(item["attempt_id"])}
		if owner := p.node(str(r["node_id"])); owner != nil {
			source.ItemID = owner.ItemID
			if owner.ID == n.ID {
				if rw, ok := n.Dispatch["rework"].(map[string]any); ok {
					source.ItemID = str(rw["prior_item_id"])
				}
			}
		}
		input, e := a.coordOutput(p.ProjectID, root, &source, v)
		if e != nil {
			return nil, nil, nil, e
		}
		input["node_id"] = r["node_id"]
		if h := str(r["snapshot_hash"]); h != "" && h != str(input["snapshot_hash"]) {
			return nil, nil, nil, errors.New("来源场景修订已变化")
		}
		name := filepath.Base(str(item["name"]))
		if !filepath.IsLocal(name) || name == "." || name == "" {
			return nil, nil, nil, errors.New("不可交接的文件名")
		}
		// Use the endpoint's native attachment transport for binary/large files.
		native := !utf8.Valid(bytes) || len(bytes) > 1<<20 || strings.ContainsRune(string(bytes), 0)
		copies = append(copies, chatCopy{name: name, source: v.Source, bytes: bytes, native: native, representation: "frozen_project_version"})
		resolved = append(resolved, input)
	}
	if len(copies) == 0 {
		return resolved, []string{}, []map[string]string{}, nil
	}
	if e := a.guardChatCopies(p.ProjectID, copies); e != nil {
		return nil, nil, nil, e
	}
	records, files, attachments, e := saveChatCopies(root, id, copies)
	if e != nil {
		return nil, nil, nil, e
	}
	for i, m := range records {
		resolved[i]["file"] = m["file"]
	}
	return resolved, files, attachments, nil
}
