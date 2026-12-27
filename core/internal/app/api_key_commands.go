package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
	"unicode"
	"unicode/utf8"

	"workdesk/core/internal/storage"
)

type apiKeyEdit struct {
	command, action, provider, id, name, account, secret, intent string
	revision                                                     int64
}

var errAPIKeyRetirementPending = errors.New("密钥已解除绑定，本机凭据停用标记待补写，请刷新密钥列表核对")

func parseAPIKeyEdit(in map[string]any) (apiKeyEdit, error) {
	edit := apiKeyEdit{command: strings.ToLower(str(in["id"])), action: str(in["action"]), provider: str(in["provider"]),
		id: str(in["key_id"]), name: strings.TrimSpace(str(in["name"])), account: str(in["account_id"]),
		revision: number(in["revision"]), secret: strings.TrimSpace(str(in["key"]))}
	invalid := errors.New("请选择有效的 API 厂商和密钥操作")
	if !uuidPattern.MatchString(edit.command) || apiKeyProviderName(edit.provider) == "" {
		return edit, invalid
	}
	allowed := map[string]bool{"id": true, "action": true, "provider": true}
	if edit.action != "create" {
		allowed["key_id"], allowed["revision"] = true, true
		if edit.id == "" || edit.revision < 1 {
			return edit, errors.New("请刷新后选择要操作的密钥")
		}
	}
	switch edit.action {
	case "create":
		allowed["name"], allowed["key"] = true, true
		if edit.secret == "" || len(edit.secret) > 8192 || strings.ContainsFunc(edit.secret, func(r rune) bool { return r < 33 || r > 126 }) ||
			(edit.provider == "qwen" && (!strings.HasPrefix(edit.secret, "sk-") || strings.HasPrefix(edit.secret, "sk-sp-"))) {
			return edit, errors.New("请输入此厂商有效的通用 API Key")
		}
	case "rename":
		allowed["name"] = true
		if edit.name == "" {
			return edit, errors.New("请填写密钥名称")
		}
	case "bind-work":
		allowed["account_id"] = true
		if !uuidPattern.MatchString(edit.account) {
			return edit, errors.New("请选择要使用此密钥的 Work 账号")
		}
	case "bind-chat":
	case "delete":
		allowed["confirm"] = true
		if in["confirm"] != true {
			return edit, errors.New("请核对使用此密钥的伙伴，确认删除并停用相关引用")
		}
	default:
		return edit, invalid
	}
	for k := range in {
		if !allowed[k] {
			return edit, invalid
		}
	}
	if _, provided := in["name"]; provided {
		if _, ok := in["name"].(string); !ok || !utf8.ValidString(edit.name) || utf8.RuneCountInString(edit.name) > 60 ||
			strings.ContainsFunc(edit.name, func(r rune) bool { return !unicode.IsPrint(r) }) {
			return edit, errors.New("请使用不超过 60 个可显示字符的密钥名称")
		}
		if (edit.secret != "" && strings.Contains(edit.name, edit.secret)) || strings.HasPrefix(strings.ToLower(edit.name), "sk-") {
			return edit, errors.New("请为密钥设置名称，不要在名称中填写密钥内容")
		}
	}
	// Only non-secret fields are fingerprinted. A replay of a create is checked
	// by comparing against the protected entry, never a digest of the key.
	data, _ := json.Marshal([]any{edit.action, edit.provider, edit.id, edit.name, edit.account, edit.revision})
	digest := sha256.Sum256(data)
	edit.intent = hex.EncodeToString(digest[:])
	return edit, nil
}

func (a *App) apiKeys(ctx context.Context, body map[string]any, call keyVaultCall) (map[string]any, error) {
	var edit apiKeyEdit
	var result map[string]any
	if body != nil {
		var err error
		if edit, err = parseAPIKeyEdit(body); err != nil {
			return nil, err
		}
		if _, _, err = a.partnerAPIProvider(edit.provider); err != nil {
			return nil, err
		}
	}
	err := a.write(func(s *storage.Session) error {
		c, err := a.loadKeyCatalog(ctx, s, call)
		if err != nil {
			return err
		}
		if err = c.sync(s); err != nil {
			return err
		}
		if body == nil {
			result = c.describe()
			return nil
		}
		rows, err := s.Execute("SELECT kind,payload_hash,receipt FROM commands WHERE id=?", []any{edit.command})
		if err != nil {
			return err
		}
		if len(rows.Rows) > 0 {
			row := rows.Rows[0]
			if row[0] != apiKeyCommand || row[1] != edit.intent {
				return errors.New("此操作编号已用于其他操作")
			}
			if err := json.Unmarshal([]byte(str(row[2])), &result); err != nil {
				return err
			}
			if edit.action == "create" {
				key := c.keys[str(result["key_id"])]
				if key == nil {
					return errors.New("原操作的密钥记录不可用，请核对原回执")
				}
				if same, e := c.matches(key, edit.secret); e != nil || !same {
					return errors.New("原操作与本次密钥不符，请核对原回执")
				}
			}
			return nil
		}
		key := c.keys[edit.id]
		reused := false
		if edit.action == "create" {
			key, reused, err = c.create(edit)
		} else if key == nil || key["provider"] != edit.provider || key["deleted"] == true || number(key["revision"]) != edit.revision {
			return errors.New("所选密钥或使用范围已变化，请刷新后重新核对")
		} else {
			switch edit.action {
			case "rename":
				if c.usedName(edit.provider, edit.name, edit.id) {
					return errors.New("该厂商下已有同名密钥，请换个名称")
				}
				if edit.name != key["name"] {
					if same, e := c.matches(key, edit.name); e != nil || same {
						return errors.New("请核对密钥可用性，名称不能使用密钥本身")
					}
					key["name"] = edit.name
					delete(key, "refs")
				}
			case "bind-chat":
				err = c.bindChat(s, key)
			case "bind-work":
				err = c.bindWork(a, s, key, c.accounts[edit.account])
			case "delete":
				err = c.remove(a, s, key)
			}
		}
		if err != nil {
			return err
		}
		if err = c.sync(s); err != nil {
			return err
		}
		result = map[string]any{"key_id": key["id"], "revision": key["revision"], "provider": edit.provider,
			"name": key["name"], "action": edit.action, "reused": reused}
		raw, err := json.Marshal(result)
		if err != nil {
			return err
		}
		_, err = s.Execute("INSERT INTO commands VALUES(?,?,?,?,?)", []any{edit.command, apiKeyCommand, edit.intent, string(raw), now()})
		return err
	})
	if err != nil {
		return nil, err
	}
	if (body == nil || edit.action == "delete") && a.finishAPIKeyRetirements(ctx, call) != nil {
		return nil, errAPIKeyRetirementPending
	}
	return result, nil
}

// The database transaction must commit before a protected alias becomes
// unreadable. An interrupted or failed vault write is retried at startup and
// on catalog refresh, without opening the bridge under the writer lock.
func (a *App) finishAPIKeyRetirements(ctx context.Context, call keyVaultCall) error {
	rows, err := a.query(`SELECT id,json_extract(data,'$.secret_version') AS version FROM core_partner_objects
		WHERE kind='api-key' AND json_extract(data,'$.deleted')=1 AND json_extract(data,'$.retire_pending')=1`)
	if err != nil || len(rows) == 0 {
		return err
	}
	for _, row := range rows {
		var receipt map[string]any
		if err := call(ctx, "partner.secret.retire", map[string]any{"version": row["version"]}, &receipt); err != nil || receipt["retired"] != true {
			return errors.New("本机密钥停用标记待补写")
		}
	}
	return a.write(func(s *storage.Session) error {
		for _, row := range rows {
			if _, err := s.Execute(`UPDATE core_partner_objects SET data=json_remove(data,'$.retire_pending')
				WHERE kind='api-key' AND id=? AND json_extract(data,'$.deleted')=1
				AND json_extract(data,'$.secret_version')=?`, []any{row["id"], row["version"]}); err != nil {
				return err
			}
		}
		return nil
	})
}

func (c *keyCatalog) matches(key map[string]any, secret string) (bool, error) {
	provider := str(key["provider"])
	if key["legacy"] == true && c.legacy[provider] {
		return c.available("legacy-matches", map[string]any{"provider": provider, "key": secret}, "matches")
	}
	return c.available("matches", map[string]any{"account_id": key["account_id"], "version": key["secret_version"], "key": secret}, "matches")
}

func (c *keyCatalog) create(edit apiKeyEdit) (map[string]any, bool, error) {
	var existing map[string]any
	for _, key := range c.keys {
		if key["provider"] != edit.provider || key["deleted"] == true {
			continue
		}
		same, err := c.matches(key, edit.secret)
		if err != nil {
			return nil, false, err
		}
		if same && (existing == nil || number(key["ordinal"]) < number(existing["ordinal"])) {
			existing = key
		}
	}
	if existing != nil {
		return existing, true, nil
	}
	if c.usedName(edit.provider, edit.name, "") {
		return nil, false, errors.New("该厂商下已有同名密钥，请换个名称")
	}
	if c.keys[apiKeyID(edit.provider, edit.command)] != nil {
		return nil, false, errors.New("操作编号已使用，请重新发起")
	}
	var stored any
	if err := c.call(c.ctx, "partner.secret.store", map[string]any{"account_id": edit.command, "version": edit.command, "key": edit.secret}, &stored); err != nil {
		return nil, false, errors.New("本机保护保存密钥未完成，请核对原操作")
	}
	return c.add(edit.provider, edit.command, edit.command, edit.name, false), false, nil
}

func (c *keyCatalog) ensureVault(key map[string]any) error {
	provider := str(key["provider"])
	params := map[string]any{"provider": provider, "account_id": key["account_id"], "version": key["secret_version"]}
	if key["legacy"] == true && c.legacy[provider] {
		// Copy only at explicit bind time. Do not change or delete the user's file.
		var copied any
		if err := c.call(c.ctx, "partner.secret.reuse-legacy", params, &copied); err != nil {
			return errors.New("旧配置不可用或已变化，请重新核对该厂商的密钥")
		}
	}
	valid, err := c.available("valid-chat", params, "available")
	if err != nil || !valid {
		return errors.New("此密钥暂不可用，请核对所选厂商和密钥")
	}
	return nil
}

func protectKey(s *storage.Session, key map[string]any, chat bool) error {
	if key == nil {
		return nil
	}
	alias := str(key["secret_version"])
	if key["legacy"] == true {
		alias = "legacy"
	}
	rows, err := s.Execute(`SELECT 1 FROM collaboration
        WHERE (kind='api_credit' AND json_extract(data,'$.provider')=?
           AND json_extract(data,'$.binding') IN (?,?)
           AND json_extract(data,'$.hold') IS NOT NULL)
        OR (?=1 AND kind='ui_chat_turn' AND coalesce(json_extract(data,'$.provider'),'deepseek')=?
           AND json_extract(data,'$.state') IN ('RESERVED','SEND_INTENT','RUNNING','STOP_REQUESTED'))
        LIMIT 1`, []any{key["provider"], key["secret_version"], alias, chat, key["provider"]})
	if err != nil {
		return err
	}
	if len(rows.Rows) > 0 {
		return errors.New("此密钥仍有请求在途，请等待用量结算后再操作")
	}
	return nil
}

// Explicit 'none' suppresses the legacy fallback to the next available Work
// credential. Changing a Work account must not silently choose a Chat key.
func (c *keyCatalog) setChat(s *storage.Session, provider string, key map[string]any) error {
	selection := map[string]any{"id": provider, "provider": provider, "mode": "none", "revision": c.selections[provider]["revision"]}
	if key != nil {
		selection["mode"], selection["account_id"], selection["secret_version"] = "chat", key["account_id"], key["secret_version"]
	}
	if err := putPartner(s, chatKeyKind, selection); err != nil {
		return err
	}
	c.selections[provider], c.chat[provider] = selection, str(key["id"])
	return nil
}

func (c *keyCatalog) bindChat(s *storage.Session, key map[string]any) error {
	provider := str(key["provider"])
	current := c.keys[c.chat[provider]]
	if c.selections[provider]["mode"] == "chat" && c.chat[provider] == key["id"] {
		return c.ensureVault(key)
	}
	if err := protectKey(s, current, true); err != nil {
		return err
	}
	if err := protectKey(s, key, true); err != nil {
		return err
	}
	if err := c.ensureVault(key); err != nil {
		return err
	}
	return c.setChat(s, provider, key)
}

func (c *keyCatalog) bindWork(a *App, s *storage.Session, key, account map[string]any) error {
	provider, owner := str(key["provider"]), str(account["id"])
	if owner == "" || accountAPIProvider(account) != provider {
		return errors.New("请选择同一厂商的可用 Work API 账号")
	}
	if err := a.bindPartnerAPI(str(account["partner_id"]), account, map[string]any{}); err != nil {
		return err
	}
	if account["secret_version"] == key["secret_version"] && readyChatKeyAccount(account) {
		return nil
	}
	if err := a.protectAccount(s, owner); err != nil {
		return err
	}
	current := c.keys[apiKeyID(provider, str(account["secret_version"]))]
	if err := protectKey(s, current, false); err != nil {
		return err
	}
	if err := protectKey(s, key, false); err != nil {
		return err
	}
	if err := c.ensureVault(key); err != nil {
		return err
	}
	selection := c.selections[provider]
	if (selection == nil && !c.legacy[provider]) || (selection["mode"] == "work" && selection["account_id"] == owner) {
		previous := c.keys[c.chat[provider]]
		if err := protectKey(s, previous, true); err != nil {
			return err
		}
		if err := c.setChat(s, provider, previous); err != nil {
			return err
		}
	}
	if key["account_id"] != owner {
		var copied any
		if err := c.call(c.ctx, "partner.secret.reuse", map[string]any{"account_id": owner, "version": key["secret_version"],
			"source_account_id": key["account_id"], "source_version": key["secret_version"]}, &copied); err != nil {
			return errors.New("本机密钥引用保存失败，未修改原 Work 连接")
		}
	}
	return saveChatKeyAccount(s, account, str(key["secret_version"]))
}

func (c *keyCatalog) remove(a *App, s *storage.Session, key map[string]any) error {
	provider := str(key["provider"])
	selected := c.chat[provider] == key["id"]
	if err := protectKey(s, key, selected); err != nil {
		return err
	}
	ids, _ := c.references(key)
	for _, id := range ids {
		if err := a.protectAccount(s, id); err != nil {
			return err
		}
	}
	if selected || (c.selections[provider] == nil && !c.legacy[provider] && len(ids) > 0) {
		var previous map[string]any
		if !selected {
			previous = c.keys[c.chat[provider]]
		}
		if err := c.setChat(s, provider, previous); err != nil {
			return err
		}
	}
	for _, id := range ids {
		account := c.accounts[id]
		delete(account, "secret_version")
		delete(account, "verified_secret_version")
		account["key_ready"], account["state"] = false, "NOT_CONFIGURED"
		if err := putPartner(s, "account", account); err != nil {
			return err
		}
	}
	// Historical runs and balances stay attached to the original identifier.
	key["deleted"], key["retire_pending"] = true, true
	delete(key, "refs")
	return nil
}
