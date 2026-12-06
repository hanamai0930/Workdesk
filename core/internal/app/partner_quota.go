package app

import (
	"context"
	"errors"
	"path/filepath"
	"time"
)

// Authorize a read-only native quota reader against the exact active release
// and authentication generation before the compatibility bridge starts it.
func (a *App) preparePartnerQuota(p map[string]any) (any, error) {
	if a.retiring.Load() {
		return nil, errors.New("服务正在更新，请刷新连接")
	}
	s, err := a.DB.OpenSession(false)
	if err != nil {
		return nil, err
	}
	defer s.Rollback()
	connection, err := partnerObject(s, "connection", str(p["connection_id"]))
	partner := str(connection["partner_id"])
	if err != nil || (partner != "codex" && partner != "kimi" && partner != "deepseek") || connection["route"] != "account" ||
		connection["state"] == "DISABLED" || str(connection["superseded_by"]) != "" ||
		number(connection["revision"]) != number(p["connection_revision"]) {
		return nil, errors.New("额度连接已变化或不可用")
	}
	accountID, releaseID := str(connection["account_id"]), str(connection["release_id"])
	account, err := partnerObject(s, "account", accountID)
	if err != nil || !uuidPattern.MatchString(accountID) || account["partner_id"] != partner ||
		account["kind"] != "official_login" || account["state"] == "DISCONNECTED" ||
		account["state"] != "AUTHENTICATED" && account["auth_state"] != "AUTHENTICATED" ||
		number(account["revision"]) != number(p["account_revision"]) {
		return nil, errors.New("额度账号已变化，请核对登录状态")
	}
	if err = releaseEnabled(s, releaseID); err != nil {
		return nil, err
	}
	s.Rollback()
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	release, err := a.componentManager().Verify(ctx, releaseID)
	if err != nil || release.ComponentID != partner || len(release.Entry) == 0 {
		return nil, errors.New("原官方工作端无法验证")
	}
	return map[string]any{"entry": release.Entry, "home": filepath.Join(a.Profile.UserRoot, "providers", partner, "accounts", accountID)}, nil
}
