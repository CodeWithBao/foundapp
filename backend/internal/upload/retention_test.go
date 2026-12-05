package upload

import (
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

func TestEvidencePrivacyAndRetention(t *testing.T) {
	t.Setenv("JWT_SECRET", "isolated-upload-retention")
	db, err := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "retention.db")), &gorm.Config{})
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
	must(db.AutoMigrate(&models.User{}, &models.Item{}, &models.ItemImage{}, &models.Claim{}, &models.ClaimEvidence{}, &models.HandoverRecord{}, &models.UploadedImage{}))
	tokens := map[uint]string{}
	for i, role := range []models.Role{models.RoleUser, models.RoleUser, models.RoleUser, models.RoleStaff, models.RoleAdmin} {
		u := models.User{ID: uint(i + 1), Name: fmt.Sprint("actor", i), Email: fmt.Sprintf("actor%d@example.test", i), Role: role, Status: "ACTIVE"}
		must(db.Create(&u).Error)
		tokens[u.ID], err = jwt.GenerateToken(&u)
		must(err)
	}
	item := models.Item{Title: "Public post", UserID: 3, Status: models.ItemStatusFound}
	must(db.Create(&item).Error)
	claim := models.Claim{ItemID: item.ID, ClaimantID: 2, Status: models.ClaimStatusRejected}
	must(db.Create(&claim).Error)
	r := gin.New()
	NewHandler(db).RegisterRoutes(r.Group("/api/v1"), middleware.AuthRequired(db), nil)
	request := func(actor uint, method, url string, status int) {
		t.Helper()
		req := httptest.NewRequest(method, url, nil)
		if actor > 0 {
			req.Header.Set("Authorization", "Bearer "+tokens[actor])
		}
		w := httptest.NewRecorder()
		r.ServeHTTP(w, req)
		if w.Code != status {
			t.Fatalf("actor %d %s %s got %d want %d: %s", actor, method, url, w.Code, status, w.Body.String())
		}
	}
	for i, mode := range []string{"claim", "handover_legacy", "handover_multi"} {
		t.Run(mode, func(t *testing.T) {
			id := strings.Repeat(fmt.Sprint(i+1), 32)
			url := "/api/v1/uploads/" + id
			must(db.Create(&models.UploadedImage{ID: id, UserID: 1, ContentType: "image/png", Data: []byte("private proof")}).Error)
			// Public attachment must never make evidence public.
			must(db.Create(&models.ItemImage{ItemID: item.ID, ImageURL: url}).Error)
			switch mode {
			case "claim":
				must(db.Create(&models.ClaimEvidence{ClaimID: claim.ID, ImageURL: url}).Error)
			case "handover_legacy":
				must(db.Create(&models.HandoverRecord{ItemID: item.ID, ClaimID: claim.ID, RecipientID: 2, StaffID: 4, EvidenceImage: url}).Error)
			case "handover_multi":
				otherItem := models.Item{Title: "Separate handover", UserID: 3, Status: models.ItemStatusReturned}
				must(db.Create(&otherItem).Error)
				otherClaim := models.Claim{ItemID: otherItem.ID, ClaimantID: 2, Status: models.ClaimStatusCompleted}
				must(db.Create(&otherClaim).Error)
				must(db.Create(&models.HandoverRecord{ItemID: otherItem.ID, ClaimID: otherClaim.ID, RecipientID: 2, StaffID: 4, EvidenceImages: []string{url}}).Error)
			}
			for _, tc := range []struct {
				actor uint
				want  int
			}{{0, 403}, {1, 200}, {2, 200}, {3, 403}, {4, 200}, {5, 403}} {
				request(tc.actor, "GET", url, tc.want)
			}
			request(1, "DELETE", url, 409)
			request(5, "DELETE", url, 404)
			var count int64
			must(db.Model(&models.UploadedImage{}).Where("id = ?", id).Count(&count).Error)
			if count != 1 {
				t.Fatal("retained evidence was deleted")
			}
		})
	}
	// Administrators retain ordinary access/deletion rights over their own unlinked images.
	freeID := strings.Repeat("f", 32)
	freeURL := "/api/v1/uploads/" + freeID
	must(db.Create(&models.UploadedImage{ID: freeID, UserID: 5, ContentType: "image/png", Data: []byte("personal")}).Error)
	request(5, "GET", freeURL, 200)
	request(5, "DELETE", freeURL, 200)
	request(5, "GET", freeURL, 404)
}
