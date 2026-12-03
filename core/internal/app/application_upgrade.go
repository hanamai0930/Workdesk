package app

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"workdesk/core/internal/storage"
)

// An upgrade describes an outcome. Callers can attach data for a future adapter
// without teaching the intake service a new list of capability types.
func fillUpgradeProposal(row *maintenanceRequest, p map[string]any) error {
	if v, exists := p["acceptance"]; exists {
		criterion, ok := v.(string)
		if !ok || len([]rune(criterion)) > 2000 {
			return errors.New("验收方式须为 2000 字以内的文字")
		}
		row.Acceptance = strings.TrimSpace(criterion)
	}
	if v, exists := p["context"]; exists {
		details, ok := v.(map[string]any)
		if !ok {
			return errors.New("升级参考资料须为 JSON 对象")
		}
		raw, err := json.Marshal(details)
		if err != nil || len(raw) > 16*1024 {
			return errors.New("升级参考资料超过 16 KiB 或格式无效")
		}
		row.Context = details
	}
	row.RequestType = "upgrade"
	return nil
}

// The discovery receipt and this work item are committed together. Rechecking a
// release must also preserve a user's decision on an existing proposal.
func ensureCapabilityUpgrade(s *storage.Session, partner, releaseID, gap, evidence string) (string, error) {
	if partner == "" || releaseID == "" || strings.TrimSpace(gap) == "" || strings.TrimSpace(evidence) == "" {
		return "", errors.New("能力适配需求缺少版本或检查依据")
	}
	fingerprint, _ := json.Marshal([]string{partner, releaseID, gap})
	sum := sha256.Sum256(fingerprint)
	key := "capability_upgrade/1/" + hex.EncodeToString(sum[:])
	var id string
	found, err := budgetRow(s, key, &id)
	if err != nil || found {
		return id, err
	}
	row := maintenanceRequest{ID: ID(), RequestType: "upgrade", State: "REPORTED", Resolution: "open",
		Updated: time.Now().UnixMilli(), SourceRoute: "#maintenance/updates", SourceLabel: "官方更新检查",
		Request: fmt.Sprintf("适配 %s 工作端的能力：%s", partner, gap),
		Context: map[string]any{"partner": partner, "release_id": releaseID, "evidence": evidence}}
	if err := putBudgetRow(s, "maintenance_request/1/"+row.ID, row); err != nil {
		return "", err
	}
	return row.ID, putBudgetRow(s, key, row.ID)
}
