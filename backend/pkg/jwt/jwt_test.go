package jwt

import (
	"github.com/gin-gonic/gin"
	jwtlib "github.com/golang-jwt/jwt/v5"
	"testing"
	"time"
	"unifind-dntu/internal/models"
)

func TestTokenPinsHS256AndRequiresExpiration(t *testing.T) {
	key := "test-only-auth-signing-secret-at-least-32-bytes"
	t.Setenv("JWT_SECRET", key)
	for _, tc := range []struct {
		name   string
		method jwtlib.SigningMethod
		exp    *jwtlib.NumericDate
	}{
		{"HS384", jwtlib.SigningMethodHS384, jwtlib.NewNumericDate(time.Now().Add(time.Hour))},
		{"HS512", jwtlib.SigningMethodHS512, jwtlib.NewNumericDate(time.Now().Add(time.Hour))},
		{"no expiration", jwtlib.SigningMethodHS256, nil},
		{"expired", jwtlib.SigningMethodHS256, jwtlib.NewNumericDate(time.Now().Add(-time.Minute))},
	} {
		t.Run(tc.name, func(t *testing.T) {
			token, err := jwtlib.NewWithClaims(tc.method, Claims{UserID: 1, RegisteredClaims: jwtlib.RegisteredClaims{ExpiresAt: tc.exp}}).SignedString([]byte(key))
			if err != nil {
				t.Fatal(err)
			}
			if _, err := ValidateToken(token); err == nil {
				t.Fatal("unsafe token accepted")
			}
		})
	}
}
func TestTokenIncludesAccountGeneration(t *testing.T) {
	t.Setenv("JWT_SECRET", "test-only-auth-signing-secret-at-least-32-bytes")
	user := &models.User{ID: 17, Email: "safe@example.test", Role: models.RoleStaff, SessionVersion: 29}
	token, err := GenerateToken(user)
	if err != nil {
		t.Fatal(err)
	}
	claims, err := ValidateToken(token)
	if err != nil {
		t.Fatal(err)
	}
	if claims.UserID != 17 || claims.SessionVersion != 29 || claims.ExpiresAt == nil {
		t.Fatalf("claims=%+v", claims)
	}
}
func TestMissingSecretFailsClosedExceptLocalDebug(t *testing.T) {
	old := gin.Mode()
	t.Cleanup(func() { gin.SetMode(old) })
	t.Setenv("JWT_SECRET", "")
	t.Setenv("HA_MODE", "false")
	gin.SetMode(gin.DebugMode)
	token, err := GenerateToken(&models.User{ID: 1})
	if err != nil {
		t.Fatal(err)
	}
	gin.SetMode(gin.ReleaseMode)
	if _, err := GenerateToken(&models.User{ID: 1}); err == nil {
		t.Fatal("release used default secret")
	}
	if _, err := ValidateToken(token); err == nil {
		t.Fatal("release accepted debug default")
	}
	gin.SetMode(gin.TestMode)
	if _, err := GenerateToken(&models.User{ID: 1}); err == nil {
		t.Fatal("test mode needs explicit test secret")
	}
	gin.SetMode(gin.DebugMode)
	t.Setenv("HA_MODE", "true")
	if _, err := GenerateToken(&models.User{ID: 1}); err == nil {
		t.Fatal("HA used local fallback")
	}
}
