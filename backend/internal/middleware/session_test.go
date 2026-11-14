package middleware_test

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
	"unifind-dntu/internal/database"
	"unifind-dntu/internal/middleware"
	"unifind-dntu/internal/models"
	"unifind-dntu/pkg/jwt"
)

func sessionAccount(t *testing.T, db *gorm.DB) (models.User, string) {
	t.Helper()
	user := models.User{Name: "Shared account", Email: "session@example.test", Role: models.RoleAdmin, Status: "ACTIVE"}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	token, err := jwt.GenerateToken(&user)
	if err != nil {
		t.Fatal(err)
	}
	return user, token
}
func sessionRouter(auth gin.HandlerFunc) *gin.Engine {
	gin.SetMode(gin.TestMode)
	r := gin.New()
	r.GET("/session", auth, func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"role": c.GetString("unused"), "current_role": c.MustGet("role"), "email": c.MustGet("email")})
	})
	r.GET("/optional", auth, func(c *gin.Context) {
		_, exists := c.Get("user_id")
		c.JSON(http.StatusOK, gin.H{"authenticated": exists})
	})
	return r
}
func sessionRequest(r http.Handler, path, token string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodGet, path, nil)
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)
	return w
}
func TestSharedOriginsUseCurrentRoleAndAccountVersion(t *testing.T) {
	db := sessionDB(t)
	user, token := sessionAccount(t, db)
	a := sessionRouter(middleware.AuthRequired(db))
	b := sessionRouter(middleware.AuthRequired(db.Session(&gorm.Session{NewDB: true})))
	for _, r := range []*gin.Engine{a, b} {
		if w := sessionRequest(r, "/session", token); w.Code != 200 {
			t.Fatalf("initial login: %d %s", w.Code, w.Body)
		}
	}
	// A token saying ADMIN must lose that authority immediately on both origins.
	if err := db.Model(&user).Updates(map[string]interface{}{"role": models.RoleUser}).Error; err != nil {
		t.Fatal(err)
	}
	for _, r := range []*gin.Engine{a, b} {
		w := sessionRequest(r, "/session", token)
		if w.Code != 200 || w.Body.String() != "{\"current_role\":\"USER\",\"email\":\"session@example.test\",\"role\":\"\"}" {
			t.Fatalf("stale claims trusted: %d %s", w.Code, w.Body)
		}
	}
	for _, status := range []string{"BANNED", "ACTIVE", "INACTIVE", "ACTIVE"} {
		// Administrative revocation increments; restore never resets the version.
		updates := map[string]interface{}{"status": status}
		if status != "ACTIVE" {
			updates["session_version"] = gorm.Expr("session_version + 1")
		}
		if err := db.Model(&user).Updates(updates).Error; err != nil {
			t.Fatal(err)
		}
		for _, r := range []*gin.Engine{a, b} {
			if w := sessionRequest(r, "/session", token); w.Code != 401 {
				t.Fatalf("old token accepted after %s: %d", status, w.Code)
			}
		}
	}
	if err := db.First(&user, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	fresh, err := jwt.GenerateToken(&user)
	if err != nil {
		t.Fatal(err)
	}
	if w := sessionRequest(a, "/session", fresh); w.Code != 200 {
		t.Fatal(w.Code)
	}
	if err := db.Model(&user).UpdateColumn("session_version", gorm.Expr("session_version + 1")).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Delete(&user).Error; err != nil {
		t.Fatal(err)
	}
	if w := sessionRequest(b, "/session", fresh); w.Code != 401 {
		t.Fatalf("archived accepted: %d", w.Code)
	}
	if err := db.Unscoped().Model(&models.User{}).Where("id = ?", user.ID).Update("deleted_at", nil).Error; err != nil {
		t.Fatal(err)
	}
	if w := sessionRequest(a, "/session", fresh); w.Code != 401 {
		t.Fatalf("restore revived archived token: %d", w.Code)
	}
}
func TestOptionalAuthRejectsSuppliedInvalidOrRevokedIdentity(t *testing.T) {
	db := sessionDB(t)
	user, token := sessionAccount(t, db)
	r := sessionRouter(middleware.OptionalAuth(db))
	if w := sessionRequest(r, "/optional", ""); w.Code != 200 || w.Body.String() != "{\"authenticated\":false}" {
		t.Fatal(w.Code, w.Body)
	}
	if w := sessionRequest(r, "/optional", "invalid"); w.Code != 401 {
		t.Fatal(w.Code)
	}
	if err := db.Model(&user).Update("status", "BANNED").Error; err != nil {
		t.Fatal(err)
	}
	if w := sessionRequest(r, "/optional", token); w.Code != 401 {
		t.Fatalf("optional ban bypass: %d", w.Code)
	}
	if err := db.Model(&user).Updates(map[string]interface{}{"status": "ACTIVE", "session_version": 1}).Error; err != nil {
		t.Fatal(err)
	}
	if w := sessionRequest(r, "/optional", token); w.Code != 401 {
		t.Fatalf("optional version bypass: %d", w.Code)
	}
}
func TestAuthFailsClosedWithoutDatabaseAndOnDatabaseError(t *testing.T) {
	db := sessionDB(t)
	_, token := sessionAccount(t, db)
	global := database.DB
	database.DB = nil
	t.Cleanup(func() { database.DB = global })
	for _, auth := range []gin.HandlerFunc{middleware.AuthRequired(), middleware.OptionalAuth(), middleware.AuthRequired(nil)} {
		if w := sessionRequest(sessionRouter(auth), "/optional", token); w.Code != 503 {
			t.Fatalf("missing db: %d", w.Code)
		}
	}
	database.DB = db
	if w := sessionRequest(sessionRouter(middleware.AuthRequired()), "/session", token); w.Code != 200 {
		t.Fatalf("fallback: %d", w.Code)
	}
	if err := db.Migrator().DropTable(&models.User{}); err != nil {
		t.Fatal(err)
	}
	for _, auth := range []gin.HandlerFunc{middleware.AuthRequired(db), middleware.OptionalAuth(db)} {
		if w := sessionRequest(sessionRouter(auth), "/optional", token); w.Code != 503 {
			t.Fatalf("DB error misclassified: %d", w.Code)
		}
	}
}
func TestActivityThrottleUsesSharedDatabaseAndPreservesHistory(t *testing.T) {
	db := sessionDB(t)
	user, token := sessionAccount(t, db)
	if user.LastLoginAt != nil || user.LastActiveAt != nil || user.TrackingStartedAt != nil {
		t.Fatal("legacy history invented")
	}
	a := sessionRouter(middleware.AuthRequired(db))
	b := sessionRouter(middleware.AuthRequired(db))
	if w := sessionRequest(a, "/session", token); w.Code != 200 {
		t.Fatal(w.Code)
	}
	if err := db.First(&user, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if user.LastActiveAt == nil || user.TrackingStartedAt != nil || user.LastLoginAt != nil {
		t.Fatalf("activity observation: %+v", user)
	}
	first := *user.LastActiveAt
	for i := 0; i < 3; i++ {
		if w := sessionRequest(b, "/session", token); w.Code != 200 {
			t.Fatal(w.Code)
		}
	}
	if err := db.First(&user, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if !user.LastActiveAt.Equal(first) || user.TrackingStartedAt != nil {
		t.Fatal("cross-origin activity throttle failed")
	}
	old := time.Now().UTC().Add(-6 * time.Minute)
	if err := db.Model(&user).UpdateColumn("last_active_at", old).Error; err != nil {
		t.Fatal(err)
	}
	if w := sessionRequest(b, "/session", token); w.Code != 200 {
		t.Fatal(w.Code)
	}
	if err := db.First(&user, user.ID).Error; err != nil {
		t.Fatal(err)
	}
	if !user.LastActiveAt.After(old) || user.TrackingStartedAt != nil {
		t.Fatalf("activity not renewed or legacy history invented: active=%v old=%v tracking=%v", user.LastActiveAt, old, user.TrackingStartedAt)
	}
}
func TestMissingAndUnknownAccountTokensAreUnauthorized(t *testing.T) {
	db := sessionDB(t)
	user, token := sessionAccount(t, db)
	if err := db.Delete(&user).Error; err != nil {
		t.Fatal(err)
	}
	if w := sessionRequest(sessionRouter(middleware.AuthRequired(db)), "/session", token); w.Code != 401 {
		t.Fatal(w.Code)
	}
	ghost, err := jwt.GenerateToken(&models.User{ID: 9999, Role: models.RoleAdmin})
	if err != nil {
		t.Fatal(err)
	}
	if w := sessionRequest(sessionRouter(middleware.AuthRequired(db)), "/session", ghost); w.Code != 401 {
		t.Fatal(w.Code)
	}
}
