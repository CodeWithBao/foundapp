package database

import (
	"context"
	"fmt"
	"gorm.io/gorm"
)

// HASchemaReady checks columns without reading account rows or mutating schema.
func HASchemaReady(ctx context.Context, db *gorm.DB) bool {
	if db == nil {
		return false
	}
	if db.Dialector.Name() == "postgres" {
		return postgresHASchemaReady(ctx, db)
	}
	if !AccountSchemaReady(ctx, db) {
		return false
	}
	for _, table := range []string{"uploaded_images", "support_tickets", "support_ticket_messages", "claims", "handover_records"} {
		var rows []struct{ ID uint }
		if db.WithContext(ctx).Table(table).Select("id, client_request_id, request_digest").Limit(0).Find(&rows).Error != nil {
			return false
		}
	}
	var rows []struct{ ID uint }
	if db.WithContext(ctx).Table("support_ticket_messages").Select("id, sender_id").Limit(0).Find(&rows).Error != nil {
		return false
	}
	for _, index := range []struct{ table, name string }{
		{"uploaded_images", "ux_upload_actor_request"}, {"support_tickets", "ux_ticket_actor_request"}, {"support_ticket_messages", "ux_ticket_message_actor_request"},
		{"claims", "ux_claim_actor_request"}, {"claims", "ux_claim_item_winner"}, {"handover_records", "ux_handover_actor_request"}, {"handover_records", "ux_handover_claim"}, {"handover_records", "ux_handover_item"},
	} {
		if db.Dialector.Name() == "postgres" {
			var count int64
			if db.WithContext(ctx).Raw(`SELECT count(*) FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid WHERE c.relname=? AND i.indrelid=to_regclass(?) AND i.indisunique AND i.indisvalid AND i.indisready`, index.name, index.table).Scan(&count).Error != nil || count != 1 {
				return false
			}
		} else if !db.WithContext(ctx).Migrator().HasIndex(index.table, index.name) {
			return false
		}
	}
	return true
}

// PreflightHAApply never repairs historical data. Conflicting handovers require operator review.
func PreflightHAApply(db *gorm.DB) error {
	if !db.Migrator().HasTable("handover_records") {
		return nil
	}
	for _, column := range []string{"claim_id", "item_id"} {
		var count int64
		if db.Raw("SELECT count(*) FROM (SELECT "+column+" FROM handover_records GROUP BY "+column+" HAVING count(*) > 1) AS duplicate_handovers").Scan(&count).Error != nil {
			return fmt.Errorf("handover preflight unavailable")
		}
		if count > 0 {
			return fmt.Errorf("duplicate handovers require explicit operator review; migration refused")
		}
	}
	if db.Migrator().HasTable("claims") {
		var count int64
		if db.Raw("SELECT count(*) FROM (SELECT item_id FROM claims WHERE status IN ('APPROVED','READY_FOR_HANDOVER','COMPLETED') GROUP BY item_id HAVING count(*) > 1) AS duplicate_winners").Scan(&count).Error != nil {
			return fmt.Errorf("claim preflight unavailable")
		}
		if count > 0 {
			return fmt.Errorf("duplicate claim winners require operator review; migration refused")
		}
	}
	return nil
}
