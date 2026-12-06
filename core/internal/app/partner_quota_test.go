package app

import (
	"path/filepath"
	"testing"
)

func TestPartnerQuotaPreparationChecksConnectionAndAccount(t *testing.T) {
	a := partnerFixture(t)
	release := localPartnerRelease(t, a, "codex")
	accountID := newPartnerAccount(t, a, "codex", "official_login", "ChatGPT")
	account := readPartnerObject(t, a, "account", accountID)
	account["state"] = "AUTHENTICATED"
	putPartnerFixture(t, a, "account", account)
	connectionID := ID()
	connection := map[string]any{"id": connectionID, "partner_id": "codex", "account_id": accountID,
		"route": "account", "release_id": release.ID, "state": "AVAILABLE"}
	putPartnerFixture(t, a, "connection", connection)
	payload := map[string]any{"connection_id": connectionID, "connection_revision": connection["revision"], "account_revision": account["revision"]}
	result, err := a.preparePartnerQuota(payload)
	if err != nil {
		t.Fatal(err)
	}
	target := result.(map[string]any)
	if target["home"] != filepath.Join(a.Profile.UserRoot, "providers", "codex", "accounts", accountID) {
		t.Fatal("selected account home was not returned")
	}
	putPartnerFixture(t, a, "connection", connection)
	if _, err := a.preparePartnerQuota(payload); err == nil {
		t.Fatal("stale connection revision was accepted")
	}
	payload["connection_revision"] = connection["revision"]
	account["state"] = "DISCONNECTED"
	putPartnerFixture(t, a, "account", account)
	if _, err := a.preparePartnerQuota(payload); err == nil {
		t.Fatal("disconnected account was accepted")
	}
}
