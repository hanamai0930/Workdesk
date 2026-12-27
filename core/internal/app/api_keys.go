package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"

	"workdesk/core/internal/storage"
)

const apiKeyKind = "api-key"
const apiKeyCommand = "api-key.manage"

// Key identities derive exclusively from non-secret version references. The
// original account remains a vault address even when the account is rebound.
func apiKeyID(provider, version string) string {
	sum := sha256.Sum256([]byte(provider + ":" + version))
	return "key-" + hex.EncodeToString(sum[:16])
}

func legacyAPIKeyVersion(provider string) string {
	sum := sha256.Sum256([]byte(provider + ":legacy"))
	sum[6], sum[8] = sum[6]&15|64, sum[8]&63|128
	h := hex.EncodeToString(sum[:16])
	return h[:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:]
}

var apiKeyProviders = []string{"openai", "deepseek", "anthropic", "qwen", "kimi", "gemini", "glm", "xai"}

func apiKeyProviderName(provider string) string {
	return map[string]string{"openai": "OpenAI", "deepseek": "DeepSeek", "anthropic": "Anthropic",
		"qwen": "阿里云百炼", "kimi": "Moonshot", "gemini": "Google", "glm": "智谱", "xai": "xAI"}[provider]
}

type keyVaultCall func(context.Context, string, any, any) error

type keyCatalog struct {
	keys       map[string]map[string]any
	accounts   map[string]map[string]any
	selections map[string]map[string]any
	chat       map[string]string
	legacy     map[string]bool
	providers  []map[string]any
	call       keyVaultCall
	ctx        context.Context
}

func (c *keyCatalog) available(method string, payload map[string]any, field string) (bool, error) {
	var facts map[string]any
	if err := c.call(c.ctx, "partner.secret."+method, payload, &facts); err != nil {
		return false, errors.New("无法核对本机保存的 API 密钥，请检查凭据配置后重试")
	}
	return facts[field] == true, nil
}

func (c *keyCatalog) usedName(provider, name, except string) bool {
	for id, key := range c.keys {
		if id != except && key["provider"] == provider && key["deleted"] != true && strings.EqualFold(name, str(key["name"])) {
			return true
		}
	}
	return false
}

// A tombstone retains its ordinal. Even named keys occupy a slot in the
// provider's sequence. A user-supplied future default is skipped upon arrival.
func (c *keyCatalog) add(provider, owner, version, name string, legacy bool) map[string]any {
	var n int64
	for _, key := range c.keys {
		if key["provider"] == provider && number(key["ordinal"]) > n {
			n = number(key["ordinal"])
		}
	}
	n++
	if name == "" {
		for {
			name = fmt.Sprintf("%s-API-%03d", apiKeyProviderName(provider), n)
			if !c.usedName(provider, name, "") {
				break
			}
			n++
		}
	}
	id := apiKeyID(provider, version)
	key := map[string]any{"id": id, "provider": provider, "ordinal": n, "name": name,
		"account_id": owner, "secret_version": version, "legacy": legacy}
	c.keys[id] = key
	return key
}

func (a *App) loadKeyCatalog(ctx context.Context, s *storage.Session, call keyVaultCall) (*keyCatalog, error) {
	catalog, _, err := a.partnerAPICatalog()
	if err != nil {
		return nil, err
	}
	c := &keyCatalog{keys: map[string]map[string]any{}, accounts: map[string]map[string]any{},
		selections: map[string]map[string]any{}, chat: map[string]string{}, legacy: map[string]bool{}, ctx: ctx, call: call}
	rows, err := s.Execute("SELECT kind,id,data FROM core_partner_objects WHERE kind IN ('api-key','account','chat-api-key') ORDER BY id", nil)
	if err != nil {
		return nil, err
	}
	for _, row := range rows.Rows {
		var item map[string]any
		if json.Unmarshal([]byte(str(row[2])), &item) != nil || str(item["id"]) != str(row[1]) {
			return nil, errors.New("密钥或连接记录不完整，请检查本地资料")
		}
		id := str(item["id"])
		switch row[0] {
		case apiKeyKind:
			if id != apiKeyID(str(item["provider"]), str(item["secret_version"])) || !uuidPattern.MatchString(str(item["account_id"])) || !uuidPattern.MatchString(str(item["secret_version"])) {
				return nil, errors.New("密钥版本信息不完整，请核对本地资料")
			}
			c.keys[id] = item
		case chatKeyKind:
			c.selections[id] = item
		case "account":
			if accountAPIProvider(item) != "" && item["state"] != "DISCONNECTED" && uuidPattern.MatchString(id) {
				c.accounts[id] = item
			}
		}
	}
	for _, provider := range apiKeyProviders {
		for _, entry := range catalog {
			if entry["id"] != provider {
				continue
			}
			c.providers = append(c.providers, map[string]any{"id": provider, "name": apiKeyProviderName(provider)})
			if provider == "deepseek" || provider == "qwen" {
				c.legacy[provider], err = c.available("legacy-ready", map[string]any{"provider": provider}, "available")
				if err != nil {
					return nil, err
				}
			}
			if err := c.register(provider); err != nil {
				return nil, err
			}
		}
	}
	return c, nil
}

// Derive old selections using the same precedence as chat_api_credentials:
// explicit Chat or Work, then the old local file, then an unambiguous Work key.
// Do not consolidate different historical versions just because their text matches.
func (c *keyCatalog) register(provider string) error {
	owners := map[string]string{}
	accounts := []map[string]any{}
	for _, a := range c.accounts {
		if accountAPIProvider(a) != provider || !readyChatKeyAccount(a) {
			continue
		}
		accounts = append(accounts, a)
		v, id := str(a["secret_version"]), str(a["id"])
		if owners[v] == "" || id < owners[v] {
			owners[v] = id
		}
	}
	sort.Slice(accounts, func(i, j int) bool { return str(accounts[i]["id"]) < str(accounts[j]["id"]) })
	selection := c.selections[provider]
	if selection["mode"] == "chat" {
		v, id := str(selection["secret_version"]), str(selection["account_id"])
		if uuidPattern.MatchString(v) && uuidPattern.MatchString(id) {
			if owners[v] == "" || id < owners[v] {
				owners[v] = id
			}
			c.chat[provider] = apiKeyID(provider, v)
		}
	} else if selection == nil && c.legacy[provider] {
		c.chat[provider] = apiKeyID(provider, legacyAPIKeyVersion(provider))
	} else {
		var compareErr error
		chosen := resolveChatKeyAccount(accounts, selection, func(one, two map[string]any) bool {
			if one["secret_version"] == two["secret_version"] {
				return true
			}
			same, err := c.available("same", map[string]any{"provider": provider, "account_id": one["id"], "version": one["secret_version"],
				"source_account_id": two["id"], "source_version": two["secret_version"]}, "matches")
			compareErr = err
			return same
		})
		if compareErr != nil {
			return compareErr
		}
		if chosen != nil {
			c.chat[provider] = apiKeyID(provider, str(chosen["secret_version"]))
		}
	}
	versions := []string{}
	for version := range owners {
		versions = append(versions, version)
	}
	sort.Strings(versions)
	for _, version := range versions {
		if c.keys[apiKeyID(provider, version)] == nil {
			c.add(provider, owners[version], version, "", false)
		}
	}
	if version := legacyAPIKeyVersion(provider); c.legacy[provider] && c.keys[apiKeyID(provider, version)] == nil {
		c.add(provider, version, version, "", true)
	}
	return nil
}

func (c *keyCatalog) references(key map[string]any) ([]string, []string) {
	ids, partners := []string{}, []string{}
	seen := map[string]bool{}
	for id, a := range c.accounts {
		if accountAPIProvider(a) != key["provider"] || !readyChatKeyAccount(a) || a["secret_version"] != key["secret_version"] {
			continue
		}
		ids = append(ids, id)
		if p := str(a["partner_id"]); p != "" && !seen[p] {
			seen[p] = true
			partners = append(partners, p)
		}
	}
	sort.Strings(ids)
	sort.Strings(partners)
	return ids, partners
}

// A confirmation covers the references actually shown in the dialog. A
// binding made by an older client must invalidate that confirmation too.
func (c *keyCatalog) sync(s *storage.Session) error {
	for id, key := range c.keys {
		provider := str(key["provider"])
		ids, partners := c.references(key)
		refs, _ := json.Marshal([]any{ids, partners, c.chat[provider] == id})
		if key["refs"] == string(refs) {
			continue
		}
		key["refs"] = string(refs)
		if err := putPartner(s, apiKeyKind, key); err != nil {
			return err
		}
		if key["deleted"] == true {
			continue
		}
		alias := str(key["secret_version"])
		if key["legacy"] == true {
			alias = "legacy"
		}
		if _, err := s.Execute(`UPDATE collaboration SET data=json_set(data,'$.label',?)
            WHERE kind='api_credit' AND json_extract(data,'$.provider')=?
            AND json_extract(data,'$.binding') IN (?,?)`,
			[]any{apiKeyProviderName(provider) + " · " + str(key["name"]), provider, key["secret_version"], alias}); err != nil {
			return err
		}
	}
	return nil
}

func (c *keyCatalog) describe() map[string]any {
	keys := []map[string]any{}
	for _, p := range c.providers {
		provider := str(p["id"])
		list := []map[string]any{}
		for _, key := range c.keys {
			if key["provider"] == provider && key["deleted"] != true {
				list = append(list, key)
			}
		}
		sort.Slice(list, func(i, j int) bool { return number(list[i]["ordinal"]) < number(list[j]["ordinal"]) })
		for _, key := range list {
			ids, partners := c.references(key)
			keys = append(keys, map[string]any{"id": key["id"], "provider": provider, "name": key["name"],
				"account_ids": ids, "partners": partners, "chat": c.chat[provider] == key["id"],
				"revision": key["revision"], "legacy": key["legacy"] == true})
		}
	}
	return map[string]any{"providers": c.providers, "keys": keys}
}
