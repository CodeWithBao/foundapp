package database

import (
	"context"
	"fmt"
	"regexp"
	"time"

	"unifind-dntu/internal/models"

	"gorm.io/gorm"
)

var haSourcePattern = regexp.MustCompile(`^[A-Za-z0-9._:-]{16,128}$`)

// PreflightHAIdentity must run before any DDL. An explicit migration must not
// modify another source's schema and only discover the mismatch afterwards.
func PreflightHAIdentity(db *gorm.DB, source, contract string) error {
	if db == nil || !haSourcePattern.MatchString(source) || contract == "" {
		return fmt.Errorf("explicit valid source identity required")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	db = db.WithContext(ctx)
	var exists bool
	switch db.Dialector.Name() {
	case "postgres":
		if err := db.Raw("SELECT to_regclass('service_identities') IS NOT NULL").Row().Scan(&exists); err != nil {
			return fmt.Errorf("identity preflight unavailable")
		}
	case "sqlite":
		if err := db.Raw("SELECT COUNT(*) > 0 FROM sqlite_master WHERE type='table' AND name='service_identities'").Row().Scan(&exists); err != nil {
			return fmt.Errorf("identity preflight unavailable")
		}
	default:
		return fmt.Errorf("unsupported identity database")
	}
	if !exists {
		return nil
	}
	var markers []models.ServiceIdentity
	if err := db.Where("key IN ?", []string{"account-source", "schema-contract"}).Find(&markers).Error; err != nil {
		return fmt.Errorf("identity preflight unavailable")
	}
	for _, marker := range markers {
		if marker.Key == "account-source" && marker.Value != source {
			return fmt.Errorf("source identity conflict; no schema changes authorized")
		}
		if marker.Key == "schema-contract" && marker.Value != contract {
			return fmt.Errorf("existing schema contract requires a separately reviewed version migration")
		}
	}
	return nil
}
