package idempotency

import (
	"fmt"
	"gorm.io/gorm"
)

// Preflight must run BEFORE AutoMigrate. Historical duplicates are an operator
// decision: never delete, reattribute, or silently merge business records.
func Preflight(db *gorm.DB) error {
	checks := []struct{ table, columns, where, index string }{
		{"uploaded_images", "user_id, client_request_id", "client_request_id IS NOT NULL", "ux_upload_actor_request"},
		{"support_tickets", "user_id, client_request_id", "client_request_id IS NOT NULL", "ux_ticket_actor_request"},
		{"support_ticket_messages", "sender_id, client_request_id", "sender_id IS NOT NULL AND client_request_id IS NOT NULL", "ux_ticket_message_actor_request"},
		{"claims", "claimant_id, client_request_id", "client_request_id IS NOT NULL", "ux_claim_actor_request"},
		{"handover_records", "staff_id, client_request_id", "client_request_id IS NOT NULL", "ux_handover_actor_request"},
		{"claims", "item_id", "status = 'APPROVED' OR status = 'READY_FOR_HANDOVER' OR status = 'COMPLETED'", "ux_claim_item_winner"},
		{"handover_records", "claim_id", "1=1", "ux_handover_claim"},
		{"handover_records", "item_id", "1=1", "ux_handover_item"},
	}
	for _, check := range checks {
		if !db.Migrator().HasTable(check.table) {
			continue
		}
		if check.index == "ux_ticket_message_actor_request" && !db.Migrator().HasColumn(check.table, "sender_id") {
			continue
		}
		if check.where == "client_request_id IS NOT NULL" || check.index == "ux_ticket_message_actor_request" {
			if !db.Migrator().HasColumn(check.table, "client_request_id") {
				continue
			}
		}
		var count int64
		query := fmt.Sprintf("SELECT COUNT(*) FROM (SELECT %s FROM %s WHERE %s GROUP BY %s HAVING COUNT(*) > 1) AS duplicates", check.columns, check.table, check.where, check.columns)
		if err := db.Raw(query).Scan(&count).Error; err != nil {
			return fmt.Errorf("preflight %s: %w", check.index, err)
		}
		if count > 0 {
			return fmt.Errorf("cannot add %s: %d duplicate groups require operator review (no data changed)", check.index, count)
		}
	}
	return nil
}
