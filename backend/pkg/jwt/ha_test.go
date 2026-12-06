package jwt

import (
	"testing"
	"unifind-dntu/internal/models"
)

func TestHASecretFailsClosedAndSharedToken(t *testing.T) {
	t.Setenv("HA_MODE", "true")
	t.Setenv("JWT_SECRET", "")
	if _, err := GenerateToken(&models.User{}); err == nil {
		t.Fatal("missing HA secret accepted")
	}
	if _, err := ValidateToken("invalid"); err == nil {
		t.Fatal("invalid token accepted")
	}
	t.Setenv("JWT_SECRET", "test-only-shared-secret-more-than-32-bytes")
	token, err := GenerateToken(&models.User{Email: "lab@example.test", Role: models.RoleUser})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := ValidateToken(token); err != nil {
		t.Fatal(err)
	}
	t.Setenv("JWT_SECRET", "different-test-secret-more-than-32-bytes")
	if _, err := ValidateToken(token); err == nil {
		t.Fatal("mismatched backend key accepted")
	}
	t.Setenv("JWT_SECRET", "")
	if _, err := ValidateToken(token); err == nil {
		t.Fatal("fallback used in HA")
	}
}
