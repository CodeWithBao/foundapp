package admin

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
	"unifind-dntu/internal/models"
)

func migrateTest(t *testing.T, db *gorm.DB) {
	t.Helper()
	if e := db.AutoMigrate(&models.User{}, &models.AuditLog{}, &models.Category{}, &models.Location{}, &models.Item{}, &models.ItemImage{}, &models.Claim{}, &models.ClaimEvidence{}, &models.HandoverRecord{}, &models.ChatConversation{}, &models.ChatMessage{}, &models.ChatReport{}, &models.SupportTicket{}, &models.SupportTicketMessage{}, &models.Report{}, &models.UploadedImage{}, &models.Notification{}, &models.SavedItem{}); e != nil {
		t.Fatal(e)
	}
}
func testDB(t *testing.T) *gorm.DB {
	t.Helper()
	db, e := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "accounts-test.sqlite")), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent), DisableForeignKeyConstraintWhenMigrating: true})
	if e != nil {
		t.Fatal(e)
	}
	sqlDB, e := db.DB()
	if e != nil {
		t.Fatal(e)
	}
	sqlDB.SetMaxOpenConns(4)
	t.Cleanup(func() { sqlDB.Close() })
	migrateTest(t, db)
	return db
}
func seedUser(t *testing.T, db *gorm.DB, name string, role models.Role) models.User {
	t.Helper()
	u := models.User{Name: name, Email: name + "@example.test", Role: role, Status: "ACTIVE", PasswordHash: "secret-password-hash"}
	if e := db.Create(&u).Error; e != nil {
		t.Fatal(e)
	}
	return u
}
func testRouter(db *gorm.DB) *gin.Engine {
	gin.SetMode(gin.TestMode)
	r := gin.New()
	// Tests deliberately allow stale/inactive actors through this auth stub to
	// exercise the authoritative actor recheck inside the mutation transaction.
	auth := func(c *gin.Context) {
		var u models.User
		if db.Unscoped().Where("id = ?", c.GetHeader("X-Actor")).First(&u).Error != nil {
			c.AbortWithStatus(401)
			return
		}
		c.Set("user_id", u.ID)
		c.Set("role", u.Role)
		c.Next()
	}
	NewAdminHandler(NewAdminService(NewAdminRepository(db))).RegisterRoutes(r.Group("/api"), auth, func(c *gin.Context) { c.Next() })
	return r
}
func request(t *testing.T, r *gin.Engine, actor uint, method, path, body string, want int) map[string]interface{} {
	t.Helper()
	req := httptest.NewRequest(method, "/api/admin"+path, bytes.NewBufferString(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Actor", fmt.Sprint(actor))
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)
	if w.Code != want {
		t.Fatalf("%s %s got %d want %d: %s", method, path, w.Code, want, w.Body.String())
	}
	out := map[string]interface{}{}
	if w.Body.Len() > 0 {
		if e := json.Unmarshal(w.Body.Bytes(), &out); e != nil {
			t.Fatal(e)
		}
	}
	return out
}
func pathUser(id uint, suffix string) string { return fmt.Sprintf("/users/%d%s", id, suffix) }
func fetchUser(t *testing.T, db *gorm.DB, id uint) models.User {
	t.Helper()
	var u models.User
	if e := db.Unscoped().First(&u, id).Error; e != nil {
		t.Fatal(e)
	}
	return u
}
func auditCount(t *testing.T, db *gorm.DB) int64 {
	t.Helper()
	var n int64
	if e := db.Model(&models.AuditLog{}).Count(&n).Error; e != nil {
		t.Fatal(e)
	}
	return n
}
func data(t *testing.T, out map[string]interface{}) map[string]interface{} {
	t.Helper()
	v, ok := out["data"].(map[string]interface{})
	if !ok {
		t.Fatalf("Missing data: %v", out)
	}
	return v
}

func TestLifecycleEndpointsAndSafeDTO(t *testing.T) {
	db := testDB(t)
	a := seedUser(t, db, "admin", models.RoleAdmin)
	u := seedUser(t, db, "target", models.RoleUser)
	g := "google-sensitive"
	db.Model(&u).Update("google_sub", g)
	r := testRouter(db)
	list := request(t, r, a.ID, "GET", "/users", "", 200)
	encoded, _ := json.Marshal(list)
	for _, s := range []string{"password", "google_sub", "session_version", "google-sensitive"} {
		if strings.Contains(string(encoded), s) {
			t.Fatalf("DTO leaks %s", s)
		}
	}
	request(t, r, a.ID, "PATCH", pathUser(u.ID, "/status"), `{"status":"BANNED","reason":"abuse"}`, 200)
	if got := fetchUser(t, db, u.ID); got.Status != "BANNED" || got.SessionVersion != 1 {
		t.Fatalf("Bad ban: %+v", got)
	}
	request(t, r, a.ID, "PATCH", pathUser(u.ID, "/role"), `{"role":"STAFF"}`, 200)
	request(t, r, a.ID, "PUT", pathUser(u.ID, "/status"), `{"status":"ACTIVE","role":"USER"}`, 200)
	request(t, r, a.ID, "PATCH", pathUser(u.ID, "/status"), `{"status":"ACTIVE","role":"ADMIN"}`, 400)
	request(t, r, a.ID, "DELETE", pathUser(u.ID, ""), `{"reason":"requested closure"}`, 200)
	archived := fetchUser(t, db, u.ID)
	if !archived.DeletedAt.Valid || archived.DeletedBy == nil || *archived.DeletedBy != a.ID || archived.DeleteReason != "requested closure" || archived.SessionVersion != 4 {
		t.Fatalf("Bad archive: %+v", archived)
	}
	request(t, r, a.ID, "PATCH", pathUser(u.ID, "/role"), `{"role":"ADMIN"}`, 409)
	detail := data(t, request(t, r, a.ID, "GET", pathUser(u.ID, ""), "", 200))
	if detail["can_permanently_delete"] != true {
		t.Fatal(detail)
	}
	request(t, r, a.ID, "POST", pathUser(u.ID, "/restore"), `{"reason":"closure reversed"}`, 200)
	restored := fetchUser(t, db, u.ID)
	if restored.DeletedAt.Valid || restored.Status != "INACTIVE" || restored.DeletedBy != nil || restored.DeleteReason != "" || restored.SessionVersion != 5 {
		t.Fatalf("Bad restore %+v", restored)
	}
	request(t, r, a.ID, "PATCH", pathUser(u.ID, "/status"), `{"status":"ACTIVE"}`, 200)
	request(t, r, a.ID, "DELETE", pathUser(u.ID, ""), `{"reason":"remove unused identity"}`, 200)
	request(t, r, a.ID, "DELETE", pathUser(u.ID, "/permanent"), fmt.Sprintf(`{"confirmation":"DELETE %d","reason":"retention clear"}`, u.ID), 200)
	var n int64
	db.Unscoped().Model(&models.User{}).Where("id = ?", u.ID).Count(&n)
	if n != 0 {
		t.Fatal("Permanent delete retained identity")
	}
	logs := data(t, request(t, r, a.ID, "GET", pathUser(u.ID, "/audit-logs"), "", 200))
	if logs["total"] != float64(8) {
		t.Fatalf("Target audit history lost: %v", logs)
	}
	request(t, r, a.ID, "GET", pathUser(u.ID, ""), "", 404)
	before := fetchUser(t, db, a.ID)
	request(t, r, a.ID, "PUT", pathUser(a.ID, "/reset-password"), `{}`, 410)
	after := fetchUser(t, db, a.ID)
	if before.PasswordHash != after.PasswordHash || before.SessionVersion != after.SessionVersion {
		t.Fatal("Legacy reset changed credentials")
	}
}

func TestActionPermissionsAndLiveActorRecheck(t *testing.T) {
	db := testDB(t)
	a := seedUser(t, db, "admin", models.RoleAdmin)
	u := seedUser(t, db, "user", models.RoleUser)
	staff := seedUser(t, db, "staff", models.RoleStaff)
	r := testRouter(db)
	endpoints := []struct{ method, path, body string }{
		{"GET", "/users", ""}, {"GET", pathUser(u.ID, ""), ""}, {"GET", "/audit-logs", ""}, {"GET", pathUser(u.ID, "/audit-logs"), ""},
		{"PATCH", pathUser(u.ID, "/status"), `{"status":"BANNED"}`}, {"PUT", pathUser(u.ID, "/status"), `{"status":"ACTIVE","role":"ADMIN"}`},
		{"PATCH", pathUser(u.ID, "/role"), `{"role":"ADMIN"}`}, {"DELETE", pathUser(u.ID, ""), `{"reason":"test"}`},
		{"POST", pathUser(u.ID, "/restore"), `{"reason":"test"}`}, {"POST", "/users/bulk-archive", fmt.Sprintf(`{"ids":[%d],"reason":"test"}`, u.ID)},
		{"DELETE", pathUser(u.ID, "/permanent"), fmt.Sprintf(`{"confirmation":"DELETE %d","reason":"test"}`, u.ID)},
		{"PUT", pathUser(u.ID, "/reset-password"), `{}`}, {"GET", "/stats", ""},
	}
	for _, actor := range []uint{u.ID, staff.ID} {
		for _, e := range endpoints {
			request(t, r, actor, e.method, e.path, e.body, 403)
		}
	}
	db.Model(&a).Update("status", "BANNED")
	request(t, r, a.ID, "PATCH", pathUser(u.ID, "/status"), `{"status":"BANNED"}`, 401)
	db.Model(&a).Update("status", "ACTIVE")
	db.Delete(&a)
	request(t, r, a.ID, "DELETE", pathUser(u.ID, ""), `{"reason":"test"}`, 401)
	if auditCount(t, db) != 0 || fetchUser(t, db, u.ID).Status != "ACTIVE" {
		t.Fatal("Denied action mutated data")
	}
}

func TestSelfProtectionAndAtomicBulk(t *testing.T) {
	db := testDB(t)
	a := seedUser(t, db, "admin", models.RoleAdmin)
	b := seedUser(t, db, "other-admin", models.RoleAdmin)
	u := seedUser(t, db, "user", models.RoleUser)
	r := testRouter(db)
	request(t, r, a.ID, "PATCH", pathUser(a.ID, "/status"), `{"status":"BANNED"}`, 403)
	request(t, r, a.ID, "PATCH", pathUser(a.ID, "/status"), `{"status":"INACTIVE"}`, 403)
	request(t, r, a.ID, "PATCH", pathUser(a.ID, "/role"), `{"role":"USER"}`, 403)
	request(t, r, a.ID, "DELETE", pathUser(a.ID, ""), `{"reason":"self"}`, 403)
	request(t, r, a.ID, "POST", "/users/bulk-archive", fmt.Sprintf(`{"ids":[%d,%d],"reason":"batch"}`, u.ID, a.ID), 403)
	if fetchUser(t, db, u.ID).DeletedAt.Valid || auditCount(t, db) != 0 {
		t.Fatal("Bulk partially committed")
	}
	request(t, r, a.ID, "POST", "/users/bulk-archive", fmt.Sprintf(`{"ids":[%d,99999],"reason":"batch"}`, u.ID), 404)
	request(t, r, a.ID, "POST", "/users/bulk-archive", fmt.Sprintf(`{"ids":[%d,%d],"reason":"batch"}`, u.ID, u.ID), 400)
	ids := []uint{}
	for i := 0; i < 101; i++ {
		ids = append(ids, uint(i+10))
	}
	body, _ := json.Marshal(map[string]interface{}{"ids": ids, "reason": "many"})
	request(t, r, a.ID, "POST", "/users/bulk-archive", string(body), 400)
	request(t, r, a.ID, "POST", "/users/bulk-archive", fmt.Sprintf(`{"ids":[%d,%d],"reason":"batch"}`, u.ID, b.ID), 200)
	if !fetchUser(t, db, u.ID).DeletedAt.Valid || !fetchUser(t, db, b.ID).DeletedAt.Valid || auditCount(t, db) != 2 {
		t.Fatal("Batch not committed")
	}
	request(t, r, a.ID, "PATCH", pathUser(a.ID, "/role"), `{"role":"STAFF"}`, 403)
	var active int64
	db.Model(&models.User{}).Where("role = ? AND status = ?", models.RoleAdmin, "ACTIVE").Count(&active)
	if active != 1 {
		t.Fatal("Last active admin lost")
	}
}

func TestAuditFailureRollsBackMutationAndBulk(t *testing.T) {
	db := testDB(t)
	a := seedUser(t, db, "admin", models.RoleAdmin)
	u := seedUser(t, db, "one", models.RoleUser)
	v := seedUser(t, db, "two", models.RoleUser)
	r := testRouter(db)
	if e := db.Exec("CREATE TRIGGER reject_audit BEFORE INSERT ON audit_logs BEGIN SELECT RAISE(ABORT, 'private DB detail'); END").Error; e != nil {
		t.Fatal(e)
	}
	out := request(t, r, a.ID, "PATCH", pathUser(u.ID, "/status"), `{"status":"BANNED"}`, 503)
	encoded, _ := json.Marshal(out)
	if strings.Contains(string(encoded), "private DB detail") {
		t.Fatal("DB error leaked")
	}
	request(t, r, a.ID, "POST", "/users/bulk-archive", fmt.Sprintf(`{"ids":[%d,%d],"reason":"batch"}`, u.ID, v.ID), 503)
	for _, id := range []uint{u.ID, v.ID} {
		got := fetchUser(t, db, id)
		if got.DeletedAt.Valid || got.Status != "ACTIVE" || got.SessionVersion != 0 {
			t.Fatal("Unaudited mutation committed")
		}
	}
	if auditCount(t, db) != 0 {
		t.Fatal("Audit persisted on rollback")
	}
	db.Exec("DROP TRIGGER reject_audit")
	request(t, r, a.ID, "DELETE", pathUser(u.ID, ""), `{"reason":"archive"}`, 200)
	db.Exec("CREATE TRIGGER reject_audit BEFORE INSERT ON audit_logs BEGIN SELECT RAISE(ABORT, 'private'); END")
	request(t, r, a.ID, "DELETE", pathUser(u.ID, "/permanent"), fmt.Sprintf(`{"confirmation":"DELETE %d","reason":"clear"}`, u.ID), 503)
	if got := fetchUser(t, db, u.ID); !got.DeletedAt.Valid || got.SessionVersion != 1 {
		t.Fatal("Permanent delete escaped audit rollback")
	}
	request(t, r, a.ID, "POST", pathUser(u.ID, "/restore"), `{"reason":"restore"}`, 503)
	if got := fetchUser(t, db, u.ID); !got.DeletedAt.Valid || got.SessionVersion != 1 {
		t.Fatal("Restore escaped rollback")
	}
}

func TestRetentionEveryReferenceAndNoCascade(t *testing.T) {
	cases := []struct {
		name string
		seed func(*gorm.DB, uint) error
	}{
		{"archived item", func(db *gorm.DB, id uint) error {
			v := models.Item{Title: "keep", UserID: id, Type: models.ItemTypeLost}
			if e := db.Create(&v).Error; e != nil {
				return e
			}
			return db.Delete(&v).Error
		}},
		{"archived claim", func(db *gorm.DB, id uint) error {
			v := models.Claim{ClaimantID: id, Reason: "keep"}
			if e := db.Create(&v).Error; e != nil {
				return e
			}
			return db.Delete(&v).Error
		}},
		{"claim reviewer", func(db *gorm.DB, id uint) error {
			return db.Create(&models.Claim{ClaimantID: 900, ReviewedBy: &id, Reason: "keep"}).Error
		}},
		{"recipient", func(db *gorm.DB, id uint) error {
			return db.Create(&models.HandoverRecord{RecipientID: id, StaffID: 900, RecipientName: "keep"}).Error
		}},
		{"staff handover", func(db *gorm.DB, id uint) error {
			return db.Create(&models.HandoverRecord{RecipientID: 900, StaffID: id, RecipientName: "keep"}).Error
		}},
		{"conversation", func(db *gorm.DB, id uint) error {
			return db.Create(&models.ChatConversation{ParticipantA: 900, ParticipantB: id}).Error
		}},
		{"message", func(db *gorm.DB, id uint) error {
			return db.Create(&models.ChatMessage{SenderID: id, Text: "keep"}).Error
		}},
		{"chat report", func(db *gorm.DB, id uint) error {
			return db.Create(&models.ChatReport{ReporterID: id, Reason: "keep"}).Error
		}},
		{"ticket", func(db *gorm.DB, id uint) error {
			return db.Create(&models.SupportTicket{ID: "ticket-keep", UserID: id, Status: "OPEN"}).Error
		}},
		{"archived report", func(db *gorm.DB, id uint) error {
			v := models.Report{ReporterID: id, Reason: "keep"}
			if e := db.Create(&v).Error; e != nil {
				return e
			}
			return db.Delete(&v).Error
		}},
		{"report handler", func(db *gorm.DB, id uint) error {
			return db.Create(&models.Report{ReporterID: 900, HandledBy: &id, Reason: "keep"}).Error
		}},
		{"upload", func(db *gorm.DB, id uint) error {
			return db.Create(&models.UploadedImage{ID: "upload-keep", UserID: id, ContentType: "image/png", FileName: "keep.png", Data: []byte{1}}).Error
		}},
		{"notification", func(db *gorm.DB, id uint) error {
			return db.Create(&models.Notification{UserID: id, Title: "keep", Message: "keep"}).Error
		}},
		{"saved ref", func(db *gorm.DB, id uint) error { return db.Create(&models.SavedItem{UserUID: id, ItemID: 900}).Error }},
		{"audit actor", func(db *gorm.DB, id uint) error {
			return db.Create(&models.AuditLog{UserID: id, Entity: "ITEM", EntityID: 900, Action: "KEEP", Description: "keep"}).Error
		}},
		{"archive actor", func(db *gorm.DB, id uint) error {
			return db.Create(&models.User{Name: "other", Email: "other@example.test", DeletedBy: &id}).Error
		}},
		{"reset token", func(db *gorm.DB, id uint) error {
			if e := db.Exec("CREATE TABLE password_reset_tokens (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL)").Error; e != nil {
				return e
			}
			return db.Exec("INSERT INTO password_reset_tokens (user_id) VALUES (?)", id).Error
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			db := testDB(t)
			a := seedUser(t, db, "admin", models.RoleAdmin)
			u := seedUser(t, db, "target", models.RoleUser)
			r := testRouter(db)
			if e := tc.seed(db, u.ID); e != nil {
				t.Fatal(e)
			}
			counts := map[string]int64{}
			for _, s := range retentionSpecs {
				var n int64
				if e := db.Table(s.table).Count(&n).Error; e != nil {
					t.Fatal(e)
				}
				counts[s.table] = n
			}
			request(t, r, a.ID, "DELETE", pathUser(u.ID, ""), `{"reason":"retain all data"}`, 200)
			d := data(t, request(t, r, a.ID, "GET", pathUser(u.ID, ""), "", 200))
			if d["can_permanently_delete"] != false {
				t.Fatal("Unsafe eligibility", d)
			}
			request(t, r, a.ID, "DELETE", pathUser(u.ID, "/permanent"), fmt.Sprintf(`{"confirmation":"DELETE %d","reason":"try"}`, u.ID), 409)
			for table, before := range counts {
				if table == "audit_logs" {
					before++
				}
				var after int64
				db.Table(table).Count(&after)
				if before != after {
					t.Fatalf("Domain data changed in %s: %d -> %d", table, before, after)
				}
			}
			if !fetchUser(t, db, u.ID).DeletedAt.Valid {
				t.Fatal("Identity lost")
			}
		})
	}
}

func TestRetentionEvidenceAndMessagesRemainAfterArchive(t *testing.T) {
	db := testDB(t)
	a := seedUser(t, db, "admin", models.RoleAdmin)
	u := seedUser(t, db, "target", models.RoleUser)
	r := testRouter(db)
	item := models.Item{UserID: u.ID, Title: "keep", Type: models.ItemTypeFound}
	db.Create(&item)
	image := models.ItemImage{ItemID: item.ID, ImageURL: "keep"}
	db.Create(&image)
	claim := models.Claim{ClaimantID: u.ID, ItemID: item.ID, Reason: "keep"}
	db.Create(&claim)
	db.Create(&models.ClaimEvidence{ClaimID: claim.ID, ImageURL: "keep"})
	ticket := models.SupportTicket{ID: "keep", UserID: u.ID, Status: "OPEN"}
	db.Create(&ticket)
	db.Create(&models.SupportTicketMessage{TicketID: ticket.ID, Text: "keep"})
	db.Delete(&claim)
	db.Delete(&item)
	request(t, r, a.ID, "DELETE", pathUser(u.ID, ""), `{"reason":"keep"}`, 200)
	d := data(t, request(t, r, a.ID, "GET", pathUser(u.ID, ""), "", 200))
	deps := d["dependencies"].(map[string]interface{})
	for _, k := range []string{"item_images", "claim_evidences", "support_ticket_messages"} {
		if deps[k] != float64(1) {
			t.Fatalf("Missing retained evidence %s: %v", k, deps)
		}
	}
	request(t, r, a.ID, "POST", pathUser(u.ID, "/restore"), `{"reason":"keep"}`, 200)
	for _, table := range []string{"item_images", "claim_evidences", "support_ticket_messages"} {
		var n int64
		db.Table(table).Count(&n)
		if n != 1 {
			t.Fatal("Lost", table)
		}
	}
}

func TestListFiltersLegacyUnknownNeverAndOrdering(t *testing.T) {
	db := testDB(t)
	a := seedUser(t, db, "admin", models.RoleAdmin)
	legacy := seedUser(t, db, "legacy", models.RoleUser)
	never := seedUser(t, db, "never", models.RoleUser)
	old := seedUser(t, db, "old", models.RoleStaff)
	recent := seedUser(t, db, "recent", models.RoleUser)
	disabled := seedUser(t, db, "disabled", models.RoleUser)
	archived := seedUser(t, db, "archived", models.RoleUser)
	now := time.Now().UTC()
	past := now.AddDate(0, 0, -100)
	tracked := now.AddDate(0, 0, -200)
	created := time.Date(2025, 1, 15, 12, 0, 0, 0, time.UTC)
	db.Model(&legacy).Updates(map[string]interface{}{"last_active_at": past, "created_at": created})
	db.Model(&never).Updates(map[string]interface{}{"tracking_started_at": tracked, "created_at": created})
	db.Model(&old).Updates(map[string]interface{}{"tracking_started_at": tracked, "last_login_at": past, "last_active_at": past, "student_id": "S_OLD", "created_at": created})
	db.Model(&recent).Updates(map[string]interface{}{"tracking_started_at": tracked, "last_login_at": now, "last_active_at": now, "name": "A%Recent", "created_at": created})
	db.Model(&disabled).Update("status", "INACTIVE")
	db.Delete(&archived)
	r := testRouter(db)
	check := func(query string, want ...uint) {
		t.Helper()
		d := data(t, request(t, r, a.ID, "GET", "/users?"+query, "", 200))
		got := map[uint]bool{}
		for _, x := range d["users"].([]interface{}) {
			v := x.(map[string]interface{})
			got[uint(v["id"].(float64))] = true
		}
		if len(got) != len(want) {
			t.Fatalf("%s got IDs %v want %v", query, got, want)
		}
		for _, id := range want {
			if !got[id] {
				t.Fatalf("%s missing %d", query, id)
			}
		}
	}
	check("inactivity_days=90", old.ID)
	check("active_within_days=30", recent.ID)
	check("login_state=never", never.ID)
	check("login_state=logged_in", old.ID, recent.ID)
	check("login_state=unknown", a.ID, legacy.ID, disabled.ID)
	check("status=INACTIVE", disabled.ID)
	check("status=DELETED", archived.ID)
	check("role=STAFF&search=s_old", old.ID)
	check("search=%25", recent.ID)
	check("created_from=2025-01-15&created_to=2025-01-15", legacy.ID, never.ID, old.ID, recent.ID)
	check("active_from="+past.Add(-time.Hour).Format("2006-01-02")+"&active_to="+past.Add(time.Hour*24).Format("2006-01-02"), old.ID)
	for _, sortValue := range []string{"last_active_desc", "last_active_asc", "created_desc", "created_asc"} {
		d := data(t, request(t, r, a.ID, "GET", "/users?sort="+sortValue+"&limit=1&page=2", "", 200))
		if d["total"] != float64(6) || len(d["users"].([]interface{})) != 1 {
			t.Fatal("Pagination wrong", d)
		}
	}
	d := data(t, request(t, r, a.ID, "GET", "/users?sort=last_active_desc", "", 200))
	rows := d["users"].([]interface{})
	if uint(rows[0].(map[string]interface{})["id"].(float64)) != recent.ID || uint(rows[1].(map[string]interface{})["id"].(float64)) != old.ID {
		t.Fatal("Unknown activity sorted ahead of known")
	}
	for _, q := range []string{"limit=0", "limit=101", "page=-1", "page=no", "role=ROOT", "status=OLD", "inactivity_days=10", "active_within_days=0", "login_state=inactive", "sort=id;DROP", "created_from=bad", "created_from=2025-02-01&created_to=2025-01-01", "inactivity_days=30&active_within_days=30"} {
		request(t, r, a.ID, "GET", "/users?"+q, "", 400)
	}
}

func TestInvalidBodiesMissingTargetsAndFailClosedSchema(t *testing.T) {
	db := testDB(t)
	a := seedUser(t, db, "admin", models.RoleAdmin)
	u := seedUser(t, db, "target", models.RoleUser)
	r := testRouter(db)
	request(t, r, a.ID, "DELETE", pathUser(u.ID, ""), `{"reason":" "}`, 400)
	request(t, r, a.ID, "POST", pathUser(u.ID, "/restore"), `{"reason":"valid"}`, 409)
	request(t, r, a.ID, "PATCH", pathUser(u.ID, "/status"), `{"status":"DELETED"}`, 400)
	request(t, r, a.ID, "PATCH", pathUser(u.ID, "/role"), `{"role":"ROOT"}`, 400)
	request(t, r, a.ID, "PATCH", pathUser(u.ID, "/status"), `{`, 400)
	request(t, r, a.ID, "GET", "/users/0", "", 400)
	request(t, r, a.ID, "GET", "/users/nan", "", 400)
	request(t, r, a.ID, "PATCH", "/users/99999/status", `{"status":"BANNED"}`, 404)
	request(t, r, a.ID, "DELETE", pathUser(u.ID, "/permanent"), `{"confirmation":"wrong","reason":"valid"}`, 400)
	request(t, r, a.ID, "DELETE", pathUser(u.ID, "/permanent"), fmt.Sprintf(`{"confirmation":"DELETE %d","reason":"valid"}`, u.ID), 409)
	request(t, r, a.ID, "DELETE", pathUser(u.ID, ""), `{"reason":"archived"}`, 200)
	db.Migrator().DropTable(&models.UploadedImage{})
	request(t, r, a.ID, "GET", pathUser(u.ID, ""), "", 503)
	request(t, r, a.ID, "DELETE", pathUser(u.ID, "/permanent"), fmt.Sprintf(`{"confirmation":"DELETE %d","reason":"valid"}`, u.ID), 503)
	if !fetchUser(t, db, u.ID).DeletedAt.Valid {
		t.Fatal("Fail-open deletion")
	}
}

func TestSecondAuditFailureRollsBackEarlierBulkWrites(t *testing.T) {
 db:=testDB(t);a:=seedUser(t,db,"admin",models.RoleAdmin);u:=seedUser(t,db,"first",models.RoleUser);v:=seedUser(t,db,"second",models.RoleUser)
 if e:=db.Exec(fmt.Sprintf("CREATE TRIGGER reject_second_audit BEFORE INSERT ON audit_logs WHEN NEW.entity_id = %d BEGIN SELECT RAISE(ABORT, 'second audit failed'); END",v.ID)).Error;e!=nil{t.Fatal(e)}
 request(t,testRouter(db),a.ID,"POST","/users/bulk-archive",fmt.Sprintf(`{"ids":[%d,%d],"reason":"atomic"}`,u.ID,v.ID),503)
 for _,id:=range []uint{u.ID,v.ID}{got:=fetchUser(t,db,id);if got.DeletedAt.Valid||got.SessionVersion!=0{t.Fatal("Partial batch write survived",id)}}
 if auditCount(t,db)!=0{t.Fatal("Earlier audit survived batch rollback")}
}

func TestSQLiteIndependentPoolsSerializeAdminChanges(t *testing.T) {
 path:=filepath.Join(t.TempDir(),"cross-connection.sqlite")
 open:=func()*gorm.DB{db,e:=gorm.Open(sqlite.Open(path),&gorm.Config{Logger:logger.Default.LogMode(logger.Silent),DisableForeignKeyConstraintWhenMigrating:true});if e!=nil{t.Fatal(e)};sqlDB,e:=db.DB();if e!=nil{t.Fatal(e)};sqlDB.SetMaxOpenConns(1);t.Cleanup(func(){sqlDB.Close()});return db}
 first,second:=open(),open();migrateTest(t,first)
 a:=seedUser(t,first,"admin_a",models.RoleAdmin);b:=seedUser(t,first,"admin_b",models.RoleAdmin)
 start:=make(chan struct{});done:=make(chan error,2)
 for _,x:=range []struct{db *gorm.DB;actor,target uint}{{first,a.ID,b.ID},{second,b.ID,a.ID}}{x:=x;go func(){<-start;_,e:=NewAdminService(NewAdminRepository(x.db)).UpdateUserRole(x.actor,x.target,"USER","concurrency","127.0.0.1");done<-e}()}
 close(start);success:=0
 for i:=0;i<2;i++{select{case e:=<-done:if e==nil{success++}else if api,ok:=e.(*APIError);!ok||(api.Status!=403&&api.Status!=503){t.Fatalf("Unexpected concurrency error %v",e)};case <-time.After(15*time.Second):t.Fatal("SQLite transaction did not finish")}}
 if success!=1{t.Fatalf("Expected one serialized change, got %d",success)}
 var active int64;first.Model(&models.User{}).Where("role = ? AND status = ?",models.RoleAdmin,"ACTIVE").Count(&active);if active!=1{t.Fatal("No surviving active administrator")}
}

func TestMonthlyStatsEndpointIsRealAggregate(t *testing.T) {
 db:=testDB(t);a:=seedUser(t,db,"admin",models.RoleAdmin);staff:=seedUser(t,db,"staff",models.RoleStaff);year:=time.Now().UTC().Year()
 for i,typ:=range []models.ItemType{models.ItemTypeLost,models.ItemTypeLost,models.ItemTypeFound}{item:=models.Item{UserID:a.ID,Title:fmt.Sprintf("item%d",i),Type:typ,CreatedAt:time.Date(year,3,1,0,0,0,0,time.UTC)};if e:=db.Create(&item).Error;e!=nil{t.Fatal(e)}}
 r:=testRouter(db);request(t,r,staff.ID,"GET","/stats/monthly","",403)
 out:=request(t,r,a.ID,"GET","/stats/monthly","",200);rows,ok:=out["data"].([]interface{});if !ok||len(rows)!=12{t.Fatal(out)};march:=rows[2].(map[string]interface{});if march["month"]!="T3"||march["lost"]!=float64(2)||march["found"]!=float64(1){t.Fatal(march)}
}
