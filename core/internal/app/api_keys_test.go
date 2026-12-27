package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	"workdesk/core/internal/storage"
)

type keyHarness struct {
	*App
	t      *testing.T
	vault  map[string]string
	legacy map[string]string
}

func newKeyHarness(t *testing.T) *keyHarness {
	a := partnerFixture(t)
	if err := a.write(func(s *storage.Session) error {
		_, err := s.Execute("CREATE TABLE IF NOT EXISTS collaboration(kind TEXT,id TEXT PRIMARY KEY,data TEXT,updated REAL)", nil)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	return &keyHarness{a, t, map[string]string{}, map[string]string{}}
}

// Only a test vault is consulted. Neither the model, Python executable nor
// any credential profile on this computer participates in these tests.
func (h *keyHarness) call(_ context.Context, method string, params, out any) error {
	p := params.(map[string]any)
	dest := str(p["account_id"]) + ":" + str(p["version"])
	source := str(p["source_account_id"]) + ":" + str(p["source_version"])
	legacy := h.legacy[str(p["provider"])]
	secret := str(p["key"])
	switch method {
	case "partner.secret.retire":
		*out.(*map[string]any) = map[string]any{"retired": true}
	case "partner.secret.legacy-ready":
		*out.(*map[string]any) = map[string]any{"available": legacy != ""}
	case "partner.secret.valid-chat":
		*out.(*map[string]any) = map[string]any{"available": h.vault[dest] != ""}
	case "partner.secret.matches":
		*out.(*map[string]any) = map[string]any{"matches": h.vault[dest] == secret}
	case "partner.secret.legacy-matches":
		*out.(*map[string]any) = map[string]any{"matches": legacy == secret}
	case "partner.secret.same":
		*out.(*map[string]any) = map[string]any{"matches": h.vault[dest] != "" && h.vault[dest] == h.vault[source]}
	case "partner.secret.store", "partner.secret.reuse", "partner.secret.reuse-legacy":
		if method == "partner.secret.reuse" {
			secret = h.vault[source]
		}
		if method == "partner.secret.reuse-legacy" {
			secret = legacy
		}
		if secret == "" || (h.vault[dest] != "" && h.vault[dest] != secret) {
			return errors.New("invalid fixture vault alias")
		}
		h.vault[dest] = secret
	default:
		h.t.Fatalf("unexpected vault operation %q", method)
	}
	return nil
}

func (h *keyHarness) do(in map[string]any) map[string]any {
	h.t.Helper()
	result, err := h.apiKeys(context.Background(), in, h.call)
	if err != nil {
		h.t.Fatal(err)
	}
	return result
}

func (h *keyHarness) reject(in map[string]any) {
	h.t.Helper()
	if _, err := h.apiKeys(context.Background(), in, h.call); err == nil {
		h.t.Fatalf("%v should have failed", in["action"])
	}
}

func (h *keyHarness) entry(id string) map[string]any {
	h.t.Helper()
	for _, key := range h.do(nil)["keys"].([]map[string]any) {
		if key["id"] == id {
			return key
		}
	}
	h.t.Fatal("key not registered")
	return nil
}

func keyCreate(name, secret string) map[string]any {
	return map[string]any{"id": ID(), "action": "create", "provider": "deepseek", "name": name, "key": secret}
}
func (h *keyHarness) edit(action, id string, extra map[string]any) map[string]any {
	row := h.entry(id)
	in := map[string]any{"id": ID(), "action": action, "provider": row["provider"], "key_id": id, "revision": row["revision"]}
	for field, value := range extra {
		in[field] = value
	}
	return in
}

func TestAPIKeysNamesReuseReplayAndLedgerPrivacy(t *testing.T) {
	h := newKeyHarness(t)
	if rows := h.do(nil); len(rows["providers"].([]map[string]any)) != 8 || len(rows["keys"].([]map[string]any)) != 0 {
		t.Fatal("catalog did not start empty")
	}
	in := keyCreate("qwe", "private-fixture-only-1")
	first := h.do(in)
	id := str(first["key_id"])
	if id != apiKeyID("deepseek", str(in["id"])) || first["name"] != "qwe" || h.entry(id)["chat"] != false {
		t.Fatal("create selected or misidentified a key")
	}
	if h.do(in)["key_id"] != id {
		t.Fatal("replay lost receipt")
	}
	in["key"] = "private-fixture-only-2"
	h.reject(in)
	duplicate := h.do(keyCreate("second-name", "private-fixture-only-1"))
	if duplicate["key_id"] != id || duplicate["reused"] != true || len(h.vault) != 1 {
		t.Fatal("same provider secret was duplicated")
	}
	h.reject(keyCreate("QWE", "private-fixture-only-2"))
	h.reject(keyCreate("private-fixture-only-2", "private-fixture-only-2"))
	second := h.do(keyCreate("", "private-fixture-only-2"))
	if second["name"] != "DeepSeek-API-002" {
		t.Fatal(second)
	}
	h.reject(h.edit("rename", id, map[string]any{"name": second["name"]}))
	h.reject(h.edit("rename", id, map[string]any{"name": "private-fixture-only-1"}))
	secondID := str(second["key_id"])
	h.reject(h.edit("delete", secondID, nil))
	del := h.edit("delete", secondID, map[string]any{"confirm": true})
	h.do(del)
	h.do(del)
	if h.do(keyCreate("", "private-fixture-only-3"))["name"] != "DeepSeek-API-003" {
		t.Fatal("deleted ordinal reused")
	}
	other := keyCreate("", "private-fixture-only-4")
	other["provider"] = "xai"
	if h.do(other)["name"] != "xAI-API-001" {
		t.Fatal("provider serials were not independent")
	}
	db, err := h.query("SELECT data FROM core_partner_objects UNION ALL SELECT receipt FROM commands")
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal([]any{db, h.do(nil)})
	if strings.Contains(string(raw), "private-fixture-only") {
		t.Fatal("key text leaked into database or response")
	}
	raw, _ = json.Marshal(h.do(nil))
	if strings.Contains(string(raw), "secret_version") || strings.Contains(string(raw), str(in["id"])) {
		t.Fatal("vault reference leaked to UI")
	}
}

func TestAPIKeysWorkChatSwitchesPreserveHistoryAndBalance(t *testing.T) {
	h := newKeyHarness(t)
	first := keyCreate("qwe", "private-first")
	v := str(first["id"])
	id := str(h.do(first)["key_id"])
	second := str(h.do(keyCreate("asd", "private-second"))["key_id"])
	claude := newGenericPartnerAPIAccount(t, h.App, "claude", "deepseek")
	deepseek := newGenericPartnerAPIAccount(t, h.App, "deepseek", "deepseek")
	official := newPartnerAccount(t, h.App, "codex", "official_login", "official")
	other := newGenericPartnerAPIAccount(t, h.App, "codex", "openai")
	bind := func(key, account string) map[string]any {
		return h.edit("bind-work", key, map[string]any{"account_id": account})
	}
	for _, account := range []string{official, other} {
		h.reject(bind(id, account))
	}
	h.do(bind(id, claude))
	if h.entry(id)["chat"] != false {
		t.Fatal("Work binding selected Chat")
	}
	h.do(h.edit("bind-chat", id, nil))
	stale := h.edit("delete", id, map[string]any{"confirm": true})
	h.do(bind(id, deepseek))
	h.reject(stale)
	if row := h.entry(id); row["chat"] != true || !reflect.DeepEqual(row["partners"], []string{"claude", "deepseek"}) || len(row["account_ids"].([]string)) != 2 {
		t.Fatal(row)
	}
	if err := h.write(func(s *storage.Session) error {
		return putMemoryObject(s, "api_credit", "balance", map[string]any{"id": "balance", "provider": "deepseek", "binding": v, "remaining": "42", "revision": 5, "prices": []string{"retained"}})
	}); err != nil {
		t.Fatal(err)
	}
	h.do(h.edit("rename", id, map[string]any{"name": "共用"}))
	if k := readPartnerObject(t, h.App, apiKeyKind, id); k["secret_version"] != v || k["name"] != "共用" {
		t.Fatal("renaming rotated the key")
	}
	rows, err := h.query("SELECT data FROM collaboration WHERE id='balance'")
	var credit map[string]any
	if err != nil || len(rows) != 1 || json.Unmarshal([]byte(str(rows[0]["data"])), &credit) != nil ||
		credit["remaining"] != "42" || credit["label"] != "DeepSeek · 共用" || number(credit["revision"]) != 5 || len(credit["prices"].([]any)) != 1 {
		t.Fatal("renaming changed the ledger", err, rows)
	}
	h.do(h.edit("bind-chat", second, nil))
	if readPartnerObject(t, h.App, "account", claude)["secret_version"] != v || h.entry(id)["chat"] != false {
		t.Fatal("Chat changed Work")
	}
	h.do(h.edit("bind-chat", id, nil))
	h.do(bind(second, claude))
	if h.entry(id)["chat"] != true || readPartnerObject(t, h.App, "account", deepseek)["secret_version"] != v || h.entry(second)["chat"] != false {
		t.Fatal("single Work reassignment affected another source")
	}
	runID := ID()
	putPartnerFixture(t, h.App, "run", map[string]any{"id": runID, "state": "COMPLETED", "api_key_id": id, "account_id": deepseek, "secret_version": v})
	h.do(h.edit("delete", id, map[string]any{"confirm": true}))
	if readPartnerObject(t, h.App, "run", runID)["api_key_id"] != id || readPartnerObject(t, h.App, "account", deepseek)["key_ready"] != false ||
		readPartnerObject(t, h.App, "account", claude)["key_ready"] != true || readPartnerObject(t, h.App, chatKeyKind, "deepseek")["mode"] != "none" || h.entry(second)["chat"] != false {
		t.Fatal("deleting removed history, switched to another key or retained an active reference")
	}
}

func TestAPIKeysMigrationAndLegacyBindings(t *testing.T) {
	h := newKeyHarness(t)
	h.legacy["deepseek"] = "private-legacy"
	old, version := ID(), ID()
	putPartnerFixture(t, h.App, "account", map[string]any{"id": old, "kind": "deepseek_api", "partner_id": "claude", "secret_version": version, "key_ready": true, "state": "VERIFIED"})
	h.vault[old+":"+version] = "private-old-work"
	legacyID := apiKeyID("deepseek", legacyAPIKeyVersion("deepseek"))
	legacy := h.entry(legacyID)
	if legacy["legacy"] != true || legacy["name"] != "DeepSeek-API-002" || legacy["chat"] != true || len(h.vault) != 1 {
		t.Fatal("legacy binding was not identified safely")
	}
	if h.do(keyCreate("", "private-legacy"))["key_id"] != legacyID || len(h.vault) != 1 {
		t.Fatal("legacy duplicate was registered twice")
	}
	h.do(h.edit("bind-work", legacyID, map[string]any{"account_id": old}))
	if h.vault[old+":"+legacyAPIKeyVersion("deepseek")] != "private-legacy" {
		t.Fatal("legacy not copied to selected Work account")
	}
	h.do(h.edit("delete", legacyID, map[string]any{"confirm": true}))
	if h.legacy["deepseek"] != "private-legacy" || len(h.do(nil)["keys"].([]map[string]any)) != 1 || h.entry(apiKeyID("deepseek", version))["chat"] != false {
		t.Fatal("legacy deletion changed the original file or fell back to another key")
	}
}

func TestAPIKeysPinOriginalImplicitChatAndRejectBusyChanges(t *testing.T) {
	h := newKeyHarness(t)
	old, version := ID(), ID()
	work := map[string]any{"id": old, "kind": "deepseek_api", "partner_id": "claude", "secret_version": version, "key_ready": true, "state": "VERIFIED"}
	putPartnerFixture(t, h.App, "account", work)
	h.vault[old+":"+version] = "private-old-work"
	id := apiKeyID("deepseek", version)
	next := str(h.do(keyCreate("new", "private-new"))["key_id"])
	if h.entry(id)["chat"] != true {
		t.Fatal("old implicit Chat not found")
	}
	bind := h.edit("bind-work", next, map[string]any{"account_id": old})
	remove := h.edit("delete", id, map[string]any{"confirm": true})
	run := map[string]any{"id": ID(), "state": "RUNNING", "account_id": old}
	putPartnerFixture(t, h.App, "run", run)
	h.reject(bind)
	h.reject(remove)
	run["state"] = "COMPLETED"
	putPartnerFixture(t, h.App, "run", run)
	save := func(kind string, data map[string]any) {
		t.Helper()
		if err := h.write(func(s *storage.Session) error { return putMemoryObject(s, kind, kind, data) }); err != nil {
			t.Fatal(err)
		}
	}
	save("ui_chat_turn", map[string]any{"state": "RESERVED", "provider": "deepseek"})
	h.reject(h.edit("bind-chat", next, nil))
	h.reject(bind)
	h.reject(remove)
	save("ui_chat_turn", map[string]any{"state": "COMPLETED", "provider": "deepseek"})
	save("api_credit", map[string]any{"provider": "deepseek", "binding": version, "hold": "test-hold"})
	h.reject(remove)
	save("api_credit", map[string]any{"provider": "deepseek", "binding": version})
	h.do(bind)
	if selection := readPartnerObject(t, h.App, chatKeyKind, "deepseek"); selection["mode"] != "chat" || selection["secret_version"] != version || h.entry(id)["chat"] != true {
		t.Fatal("Work replacement moved old implicit Chat")
	}
}

func TestAPIKeysRejectViewerMutation(t *testing.T) {
	h := newKeyHarness(t)
	request := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:18765/api/v1/api-keys", strings.NewReader("{}"))
	request.Header.Set("Authorization", "Bearer "+h.Viewer)
	response := httptest.NewRecorder()
	h.BindPort("18765").ServeHTTP(response, request)
	if response.Code != http.StatusForbidden {
		t.Fatal("viewer could modify credentials")
	}
}

func TestAPIKeysRetireOnlyAfterCommitAndRetryIncompleteVaultWrite(t *testing.T) {
	h := newKeyHarness(t)
	created := keyCreate("one", "fixture-retire")
	id := str(h.do(created)["key_id"])
	remove := h.edit("delete", id, map[string]any{"confirm": true})
	calls := 0
	call := func(ctx context.Context, method string, params, out any) error {
		if method == "partner.secret.retire" {
			calls++
			if params.(map[string]any)["version"] != created["id"] || readPartnerObject(t, h.App, apiKeyKind, id)["deleted"] != true {
				t.Fatal("vault retirement ran before the owning database committed")
			}
			if calls == 1 {
				return errors.New("temporary fixture vault failure")
			}
		}
		return h.call(ctx, method, params, out)
	}
	sql := func(query string) {
		t.Helper()
		if err := h.write(func(s *storage.Session) error { _, err := s.Execute(query, nil); return err }); err != nil {
			t.Fatal(err)
		}
	}
	sql("CREATE TRIGGER test_block_receipt BEFORE INSERT ON commands BEGIN SELECT RAISE(ABORT,'blocked'); END")
	if _, err := h.apiKeys(context.Background(), remove, call); err == nil || calls != 0 || readPartnerObject(t, h.App, apiKeyKind, id)["deleted"] == true {
		t.Fatal("failed delete removed an active key")
	}
	sql("DROP TRIGGER test_block_receipt")
	if _, err := h.apiKeys(context.Background(), remove, call); !errors.Is(err, errAPIKeyRetirementPending) || calls != 1 || readPartnerObject(t, h.App, apiKeyKind, id)["retire_pending"] != true {
		t.Fatal("vault failure was not recoverable", err)
	}
	if _, err := h.apiKeys(context.Background(), nil, call); err != nil || calls != 2 || readPartnerObject(t, h.App, apiKeyKind, id)["retire_pending"] != nil {
		t.Fatal("reopening the catalog did not finish vault retirement", err)
	}
}
