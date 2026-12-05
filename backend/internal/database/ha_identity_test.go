package database

import (
	"testing"

	"unifind-dntu/internal/models"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

func TestIdentityPreflightCannotChangeSourceOrContract(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if err != nil {
		t.Fatal(err)
	}
	pool, _ := db.DB()
	defer pool.Close()
	const source = "source-identity-0001"
	const contract = "unifind-schema-ha-v1"
	if err := PreflightHAIdentity(db, source, contract); err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&models.ServiceIdentity{}); err != nil {
		t.Fatal(err)
	}
	for _, value := range []models.ServiceIdentity{{Key: "account-source", Value: source}, {Key: "schema-contract", Value: contract}} {
		if err := db.Create(&value).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := PreflightHAIdentity(db, source, contract); err != nil {
		t.Fatal(err)
	}
	if err := PreflightHAIdentity(db, "different-source-0002", contract); err == nil {
		t.Fatal("another source accepted")
	}
	if err := PreflightHAIdentity(db, source, "different-schema-contract"); err == nil {
		t.Fatal("another schema contract accepted")
	}
	if err := PreflightHAIdentity(db, "short", contract); err == nil {
		t.Fatal("invalid source accepted")
	}
	var markers []models.ServiceIdentity
	if err := db.Order("key").Find(&markers).Error; err != nil {
		t.Fatal(err)
	}
	if len(markers) != 2 || markers[0].Value != source || markers[1].Value != contract {
		t.Fatal("preflight changed identity rows")
	}
	if db.Migrator().HasTable(&models.User{}) {
		t.Fatal("preflight created account schema")
	}
}
