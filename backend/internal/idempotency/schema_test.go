package idempotency

import (
	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
	"strings"
	"testing"
)

func TestKeyValidation(t *testing.T) {
	for _, key := range []string{"valid-_.:09", strings.Repeat("a", 64), ""} {
		if _, err := Key(key, ""); err != nil {
			t.Fatalf("valid key %q: %v", key, err)
		}
	}
	for _, key := range []string{strings.Repeat("a", 65), "has space", "../escape", "é", "\n"} {
		if _, err := Key(key, ""); err != ErrInvalid {
			t.Fatalf("accepted invalid key %q", key)
		}
	}
	if _, err := Key("one", "two"); err != ErrInvalid {
		t.Fatal("accepted mismatching header/body")
	}
}
func TestPreflightRejectsHistoricalDuplicatesWithoutCleanup(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, _ := db.DB()
	sqlDB.SetMaxOpenConns(1)
	t.Cleanup(func() { sqlDB.Close() })
	// Simulate the old schema before adding any new columns or indexes.
	if err := db.Exec("CREATE TABLE handover_records (id INTEGER PRIMARY KEY, claim_id INTEGER, item_id INTEGER)").Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Exec("INSERT INTO handover_records VALUES (1, 7, 9), (2, 7, 10)").Error; err != nil {
		t.Fatal(err)
	}
	if err := Preflight(db); err == nil || !strings.Contains(err.Error(), "ux_handover_claim") {
		t.Fatalf("preflight: %v", err)
	}
	var count int64
	db.Table("handover_records").Count(&count)
	if count != 2 {
		t.Fatal("preflight changed historical data")
	}
	if db.Migrator().HasIndex("handover_records", "ux_handover_claim") {
		t.Fatal("preflight unexpectedly ran DDL")
	}
}
