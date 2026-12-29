package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"time"
	"workdesk/core/internal/storage"
)

// The listening capability exists only while this specific native worker owns
// the run. Only explicitly selected tools are exposed to the native client.
func (a *App) documentMCP(ctx context.Context, run map[string]any, config map[string]any, proc *partnerProcess) (func(), error) {
	return a.taskMCP(ctx, run, config, proc, a.controlForRun(run))
}

func (a *App) taskMCP(ctx context.Context, run map[string]any, config map[string]any, proc *partnerProcess, control *runControl) (func(), error) {
	target, preselected := run["computer_window"].(map[string]any)
	collaboration, hasCollaboration := run["workspace_collaboration"].(map[string]any)
	computer := preselected || run["computer_mcp"] == true
	documents := run["document_mcp"] == true
	githubOnly := !documents && !computer && !hasCollaboration && control == nil && run["github_mcp"] == true
	if !documents && !computer && !hasCollaboration && control == nil && !githubOnly {
		return nil, errors.New("本轮没有已授权的内置工具")
	}
	listener, e := net.Listen("tcp4", "127.0.0.1:0")
	if e != nil {
		return nil, e
	}
	binding := map[string]any{}
	for _, key := range []string{"id", "project_id", "parent_task_id", "parent_attempt_id", "parent_spec_hash"} {
		binding[key] = run[key]
	}
	addr := listener.Addr().String()
	secret := Token(32)
	path := "/mcp/" + secret
	proc.secrets = append(proc.secrets, secret)
	name := "workdesk_control"
	if githubOnly {
		name = githubTool
	}
	if documents {
		name = "workdesk_documents"
	}
	if computer {
		binding["computer_window"] = target
		if !documents {
			name = "workdesk_computer"
		}
	}
	if hasCollaboration {
		name = "workdesk_collaboration"
		collaboration = coordSelectFields(collaboration, "protocol", "item_id", "plan_version", "unit_key", "role", "provider",
			"connection_id", "scope", "write_paths", "predecessors", "steps", "references", "parallel_expert", "access_boundary", "sha256")
	}
	servers, _ := config["scene_mcp"].([]any)
	for _, v := range servers {
		row, _ := v.(map[string]any)
		if row["name"] == name {
			listener.Close()
			return nil, fmt.Errorf("任务 MCP 名称 %s 已占用", name)
		}
	}
	if control != nil {
		config["workdesk_control_server"] = name
	}
	config["scene_mcp"] = append(append([]any{}, servers...), map[string]any{"name": name, "config": map[string]any{"transport": "http", "url": "http://" + addr + path}})
	server := &http.Server{ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second, IdleTimeout: 20 * time.Second, MaxHeaderBytes: 8192}
	server.BaseContext = func(net.Listener) context.Context { return ctx }
	server.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != addr || !equal(r.URL.Path, path) || r.Header.Get("Origin") != "" {
			http.NotFound(w, r)
			return
		}
		if r.Method != "POST" {
			w.WriteHeader(405)
			return
		}
		var msg struct {
			ID     json.RawMessage
			Method string
			Params struct {
				Name            string
				Arguments       map[string]any
				ProtocolVersion string
			}
		}
		data, e := io.ReadAll(http.MaxBytesReader(w, r.Body, 600<<10))
		if e != nil || !json.Valid(data) || Decode(data, &msg) != nil {
			w.WriteHeader(400)
			return
		}
		if len(msg.ID) == 0 {
			w.WriteHeader(202)
			return
		}
		var result any
		switch msg.Method {
		case "initialize":
			version := msg.Params.ProtocolVersion
			switch version {
			case "2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25":
			default:
				version = "2025-03-26"
			}
			result = map[string]any{"protocolVersion": version, "capabilities": map[string]any{"tools": map[string]any{}}, "serverInfo": map[string]string{"name": name, "version": "1"}}
		case "ping":
			result = map[string]any{}
		case "tools/list":
			tools := []any{}
			if githubOnly {
				tools = append(tools, githubDefinition())
			}
			if control != nil {
				tools = append(tools, control.list(r.Context())...)
			}
			if hasCollaboration {
				tools = append(tools, map[string]any{"name": "workdesk_collaboration_role", "description": "Read the confirmed role, data scope, declared write paths and predecessor handoffs for this exact Workdesk turn.",
					"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}, "additionalProperties": false}})
			}
			if documents {
				tools = append(tools, map[string]any{"name": "workdesk_document", "description": "Request a Workdesk document/1 create or edit operation in this task. Human reviews the parameters before execution. For XLSX edit use parameters {action:edit,format:xlsx,name:...,sheet:...,cells:{...},expected:{...}}. For PPTX template edits, use slide (1-based presentation order) and replace:{from:old text,to:new text}; the edited slide is previewed. Only when the user requests a whole-presentation replacement use scope:presentation instead of slide. For editable Word reports use report_layout:{header,footer,toc,page_number}, with # headings, |table| rows and single-line $$equation$$ in content. For new XLSX charts use chart:{kind:bar or line,range:A1:B4,title:...}, first column labels and first row headers. For a DOCX or PPTX picture edit use office_object:{kind:picture,index:1} and input_files:[template,new PNG/JPEG]. For an embedded chart value use office_object:{kind:chart,index:1,series:1,point:1,value:number} and input_files:[template]. Indices are 1-based in document body or selected slide. input_files contains a project-relative template or an exact job version {kind:job,source:invocation_id,entry:index as string,sha256:digest}. Returns job, checks and version references.", "inputSchema": map[string]any{"type": "object", "properties": map[string]any{"parameters": map[string]string{"type": "object"}, "input_files": map[string]any{"type": "array", "items": map[string]any{"anyOf": []any{map[string]string{"type": "string"}, map[string]string{"type": "object"}}}}}, "required": []string{"parameters", "input_files"}, "additionalProperties": false}})
			}
			if computer {
				tools = append(tools, surfaceToolDefinition())
			}
			result = map[string]any{"tools": tools}
		case "tools/call":
			if githubOnly && msg.Params.Name == githubTool {
				result = a.githubCall(r.Context(), run, msg.Params.Arguments)
				break
			}
			if control != nil && (msg.Params.Name == "workdesk_inspect" || msg.Params.Name == "workdesk_request") {
				result = control.invoke(r.Context(), msg.Params.Name, msg.Params.Arguments)
				break
			}
			if msg.Params.Name == "workdesk_collaboration_role" && hasCollaboration && len(msg.Params.Arguments) == 0 {
				raw, _ := json.Marshal(collaboration)
				result = map[string]any{"content": []any{map[string]string{"type": "text", "text": string(raw)}}}
				break
			}
			if msg.Params.Name == "workdesk_computer" && computer {
				content, err := a.callSurface(ctx, r.Context(), binding, msg.Params.Arguments)
				if err != nil {
					result = map[string]any{"content": []any{map[string]string{"type": "text", "text": err.Error()}}, "isError": true}
				} else {
					result = map[string]any{"content": content}
				}
				break
			}
			var err error
			if msg.Params.Name == "workdesk_document" && documents {
				var q map[string]any
				q, err = a.proposeDocument(binding, msg.Params.Arguments)
				if err == nil {
					result, err = a.waitDocument(ctx, r.Context(), q)
				}
			} else {
				err = errors.New("未知任务工具")
			}
			text := ""
			if err != nil {
				text = err.Error()
			} else {
				raw, _ := json.Marshal(result)
				text = string(raw)
			}
			result = map[string]any{"content": []any{map[string]string{"type": "text", "text": text}}, "isError": err != nil}
		default:
			response(w, 200, map[string]any{"jsonrpc": "2.0", "id": msg.ID, "error": map[string]any{"code": -32601, "message": "method not found"}})
			return
		}
		response(w, 200, map[string]any{"jsonrpc": "2.0", "id": msg.ID, "result": result})
	})
	go server.Serve(listener)
	return func() { server.Close() }, nil
}

func liveDocumentRun(s *storage.Session, p map[string]any) error {
	r, e := s.Execute(`SELECT 1 FROM core_partner_objects r JOIN attempts a ON a.id=? JOIN tasks t ON t.id=a.task_id WHERE r.kind='run' AND r.id=? AND a.task_id=? AND t.project_id=? AND t.spec_hash=? AND t.state NOT IN ('PAUSED','CANCELLED','HANDED_OFF') AND a.stop_requested=0 AND a.worker_instance=? AND a.state IN ('SEND_INTENT','RUNNING','WAITING_INPUT','WAITING_APPROVAL') AND a.id=(SELECT id FROM attempts WHERE task_id=t.id ORDER BY started DESC,id DESC LIMIT 1) AND json_extract(r.data,'$.process_instance')=a.worker_instance AND json_extract(r.data,'$.parent_task_id')=t.id AND json_extract(r.data,'$.project_id')=t.project_id AND json_extract(r.data,'$.parent_attempt_id')=a.id AND json_extract(r.data,'$.parent_spec_hash')=t.spec_hash AND json_extract(r.data,'$.state') IN ('QUEUED','STARTING','RUNNING','WAITING_INPUT','WAITING_APPROVAL') AND coalesce(json_extract(r.data,'$.stop_requested'),0)=0`, []any{p["attempt_id"], p["run_id"], p["task_id"], p["project_id"], p["spec_hash"], p["process_instance"]})
	if e != nil {
		return e
	}
	if len(r.Rows) != 1 {
		return errors.New("原任务或官方工作端已停止、变更或待核对")
	}
	return nil
}

const documentRequestKind = "task_document_request"

func (a *App) proposeDocument(run, args map[string]any) (map[string]any, error) {
	files, ok := args["input_files"].([]any)
	params, good := args["parameters"].(map[string]any)
	if !ok || !good || len(args) != 2 {
		return nil, errors.New("需要 input_files 和 parameters")
	}
	if params["format"] == "pptx" && params["action"] == "edit" {
		page, targeted := params["slide"]
		_, scoped := params["scope"]
		if targeted && (number(page) < 1 || scoped) || !targeted && params["scope"] != "presentation" {
			return nil, errors.New("修改 PPTX 请指定 slide（从 1 开始的页码）；整份替换请明确指定 scope=presentation")
		}
	}
	raw, _ := json.Marshal(args)
	// Reconnecting transports may allocate a different JSON-RPC id. Identical
	// arguments in one attempt recover the existing call and never re-dispatch.
	id := taskPartnerCommandID("doc-proposal", str(run["id"]), string(raw))
	q := map[string]any{"id": id, "run_id": run["id"], "task_id": run["parent_task_id"], "attempt_id": run["parent_attempt_id"], "project_id": run["project_id"], "spec_hash": run["parent_spec_hash"], "process_instance": a.Process, "input_files": files, "parameters": params, "state": "PENDING", "expires_at": now() + 900, "authorization_id": taskPartnerCommandID("doc-grant", id, ""), "command_id": taskPartnerCommandID("doc-run", id, "")}
	e := a.write(func(s *storage.Session) error {
		if e := liveDocumentRun(s, q); e != nil {
			return e
		}
		existing, e := s.Execute("SELECT data FROM core_partner_objects WHERE kind=? AND id=?", []any{documentRequestKind, id})
		if e != nil {
			return e
		}
		if len(existing.Rows) > 0 {
			return json.Unmarshal([]byte(str(existing.Rows[0][0])), &q)
		}
		// Resolve and fingerprint candidate inputs for the review. This does not
		// issue an authorization or submit the job.
		feedback, e := s.Execute("SELECT json_extract(payload,'$.input_version') FROM events WHERE task_id=? AND attempt_id=? AND kind='single_task_continued' AND json_extract(payload,'$.feedback_command_id') IS NOT NULL ORDER BY seq DESC LIMIT 1", []any{q["task_id"], q["attempt_id"]})
		if e != nil {
			return e
		}
		if len(feedback.Rows) > 0 {
			var wanted map[string]any
			if json.Unmarshal([]byte(str(feedback.Rows[0][0])), &wanted) != nil {
				return errors.New("历史任务指定的文件不可读")
			}
			matched := false
			for _, v := range files {
				ref, ok := v.(map[string]any)
				if ok && ref["kind"] == "job" && ref["source"] == wanted["source"] && ref["entry"] == wanted["entry"] && ref["sha256"] == wanted["sha256"] {
					matched = true
					break
				}
			}
			if !matched {
				return errors.New("请使用原任务指定的交付文件作为输入")
			}
		}
		g := toolGrant{}
		root, e := projectRoot(s, str(q["project_id"]))
		if e != nil {
			return e
		}
		g.ProjectRoot = root
		g.ProjectID = str(q["project_id"])
		g.Inputs = []Artifact{}
		if e := a.freezeDocumentInputs(s, &g, params, files); e != nil {
			return e
		}
		q["input_versions"] = g.Inputs
		return putPartner(s, documentRequestKind, q)
	})
	return q, e
}
func sameDocumentValue(x, y any) bool {
	a, _ := json.Marshal(x)
	b, _ := json.Marshal(y)
	var av, bv any
	json.Unmarshal(a, &av)
	json.Unmarshal(b, &bv)
	a, _ = json.Marshal(av)
	b, _ = json.Marshal(bv)
	return string(a) == string(b)
}
func validateDocumentProposal(s *storage.Session, g toolGrant, p map[string]any) (map[string]any, error) {
	q, e := partnerObject(s, documentRequestKind, g.RequestID)
	if e != nil {
		return nil, e
	}
	tool := documentVersion
	if q["tool_version"] != nil {
		tool = str(q["tool_version"])
	}
	if q["authorization_id"] != g.ID || q["process_instance"] != g.Process || g.Tool != tool || q["state"] != "PENDING" || number(q["expires_at"]) <= int64(now()) || q["task_id"] != g.TaskID || q["attempt_id"] != g.AttemptID || q["spec_hash"] != g.SpecHash || q["project_id"] != g.ProjectID {
		return nil, errors.New("本次文档调用的原运行或授权已变化")
	}
	if tool == computerVersion {
		if p != nil && (!sameDocumentValue(p["parameters"], q["parameters"]) || !sameDocumentValue(p["input_files"], q["input_files"])) {
			return nil, errors.New("请求的电脑操作参数已变化")
		}
	} else if p != nil {
		raw, err := json.Marshal(map[string]any{"parameters": p["parameters"], "input_files": p["input_files"]})
		if err != nil || taskPartnerCommandID("doc-proposal", str(q["run_id"]), string(raw)) != g.RequestID {
			return nil, errors.New("请求参数或模板已变化")
		}
	}
	return q, liveDocumentRun(s, q)
}
func (a *App) documentRequests(task, id string) ([]map[string]any, error) {
	if task == "" {
		return nil, errors.New("缺少原任务")
	}
	sql := `SELECT r.data,gr.id AS granted, EXISTS(SELECT 1 FROM commands rv WHERE rv.kind='tool.revoke' AND json_extract(rv.receipt,'$.authorization_id')=gr.id) AS revoked,j.id AS job_id,j.state AS job_state,j.data AS job, json_extract(n.data,'$.state') AS run_state, a.stop_requested AS stopped FROM core_partner_objects r LEFT JOIN commands gr ON gr.id=json_extract(r.data,'$.authorization_id') AND gr.kind='tool.authorize' LEFT JOIN core_tool_jobs j ON json_extract(j.data,'$.command_id')=json_extract(r.data,'$.command_id') LEFT JOIN core_partner_objects n ON n.kind='run' AND n.id=json_extract(r.data,'$.run_id') LEFT JOIN attempts a ON a.id=json_extract(r.data,'$.attempt_id') WHERE r.kind=? AND json_extract(r.data,'$.task_id')=?`
	args := []any{documentRequestKind, task}
	if id != "" {
		sql += " AND r.id=?"
		args = append(args, id)
	}
	rows, e := a.query(sql+" ORDER BY r.updated DESC", args...)
	if e != nil {
		return nil, e
	}
	out := []map[string]any{}
	for _, r := range rows {
		var q map[string]any
		if e := json.Unmarshal([]byte(str(r["data"])), &q); e != nil {
			return nil, e
		}
		switch {
		case r["job_id"] != nil:
			var j Job
			if e := json.Unmarshal([]byte(str(r["job"])), &j); e != nil {
				return nil, e
			}
			q["invocation_id"], q["state"], q["checks"], q["error"] = j.ID, j.State, j.Checks, j.Error
			versions := []any{}
			for i, f := range j.Artifacts {
				versions = append(versions, map[string]any{"kind": "job", "source": j.ID, "entry": strconv.Itoa(i), "sha256": f.SHA256, "path": f.Path})
			}
			q["versions"] = versions
		case q["state"] == "REJECTED" || q["state"] == "SELECTED":
		case number(r["revoked"]) != 0:
			q["state"] = "REVOKED"
		case q["process_instance"] != a.Process || number(q["expires_at"]) <= int64(now()) || number(r["stopped"]) != 0 || !documentRunOpen(str(r["run_state"])):
			q["state"] = "EXPIRED"
		case r["granted"] != nil:
			q["state"] = "AUTHORIZED"
		}
		out = append(out, q)
	}
	return out, nil
}

// The parent stop intent is already durable and admission remains locked.
func (a *App) cancelRunDocuments(run map[string]any) {
	rows, e := a.documentRequests(str(run["parent_task_id"]), "")
	if e != nil {
		fmt.Fprintln(a.Log, "无法查询原运行的文档作业", e)
		return
	}
	for _, r := range rows {
		if r["run_id"] != run["id"] || (r["state"] != "QUEUED" && r["state"] != "RUNNING") {
			continue
		}
		_, e := a.toolCommand(map[string]any{"id": taskPartnerCommandID("doc-stop", str(run["id"]), str(r["invocation_id"])), "kind": "tool.cancel", "payload": map[string]any{"invocation_id": r["invocation_id"]}})
		if e != nil {
			fmt.Fprintln(a.Log, "原文档停止结果请按作业核对", r["invocation_id"], e)
		}
	}
}
func documentRunOpen(state string) bool {
	switch state {
	case "QUEUED", "STARTING", "RUNNING", "WAITING_INPUT", "WAITING_APPROVAL":
		return true
	}
	return false
}
func (a *App) waitDocument(ctx, requestCtx context.Context, q map[string]any) (any, error) {
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		rows, e := a.documentRequests(str(q["task_id"]), str(q["id"]))
		if e != nil || len(rows) != 1 {
			return nil, errors.New("查不到原工具请求")
		}
		r := rows[0]
		switch str(r["state"]) {
		case "PENDING", "AUTHORIZED", "QUEUED", "RUNNING", "STOP_REQUESTED":
		case "SELECTED":
			return map[string]any{"computer_window": r["computer_window"]}, nil
		case "COMPLETED", "SUCCEEDED":
			result := map[string]any{"request_id": q["id"], "invocation_id": r["invocation_id"], "checks": r["checks"], "versions": r["versions"]}
			if p, ok := q["parameters"].(map[string]any); ok && p["format"] == "pptx" {
				result["delivery"] = "Workdesk 已把可编辑 PPTX 关联到本次对话，并提供预览和原件下载。请直接告知用户修改结果。只有用户另外指定了保存位置，才需要另存副本。"
			}
			return result, nil
		default:
			return nil, fmt.Errorf("原文档请求 %s 状态 %s %s", q["id"], r["state"], str(r["error"]))
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-requestCtx.Done():
			return nil, requestCtx.Err()
		case <-ticker.C:
		}
	}
}
func rejectDocument(s *storage.Session, id string) (map[string]any, error) {
	q, e := partnerObject(s, documentRequestKind, id)
	if e != nil {
		return nil, e
	}
	grants, e := s.Execute("SELECT id FROM commands WHERE id=?", []any{q["authorization_id"]})
	if e != nil {
		return nil, e
	}
	if len(grants.Rows) > 0 || q["state"] != "PENDING" {
		return nil, errors.New("原请求已处理")
	}
	q["state"] = "REJECTED"
	if e = putPartner(s, documentRequestKind, q); e != nil {
		return nil, e
	}
	return map[string]any{"request_id": id, "state": "REJECTED", "task_id": q["task_id"], "attempt_id": q["attempt_id"]}, nil
}
