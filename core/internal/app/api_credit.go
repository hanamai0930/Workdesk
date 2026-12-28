package app

import (
	"encoding/json"
	"errors"
	"math/big"
	"regexp"

	"workdesk/core/internal/storage"
)

const apiCreditEmpty = "该 API 来源的预存额度已用尽，已暂停后续请求。请到设置的「API 额度」调整余额。"
const apiCreditUnknown = "该 API 来源的用量或费用未能确认，已暂停后续请求。请核对厂商账单后到「API 额度」校准余额。"

var apiBalance = regexp.MustCompile(`^[0-9]{1,15}(\.[0-9]{1,12})?$`)

// This transaction also creates the actual run. A native turn has no proven
// upper bound, so one opted-in source cannot fund two simultaneous turns.
// Individual upstream requests are serialized by the bound worker gateway.
func reservePartnerCredit(s *storage.Session, run map[string]any) error {
	connection, _ := run["connection_snapshot"].(map[string]any)
	if run["mode"] != "run" || connection["route"] != "api" {
		return nil
	}
	provider := connectionAPIProvider(connection)
	// Once a key is known, its credential version is authoritative. An account
	// can be rebound without granting the replacement key its previous balance.
	version := str(run["secret_version"])
	if version != "" {
		run["api_key_id"] = apiKeyID(provider, version)
	}
	rows, err := s.Execute(`SELECT data FROM collaboration c WHERE kind='api_credit'
        AND json_extract(data,'$.provider')=? AND json_extract(data,'$.mode')!='off'
        AND (json_extract(data,'$.binding')=?
          OR (json_extract(data,'$.binding')='legacy' AND ?=?)
          OR (coalesce(json_extract(data,'$.binding'),'')='' AND EXISTS (
            SELECT 1 FROM json_each(c.data,'$.owners') o WHERE o.value=?)))`,
		[]any{provider, version, version, legacyAPIKeyVersion(provider), run["account_id"]})
	if err != nil || len(rows.Rows) == 0 {
		return err
	}
	if len(rows.Rows) != 1 {
		return errors.New("此 API 来源的额度设置重复，请到设置核对")
	}
	var policy map[string]any
	if err = json.Unmarshal([]byte(str(rows.Rows[0][0])), &policy); err != nil {
		return err
	}
	prefix := str(policy["label"]) + " · "
	if key := str(run["api_key_id"]); key != "" {
		policy["key_id"] = key
	}
	if policy["uncertain"] == true {
		return errors.New(prefix + apiCreditUnknown)
	}
	balance := str(policy["remaining"])
	if !apiBalance.MatchString(balance) || (policy["mode"] != "amount" && policy["mode"] != "tokens") {
		return errors.New("该 API 来源的额度设置无效，请到设置核对")
	}
	if balance == "0" {
		return errors.New(prefix + apiCreditEmpty)
	}
	if str(policy["hold"]) != "" {
		return errors.New(prefix + "该 API 来源的余额正由另一项工作预留，请等本次用量结算后再试。")
	}
	policy["hold"], policy["channel"] = run["id"], "native"
	policy["revision"] = number(policy["revision"]) + 1
	run["api_credit"] = map[string]any{"id": policy["id"], "mode": policy["mode"], "remaining": balance,
		"provider": provider, "prices": policy["prices"]}
	return putMemoryObject(s, "api_credit", str(policy["id"]), policy)
}

// Only receipts owned by the current in-flight request may lower the frozen
// balance. A duplicate, late or incomplete receipt cannot create credit.
func observePartnerCredit(run, event map[string]any) {
	credit, _ := run["api_credit"].(map[string]any)
	if credit == nil || credit["settled"] == true || event["type"] != "event" {
		return
	}
	id := str(event["request_id"])
	switch event["kind"] {
	case "api_credit_blocked":
		credit["blocked"] = event["message"]
		run["stop_requested"] = true
		run["state"] = "STOP_REQUESTED"
		run["error"] = event["message"]
	case "model_request_intent", "model_usage":
		if event["protocol"] == "models" || event["credit_free"] == true {
			return
		}
		binding, _ := event["binding"].(map[string]any)
		if id == "" || binding["run_id"] != run["id"] || binding["account_id"] != run["account_id"] ||
			binding["secret_version"] != run["secret_version"] || event["api_provider"] != credit["provider"] {
			credit["uncertain"] = true
			return
		}
		if event["kind"] == "model_request_intent" {
			if prior := str(credit["pending"]); prior != "" && prior != id {
				credit["uncertain"] = true
			}
			credit["pending"] = id
			return
		}
		if credit["pending"] != id {
			return
		}
		delete(credit, "pending")
		remaining := str(event["credit_remaining"])
		if event["usage_complete"] != true || !apiBalance.MatchString(remaining) {
			credit["uncertain"] = true
			return
		}
		old, _ := new(big.Rat).SetString(str(credit["remaining"]))
		next, _ := new(big.Rat).SetString(remaining)
		if old == nil || next == nil || next.Cmp(old) > 0 || (credit["mode"] == "tokens" && !next.IsInt()) {
			credit["uncertain"] = true
			return
		}
		if next.Cmp(old) < 0 {
			credit["remaining"], credit["balance_changed"] = remaining, true
		}
	}
}

func settlePartnerCredit(s *storage.Session, run map[string]any) error {
	credit, _ := run["api_credit"].(map[string]any)
	if credit == nil || credit["settled"] == true {
		return nil
	}
	state := str(run["state"])
	final := terminalPartner(state) || (state == "ORPHANED_UNKNOWN" && run["local_exit_confirmed"] == true)
	if !final && credit["balance_changed"] != true {
		return nil
	}
	id := str(credit["id"])
	rows, err := s.Execute("SELECT data FROM collaboration WHERE kind='api_credit' AND id=?", []any{id})
	if err != nil || len(rows.Rows) != 1 {
		return err
	}
	var policy map[string]any
	if err = json.Unmarshal([]byte(str(rows.Rows[0][0])), &policy); err != nil {
		return err
	}
	if policy["hold"] != run["id"] || policy["channel"] != "native" {
		return nil
	}
	delete(credit, "balance_changed")
	policy["revision"] = number(policy["revision"]) + 1
	policy["remaining"] = credit["remaining"]
	if !final {
		// Publish confirmed spending in the same transaction as the receipt.
		// Keep the exclusive hold across tools and follow-up requests.
		return putMemoryObject(s, "api_credit", id, policy)
	}
	delete(policy, "hold")
	delete(policy, "channel")
	notice := ""
	if credit["uncertain"] == true || str(credit["pending"]) != "" || state == "ORPHANED_UNKNOWN" {
		policy["uncertain"] = true
		notice = apiCreditUnknown
	} else if credit["remaining"] == "0" {
		notice = apiCreditEmpty
	} else if blocked := str(credit["blocked"]); blocked != "" {
		notice = blocked
	}
	if notice != "" {
		href := "#settings/usage/budget"
		if keyID := str(policy["key_id"]); keyID != "" && str(policy["binding"]) != "" {
			href += "/" + str(policy["provider"]) + "/" + keyID
		}
		run["api_credit_notice"] = str(policy["label"]) + " · " + notice
		run["api_credit_href"] = href
		if run["state"] != "COMPLETED" {
			run["error"] = run["api_credit_notice"]
		}
		key := "notice:api-credit:" + str(run["id"])
		if err = putMemoryObject(s, "inbox_notice_v1", key, map[string]any{"id": key, "category": "reminder",
			"title": str(policy["label"]) + " · " + notice, "source_kind": "api_credit", "href": href, "at": now()}); err != nil {
			return err
		}
	}
	credit["settled"] = true
	return putMemoryObject(s, "api_credit", id, policy)
}
