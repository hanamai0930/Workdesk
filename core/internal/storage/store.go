// Package storage owns SQLite connections for the application and its trusted
// legacy bridge. A bridge session is a transaction, never a second database owner.
package storage

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"modernc.org/sqlite"
)

// DBError retains the extended SQLite code across the internal bridge.
type DBError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

func (e *DBError) Error() string { return e.Message }

func dbError(err error) error {
	if err == nil {
		return nil
	}
	var se *sqlite.Error
	if errors.As(err, &se) {
		return &DBError{Code: se.Code(), Message: se.Error()}
	}
	return err
}

type Store struct {
	path           string
	db             *sql.DB
	ctx            context.Context
	cancel         context.CancelFunc
	writer         chan struct{}
	mu             sync.Mutex
	sessions       map[*Session]struct{}
	closed         bool
	allowMigration bool
	initiallyEmpty bool
}

// Result uses native int64 and []byte values. The RPC layer must preserve those
// types rather than round-tripping them through a JavaScript number or text.
type Result struct {
	Columns       []string `json:"columns"`
	Rows          [][]any  `json:"rows"`
	LastRowID     int64    `json:"lastrowid"`
	RowCount      int64    `json:"rowcount"`
	TotalChanges  int64    `json:"total_changes"`
	InTransaction bool     `json:"in_transaction"`
}

// Open validates an existing database without dispatching or reconciling work.
// The caller must first hold the instance owner's OS lock. Migration is explicit.
func Open(path string, allowMigration bool) (*Store, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	if info, statErr := os.Lstat(abs); statErr == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			return nil, errors.New("active database must be a regular file, not a link")
		}
	} else if !os.IsNotExist(statErr) {
		return nil, statErr
	}
	if err = os.MkdirAll(filepath.Dir(abs), 0700); err != nil {
		return nil, err
	}
	u := &url.URL{Scheme: "file", Path: filepath.ToSlash(abs)}
	if filepath.VolumeName(abs) != "" {
		u.Path = "/" + u.Path
	}
	q := u.Query()
	q.Add("_pragma", "busy_timeout(5000)")
	q.Add("_pragma", "foreign_keys(1)")
	q.Add("_pragma", "trusted_schema(0)")
	// Allow SQLite to map up to 64 MiB of an existing local database on
	// demand. The OS shares read pages across the pool. Unmapped ranges
	// still use normal SQLite reads. Do not change migrations or remote files.
	if local, _ := fixedDrive(abs); local && !allowMigration {
		q.Add("_pragma", "mmap_size(67108864)")
	}
	u.RawQuery = q.Encode()
	db, err := sql.Open("sqlite", u.String())
	if err != nil {
		return nil, dbError(err)
	}
	db.SetMaxOpenConns(5)
	db.SetMaxIdleConns(5)
	ctx, cancel := context.WithCancel(context.Background())
	s := &Store{path: abs, db: db, ctx: ctx, cancel: cancel, writer: make(chan struct{}, 1), sessions: make(map[*Session]struct{}), allowMigration: allowMigration}
	s.writer <- struct{}{}
	if err = s.validate(); err != nil {
		cancel()
		db.Close()
		return nil, err
	}
	return s, nil
}

func (s *Store) Path() string { return s.path }

func (s *Store) InitiallyEmpty() bool { return s.initiallyEmpty }

func (s *Store) validate() error {
	var count int
	if err := s.db.QueryRowContext(s.ctx, "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='meta'").Scan(&count); err != nil {
		return dbError(err)
	}
	if count == 0 {
		if err := s.db.QueryRowContext(s.ctx, "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").Scan(&count); err != nil {
			return dbError(err)
		}
		if count != 0 {
			return errors.New("database contains records without supported metadata")
		}
		s.initiallyEmpty = true
		return nil
	}
	metadata, err := s.metadata()
	if err != nil {
		return err
	}
	if _, exists := metadata["retired_to"]; exists {
		return errors.New("database is retired; refusing to acquire execution ownership")
	}
	version := metadata["schema"]
	if version != "1" && version != "2" && version != "3" {
		return fmt.Errorf("unsupported database schema %q", version)
	}
	for _, key := range []string{"collaboration_schema", "persistence_schema", "work_objects_schema"} {
		if value, ok := metadata[key]; ok && value != "1" {
			return fmt.Errorf("unsupported %s %q", key, value)
		}
	}
	if version == "1" && !s.allowMigration {
		return errors.New("database schema 1 requires an explicit backed-up migration")
	}
	return s.InitializeCore()
}

func (s *Store) metadata() (map[string]string, error) {
	rows, err := s.db.QueryContext(s.ctx, "SELECT key,value FROM meta")
	if err != nil {
		return nil, dbError(err)
	}
	defer rows.Close()
	values := make(map[string]string)
	for rows.Next() {
		var key, value string
		if err = rows.Scan(&key, &value); err != nil {
			return nil, dbError(err)
		}
		values[key] = value
	}
	return values, dbError(rows.Err())
}

// InitializeCore finishes first-use initialization after the legacy schema has
// been created through a Go-owned session. It never changes old object versions.
func (s *Store) InitializeCore() error {
	tx, err := s.OpenSession(true)
	if err != nil {
		return err
	}
	defer tx.Close()
	if s.initiallyEmpty {
		if _, err = tx.Execute("CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL)", nil); err != nil {
			return err
		}
		if _, err = tx.Execute("INSERT OR IGNORE INTO meta VALUES('schema','2')", nil); err != nil {
			return err
		}
	}
	r, err := tx.Execute("SELECT value FROM meta WHERE key='schema'", nil)
	if err != nil {
		return err
	}
	version := ""
	if len(r.Rows) > 0 {
		version, _ = r.Rows[0][0].(string)
	}
	if version != "1" && version != "2" && version != "3" {
		return fmt.Errorf("unsupported database schema %q", version)
	}
	if version == "1" && !s.allowMigration && !s.initiallyEmpty {
		return errors.New("explicit migration required")
	}
	if _, err = tx.Execute("CREATE TABLE IF NOT EXISTS core_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL)", nil); err != nil {
		return err
	}
	if _, err = tx.Execute("INSERT OR IGNORE INTO core_meta VALUES('owner_epoch','0')", nil); err != nil {
		return err
	}
	if version == "1" {
		_, err = tx.Execute("UPDATE meta SET value='2' WHERE key='schema'", nil)
	}
	if version == "3" {
		err = partnerReadIndexes(tx)
	}
	if err != nil {
		return err
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	s.initiallyEmpty = false
	return nil
}

func (s *Store) Schema() (string, error) {
	var value string
	err := s.db.QueryRowContext(s.ctx, "SELECT value FROM meta WHERE key='schema'").Scan(&value)
	return value, dbError(err)
}

// Only schema 3 owns these tables. Existing installations build the indexes
// once, under the owner's writer lock. Keep the predicates in sync with the
// partner catalog, quota and session queries on the read side of the bridge.
func partnerReadIndexes(tx *Session) error {
	for _, q := range []string{
		// Startup checks every run and operation, even when its mode or
		// state is missing. Invalid data must still reach recovery.
		`CREATE INDEX IF NOT EXISTS core_partner_recovery ON core_partner_objects(
			kind,id,CASE WHEN json_valid(data) THEN json_extract(data,'$.state') END)
			WHERE kind IN ('run','operation')`,
		`CREATE INDEX IF NOT EXISTS core_partner_runs_models ON core_partner_objects(
			json_extract(data,'$.account_id'), json_extract(data,'$.release_id'), json_extract(data,'$.created') DESC)
			WHERE kind='run' AND json_valid(data)`,
		`CREATE INDEX IF NOT EXISTS core_partner_events_models ON core_partner_events(run_id,seq DESC)
			WHERE json_valid(data) AND (json_array_length(data,'$.models')>0
			OR json_array_length(data,'$.native.models.availableModels')>0 OR json_type(data,'$.native.configOptions')='array')`,
		`CREATE INDEX IF NOT EXISTS core_partner_runs_quota ON core_partner_objects(
			json_extract(data,'$.connection_id'), json_extract(data,'$.account_id'),
			CASE WHEN json_extract(data,'$.state') IN ('RUNNING','ERROR_RECEIVED') THEN 9223372036854775807
			ELSE max(coalesce(json_extract(data,'$.updated'),0),coalesce(json_extract(data,'$.created'),0)) END)
			WHERE kind='run' AND json_valid(data)`,
		`CREATE INDEX IF NOT EXISTS core_partner_runs_session ON core_partner_objects(
			json_extract(data,'$.session_id'), json_extract(data,'$.connection_id'))
			WHERE kind='run' AND json_valid(data)`,
		`CREATE INDEX IF NOT EXISTS core_partner_runs_attempt ON core_partner_objects(json_extract(data,'$.parent_attempt_id'))
			WHERE kind='run' AND json_valid(data)`,
		// Runtime attention checks only need ownership and state until a run
		// is selected. Keep prompts, responses and approvals out of the index.
		`CREATE INDEX IF NOT EXISTS core_partner_runs_monitor ON core_partner_objects(
			id, coalesce(json_extract(data,'$.parent_task_id'),NULL),
			coalesce(json_extract(data,'$.parent_attempt_id'),NULL),
			coalesce(json_extract(data,'$.parent_spec_hash'),NULL),
			coalesce(json_extract(data,'$.state'),NULL))
			WHERE kind='run' AND json_valid(data) AND json_extract(data,'$.mode')='run'`,
		// Match partner_usage._usage_runs. Only billing metadata is indexed.
		// Prompt excerpts are read separately for independent task titles.
		`CREATE INDEX IF NOT EXISTS core_partner_runs_meter ON core_partner_objects(
			id, coalesce(json_extract(data,'$.parent_task_id'),''),
			coalesce(json_object(
				'id',json_extract(data,'$.id'), 'mode',json_extract(data,'$.mode'),
				'account_id',json_extract(data,'$.account_id'), 'partner_id',json_extract(data,'$.partner_id'),
				'connection_id',json_extract(data,'$.connection_id'), 'parent_task_id',json_extract(data,'$.parent_task_id'),
				'parent_attempt_id',json_extract(data,'$.parent_attempt_id'), 'project_id',json_extract(data,'$.project_id'),
				'state',json_extract(data,'$.state'), 'created',json_extract(data,'$.created'), 'updated',json_extract(data,'$.updated'),
				'secret_version',json_extract(data,'$.secret_version'), 'api_provider',json_extract(data,'$.api_provider'),
				'resolved_model',json_extract(data,'$.resolved_model'), 'local_exit_confirmed',json_extract(data,'$.local_exit_confirmed'),
				'connection_snapshot',json_object('route',json_extract(data,'$.connection_snapshot.route'),
					'model',json_extract(data,'$.connection_snapshot.model'),
					'api_provider',json_extract(data,'$.connection_snapshot.api_provider'),
					'driver_provider',json_extract(data,'$.connection_snapshot.driver_provider')),
				'result',json_object('model',json_extract(data,'$.result.model'),'usage',data->'$.result.usage')),NULL))
			WHERE kind='run' AND json_valid(data) AND json_extract(data,'$.mode')='run'`,
		`CREATE INDEX IF NOT EXISTS core_partner_events_compaction ON core_partner_events(run_id,seq)
			WHERE json_valid(data) AND (json_extract(data,'$.native.method')='turn/started'
			OR (json_extract(data,'$.native.method')='item/completed' AND json_extract(data,'$.native.params.item.type')='contextCompaction')
			OR (json_extract(data,'$.native.method')='session.event' AND
				(json_extract(data,'$.native.params.event.type') IN ('turn/start','compaction/start','compaction/summary','compaction/end')
				OR json_extract(data,'$.native.params.event.data.source.kind')='compact-checkpoint')))`,
		`CREATE INDEX IF NOT EXISTS core_partner_events_intent ON core_partner_events(run_id)
			WHERE json_valid(data) AND json_extract(data,'$.kind')='model_request_intent'`,
		`CREATE INDEX IF NOT EXISTS core_partner_events_notice ON core_partner_events(run_id,json_extract(data,'$.request_id'),at)
			WHERE json_valid(data) AND json_extract(data,'$.type') IN ('approval','input')`,
		`CREATE INDEX IF NOT EXISTS core_partner_events_steer ON core_partner_events(run_id,seq)
			WHERE json_valid(data) AND data->>'$.kind' IN ('workspace_steer_requested','workspace_steer_receipt')`,
		// Index only protocol IDs, lifecycle, model/tool names and usage receipts.
		// Match usage_calls._events. No text, arguments or tool results.
		`CREATE INDEX IF NOT EXISTS core_partner_events_call_facts ON core_partner_events(run_id,seq,at,
			coalesce(json_extract(data,'$.partner_id'),NULL),
			coalesce(json_extract(data,'$.run_id'),NULL),
			coalesce(json_extract(data,'$.session_id'),NULL),
			coalesce(json_extract(data,'$.kind'),NULL),
			coalesce(json_extract(data,'$.native.method'),NULL),
			coalesce(json_extract(data,'$.native.type'),NULL),
			coalesce(json_extract(data,'$.native.params.threadId'),json_extract(data,'$.native.params.sessionId'),
			         json_extract(data,'$.native.session_id')),
			coalesce(json_extract(data,'$.turn_id'),json_extract(data,'$.native.params.turnId'),
			         json_extract(data,'$.native.params.turn.id')),
			coalesce(json_extract(data,'$.native.params.event.type'),json_extract(data,'$.native.params.update.sessionUpdate'),
			         json_extract(data,'$.native.params.type')),
			coalesce(json_extract(data,'$.native.params.item.id'),json_extract(data,'$.native.params.itemId'),
			         json_extract(data,'$.native.params.event.data.call.callId'),json_extract(data,'$.native.params.event.data.call.toolCallId'),
			         json_extract(data,'$.native.params.event.data.call.id'),json_extract(data,'$.native.params.event.data.message.toolCallId'),
			         json_extract(data,'$.native.params.event.data.message.callId'),json_extract(data,'$.native.params.event.data.toolCallId'),
			         json_extract(data,'$.native.params.event.data.callId'),json_extract(data,'$.native.params.event.data.id'),
			         json_extract(data,'$.native.params.update.toolCallId'),json_extract(data,'$.native.params.payload.toolCallId')),
			coalesce(json_extract(data,'$.native.params.item.type'),NULL),
			coalesce(json_extract(data,'$.native.params.item.tool'),json_extract(data,'$.native.params.event.data.call.name'),
			         json_extract(data,'$.native.params.event.data.call.toolName'),json_extract(data,'$.native.params.event.data.name'),
			         json_extract(data,'$.native.params.event.data.toolName'),json_extract(data,'$.native.params.update._meta.toolName'),
			         json_extract(data,'$.native.params.update.kind'),json_extract(data,'$.native.params.payload.toolName')),
			coalesce(json_extract(data,'$.native.params.item.status'),json_extract(data,'$.native.params.update.status'),
			         json_extract(data,'$.native.params.payload.kind'),json_extract(data,'$.native.params.turn.status'),
			         json_extract(data,'$.native.params.event.data.reason.kind'),json_extract(data,'$.native.subtype')),
			coalesce(json_extract(data,'$.native.params.event.data.message.id'),json_extract(data,'$.native.message.id'),
			         json_extract(data,'$.native.params.update._meta.message_id'),json_extract(data,'$.native.params.update.messageId')),
			coalesce(json_extract(data,'$.native.params.event.data.message.source.model'),json_extract(data,'$.native.message.model'),
			         json_extract(data,'$.native.params.update._meta.model')),
			coalesce(json_extract(data,'$.native.params.event.data.usage'),json_extract(data,'$.native.message.usage'),
			         json_extract(data,'$.native.params.update._meta.usage')))
			WHERE json_valid(data) AND (
				json_extract(data,'$.kind')='native_turn_bound'
				OR (json_extract(data,'$.kind')='model_usage' AND json_extract(data,'$.request_id') IS NOT NULL
				  AND coalesce(json_extract(data,'$.protocol'),'') NOT IN ('search','models','fetch')
				  AND NOT (coalesce(json_extract(data,'$.protocol'),'')='generate_content'
				        AND json_extract(data,'$.operation') IS NULL AND json_extract(data,'$.response_id') IS NULL
				        AND json_extract(data,'$.actual_model') IS NULL AND json_extract(data,'$.usage') IS NULL)
				  AND coalesce(json_extract(data,'$.operation'),'')!='countTokens' AND coalesce(json_extract(data,'$.credit_free'),0)=0)
				OR (json_extract(data,'$.kind')='native_event' AND (
				  json_extract(data,'$.native.method') IN ('item/started','item/completed','turn/completed')
				  OR json_extract(data,'$.native.params.event.type') IN ('tool/call','tool/result','assistant/message','turn/end')
				  OR json_extract(data,'$.native.params.update.sessionUpdate') IN ('tool_call','tool_call_update')
				  OR (json_extract(data,'$.native.params.update.sessionUpdate')='agent_message_chunk'
				      AND coalesce(json_extract(data,'$.native.params.update._meta.usage'),
				          json_extract(data,'$.native.params.event.data.usage'),json_extract(data,'$.native.message.usage')) IS NOT NULL)
				  OR json_extract(data,'$.native.params.type') IN ('tool.updated','turn.completed')
				  OR json_extract(data,'$.native.type') IN ('assistant','user','result'))))`,
		// Cover the fields reconciled in partner_usage._usage_events, without
		// indexing prompts, messages, tool output or the full native event.
		`CREATE INDEX IF NOT EXISTS core_partner_events_meters ON core_partner_events(run_id,seq,at,
			coalesce(json_extract(data,'$.kind'),NULL),
			coalesce(json_extract(data,'$.type'),NULL),
			CASE WHEN json_extract(data,'$.kind') IN ('model_request_intent','model_usage') THEN json_object(
				'request_id',json_extract(data,'$.request_id'), 'binding',json_extract(data,'$.binding'),
				'api_provider', CASE WHEN json_type(data,'$.api_provider') IS NOT NULL THEN json_extract(data,'$.api_provider')
					ELSE json_extract(data,'$.provider') END,
				'provider_reported',coalesce(json_type(data,'$.api_provider'),json_type(data,'$.provider')) IS NOT NULL,
				'usage',json_extract(data,'$.usage'), 'usage_incomplete',json_type(data,'$.usage_complete')='false',
				'protocol',json_extract(data,'$.protocol'), 'actual_model',coalesce(json_extract(data,'$.actual_model'),json_extract(data,'$.model')))
			END,
			coalesce(CASE WHEN json_extract(data,'$.native.params.update.sessionUpdate') IS NULL
				OR json_extract(data,'$.native.params.update.sessionUpdate')='turn_completed'
				THEN nullif(nullif(data -> '$.native.params.update.usage','null'),'{}') END,
				nullif(nullif(data -> '$.native._meta.usage','null'),'{}'),
				nullif(data -> '$.native.params.tokenUsage','null')),
			CASE WHEN json_extract(data,'$.native.params.event.type')='assistant/message'
				THEN nullif(data -> '$.native.params.event.data.usage','null')
				WHEN json_extract(data,'$.native.params.update.sessionUpdate')='agent_message_chunk'
				THEN nullif(data -> '$.native.params.update._meta.usage','null') END,
			coalesce(json_extract(data,'$.native.params.event.type'),NULL),
			CASE WHEN json_extract(data,'$.native.params.event.type')='assistant/message'
				THEN json_extract(data,'$.native.params.event.data.message.id')
				ELSE coalesce(json_extract(data,'$.native.params.update.messageId'),json_extract(data,'$.native.params.update._meta.message_id')) END,
			coalesce(json_extract(data,'$.native.params.event.data.message.source.model'),NULL))
			WHERE json_valid(data) AND (json_extract(data,'$.kind') IN ('model_request_intent','model_usage')
				OR json_extract(data,'$.type')='result' OR json_type(data,'$.native.params.update.usage') IS NOT NULL
				OR json_type(data,'$.native._meta.usage') IS NOT NULL OR json_type(data,'$.native.params.tokenUsage') IS NOT NULL
				OR json_type(data,'$.native.params.event.data.usage') IS NOT NULL
				OR json_type(data,'$.native.params.update._meta.usage') IS NOT NULL)`,
		`DROP INDEX IF EXISTS core_partner_events_usage`,
	} {
		if _, err := tx.Execute(q, nil); err != nil {
			return err
		}
	}
	return nil
}

// MigratePartners is explicitly invoked offline under the existing owner lock.
// Normal startup never upgrades schema 2 to schema 3.
func (s *Store) MigratePartners() error {
	tx, err := s.OpenSession(true)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	r, err := tx.Execute("SELECT value FROM meta WHERE key='schema'", nil)
	if err != nil {
		return err
	}
	if len(r.Rows) != 1 || (r.Rows[0][0] != "2" && r.Rows[0][0] != "3") {
		return errors.New("partner migration requires storage schema 2 or 3")
	}
	for _, q := range []string{
		`CREATE TABLE IF NOT EXISTS core_partner_objects(kind TEXT NOT NULL,id TEXT NOT NULL,revision INTEGER NOT NULL,data TEXT NOT NULL,updated REAL NOT NULL,PRIMARY KEY(kind,id))`,
		`CREATE TABLE IF NOT EXISTS core_partner_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,run_id TEXT NOT NULL,at REAL NOT NULL,data TEXT NOT NULL)`,
		`CREATE INDEX IF NOT EXISTS core_partner_events_run ON core_partner_events(run_id,seq)`,
		`INSERT OR REPLACE INTO core_meta VALUES('partners_schema','1')`,
		`UPDATE meta SET value='3' WHERE key='schema'`,
	} {
		if _, err = tx.Execute(q, nil); err != nil {
			return err
		}
	}
	if err := partnerReadIndexes(tx); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *Store) OwnerEpoch() (int64, error) {
	var value int64
	err := s.db.QueryRowContext(s.ctx, "SELECT CAST(value AS INTEGER) FROM core_meta WHERE key='owner_epoch'").Scan(&value)
	return value, dbError(err)
}

func (s *Store) AdvanceOwnerEpoch() (int64, error) {
	tx, err := s.OpenSession(true)
	if err != nil {
		return 0, err
	}
	defer tx.Close()
	if _, err = tx.Execute("UPDATE core_meta SET value=CAST(CAST(value AS INTEGER)+1 AS TEXT) WHERE key='owner_epoch'", nil); err != nil {
		return 0, err
	}
	r, err := tx.Execute("SELECT CAST(value AS INTEGER) FROM core_meta WHERE key='owner_epoch'", nil)
	if err != nil {
		return 0, err
	}
	if len(r.Rows) != 1 {
		return 0, errors.New("owner epoch is missing")
	}
	epoch, ok := r.Rows[0][0].(int64)
	if !ok {
		return 0, errors.New("invalid owner epoch")
	}
	return epoch, tx.Commit()
}

func (s *Store) OpenSession(write bool) (*Session, error) {
	if write {
		select {
		case <-s.writer:
		case <-s.ctx.Done():
			return nil, errors.New("store is closed")
		}
	}
	releaseWriter := func() {
		if write {
			s.writer <- struct{}{}
		}
	}
	conn, err := s.db.Conn(s.ctx)
	if err != nil {
		releaseWriter()
		return nil, dbError(err)
	}
	queryOnly, begin := "ON", "BEGIN"
	if write {
		queryOnly, begin = "OFF", "BEGIN IMMEDIATE"
	}
	if _, err = conn.ExecContext(s.ctx, "PRAGMA query_only="+queryOnly); err != nil {
		conn.Close()
		releaseWriter()
		return nil, dbError(err)
	}
	if _, err = conn.ExecContext(s.ctx, begin); err != nil {
		conn.Close()
		releaseWriter()
		return nil, dbError(err)
	}
	var baseline int64
	if err = conn.QueryRowContext(s.ctx, "SELECT total_changes()").Scan(&baseline); err != nil {
		conn.ExecContext(context.Background(), "ROLLBACK")
		conn.Close()
		releaseWriter()
		return nil, dbError(err)
	}
	tx := &Session{store: s, conn: conn, write: write, transaction: true, baseline: baseline}
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		tx.Close()
		return nil, errors.New("store is closed")
	}
	s.sessions[tx] = struct{}{}
	s.mu.Unlock()
	return tx, nil
}

func (s *Store) Close() error {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil
	}
	s.closed = true
	s.cancel()
	active := make([]*Session, 0, len(s.sessions))
	for tx := range s.sessions {
		active = append(active, tx)
	}
	s.mu.Unlock()
	for _, tx := range active {
		tx.Close()
	}
	return s.db.Close()
}

type Session struct {
	store       *Store
	conn        *sql.Conn
	write       bool
	mu          sync.Mutex
	transaction bool
	baseline    int64
	closed      bool
}

func (tx *Session) InTransaction() bool {
	tx.mu.Lock()
	defer tx.mu.Unlock()
	return tx.transaction && !tx.closed
}

func normalizeArgs(args []any) ([]any, error) {
	values := make([]any, len(args))
	for i, value := range args {
		if number, ok := value.(json.Number); ok {
			if integer, err := number.Int64(); err == nil {
				values[i] = integer
			} else {
				if !strings.ContainsAny(string(number), ".eE") {
					return nil, errors.New("integer is outside SQLite's signed 64-bit range")
				}
				decimal, err := number.Float64()
				if err != nil {
					return nil, err
				}
				values[i] = decimal
			}
		} else {
			values[i] = value
		}
	}
	return values, nil
}

func statementVerb(query string) string {
	text := strings.TrimSpace(query)
	for strings.HasPrefix(text, "--") || strings.HasPrefix(text, "/*") {
		if strings.HasPrefix(text, "--") {
			n := strings.IndexByte(text, '\n')
			if n < 0 {
				return ""
			}
			text = strings.TrimSpace(text[n+1:])
		} else {
			n := strings.Index(text, "*/")
			if n < 0 {
				return ""
			}
			text = strings.TrimSpace(text[n+2:])
		}
	}
	fields := strings.Fields(text)
	if len(fields) == 0 {
		return ""
	}
	return strings.ToUpper(fields[0])
}

func (tx *Session) Execute(query string, args []any) (Result, error) {
	tx.mu.Lock()
	defer tx.mu.Unlock()
	result := Result{Columns: []string{}, Rows: [][]any{}, RowCount: -1, InTransaction: tx.transaction}
	if tx.closed {
		return result, errors.New("database session is closed")
	}
	values, err := normalizeArgs(args)
	if err != nil {
		return result, err
	}
	rows, err := tx.conn.QueryContext(tx.store.ctx, query, values...)
	if err != nil {
		return result, dbError(err)
	}
	result.Columns, err = rows.Columns()
	if err != nil {
		rows.Close()
		return result, dbError(err)
	}
	pointers := make([]any, len(result.Columns))
	for rows.Next() {
		row := make([]any, len(result.Columns))
		for i := range row {
			pointers[i] = &row[i]
		}
		if err = rows.Scan(pointers...); err != nil {
			rows.Close()
			return result, dbError(err)
		}
		for i, value := range row {
			if raw, ok := value.([]byte); ok {
				row[i] = append([]byte(nil), raw...)
			}
		}
		result.Rows = append(result.Rows, row)
	}
	err = rows.Err()
	closeErr := rows.Close()
	if err != nil {
		return result, dbError(err)
	}
	if closeErr != nil {
		return result, dbError(closeErr)
	}
	verb := statementVerb(query)
	switch verb {
	case "COMMIT", "END":
		tx.transaction = false
	case "ROLLBACK":
		if !strings.Contains(strings.ToUpper(query), " TO ") {
			tx.transaction = false
		}
	case "BEGIN", "SAVEPOINT":
		tx.transaction = true
	}
	var changes, total int64
	err = tx.conn.QueryRowContext(tx.store.ctx, "SELECT last_insert_rowid(),changes(),total_changes()").Scan(&result.LastRowID, &changes, &total)
	if err != nil {
		return result, dbError(err)
	}
	if verb == "INSERT" || verb == "UPDATE" || verb == "DELETE" || verb == "REPLACE" {
		result.RowCount = changes
	}
	result.TotalChanges = total - tx.baseline
	result.InTransaction = tx.transaction
	return result, nil
}

// In rollback-journal mode a reader can outlive the 5 s busy handler.
// COMMIT returning SQLITE_BUSY leaves the transaction open. Retry only
// COMMIT on this connection, never the caller's writes or launch actions.
func (tx *Session) commitTransaction() error {
	ctx, cancel := context.WithTimeout(context.Background(), 18*time.Second)
	defer cancel()
	for attempt := 1; ; attempt++ {
		_, err := tx.conn.ExecContext(ctx, "COMMIT")
		var busy *sqlite.Error
		if attempt >= 3 || !tx.write || !errors.As(err, &busy) || busy.Code() != 5 || ctx.Err() != nil {
			return err
		}
	}
}

func (tx *Session) rollbackTransaction() error {
	// A failed COMMIT may have exhausted its context. Give cleanup its own
	// deadline and never return a possibly open transaction to the pool.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, err := tx.conn.ExecContext(ctx, "ROLLBACK")
	if err != nil {
		_ = tx.conn.Raw(func(any) error { return driver.ErrBadConn })
	}
	return err
}

func (tx *Session) finish(commit bool) error {
	tx.mu.Lock()
	if tx.closed {
		tx.mu.Unlock()
		return nil
	}
	var err error
	if tx.transaction {
		if commit {
			err = tx.commitTransaction()
			if err != nil {
				_ = tx.rollbackTransaction()
			}
		} else {
			err = tx.rollbackTransaction()
		}
	}
	tx.transaction = false
	tx.closed = true
	closeErr := tx.conn.Close()
	tx.mu.Unlock()
	tx.store.mu.Lock()
	delete(tx.store.sessions, tx)
	tx.store.mu.Unlock()
	if tx.write {
		tx.store.writer <- struct{}{}
	}
	if err != nil {
		return dbError(err)
	}
	return dbError(closeErr)
}

func (tx *Session) Commit() error   { return tx.finish(true) }
func (tx *Session) Rollback() error { return tx.finish(false) }
func (tx *Session) Close() error    { return tx.Rollback() }

// Backup copies a committed snapshot using SQLite's online backup API, with a
// separate connection so an open command-registration transaction is not joined.
func (s *Store) Backup(target string) error {
	abs, err := filepath.Abs(target)
	if err != nil {
		return err
	}
	if strings.EqualFold(abs, s.path) {
		return errors.New("backup target is the active database")
	}
	if _, err = os.Lstat(abs); err == nil {
		return errors.New("backup target already exists")
	} else if !os.IsNotExist(err) {
		return err
	}
	if err = os.MkdirAll(filepath.Dir(abs), 0700); err != nil {
		return err
	}
	conn, err := s.db.Conn(s.ctx)
	if err != nil {
		return dbError(err)
	}
	defer conn.Close()
	return dbError(conn.Raw(func(raw any) error {
		backuper, ok := raw.(interface {
			NewBackup(string) (*sqlite.Backup, error)
		})
		if !ok {
			return errors.New("SQLite driver does not expose its backup API")
		}
		backup, err := backuper.NewBackup(abs)
		if err != nil {
			return err
		}
		defer backup.Finish()
		for {
			more, err := backup.Step(256)
			if err != nil {
				return err
			}
			if !more {
				return nil
			}
			select {
			case <-s.ctx.Done():
				return s.ctx.Err()
			default:
			}
		}
	}))
}
