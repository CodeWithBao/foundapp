package middleware

import (
	"net/http/httptest"
	"testing"

	"unifind-dntu/internal/models"

	"github.com/gin-gonic/gin"
)

func TestIndependentPermissions(t *testing.T) {
	gin.SetMode(gin.TestMode)
	for _, role := range []models.Role{models.RoleUser, models.RoleStaff, models.RoleAdmin} {
		for _, permission := range []models.Permission{
			models.PermissionUsersRead, models.PermissionUsersBan, models.PermissionUsersDelete,
			models.PermissionUsersRestore, models.PermissionRolesManage, models.PermissionSystemConfigure,
			models.PermissionInventoryManage, models.PermissionClaimsReview, models.PermissionHandoversComplete,
			models.PermissionTicketsRespond,
		} {
			t.Run(string(role)+"/"+string(permission), func(t *testing.T) {
				r := gin.New()
				r.GET("/", func(c *gin.Context) { c.Set("role", role) }, RequirePermission(permission), func(c *gin.Context) { c.Status(204) })
				w := httptest.NewRecorder()
				r.ServeHTTP(w, httptest.NewRequest("GET", "/", nil))
				operational := permission == models.PermissionInventoryManage || permission == models.PermissionClaimsReview || permission == models.PermissionHandoversComplete || permission == models.PermissionTicketsRespond
				allowed := role == models.RoleStaff && operational || role == models.RoleAdmin && !operational
				want := 403
				if allowed {
					want = 204
				}
				if w.Code != want {
					t.Fatalf("got %d want %d", w.Code, want)
				}
			})
		}
	}
	r := gin.New()
	r.GET("/", RequirePermission(models.PermissionUsersRead), func(c *gin.Context) { c.Status(204) })
	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest("GET", "/", nil))
	if w.Code != 401 {
		t.Fatalf("missing identity got %d", w.Code)
	}
}
