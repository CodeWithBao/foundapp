package database

import (
	"fmt"

	"gorm.io/gorm"
)

// These legacy scalar references had no ORM association. Restrictive FKs stop
// an already-authenticated writer creating an orphan after permanent deletion.
// NOT VALID preserves legacy rows: validation is an explicit migration review,
// while PostgreSQL immediately enforces the constraint on all new writes.
var accountReferences = []struct{ table, column, name string }{
	{"uploaded_images", "user_id", "fk_account_uploaded_images"},
	{"support_tickets", "user_id", "fk_account_support_tickets"},
	{"support_ticket_messages", "sender_id", "fk_account_support_ticket_messages"},
	{"chat_reports", "reporter_id", "fk_account_chat_reports"},
	{"password_reset_tokens", "user_id", "fk_account_password_reset_tokens"},
	{"audit_logs", "user_id", "fk_account_audit_logs"},
	{"users", "deleted_by", "fk_account_archive_actor"},
}

func EnsureAccountReferenceConstraints(db *gorm.DB) error {
	if db.Dialector.Name() != "postgres" {
		return nil
	}
	return db.Transaction(func(tx *gorm.DB) error {
		for _, reference := range accountReferences {
			// Every identifier comes from the fixed source allowlist above.
			statement := fmt.Sprintf(`DO $account_fk$ BEGIN
IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = '%s' AND conrelid = '%s'::regclass) THEN
ALTER TABLE "%s" ADD CONSTRAINT "%s" FOREIGN KEY ("%s") REFERENCES users(id) ON DELETE RESTRICT NOT VALID;
END IF; END $account_fk$`, reference.name, reference.table, reference.table, reference.name, reference.column)
			if err := tx.Exec(statement).Error; err != nil {
				return err
			}
		}
		return nil
	})
}

func accountReferencesReady(db *gorm.DB) bool {
	if db.Dialector.Name() != "postgres" {
		return true
	}
	for _, reference := range accountReferences {
		var count int64
		if err := db.Raw(`SELECT count(*) FROM pg_constraint WHERE conname = ? AND conrelid = to_regclass(?) AND contype = 'f' AND confdeltype = 'r'`, reference.name, reference.table).Scan(&count).Error; err != nil || count != 1 {
			return false
		}
	}
	return true
}
