package item

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"unifind-dntu/internal/middleware"
	"unifind-dntu/internal/models"
	"unifind-dntu/pkg/jwt"

	"github.com/gin-gonic/gin"
	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

// All fixtures live in temporary SQLite files; these tests never open the app database.
func TestItemBusinessAuthorization(t *testing.T) {
	t.Setenv("JWT_SECRET", "isolated-item-business-authorization")
	db, err := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "items.db")), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, _ := db.DB()
	t.Cleanup(func() { sqlDB.Close() })
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(db.AutoMigrate(&models.User{}, &models.Category{}, &models.Location{}, &models.Item{}, &models.ItemImage{}, &models.Match{}, &models.Claim{}, &models.ClaimEvidence{}, &models.HandoverRecord{}, &models.AuditLog{}))
	tokens := map[uint]string{}
	for i, role := range []models.Role{models.RoleUser, models.RoleUser, models.RoleStaff, models.RoleAdmin} {
		u := models.User{ID: uint(i + 1), Name: fmt.Sprint("actor", i), Email: fmt.Sprintf("actor%d@example.test", i), Role: role, Status: "ACTIVE"}
		must(db.Create(&u).Error)
		tokens[u.ID], err = jwt.GenerateToken(&u)
		must(err)
	}
	r := gin.New()
	h := NewItemHandler(NewItemService(NewItemRepository(db), nil))
	h.RegisterRoutes(r.Group("/api/v1"), middleware.AuthRequired(db), nil, middleware.OptionalAuth(db))
	request := func(actor uint, method, path, body string, status int) []byte {
		t.Helper()
		req := httptest.NewRequest(method, "/api/v1/items"+path, strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+tokens[actor])
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		r.ServeHTTP(w, req)
		if w.Code != status {
			t.Fatalf("actor %d %s %s got %d want %d: %s", actor, method, path, w.Code, status, w.Body.String())
		}
		return w.Body.Bytes()
	}
	for _, tc := range []struct {
		name           string
		actor          uint
		owner          uint
		locked, hidden bool
		status         models.ItemStatus
		claim          models.ClaimStatus
		handover       bool
		method, body   string
		want           int
	}{
		{name: "user edits own initial content", actor: 1, body: `{"title":"updated"}`, want: 200},
		{name: "admin edits own personal post", actor: 4, owner: 4, body: `{"title":"updated"}`, want: 200},
		{name: "admin cannot edit other content", actor: 4, body: `{"title":"updated"}`, want: 403},
		{name: "staff inventory is not global content edit", actor: 3, body: `{"title":"updated"}`, want: 403},
		{name: "nonowner user cannot edit", actor: 2, body: `{"title":"updated"}`, want: 403},
		{name: "user cannot assign storage", actor: 1, body: `{"current_storage_location":"warehouse"}`, want: 403},
		{name: "user cannot assign custody", actor: 1, body: `{"custody_status":"handed_over"}`, want: 403},
		{name: "admin cannot assign storage", actor: 4, body: `{"current_storage_location":"warehouse"}`, want: 403},
		{name: "admin owner cannot assign custody", actor: 4, owner: 4, body: `{"custody_status":"handed_over"}`, want: 403},
		{name: "staff can record custody", actor: 3, body: `{"current_storage_location":"warehouse","custody_status":"handed_over"}`, want: 200},
		{name: "staff custody enum checked", actor: 3, body: `{"custody_status":"RETURNED"}`, want: 400},
		{name: "user cannot change item type via status", actor: 1, body: `{"status":"FOUND"}`, want: 403},
		{name: "staff cannot change item type via status", actor: 3, body: `{"status":"FOUND"}`, want: 400},
		{name: "staff status enum checked", actor: 3, body: `{"status":"FAKE"}`, want: 400},
		{name: "user may close personal post", actor: 1, body: `{"status":"CLOSED"}`, want: 200},
		{name: "staff may close unlocked inventory", actor: 3, body: `{"status":"CLOSED"}`, want: 200},
		{name: "user cannot mark returned", actor: 1, body: `{"status":"RETURNED"}`, want: 403},
		{name: "staff cannot bypass handover", actor: 3, body: `{"status":"RETURNED"}`, want: 403},
		{name: "admin cannot mark own returned", actor: 4, owner: 4, body: `{"status":"RETURNED"}`, want: 403},
		{name: "locked owner content protected", actor: 1, locked: true, body: `{"title":"updated"}`, want: 409},
		{name: "hidden owner content protected", actor: 1, hidden: true, body: `{"title":"updated"}`, want: 409},
		{name: "closed owner content protected", actor: 1, status: models.ItemStatusClosed, body: `{"title":"updated"}`, want: 409},
		{name: "active claim owner content protected", actor: 1, claim: models.ClaimStatusPending, body: `{"title":"updated"}`, want: 409},
		{name: "active claim cannot be closed", actor: 3, claim: models.ClaimStatusApproved, body: `{"status":"CLOSED"}`, want: 409},
		{name: "locked staff limited custody allowed", actor: 3, locked: true, claim: models.ClaimStatusApproved, body: `{"current_storage_location":"warehouse"}`, want: 200},
		{name: "completed records cannot change custody", actor: 3, locked: true, status: models.ItemStatusReturned, body: `{"current_storage_location":"warehouse"}`, want: 409},
		{name: "user deletes own initial", actor: 1, method: "DELETE", want: 200},
		{name: "staff cannot destroy other business post", actor: 3, method: "DELETE", want: 403},
		{name: "admin moderation deletes unlocked post", actor: 4, hidden: true, method: "DELETE", want: 200},
		{name: "locked owner cannot delete", actor: 1, locked: true, method: "DELETE", want: 409},
		{name: "hidden owner cannot delete", actor: 1, hidden: true, method: "DELETE", want: 409},
		{name: "rejected claim retained on owner delete", actor: 1, claim: models.ClaimStatusRejected, method: "DELETE", want: 409},
		{name: "admin cannot delete claim records", actor: 4, claim: models.ClaimStatusRejected, method: "DELETE", want: 409},
		{name: "admin cannot delete handover records", actor: 4, handover: true, method: "DELETE", want: 409},
	} {
		t.Run(tc.name, func(t *testing.T) {
			owner := tc.owner
			if owner == 0 {
				owner = 1
			}
			status := tc.status
			if status == "" {
				status = models.ItemStatusLost
			}
			item := models.Item{UserID: owner, Title: "original", Type: models.ItemTypeLost, Status: status, IsLocked: tc.locked, IsHidden: tc.hidden}
			must(db.Create(&item).Error)
			if tc.claim != "" {
				must(db.Create(&models.Claim{ItemID: item.ID, ClaimantID: 2, Status: tc.claim}).Error)
			}
			if tc.handover {
				must(db.Create(&models.HandoverRecord{ItemID: item.ID, RecipientID: 2, StaffID: 3}).Error)
			}
			method := tc.method
			if method == "" {
				method = "PUT"
			}
			request(tc.actor, method, fmt.Sprintf("/%d", item.ID), tc.body, tc.want)
			if tc.want >= 400 {
				var persisted models.Item
				must(db.First(&persisted, item.ID).Error)
				if persisted.Title != item.Title || persisted.Status != item.Status || persisted.CustodyStatus != "" || persisted.CurrentStorageLocation != "" || persisted.IsLocked != item.IsLocked {
					t.Fatal("denied mutation changed persisted inventory")
				}
			}
		})
	}
	for _, actor := range []uint{1, 3, 4} {
		for _, fields := range []string{`,"custody_status":"self"`, `,"current_storage_location":"warehouse"`} {
			request(actor, "POST", "", `{"title":"new","type":"FOUND","category_id":1,"location_id":1`+fields+`}`, 403)
		}
	}
	body := request(1, "POST", "", `{"title":"new","type":"FOUND","category_id":1,"location_id":1,"description":"Finder declaration: I am keeping it"}`, 201)
	var created struct {
		Data models.Item `json:"data"`
	}
	must(json.Unmarshal(body, &created))
	if created.Data.CustodyStatus != "" || created.Data.CurrentStorageLocation != "" || created.Data.Status != models.ItemStatusFound {
		t.Fatal("personal report self-assigned warehouse state")
	}

	// A failed audit insert must roll back the custody mutation.
	must(db.Callback().Create().Before("gorm:create").Register("test:inventory-audit-failure", func(tx *gorm.DB) {
		if tx.Statement.Table == "audit_logs" {
			tx.AddError(errors.New("injected audit failure"))
		}
	}))
	request(3, "PUT", fmt.Sprintf("/%d", created.Data.ID), `{"current_storage_location":"must roll back"}`, 400)
	must(db.Callback().Create().Remove("test:inventory-audit-failure"))
	var persisted models.Item
	must(db.First(&persisted, created.Data.ID).Error)
	if persisted.CurrentStorageLocation != "" {
		t.Fatal("custody persisted without audit")
	}
	var audits int64
	must(db.Model(&models.AuditLog{}).Where("action = ? AND user_id = ?", "INVENTORY_UPDATE", 3).Count(&audits).Error)
	if audits != 3 {
		t.Fatalf("expected three staff inventory audits, got %d", audits)
	}
}
