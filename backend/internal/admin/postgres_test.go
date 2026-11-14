package admin

import (
	"fmt"
	"net/url"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
	"unifind-dntu/internal/models"
)

// Opt-in only: never consult DATABASE_URL or the application's DB defaults.
// Parent's local gate provisions a disposable database with an rbac_test name.
func postgresTestDB(t *testing.T) *gorm.DB {
	t.Helper()
	dsn := os.Getenv("RBAC_TEST_POSTGRES_DSN")
	if dsn == "" {
		t.Skip("RBAC_TEST_POSTGRES_DSN not set (requires disposable rbac_test database)")
	}
	u, e := url.Parse(dsn)
	if e != nil || (u.Scheme != "postgres" && u.Scheme != "postgresql") || !strings.HasPrefix(strings.TrimPrefix(u.Path, "/"), "rbac_test") {
		t.Fatal("Refusing PostgreSQL tests: URL must explicitly name an rbac_test database")
	}
	root, e := gorm.Open(postgres.Open(dsn), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if e != nil {
		t.Fatal(e)
	}
	rootSQL, e := root.DB()
	if e != nil {
		t.Fatal(e)
	}
	schema := fmt.Sprintf("rbac_test_accounts_%d", time.Now().UnixNano())
	if e = root.Exec(`CREATE SCHEMA "` + schema + `"`).Error; e != nil {
		rootSQL.Close()
		t.Fatal(e)
	}
	t.Cleanup(func() {
		if e := root.Exec(`DROP SCHEMA "` + schema + `" CASCADE`).Error; e != nil {
			t.Error(e)
		}
		rootSQL.Close()
	})
	q := u.Query()
	q.Set("search_path", schema)
	q.Set("lock_timeout", "4000")
	q.Set("statement_timeout", "10000")
	u.RawQuery = q.Encode()
	db, e := gorm.Open(postgres.Open(u.String()), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent), DisableForeignKeyConstraintWhenMigrating: true})
	if e != nil {
		t.Fatal(e)
	}
	sqlDB, e := db.DB()
	if e != nil {
		t.Fatal(e)
	}
	sqlDB.SetMaxOpenConns(8)
	t.Cleanup(func() { sqlDB.Close() })
	migrateTest(t, db)
	return db
}

func TestPostgresConcurrentAdminDemotionsPreserveLastActive(t *testing.T) {
	db := postgresTestDB(t)
	for i := 0; i < 6; i++ {
		a := seedUser(t, db, fmt.Sprintf("admin_a_%d", i), models.RoleAdmin)
		b := seedUser(t, db, fmt.Sprintf("admin_b_%d", i), models.RoleAdmin)
		service := NewAdminService(NewAdminRepository(db))
		start := make(chan struct{})
		errs := make(chan error, 2)
		var wg sync.WaitGroup
		for _, pair := range [][2]uint{{a.ID, b.ID}, {b.ID, a.ID}} {
			pair := pair
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				_, e := service.UpdateUserRole(pair[0], pair[1], "USER", "concurrent demotion", "127.0.0.1")
				errs <- e
			}()
		}
		close(start)
		wg.Wait()
		close(errs)
		success := 0
		for e := range errs {
			if e == nil {
				success++
			} else if _, ok := e.(*APIError); !ok {
				t.Fatalf("Raw DB error: %v", e)
			}
		}
		if success != 1 {
			t.Fatalf("Expected exactly one serialized demotion, got %d", success)
		}
		var n int64
		if e := db.Model(&models.User{}).Where("id IN ? AND role = ? AND status = ?", []uint{a.ID, b.ID}, models.RoleAdmin, "ACTIVE").Count(&n).Error; e != nil {
			t.Fatal(e)
		}
		if n != 1 {
			t.Fatalf("Active admin invariant violated: %d", n)
		}
		// Retire the pair outside the tested endpoints, then start a fresh two-admin
		// fixture. No application lifecycle call is allowed to remove the survivor.
		if e := db.Model(&models.User{}).Where("id IN ?", []uint{a.ID, b.ID}).Update("status", "INACTIVE").Error; e != nil {
			t.Fatal(e)
		}
	}
}

func TestPostgresPermanentDeleteWaitsForUncommittedDependency(t *testing.T) {
	db := postgresTestDB(t)
	a := seedUser(t, db, "admin", models.RoleAdmin)
	u := seedUser(t, db, "archived", models.RoleUser)
	s := NewAdminService(NewAdminRepository(db))
	if _, e := s.ArchiveUsers(a.ID, []uint{u.ID}, "archive", "127.0.0.1"); e != nil {
		t.Fatal(e)
	}
	writer := db.Begin()
	if writer.Error != nil {
		t.Fatal(writer.Error)
	}
	defer writer.Rollback()
	if e := writer.Create(&models.Notification{UserID: u.ID, Title: "uncommitted retention", Message: "must survive"}).Error; e != nil {
		t.Fatal(e)
	}
	done := make(chan error, 1)
	go func() {
		done <- s.PermanentlyDeleteUser(a.ID, u.ID, fmt.Sprintf("DELETE %d", u.ID), "clear", "127.0.0.1")
	}()
	select {
	case e := <-done:
		t.Fatalf("Permanent deletion did not wait for dependency writer: %v", e)
	case <-time.After(200 * time.Millisecond):
	}
	if e := writer.Commit().Error; e != nil {
		t.Fatal(e)
	}
	select {
	case e := <-done:
		api, ok := e.(*APIError)
		if !ok || api.Status != 409 {
			t.Fatalf("Expected retained dependency conflict, got %v", e)
		}
	case <-time.After(8 * time.Second):
		t.Fatal("Delete remained blocked")
	}
	if got := fetchUser(t, db, u.ID); !got.DeletedAt.Valid {
		t.Fatal("Archived identity lost")
	}
	var count int64
	db.Model(&models.Notification{}).Where("user_id = ?", u.ID).Count(&count)
	if count != 1 {
		t.Fatal("Retention data lost")
	}
	if auditCount(t, db) != 1 {
		t.Fatal("Rejected delete wrote audit or lost archive history")
	}
}

func TestPostgresAuditFailureRollsBack(t *testing.T) {
	db := postgresTestDB(t)
	a := seedUser(t, db, "admin", models.RoleAdmin)
	u := seedUser(t, db, "target", models.RoleUser)
	// A check constraint provides a real PostgreSQL statement failure, rather
	// than mocking GORM: failed audit inserts must abort their parent mutation.
	if e := db.Exec("ALTER TABLE audit_logs ADD CONSTRAINT reject_test_audit CHECK (action <> 'UPDATE_USER_STATUS')").Error; e != nil {
		t.Fatal(e)
	}
	_, e := NewAdminService(NewAdminRepository(db)).UpdateUserStatus(a.ID, u.ID, "BANNED", "", "test", "127.0.0.1")
	api, ok := e.(*APIError)
	if !ok || api.Status != 503 {
		t.Fatalf("Unexpected error: %v", e)
	}
	if got := fetchUser(t, db, u.ID); got.Status != "ACTIVE" || got.SessionVersion != 0 {
		t.Fatal("Mutation not rolled back")
	}
	if auditCount(t, db) != 0 {
		t.Fatal("Unexpected audit")
	}
}
