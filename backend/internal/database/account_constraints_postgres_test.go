package database

import (
	"fmt"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"unifind-dntu/internal/models"

	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

func TestPostgresAccountReferencesProtectNewWrites(t *testing.T) {
	dsn := os.Getenv("RBAC_TEST_POSTGRES_DSN")
	if dsn == "" {
		t.Skip("explicit isolated RBAC_TEST_POSTGRES_DSN required")
	}
	u, err := url.Parse(dsn)
	if err != nil || !strings.HasPrefix(strings.TrimPrefix(u.Path, "/"), "rbac_test") {
		t.Fatal("isolated rbac_test database required")
	}
	db, err := gorm.Open(postgres.Open(dsn), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if err != nil {
		t.Fatal(err)
	}
	pool, _ := db.DB()
	defer pool.Close()
	schema := fmt.Sprintf("rbac_fk_%d", time.Now().UnixNano())
	if err := db.Exec(`CREATE SCHEMA "` + schema + `"`).Error; err != nil {
		t.Fatal(err)
	}
	defer db.Exec(`DROP SCHEMA "` + schema + `" CASCADE`)
	err = db.Transaction(func(tx *gorm.DB) error {
		if err := tx.Exec(`SET LOCAL search_path TO "` + schema + `"`).Error; err != nil {
			return err
		}
		// An old orphan remains intact during additive NOT VALID migration.
		if err := tx.AutoMigrate(&models.User{}, &models.UploadedImage{}); err != nil {
			return err
		}
		if err := tx.Create(&models.UploadedImage{ID: "legacy-orphan", UserID: 999, ContentType: "image/png", Data: []byte{1}}).Error; err != nil {
			return err
		}
		if err := AutoMigrate(tx); err != nil {
			return err
		}
		if err := EnsureAccountReferenceConstraints(tx); err != nil {
			return err
		}
		if !accountReferencesReady(tx) {
			return fmt.Errorf("required constraints absent")
		}
		var count int64
		if err := tx.Model(&models.UploadedImage{}).Where("id = ?", "legacy-orphan").Count(&count).Error; err != nil {
			return err
		}
		if count != 1 {
			return fmt.Errorf("migration lost existing orphan")
		}
		owner := models.User{Name: "Reference test owner", Email: "fk-owner@test.invalid", Role: models.RoleUser, Status: "ACTIVE"}
		if err := tx.Create(&owner).Error; err != nil {
			return err
		}
		if err := tx.Create(&models.SupportTicket{ID: "valid-reference-ticket", UserID: owner.ID, Status: "OPEN", Topic: "Reference test"}).Error; err != nil {
			return err
		}
		for _, ref := range accountReferences {
			// A savepoint keeps the test transaction usable after FK rejection.
			if err := tx.SavePoint("reject_orphan").Error; err != nil {
				return err
			}
			var statement string
			switch ref.table {
			case "uploaded_images":
				statement = `INSERT INTO uploaded_images(id,user_id,content_type,data) VALUES ('new-orphan',999,'image/png','x')`
			case "support_tickets":
				statement = `INSERT INTO support_tickets(id,user_id,status) VALUES ('orphan-ticket',999,'OPEN')`
			case "support_ticket_messages":
				statement = `INSERT INTO support_ticket_messages(ticket_id,sender_id,text) VALUES ('valid-reference-ticket',999,'test')`
			case "chat_reports":
				statement = `INSERT INTO chat_reports(conversation_id,reporter_id,reason) VALUES (1,999,'test')`
			case "password_reset_tokens":
				statement = `INSERT INTO password_reset_tokens(user_id,token_hash,session_version,expires_at) VALUES (999,'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',0,NOW())`
			case "audit_logs":
				statement = `INSERT INTO audit_logs(user_id,action,entity) VALUES (999,'TEST','USER')`
			case "users":
				statement = `INSERT INTO users(name,email,deleted_by) VALUES ('Test','orphan@test.invalid',999)`
			}
			if err := tx.Exec(statement).Error; err == nil {
				return fmt.Errorf("%s accepted missing user", ref.table)
			}
			if err := tx.RollbackTo("reject_orphan").Error; err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
