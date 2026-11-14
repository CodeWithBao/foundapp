package database

import (
	"context"
	"fmt"
	"log"
	"os"
	"strings"
	"time"

	"unifind-dntu/internal/models"

	"github.com/glebarez/sqlite"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
)

var DB *gorm.DB

func InitDB() *gorm.DB {
	var err error
	driver := strings.ToLower(os.Getenv("DB_DRIVER"))
	dbURL := os.Getenv("DATABASE_URL")

	if err := ValidateAccountDatabaseConfig(driver, dbURL, os.Getenv("HA_MODE") == "true", os.Getenv("ALLOW_SQLITE_FALLBACK") == "true"); err != nil {
		log.Fatal(err)
	}
	// Each initialization selects exactly one connection; a successful PostgreSQL
	// connection must never be replaced by an implicit local account database.
	DB = nil
	if driver == "postgres" || strings.HasPrefix(dbURL, "postgres://") || strings.HasPrefix(dbURL, "postgresql://") || strings.HasPrefix(dbURL, "host=") {
		if dbURL == "" {
			host := os.Getenv("DB_HOST")
			if host == "" {
				host = "localhost"
			}
			port := os.Getenv("DB_PORT")
			if port == "" {
				port = "5432"
			}
			user := os.Getenv("DB_USER")
			if user == "" {
				user = "unifind"
			}
			pass := os.Getenv("DB_PASSWORD")
			if pass == "" {
				pass = "unifind_password"
			}
			name := os.Getenv("DB_NAME")
			if name == "" {
				name = "unifind_db"
			}
			dbURL = fmt.Sprintf("host=%s user=%s password=%s dbname=%s port=%s sslmode=disable", host, user, pass, name, port)
		}
		DB, err = gorm.Open(postgres.Open(dbURL), &gorm.Config{})
		if err != nil {
			if os.Getenv("ALLOW_SQLITE_FALLBACK") == "true" {
				log.Printf("[DB Warning] Failed to connect to Postgres (%v). Falling back to SQLite.", err)
				driver = "sqlite"
			} else {
				log.Fatalf("[DB Fatal] Failed to connect to PostgreSQL: %v", err)
			}
		} else {
			log.Println("[DB] Connected to PostgreSQL successfully")
		}
	}

	if DB == nil {
		sqliteFile := dbURL
		if isPostgresURL(sqliteFile) || sqliteFile == "" {
			sqliteFile = "unifind.db"
		}
		DB, err = gorm.Open(sqlite.Open(sqliteFile), &gorm.Config{})
		if err != nil {
			log.Fatalf("[DB Fatal] Failed to connect to SQLite: %v", err)
		}
		log.Printf("[DB] Connected to SQLite successfully (%s)", sqliteFile)
	}

	err = AutoMigrate(DB)
	if err != nil {
		log.Fatalf("[DB Fatal] Migration failed: %v", err)
	}

	return DB
}

func isPostgresURL(value string) bool {
	return strings.HasPrefix(value, "postgres://") || strings.HasPrefix(value, "postgresql://") || strings.HasPrefix(value, "host=")
}

// ValidateAccountDatabaseConfig prevents failover from changing account authority.
func ValidateAccountDatabaseConfig(driver, dbURL string, ha, fallback bool) error {
	if driver != "" && driver != "postgres" && driver != "sqlite" {
		return fmt.Errorf("[DB] Unsupported database driver")
	}
	if driver == "sqlite" && isPostgresURL(dbURL) {
		return fmt.Errorf("[DB] Conflicting SQLite driver and PostgreSQL URL")
	}
	if ha && (fallback || driver == "sqlite" || !isPostgresURL(dbURL)) {
		return fmt.Errorf("[HA] Explicit PostgreSQL DATABASE_URL required; SQLite fallback forbidden")
	}
	if os.Getenv("GIN_MODE") == "release" && fallback {
		return fmt.Errorf("[DB] Release mode forbids an independent SQLite account fallback")
	}
	return nil
}

// AccountSchemaReady fails closed before serving traffic on an unmigrated origin.
func AccountSchemaReady(ctx context.Context, db *gorm.DB) bool {
	ctx, cancel := context.WithTimeout(ctx, 300*time.Millisecond)
	defer cancel()
	var rows []struct{ ID uint }
	return db.WithContext(ctx).Model(&models.User{}).
		Select("id, session_version, last_login_at, last_active_at, tracking_started_at, deleted_at, deleted_by, delete_reason").
		Limit(0).Find(&rows).Error == nil && accountReferencesReady(db.WithContext(ctx))
}

func AutoMigrate(db *gorm.DB) error {
	fmt.Println("[DB] Running AutoMigrate for models...")
	if err := db.AutoMigrate(
		&models.User{},
		&models.PasswordResetToken{},
		&models.Category{},
		&models.Location{},
		&models.Item{},
		&models.ItemImage{},
		&models.SavedItem{},
		&models.UploadedImage{},
		&models.Claim{},
		&models.ClaimEvidence{},
		&models.HandoverRecord{},
		&models.Notification{},
		&models.AuditLog{},
		&models.Match{},
		&models.Report{},
		&models.SupportTicket{},
		&models.SupportTicketMessage{},
		&models.ChatConversation{},
		&models.ChatMessage{},
		&models.ChatReport{},
	); err != nil {
		return err
	}
	return EnsureAccountReferenceConstraints(db)
}
