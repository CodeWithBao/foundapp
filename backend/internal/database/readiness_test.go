package database

import (
	"context"
	"testing"
	"time"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

func TestReadyClosedPoolAndDeadline(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if !Ready(context.Background(), db) {
		t.Fatal("open DB not ready")
	}
	pool, _ := db.DB()
	pool.SetMaxOpenConns(1)
	conn, err := pool.Conn(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	if Ready(context.Background(), db) {
		t.Fatal("exhausted pool ready")
	}
	if time.Since(start) > time.Second {
		t.Fatal("readiness not bounded")
	}
	conn.Close()
	pool.Close()
	if Ready(context.Background(), db) {
		t.Fatal("closed DB ready")
	}
}
func TestStartupDefaultsAndExplicitOff(t *testing.T) {
	t.Setenv("HA_MODE", "")
	t.Setenv("DB_AUTO_MIGRATE", "")
	if !StartupEnabled("DB_AUTO_MIGRATE") {
		t.Fatal("legacy default changed")
	}
	t.Setenv("HA_MODE", "true")
	t.Setenv("DB_AUTO_MIGRATE", "false")
	if StartupEnabled("DB_AUTO_MIGRATE") {
		t.Fatal("HA off ignored")
	}
	t.Setenv("DB_AUTO_MIGRATE", "true")
	if !StartupEnabled("DB_AUTO_MIGRATE") {
		t.Fatal("explicit on ignored")
	}
}
