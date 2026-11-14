package database

import (
	"context"
	"testing"

	"unifind-dntu/internal/models"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

func TestAccountDatabaseConfiguration(t *testing.T) {
	t.Setenv("GIN_MODE", "debug")
	for _, tc := range []struct {
		name, driver, url     string
		ha, fallback, allowed bool
	}{
		{"shared PostgreSQL", "postgres", "postgres://test.invalid/accounts", true, false, true},
		{"conflicting explicit SQLite", "sqlite", "postgres://test.invalid/accounts", true, false, false},
		{"implicit local authority", "", "", true, false, false},
		{"SQLite failover", "postgres", "postgres://test.invalid/accounts", true, true, false},
		{"local isolated SQLite", "sqlite", "local-test.db", false, false, true},
		{"unsupported driver", "firebase", "", false, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := ValidateAccountDatabaseConfig(tc.driver, tc.url, tc.ha, tc.fallback)
			if (err == nil) != tc.allowed {
				t.Fatalf("allowed=%v err=%v", tc.allowed, err)
			}
		})
	}
	t.Setenv("GIN_MODE", "release")
	if ValidateAccountDatabaseConfig("postgres", "postgres://test.invalid/accounts", false, true) == nil {
		t.Fatal("release cannot fall back to another account database")
	}
}

func TestAccountSchemaReadiness(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	pool, _ := db.DB()
	defer pool.Close()
	if AccountSchemaReady(context.Background(), db) {
		t.Fatal("empty database is not account-ready")
	}
	if err := db.AutoMigrate(&models.User{}); err != nil {
		t.Fatal(err)
	}
	if !AccountSchemaReady(context.Background(), db) {
		t.Fatal("migrated account schema should be ready")
	}
}
