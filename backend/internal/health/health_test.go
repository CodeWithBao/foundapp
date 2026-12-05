package health

import (
	"context"
	"encoding/json"
	"github.com/gin-gonic/gin"
	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
	"net/http/httptest"
	"strings"
	"testing"
	"unifind-dntu/internal/database"
	"unifind-dntu/internal/middleware"
	"unifind-dntu/internal/models"
)

func TestCanonicalProof(t *testing.T) {
	r := Result{Status: "ok", DB: "ok", Schema: "ok", SourceID: "lab", AuthFingerprint: "fp", Build: "abcdef0", AccountPolicy: AccountPolicy, APIContract: APIContract, SchemaContract: SchemaContract}
	want := "unifind-ready-v1\n0123456789abcdef0123456789abcdef\nok\nok\nok\nlab\nfp\nabcdef0\nrbac-v1\nunifind-v1\nunifind-schema-ha-v1"
	if r.Canonical("0123456789abcdef0123456789abcdef") != want {
		t.Fatal("canonical protocol mismatch")
	}
	if MAC("key", "The quick brown fox jumps over the lazy dog") != "f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8" {
		t.Fatal("HMAC mismatch")
	}
}
func TestReadinessFailureAndOriginProtection(t *testing.T) {
	t.Setenv("BUILD_ID", "abcdef0123456789")
	t.Setenv("JWT_SECRET", strings.Repeat("j", 32))
	t.Setenv("HA_DATABASE_ID", "lab")
	t.Setenv("ORIGIN_PROXY_SECRET", strings.Repeat("s", 32))
	t.Setenv("PROXY_SECURITY_ENABLED", "true")
	db, e := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if e != nil {
		t.Fatal(e)
	}
	p, _ := db.DB()
	p.SetMaxOpenConns(1)
	defer p.Close()
	if r := Check(context.Background(), db); r.Status != "unavailable" || r.DB != "ok" || r.Schema != "unavailable" {
		t.Fatalf("unexpected %#v", r)
	}
	if e := database.AutoMigrate(db); e != nil {
		t.Fatal(e)
	}
	// The test provisions markers explicitly; ordinary AutoMigrate must not.
	var n int64
	db.Model(&models.ServiceIdentity{}).Count(&n)
	if n != 0 {
		t.Fatal("startup manufactured source markers")
	}
	for _, table := range []string{"uploaded_images", "support_tickets", "support_ticket_messages", "claims", "handover_records"} {
		if !db.Migrator().HasColumn(table, "client_request_id") {
			db.Exec("ALTER TABLE " + table + " ADD COLUMN client_request_id text")
		}
		if !db.Migrator().HasColumn(table, "request_digest") {
			db.Exec("ALTER TABLE " + table + " ADD COLUMN request_digest text")
		}
	}
	if !db.Migrator().HasColumn("support_ticket_messages", "sender_id") {
		db.Exec("ALTER TABLE support_ticket_messages ADD COLUMN sender_id integer")
	}
	db.Create(&models.ServiceIdentity{Key: "account-source", Value: "lab"})
	db.Create(&models.ServiceIdentity{Key: "schema-contract", Value: SchemaContract})
	r := Check(context.Background(), db)
	if r.Status != "ok" {
		t.Fatalf("not ready %#v", r)
	}
	router := gin.New()
	router.GET("/ready", middleware.ProxySecretMiddleware(), Handler(db))
	req := httptest.NewRequest("GET", "/ready", nil)
	req.Header.Set("X-Forwarded-For", "127.0.0.1")
	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)
	if w.Code != 403 || w.Header().Get("X-UniFind-Origin-Verified") != "" {
		t.Fatal("spoofed loopback bypass")
	}
	req = httptest.NewRequest("GET", "/ready", nil)
	req.Header.Set("X-Origin-Secret", strings.Repeat("s", 32))
	req.Header.Set("X-Gateway-Challenge", "0123456789abcdef0123456789abcdef")
	w = httptest.NewRecorder()
	router.ServeHTTP(w, req)
	var got Result
	json.Unmarshal(w.Body.Bytes(), &got)
	if w.Code != 200 || got.Proof != MAC(strings.Repeat("s", 32), got.Canonical("0123456789abcdef0123456789abcdef")) {
		t.Fatalf("invalid signed readiness %d %s", w.Code, w.Body.String())
	}
	db.Model(&models.ServiceIdentity{}).Where("key = ?", "account-source").Update("value", "different")
	if Check(context.Background(), db).Status != "unavailable" {
		t.Fatal("wrong source accepted")
	}
}
