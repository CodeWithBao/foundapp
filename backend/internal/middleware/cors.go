package middleware

import (
	"github.com/gin-contrib/cors"
	"github.com/gin-gonic/gin"
	"os"
	"strings"
	"time"
)

func CORSMiddleware() gin.HandlerFunc {
	origins := []string{}
	for _, v := range strings.Split(os.Getenv("CORS_ALLOWED_ORIGINS"), ",") {
		v = strings.TrimSpace(v)
		if v != "" && v != "*" {
			origins = append(origins, v)
		}
	}
	if len(origins) == 0 && os.Getenv("GIN_MODE") != "release" && os.Getenv("HA_MODE") != "true" {
		origins = []string{"http://localhost:5173", "http://127.0.0.1:5173", "http://localhost:3000"}
	}
	// A function is required for an empty allowlist; same-origin requests (no
	// Origin) still work, but cross-origin access is closed by default in HA.
	return cors.New(cors.Config{AllowOriginFunc: func(origin string) bool {
		for _, allowed := range origins {
			if origin == allowed {
				return true
			}
		}
		return false
	}, AllowMethods: []string{"GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"}, AllowHeaders: []string{"Origin", "Content-Type", "Accept", "Authorization", "Idempotency-Key"}, ExposeHeaders: []string{"Content-Length"}, AllowCredentials: false, MaxAge: 12 * time.Hour})
}
