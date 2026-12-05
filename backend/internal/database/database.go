package database

import (
	"context"
	"fmt"
	"log"
	"os"
	"strings"
	"time"

	"unifind-dntu/internal/idempotency"
	"unifind-dntu/internal/models"

	"github.com/glebarez/sqlite"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

var DB *gorm.DB

func InitDB() *gorm.DB {
	var err error
	if err := ValidateRuntimeConfig(); err != nil {
		log.Fatal(err)
	}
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
		DB, err = gorm.Open(postgres.New(postgres.Config{DSN: dbURL, PreferSimpleProtocol: os.Getenv("DB_POOL_MODE") == "transaction"}), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
		if err != nil {
			if os.Getenv("ALLOW_SQLITE_FALLBACK") == "true" {
				log.Print("[DB Warning] PostgreSQL unavailable; explicit development fallback enabled")
				driver = "sqlite"
			} else {
				log.Fatal("[DB Fatal] PostgreSQL unavailable")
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
			log.Fatal("[DB Fatal] SQLite unavailable")
		}
		log.Print("[DB] Connected to SQLite")
	}

	if StartupEnabled("DB_AUTO_MIGRATE") {
		err = AutoMigrate(DB)
		if err != nil {
			log.Fatal("[DB Fatal] Migration failed")
		}
	}
	if err := ConfigurePool(DB); err != nil {
		log.Fatal(err)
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

// StartupEnabled preserves legacy defaults. HA requires explicit startup choices.
func StartupEnabled(name string) bool {
	value := os.Getenv(name)
	if value == "false" {
		return false
	}
	if value == "true" || (value == "" && os.Getenv("HA_MODE") != "true") {
		return true
	}
	log.Fatalf("[HA] %s must explicitly be true or false", name)
	return false
}

// Ready is bounded, including pool acquisition, and never returns driver errors.
func Ready(ctx context.Context, db *gorm.DB) bool {
	ctx, cancel := context.WithTimeout(ctx, 300*time.Millisecond)
	defer cancel()
	if db == nil {
		return false
	}
	sqlDB, err := db.DB()
	return err == nil && sqlDB.PingContext(ctx) == nil
}

func AutoMigrate(db *gorm.DB) error {
	if err := idempotency.Preflight(db); err != nil {
		return fmt.Errorf("schema preflight rejected; operator review required")
	}
	fmt.Println("[DB] Running AutoMigrate for models...")
	if err := db.AutoMigrate(
		&models.ServiceIdentity{},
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
