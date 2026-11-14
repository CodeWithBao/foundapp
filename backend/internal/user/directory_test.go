package user

import (
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"unifind-dntu/internal/middleware"
	"unifind-dntu/internal/models"
	"unifind-dntu/pkg/jwt"

	"github.com/gin-gonic/gin"
	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

func TestStaffDirectoryIsMinimalAndIndependentFromAccountManagement(t *testing.T) {
	t.Setenv("JWT_SECRET", "isolated-directory-permissions")
	db, err := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "directory.db")), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, _ := db.DB()
	t.Cleanup(func() { sqlDB.Close() })
	if err := db.AutoMigrate(&models.User{}); err != nil {
		t.Fatal(err)
	}
	tokens := make([]string, 3)
	provider := "private-provider-subject"
	for i, role := range []models.Role{models.RoleUser, models.RoleStaff, models.RoleAdmin} {
		u := models.User{Name: fmt.Sprint("Fixture", i), Email: fmt.Sprintf("private%d@example.test", i), Phone: "private-phone", StudentID: fmt.Sprint("student", i), GoogleSub: &provider, Role: role, Status: "ACTIVE"}
		if err := db.Create(&u).Error; err != nil {
			t.Fatal(err)
		}
		tokens[i], err = jwt.GenerateToken(&u)
		if err != nil {
			t.Fatal(err)
		}
		provider += "-next"
	}
	r := gin.New()
	NewUserHandler(NewUserService(NewUserRepository(db))).RegisterRoutes(r.Group("/api/v1"), middleware.AuthRequired(db), nil)
	for i, want := range []int{403, 200, 403} {
		req := httptest.NewRequest("GET", "/api/v1/users", nil)
		req.Header.Set("Authorization", "Bearer "+tokens[i])
		w := httptest.NewRecorder()
		r.ServeHTTP(w, req)
		if w.Code != want {
			t.Fatalf("actor %d got %d want %d: %s", i, w.Code, want, w.Body.String())
		}
		if want != 200 {
			continue
		}
		var result struct {
			Data []map[string]interface{} `json:"data"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil {
			t.Fatal(err)
		}
		if len(result.Data) != 3 {
			t.Fatal("missing operational identities")
		}
		for _, user := range result.Data {
			if len(user) != 4 {
				t.Fatalf("directory exposed account fields: %+v", user)
			}
			for _, key := range []string{"id", "name", "student_id", "role"} {
				if _, ok := user[key]; !ok {
					t.Fatalf("missing operational field %s", key)
				}
			}
		}
	}
}
