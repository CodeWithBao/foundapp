package middleware

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"io"
	"log"
	"regexp"
	"time"

	"github.com/gin-gonic/gin"
)

var tracePattern = regexp.MustCompile(`^(?:[a-fA-F0-9]{32}|[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12})$`)

// SafeRequestLog deliberately omits raw URLs, query strings, identities,
// headers, request/response bodies and panic values.
func SafeRequestLog(writer io.Writer) gin.HandlerFunc {
	logger := log.New(writer, "", 0)
	return func(c *gin.Context) {
		started := time.Now()
		c.Next()
		id := "unavailable"
		if proposed := c.GetHeader("X-Request-ID"); c.GetBool("origin_verified") && tracePattern.MatchString(proposed) {
			id = proposed
		} else {
			buf := make([]byte, 16)
			if _, err := rand.Read(buf); err == nil {
				id = hex.EncodeToString(buf)
			}
		}
		route := c.FullPath()
		if route == "" {
			route = "unmatched"
		}
		entry, _ := json.Marshal(struct {
			Event     string `json:"event"`
			RequestID string `json:"request_id"`
			Method    string `json:"method"`
			Route     string `json:"route"`
			Status    int    `json:"status"`
			ElapsedMS int64  `json:"elapsed_ms"`
		}{"http", id, c.Request.Method, route, c.Writer.Status(), time.Since(started).Milliseconds()})
		logger.Print(string(entry))
	}
}

// Recovery's default header dump includes custom origin credentials. Suppress
// that dump as well as arbitrary panic text; the request log still records500.
func SafeRecovery() gin.HandlerFunc {
	return gin.CustomRecoveryWithWriter(io.Discard, func(c *gin.Context, _ interface{}) {
		c.AbortWithStatusJSON(500, gin.H{"error": "INTERNAL_ERROR", "message": "Unexpected server error"})
	})
}
