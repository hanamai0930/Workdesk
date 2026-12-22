package app

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"workdesk/core/internal/bridge"
	"workdesk/core/internal/instance"
	"workdesk/core/internal/storage"
)

type App struct {
	Profile                         *instance.Profile
	DB                              *storage.Store
	Legacy                          *bridge.Peer
	Process, Implementation, Source string
	SourceDirty                     bool
	startedAt                       int64
	Epoch                           int64
	Control, Viewer, UIToken        string
	mu                              sync.Mutex
	admission                       sync.Mutex
	retiring                        atomic.Bool
	documentProbe                   documentProviderProbe
	sourceFiles                     map[string]string
	sessions                        map[string]*storage.Session
	processes                       map[string]map[string]any
	recentExits                     []string
	jobs                            map[string]*runningJob
	partnerProcesses                map[string]*partnerProcess
	activityPages                   map[activityCursor]activityState
	Stop                            chan struct{}
	stopOnce                        sync.Once
	Log                             io.Writer
	UIOrigin                        string
}

func Token(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return base64.RawURLEncoding.EncodeToString(b)
}
func ID() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	b[6] = (b[6] & 15) | 64
	b[8] = (b[8] & 63) | 128
	s := hex.EncodeToString(b)
	return s[:8] + "-" + s[8:12] + "-" + s[12:16] + "-" + s[16:20] + "-" + s[20:]
}
func Decode(raw []byte, out any) error {
	d := json.NewDecoder(strings.NewReader(string(raw)))
	d.UseNumber()
	return d.Decode(out)
}
func params(raw json.RawMessage) (map[string]any, error) {
	m := map[string]any{}
	err := Decode(raw, &m)
	return m, err
}
func str(v any) string { s, _ := v.(string); return s }
func number(v any) int64 {
	switch n := v.(type) {
	case json.Number:
		i, _ := n.Int64()
		return i
	case int64:
		return n
	case float64:
		return int64(n)
	case int:
		return int64(n)
	}
	return 0
}
func normalize(v any) any {
	switch x := v.(type) {
	case json.Number:
		return x // storage validates signed integers before any floating point conversion.
	case map[string]any:
		if len(x) == 1 && x["$bytes"] != nil {
			b, _ := base64.StdEncoding.DecodeString(str(x["$bytes"]))
			return b
		}
		for k, y := range x {
			x[k] = normalize(y)
		}
	case []any:
		for k, y := range x {
			x[k] = normalize(y)
		}
	}
	return v
}

// Execute gives the caller sole ownership of these scanned SQL values.
func wire(rows [][]any) [][]any {
	for _, row := range rows {
		for j, value := range row {
			if raw, ok := value.([]byte); ok {
				row[j] = map[string]any{"$bytes": base64.StdEncoding.EncodeToString(raw)}
			}
		}
	}
	return rows
}

func New(p *instance.Profile, db *storage.Store, implementation, source string, log io.Writer) (*App, error) {
	a := &App{Profile: p, DB: db, startedAt: time.Now().Unix(), Process: ID(), Implementation: implementation, Source: source, Control: Token(32), Viewer: Token(32), UIToken: Token(24), sessions: map[string]*storage.Session{}, processes: map[string]map[string]any{}, jobs: map[string]*runningJob{}, partnerProcesses: map[string]*partnerProcess{}, Stop: make(chan struct{}), Log: log}
	if err := a.loadSources(); err != nil {
		return nil, err
	}
	freshRelease := p.Channel == "release" && db.InitiallyEmpty()
	if err := db.InitializeCore(); err != nil {
		return nil, err
	}
	if freshRelease {
		if err := db.MigratePartners(); err != nil {
			return nil, err
		}
	}
	if p.Channel == "release" {
		if version, err := db.Schema(); err != nil || version != "3" {
			return nil, errors.New("installed database requires an explicit backed-up migration")
		}
	}
	epoch, err := db.AdvanceOwnerEpoch()
	if err != nil {
		return nil, err
	}
	a.Epoch = epoch
	if err = a.prepareTables(); err != nil {
		return nil, err
	}
	if err = a.recoverPartners(); err != nil {
		return nil, err
	}
	env := bridge.Environment(map[string]string{"WORKDESK_CORE_BRIDGE": "1", "WORKDESK_HOME": p.UserRoot, "WORKDESK_DATA_DIR": p.DataRoot, "WORKDESK_INSTANCE_CONFIG": p.ConfigPath, "PYTHONPATH": a.pythonSources()})
	a.Legacy, err = bridge.Start(p.PythonExecutable, p.ProgramRoot, env, log, a.callback)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	var initialized any
	err = a.Legacy.Call(ctx, "legacy.initialize", map[string]any{"base": p.ProgramRoot, "data": p.DataRoot, "user": p.UserRoot, "process_instance": a.Process, "implementation": implementation, "owner_epoch": a.Epoch, "profile": p}, &initialized)
	if err != nil {
		a.Legacy.Close()
		return nil, fmt.Errorf("初始化兼容业务: %w", err)
	}
	go a.watchBridge()
	go a.tick()
	go a.autoBackups()
	go a.runOfficialUpdates()
	return a, nil
}
func (a *App) Shutdown() { a.stopOnce.Do(func() { close(a.Stop) }) }
func (a *App) watchBridge() {
	select {
	case <-a.Legacy.Done():
		a.Shutdown()
	case <-a.Stop:
	}
}

// Skip polling only when every row is known to be inert. Unknown record kinds,
// pending partners, coordination plans and read failures take the normal
// verification + dispatch path. A new commit is observed on the next tick.
func (a *App) schedulerIdle() bool {
	rows, err := a.query(`SELECT 1 AS idle WHERE
		NOT EXISTS (SELECT 1 FROM core_meta WHERE key GLOB 'coordination/1/*') AND
		NOT EXISTS (SELECT 1 FROM collaboration WHERE CASE
			WHEN kind IN ('scene_preset','scene_initialized','scene_load','extension','work_result','work_dispatch',
				'work_project','ui_chat','ui_chat_turn','ui_draft','backup','restore') THEN 0
			WHEN kind = 'discussion_room' THEN json_extract(data,'$.pending') IS NOT NULL
			WHEN kind = 'work_cooperation_conversation' THEN
				json_extract(data,'$.pending') IS NOT NULL OR json_extract(data,'$.queued_followup') IS NOT NULL
			ELSE 1 END)`)
	return err == nil && len(rows) == 1
}

func (a *App) tick() {
	t := time.NewTicker(time.Second)
	defer t.Stop()
	for {
		select {
		case <-a.Stop:
			return
		case <-t.C:
			if a.schedulerIdle() || a.verifySources() != nil {
				continue
			}
			if err := a.tickToolSchedules(); err != nil {
				fmt.Fprintln(a.Log, "tool schedule:", err)
			}
			if err := a.tickCoordination(); err != nil {
				fmt.Fprintln(a.Log, "project coordination:", err)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			var result any
			err := a.Legacy.Call(ctx, "legacy.tick", map[string]any{}, &result)
			cancel()
			if err != nil {
				fmt.Fprintln(a.Log, "legacy tick:", err)
			}
		}
	}
}
func (a *App) Close() {
	a.Shutdown()
	if a.Legacy != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		_ = a.Legacy.Call(ctx, "legacy.close", map[string]any{}, nil)
		cancel()
		a.Legacy.Close()
	}
	a.mu.Lock()
	for _, p := range a.partnerProcesses {
		p.cancel()
	}
	for _, j := range a.jobs {
		if j.cancel != nil {
			j.cancel()
		}
	}
	for id, s := range a.sessions {
		_ = s.Rollback()
		delete(a.sessions, id)
	}
	a.mu.Unlock()
}
func (a *App) prepareTables() error {
	return a.write(func(s *storage.Session) error {
		for _, q := range []string{
			`CREATE TABLE IF NOT EXISTS core_tool_jobs(id TEXT PRIMARY KEY,project_id TEXT NOT NULL,state TEXT NOT NULL,data TEXT NOT NULL,updated REAL NOT NULL)`,
			`CREATE TABLE IF NOT EXISTS core_command_metadata(command_id TEXT PRIMARY KEY,codec TEXT NOT NULL)`,
			`CREATE TABLE IF NOT EXISTS core_process_registry(id TEXT PRIMARY KEY,data TEXT NOT NULL)`} {
			if _, e := s.Execute(q, nil); e != nil {
				return e
			}
		}
		_, e := s.Execute(`UPDATE core_tool_jobs SET state='ORPHANED_UNKNOWN' WHERE state IN ('QUEUED','RUNNING','STOP_REQUESTED')`, nil)
		if e != nil {
			return e
		}
		if err := recoverToolRounds(s); err != nil {
			return err
		}
		tables, e := s.Execute(`SELECT name FROM sqlite_master WHERE type='table' AND name='attempts'`, nil)
		if e != nil || len(tables.Rows) == 0 {
			return e
		}
		rows, e := s.Execute(`SELECT id,task_id,worker_instance FROM attempts WHERE state IN ('RESERVED','SEND_INTENT','RUNNING','STOP_REQUESTED','WAITING_APPROVAL','WAITING_INPUT')`, nil)
		if e != nil {
			return e
		}
		for _, row := range rows.Rows {
			attempt, task, old := row[0], row[1], row[2]
			for _, statement := range []struct {
				q    string
				args []any
			}{
				{`UPDATE attempts SET state='ORPHANED_UNKNOWN' WHERE id=?`, []any{attempt}},
				{`UPDATE tasks SET state='ORPHANED_UNKNOWN',updated=? WHERE id=?`, []any{now(), task}},
				{`UPDATE approvals SET state='CANCELLED',resolved=? WHERE attempt_id=? AND state='PENDING'`, []any{now(), attempt}},
				{`UPDATE native_requests SET state='CANCELLED',resolved=? WHERE attempt_id=? AND state IN ('PENDING','READY','REPLY_INTENT')`, []any{now(), attempt}},
			} {
				if _, e = s.Execute(statement.q, statement.args); e != nil {
					return e
				}
			}
			payload, _ := json.Marshal(map[string]any{"old_worker_instance": old, "no_resend": true, "core_engine": "go"})
			if _, e = s.Execute(`INSERT INTO events(at,task_id,attempt_id,kind,payload) VALUES(?,?,?,?,?)`, []any{now(), task, attempt, "restart_requires_reconciliation", string(payload)}); e != nil {
				return e
			}
		}
		return nil
	})
}
func (a *App) write(fn func(*storage.Session) error) error {
	s, e := a.DB.OpenSession(true)
	if e != nil {
		return e
	}
	defer s.Rollback()
	if e = fn(s); e != nil {
		return e
	}
	return s.Commit()
}
func (a *App) query(q string, args ...any) ([]map[string]any, error) {
	s, e := a.DB.OpenSession(false)
	if e != nil {
		return nil, e
	}
	defer s.Rollback()
	r, e := s.Execute(q, args)
	if e != nil {
		return nil, e
	}
	rows := make([]map[string]any, 0, len(r.Rows))
	for _, row := range r.Rows {
		m := map[string]any{}
		for i, k := range r.Columns {
			m[k] = row[i]
		}
		rows = append(rows, m)
	}
	return rows, nil
}
func (a *App) callback(method string, raw json.RawMessage) (any, error) {
	p, e := params(raw)
	if e != nil {
		return nil, e
	}
	if str(p["process_instance"]) != a.Process || number(p["owner_epoch"]) != a.Epoch {
		return nil, errors.New("旧运行身份或所有者代次；拒绝操作")
	}
	switch method {
	case "memory.context", "memory.ingest", "memory.room-action", "memory.review", "memory.idle-plan", "memory.idle-check", "memory.idle-finish":
		return a.memoryCallback(method, p)
	case "partner.task.start", "partner.task.poll", "partner.task.stop":
		return a.partnerTask(method, p)
	case "partner.quota.prepare":
		return a.preparePartnerQuota(p)
	case "db.begin":
		s, e := a.DB.OpenSession(p["write"] == true)
		if e != nil {
			return nil, sqlError(e)
		}
		id := ID()
		a.mu.Lock()
		a.sessions[id] = s
		a.mu.Unlock()
		return map[string]any{"session": id}, nil
	case "db.execute", "db.check_attempt_budget", "db.commit", "db.rollback":
		id := str(p["session"])
		a.mu.Lock()
		s := a.sessions[id]
		if method == "db.commit" || method == "db.rollback" {
			delete(a.sessions, id)
		}
		a.mu.Unlock()
		if s == nil {
			return nil, errors.New("存储事务已结束")
		}
		switch method {
		case "db.check_attempt_budget":
			revision, e := checkBudget(s, str(p["project_id"]), "UNPRICED_EXECUTION")
			if errors.Is(e, ErrToolBudgetBlocked) {
				return nil, &bridge.RPCError{Type: "ValueError", Message: e.Error()}
			}
			if e != nil {
				return nil, e
			}
			return map[string]any{"revision": revision}, nil
		case "db.execute":
			args, _ := normalize(p["args"]).([]any)
			r, e := s.Execute(str(p["sql"]), args)
			if e != nil {
				return nil, sqlError(e)
			}
			return map[string]any{"columns": r.Columns, "rows": wire(r.Rows), "lastrowid": r.LastRowID, "rowcount": r.RowCount, "total_changes": r.TotalChanges, "in_transaction": r.InTransaction}, nil
		case "db.commit":
			return map[string]any{"ok": true}, sqlError(s.Commit())
		default:
			return map[string]any{"ok": true}, sqlError(s.Rollback())
		}
	case "db.backup":
		target := str(p["target"])
		if !inside(target, a.Profile.UserRoot) {
			return nil, errors.New("备份目标越出开发资料根")
		}
		return map[string]any{"ok": true}, sqlError(a.DB.Backup(target))
	case "process.intent":
		id := ID()
		record := map[string]any{"id": id, "state": "INTENT", "command": p["command"], "owner_epoch": a.Epoch, "process_instance": a.Process, "created": float64(time.Now().UnixMilli()) / 1000}
		a.mu.Lock()
		a.processes[id] = record
		a.mu.Unlock()
		return map[string]any{"id": id}, nil
	case "process.started", "process.exited":
		id := str(p["id"])
		a.mu.Lock()
		defer a.mu.Unlock()
		record := a.processes[id]
		if record == nil {
			return nil, errors.New("进程意图不存在")
		}
		if record["state"] == "EXITED" || record["state"] == "FAILED_TO_START" {
			return map[string]any{"ok": true}, nil
		}
		for k, v := range p {
			if k != "command" {
				record[k] = v
			}
		}
		record["state"] = "RUNNING"
		if method == "process.exited" {
			record["state"] = "EXITED"
			if p["state"] == "FAILED_TO_START" {
				record["state"] = "FAILED_TO_START"
			}
			// Runtime diagnostics retain recent exits and every live intent.
			const recentExitLimit = 128
			a.recentExits = append(a.recentExits, id)
			if len(a.recentExits) > recentExitLimit {
				delete(a.processes, a.recentExits[0])
				a.recentExits = a.recentExits[1:]
			}
		}
		return map[string]any{"ok": true}, nil
	}
	return nil, fmt.Errorf("未知内部调用 %s", method)
}
func sqlError(err error) error {
	if err == nil {
		return nil
	}
	var db *storage.DBError
	if errors.As(err, &db) {
		return &bridge.RPCError{Message: err.Error(), Type: "OperationalError", Code: db.Code}
	}
	return err
}
func inside(path, root string) bool {
	path, e := instance.ResolvePath(path)
	if e != nil {
		return false
	}
	root, e = instance.ResolvePath(root)
	if e != nil {
		return false
	}
	rel, e := filepath.Rel(root, path)
	if e != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) {
		return false
	}
	for parent := path; parent != filepath.Dir(parent); parent = filepath.Dir(parent) {
		info, e := os.Lstat(parent)
		if e == nil && info.Mode()&os.ModeSymlink != 0 {
			return false
		}
		if strings.EqualFold(parent, root) {
			break
		}
	}
	return true
}
func (a *App) Identity() map[string]any {
	schema, _ := a.DB.Schema()
	schemaNumber, _ := strconv.Atoi(schema)
	return map[string]any{"schema": 1, "channel": a.Profile.Channel, "instance_id": a.Profile.InstanceID, "process_instance": a.Process, "program_root": a.Profile.ProgramRoot, "user_root": a.Profile.UserRoot, "data_root": a.Profile.DataRoot, "source_revision": a.Source, "source_dirty": a.SourceDirty, "implementation_revision": a.Implementation, "protocol": 2, "core_engine": "go", "storage_schema": schemaNumber, "owner_epoch": a.Epoch, "legacy_bridge_protocol": 1, "default_project_id": a.Profile.DefaultProjectID}
}
func (a *App) legacyRequest(ctx context.Context, method, path string, body any) (int, any, error) {
	return legacyPayload[any](a, ctx, method, path, body)
}

func legacyPayload[T any](a *App, ctx context.Context, method, path string, body any) (int, T, error) {
	var result struct {
		Status   int  `json:"status"`
		Body     T    `json:"body"`
		Retiring bool `json:"retiring"`
	}
	err := a.Legacy.Call(ctx, "legacy.request", map[string]any{"method": method, "path": path, "body": body}, &result)
	if result.Retiring {
		a.retiring.Store(true)
		go func() { time.Sleep(200 * time.Millisecond); a.Shutdown() }()
	}
	return result.Status, result.Body, err
}
func bounded(q string, def, max int) int {
	n, e := strconv.Atoi(q)
	if e != nil || n < 1 {
		return def
	}
	if n > max {
		return max
	}
	return n
}

func (a *App) pythonSources() string {
	path := filepath.Join(a.Profile.DataRoot, "implementations", a.Implementation, "src")
	if runtime.GOOS == "windows" && !strings.HasPrefix(path, `\\?\`) {
		return `\\?\` + path
	}
	return path
}

// Only unmodified raw bodies already validated by the bridge decoder.
type validatedBody json.RawMessage

func response(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	if body, ok := value.(validatedBody); ok && len(body) > 0 {
		var escaped bytes.Buffer
		escaped.Grow(len(body) + 1)
		json.HTMLEscape(&escaped, body)
		escaped.WriteByte('\n')
		_, _ = escaped.WriteTo(w)
		return
	}
	_ = json.NewEncoder(w).Encode(value)
}
func failed(w http.ResponseWriter, err error) {
	response(w, 409, map[string]any{"error": err.Error(), "state": "REJECTED", "explicit_rejection": true, "no_dispatch": true})
}
func uncertain(w http.ResponseWriter, err error) {
	response(w, 503, map[string]any{"error": err.Error(), "state": "UNKNOWN", "no_resend": true})
}
