package middleware

import (
	"errors"
	"net/http"
	"strings"
	"time"

	"unifind-dntu/internal/database"
	"unifind-dntu/internal/models"
	"unifind-dntu/pkg/jwt"
	"unifind-dntu/pkg/response"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

// AuthRequired accepts an explicit shared database; the fallback preserves old routes.
// There is deliberately no claims-only mode or per-process account cache.
func AuthRequired(db ...*gorm.DB) gin.HandlerFunc { return currentAccountAuth(false, db...) }

// OptionalAuth permits an absent header, not an invalid or revoked identity.
func OptionalAuth(db ...*gorm.DB) gin.HandlerFunc { return currentAccountAuth(true, db...) }

func currentAccountAuth(optional bool, databases ...*gorm.DB) gin.HandlerFunc {
	return func(c *gin.Context) {
		reject := func(status int, message string) { response.Error(c, status, message); c.Abort() }
		header := c.GetHeader("Authorization")
		if header == "" {
			if optional {
				c.Next()
				return
			}
			reject(http.StatusUnauthorized, "Authorization header required")
			return
		}
		parts := strings.Fields(header)
		if len(parts) != 2 || !strings.EqualFold(parts[0], "Bearer") {
			reject(http.StatusUnauthorized, "Authorization format must be Bearer {token}")
			return
		}
		claims, err := jwt.ValidateToken(parts[1])
		if err != nil {
			if errors.Is(err, jwt.ErrSecretNotConfigured) {
				reject(http.StatusServiceUnavailable, "Authentication unavailable")
				return
			}
			reject(http.StatusUnauthorized, "Invalid or expired token")
			return
		}
		db := database.DB
		if len(databases) > 0 {
			db = databases[0]
		}
		if db == nil {
			reject(http.StatusServiceUnavailable, "Authentication unavailable")
			return
		}
		var user models.User
		err = db.WithContext(c.Request.Context()).First(&user, claims.UserID).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			reject(http.StatusUnauthorized, "Invalid or revoked session")
			return
		}
		if err != nil {
			reject(http.StatusServiceUnavailable, "Authentication unavailable")
			return
		}
		if claims.UserID == 0 || user.Email != claims.Email || user.Status != "ACTIVE" || user.SessionVersion != claims.SessionVersion {
			reject(http.StatusUnauthorized, "Invalid or revoked session")
			return
		}
		now := time.Now().UTC()
		// The conditional write is shared by every origin. A cache must never be the authority.
		result := db.WithContext(c.Request.Context()).Model(&models.User{}).
			Where("id = ? AND status = ? AND session_version = ?", user.ID, "ACTIVE", claims.SessionVersion).
			Where("last_active_at IS NULL OR last_active_at <= ?", now.Add(-5*time.Minute)).
			UpdateColumn("last_active_at", now)
		// Only registration or an observed login starts login-history tracking.
		// A legacy token proves prior login; it cannot create a false "never" state.
		if result.Error != nil {
			reject(http.StatusServiceUnavailable, "Authentication unavailable")
			return
		}
		// Recheck after the conditional write, including on throttle misses, so a concurrent
		// revocation cannot turn a zero-row update into an authenticated stale identity.
		if err := db.WithContext(c.Request.Context()).First(&user, claims.UserID).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				reject(http.StatusUnauthorized, "Invalid or revoked session")
			} else {
				reject(http.StatusServiceUnavailable, "Authentication unavailable")
			}
			return
		}
		if user.Email != claims.Email || user.Status != "ACTIVE" || user.SessionVersion != claims.SessionVersion {
			reject(http.StatusUnauthorized, "Invalid or revoked session")
			return
		}
		c.Set("user_id", user.ID)
		c.Set("email", user.Email)
		c.Set("role", user.Role)
		c.Set("session_version", user.SessionVersion)
		c.Set("current_user", &user)
		c.Next()
	}
}

func RequireRole(roles ...models.Role) gin.HandlerFunc {
	return func(c *gin.Context) {
		userRoleVal, exists := c.Get("role")
		if !exists {
			response.Error(c, http.StatusForbidden, "Access denied")
			c.Abort()
			return
		}
		userRole, ok := userRoleVal.(models.Role)
		if !ok {
			response.Error(c, http.StatusForbidden, "Invalid user role")
			c.Abort()
			return
		}
		for _, r := range roles {
			if userRole == r {
				c.Next()
				return
			}
		}
		response.Error(c, http.StatusForbidden, "Permission denied")
		c.Abort()
	}
}
