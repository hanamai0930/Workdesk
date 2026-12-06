package app

import (
	"path/filepath"
	"testing"
)

func TestPartnerQuotaPreparationChecksConnectionAndAccount(t *testing.T) {
	for _, partner := range []string{"codex", "kimi"} {
		t.Run(partner, func(t *testing.T) { testPartnerQuotaPreparation(t, partner) })
	}
}

func testPartnerQuotaPreparation(t *testing.T, partner string) {
	a := partnerFixture(t)
	release := localPartnerRelease(t, a, partner)
	accountID := newPartnerAccount(t, a, partner, "official_login", "fixture")
	account := readPartnerObject(t, a, "account", accountID)
	account["state"] = "AUTHENTICATED"
	putPartnerFixture(t, a, "account", account)
	connectionID := ID()
	connection := map[string]any{"id": connectionID, "partner_id": partner, "account_id": accountID,
		"route": "account", "release_id": release.ID, "state": "AVAILABLE"}
	putPartnerFixture(t, a, "connection", connection)
	payload := map[string]any{"connection_id": connectionID, "connection_revision": connection["revision"], "account_revision": account["revision"]}
	result, err := a.preparePartnerQuota(payload)
	if err != nil {
		t.Fatal(err)
	}
	target := result.(map[string]any)
	if target["home"] != filepath.Join(a.Profile.UserRoot, "providers", partner, "accounts", accountID) {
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
