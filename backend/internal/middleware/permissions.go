package middleware

import (
	"net/http"

	"unifind-dntu/internal/models"
	"unifind-dntu/pkg/response"

	"github.com/gin-gonic/gin"
)

// RequirePermission requires every named capability; ADMIN does not imply STAFF.
func RequirePermission(permissions ...models.Permission) gin.HandlerFunc {
	return func(c *gin.Context) {
		value, exists := c.Get("role")
		role, ok := value.(models.Role)
		if !exists {
			response.Error(c, http.StatusUnauthorized, "Authentication required")
			c.Abort()
			return
		}
		if !ok {
			response.Error(c, http.StatusForbidden, "Permission denied")
			c.Abort()
			return
		}
		for _, permission := range permissions {
			if !models.HasPermission(role, permission) {
				response.Error(c, http.StatusForbidden, "Permission denied")
				c.Abort()
				return
			}
		}
		c.Next()
	}
}
