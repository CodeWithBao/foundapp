package middleware

import (
	"github.com/gin-gonic/gin"
	"net/http/httptest"
	"testing"
)

func TestProxyVerifiedOnlyAfterValidation(t *testing.T) {
	t.Setenv("PROXY_SECURITY_ENABLED", "true")
	t.Setenv("ORIGIN_PROXY_SECRET", "test-origin-key")
	r := gin.New()
	r.GET("/", ProxySecretMiddleware(), func(c *gin.Context) { c.Status(200) })
	for _, key := range []string{"", "wrong", "test-origin-key"} {
		req := httptest.NewRequest("GET", "/", nil)
		req.Header.Set("X-Origin-Secret", key)
		req.Header.Set("X-UniFind-Origin-Verified", "1")
		w := httptest.NewRecorder()
		r.ServeHTTP(w, req)
		if key == "test-origin-key" {
			if w.Code != 200 || w.Header().Get("X-UniFind-Origin-Verified") != "1" {
				t.Fatal("valid origin missing marker")
			}
		} else if w.Code != 403 || w.Header().Get("X-UniFind-Origin-Verified") != "" {
			t.Fatal("rejected origin marked verified")
		}
	}
}
func TestRateLimiterIgnoresSpoofedForwarding(t *testing.T) {
	t.Setenv("PROXY_SECURITY_ENABLED", "false")
	r := gin.New()
	r.GET("/", RateLimitMiddleware(1, 1), func(c *gin.Context) { c.Status(200) })
	for i, ip := range []string{"192.0.2.1", "192.0.2.2"} {
		req := httptest.NewRequest("GET", "/", nil)
		req.RemoteAddr = "203.0.113.10:1234"
		req.Header.Set("X-Forwarded-For", ip)
		req.Header.Set("CF-Connecting-IP", ip)
		req.Header.Set("X-UniFind-Client-IP", ip)
		w := httptest.NewRecorder()
		r.ServeHTTP(w, req)
		want := 200
		if i == 1 {
			want = 429
		}
		if w.Code != want {
			t.Fatalf("spoofed headers changed bucket: %d", w.Code)
		}
	}
}
func TestCORSExplicitOrigins(t *testing.T) {
	t.Setenv("CORS_ALLOWED_ORIGINS", "https://app.example.test")
	r := gin.New()
	r.Use(CORSMiddleware())
	r.GET("/", func(c *gin.Context) { c.Status(200) })
	for _, origin := range []string{"https://app.example.test", "https://evil.example.test"} {
		req := httptest.NewRequest("GET", "/", nil)
		req.Header.Set("Origin", origin)
		w := httptest.NewRecorder()
		r.ServeHTTP(w, req)
		if origin == "https://app.example.test" {
			if w.Code != 200 || w.Header().Get("Access-Control-Allow-Origin") != origin {
				t.Fatal("explicit origin rejected")
			}
		} else if w.Code != 403 {
			t.Fatal("arbitrary origin accepted")
		}
		if w.Header().Get("Access-Control-Allow-Credentials") == "true" {
			t.Fatal("credentials exposed")
		}
	}
}
